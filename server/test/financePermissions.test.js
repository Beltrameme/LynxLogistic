// Liquidaciones y Reportes por permisos. A comprobar:
//   1. Por casillas y perfiles nada cambia: cada ruta deja pasar a los mismos
//      que antes (finance_access, db_access o el perfil, según la ruta).
//   2. Cada rol abre solo lo suyo; «ver» no alcanza para corregir importes ni
//      para aprobar un reporte.
//   3. Reset DB y la reconstrucción no se abren con ningún rol.
// Solo se mira si el guard deja pasar (403 o no). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit, requireProfile, PROFILES } = require("../auth/roles");
const { computeEffective, legacyPermissions } = require("../auth/permissions");

const TAG = `fp${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const roles = {};

const ROLES = {
  lver: ["liquidaciones.ver"],
  laj: ["liquidaciones.ajustar"],
  lges: ["liquidaciones.gestionar"],
  perf: ["performance.ver"],
  rver: ["reportes.ver"],
  rtodos: ["reportes.ver_todos"],
  rapr: ["reportes.aprobar"],
};
const ALL = Object.keys(ROLES);
const LIQ_VER = ["lver", "laj"], LIQ_AJ = ["laj"], REP = ["rver", "rtodos", "rapr"];

// [guard de antes, método, ruta, roles que pasan]
const ROUTES = [
  ["/ref/fi", "GET", "/v1/liquidaciones/periodos", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/clientes", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/clientes/export", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/dashboard/export", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/caja", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/caja/export", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/clientes/999999999", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/clientes/999999999/export", LIQ_VER],
  ["/ref/fi", "PUT", "/v1/liquidaciones/clientes/999999999/envios/999999999/override", LIQ_AJ],
  ["/ref/fi", "GET", "/v1/liquidaciones/choferes", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/choferes/export", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/choferes/999999999", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/choferes/999999999/export", LIQ_VER],
  ["/ref/fi", "GET", "/v1/liquidaciones/choferes/999999999/adjustments/history?period=x", LIQ_VER],
  ["/ref/fi", "PUT", "/v1/liquidaciones/choferes/bulk-adjustments", LIQ_AJ],
  ["/ref/fi", "PUT", "/v1/liquidaciones/choferes/999999999/envios/999999999/override", LIQ_AJ],
  ["/ref/fi", "PUT", "/v1/liquidaciones/choferes/999999999/adjustments", LIQ_AJ],
  ["/ref/profile", "GET", "/v1/reports", REP],
  ["/ref/profile", "GET", "/v1/reports/999999999", REP],
  ["/ref/profile", "GET", "/v1/reports/lookup/999999999", REP],
  ["/ref/profile", "POST", "/v1/reports", REP],
  ["/ref/fi", "PUT", "/v1/reports/999999999/approve", ["rapr"]],
  ["/ref/fi", "PUT", "/v1/reports/999999999/reject", ["rapr"]],
  ["/ref/db", "GET", "/v1/performance/admin", ["perf"]],
  ["/ref/db", "POST", "/v1/utils/api/envios", ["lges"]],
  ["/ref/db", "GET", "/v1/data/admin", ["lges"]],
  // Pasaron de la casilla a su permiso (tanda 2, 19-nov).
  ["/ref/db", "POST", "/v1/utils/reconstruct-legacy", ["lges"]],
  ["/ref/fi", "PUT", "/v1/liquidaciones/config/stores/999999999/descuento", LIQ_AJ],
  ["/ref/fi", "GET", "/v1/liquidaciones/config/stores", LIQ_VER],
];
// Lo que ningún rol de estos módulos abre.
const CLOSED_ROUTES = [
  ["POST", "/v1/utils/reset-db"],
];

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Fin', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]
  );
  const id = Number(rows[0].id);
  if (flags.noFicha !== true) {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, flags.db === true, flags.us === true, flags.wh === true, flags.fi === true, flags.active !== false, flags.profile ?? null]
    );
  }
  users[name] = id;
  return id;
}
async function createRole(name, permissions) {
  const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
  const id = Number(rows[0].id);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [id, permissions]);
  roles[name] = id;
}
const assign = (user, role) =>
  pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[user], roles[role]]);

async function status(method, path, user, rol = "ADMIN") {
  const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: method === "GET" ? undefined : "{}",
  });
  return res.status;
}

// Casillas sueltas, perfiles con y sin finance_access, ficha desactivada y sin ficha.
const POR_INCLUIDOS = [
  // Solo «Liquidaciones»: aprueba reportes, y aprobar trae verlos (y crear el propio).
  "fi GET /v1/reports: antes 403, ahora pasa",
  "fi GET /v1/reports/999999999: antes 403, ahora pasa",
  "fi GET /v1/reports/lookup/999999999: antes 403, ahora pasa",
  "fi POST /v1/reports: antes 403, ahora pasa",
];
const FLAG_USERS = {
  db: { db: true }, us: { us: true }, wh: { wh: true }, fi: { fi: true },
  coord: { profile: "COORDINADOR" }, liq: { profile: "LIQUIDACIONES", fi: true }, liqnofi: { profile: "LIQUIDACIONES" },
  picker: { profile: "PICKER", wh: true }, total: { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" },
  none: {}, off: { db: true, fi: true, profile: "ADMIN_TOTAL", active: false }, noficha: { noFicha: true },
};

test.before(async () => {
  try {
    await pool.query("SELECT 1 FROM public.access_roles LIMIT 1");
  } catch {
    dbOk = false;
    return;
  }
  for (const [name, flags] of Object.entries(FLAG_USERS)) await createAdmin(name, flags);
  for (const [name, permissions] of Object.entries(ROLES)) {
    await createRole(name, permissions);
    await createAdmin(`rol-${name}`);
    await assign(`rol-${name}`, name);
  }
  await createAdmin("rol-off", { active: false });
  for (const name of ALL) await assign("rol-off", name);
  const seller = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Seller', $2, 'x', 'SELLER', TRUE) RETURNING id`,
    [`${TAG}-seller`, `${TAG}-seller@example.invalid`]
  );
  users.seller = Number(seller.rows[0].id);

  const app = express();
  app.use(express.json());
  const ok = (_req, res) => res.json({ ok: true });
  app.all("/ref/db", verifyToken, requireAdminPermit("db_access"), ok);
  app.all("/ref/fi", verifyToken, requireAdminPermit("finance_access"), ok);
  app.all("/ref/profile", verifyToken, requireProfile(PROFILES.COORDINADOR, PROFILES.LIQUIDACIONES, PROFILES.ADMIN_TOTAL), ok);
  // Montadas igual que en index.js.
  app.use("/v1/data", verifyToken, require("../legacy/data"));
  app.use("/v1/utils", verifyToken, require("../legacy/utils"));
  app.use("/v1/performance", verifyToken, require("../legacy/performance/performance.routes"));
  app.use("/v1/liquidaciones", verifyToken, require("../legacy/liquidaciones/liquidaciones.routes"));
  app.use("/v1/liquidaciones", verifyToken, require("../legacy/driverLiquidaciones/driverLiquidaciones.routes"));
  app.use("/v1/reports", verifyToken, require("../legacy/operationalReports/operationalReports.routes"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG}%`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const needsDb = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return false; } return true; };
const passes = (code) => code !== 401 && code !== 403;

test("lo que trae cada permiso, y quién ve los reportes de todos", () => {
  const admin = (a = {}) => ({ rol: "ADMIN", admin: { active: true, ...a } });
  assert.ok(computeEffective(admin(), ["liquidaciones.ajustar"]).includes("liquidaciones.ver"));
  assert.ok(!computeEffective(admin(), ["liquidaciones.ver"]).includes("liquidaciones.ajustar"));
  const aprueba = computeEffective(admin(), ["reportes.aprobar"]);
  assert.ok(aprueba.includes("reportes.ver") && aprueba.includes("reportes.ver_todos"));
  assert.ok(!computeEffective(admin(), ["reportes.ver"]).includes("reportes.ver_todos"));
  // Puente: Coordinador ve solo lo suyo; Liquidaciones y Administrador total, todo.
  assert.ok(legacyPermissions(admin({ profile: "COORDINADOR" })).includes("reportes.ver"));
  assert.ok(!legacyPermissions(admin({ profile: "COORDINADOR" })).includes("reportes.ver_todos"));
  for (const profile of ["LIQUIDACIONES", "ADMIN_TOTAL"]) assert.ok(legacyPermissions(admin({ profile })).includes("reportes.ver_todos"), profile);
  // finance_access sin perfil aprueba en el servidor igual que antes, y no ve la cola.
  const soloFinanzas = legacyPermissions(admin({ finance_access: true }));
  assert.ok(soloFinanzas.includes("reportes.aprobar") && !soloFinanzas.includes("reportes.ver"));
});

test("por casillas y perfiles nada cambia: cada ruta deja pasar a los mismos que antes", async (t) => {
  if (!needsDb(t)) return;
  const diffs = [];
  for (const user of Object.keys(FLAG_USERS)) {
    const before = {};
    for (const [ref, method, path] of ROUTES) {
      before[ref] ??= passes(await status("GET", ref, user));
      const code = await status(method, path, user);
      if (passes(code) !== before[ref]) diffs.push(`${user} ${method} ${path}: antes ${before[ref] ? "pasaba" : "403"}, ahora ${passes(code) ? "pasa" : "403"}`);
    }
  }
  // Único cambio esperado: lo que la casilla trae incluido (IMPLIES vale
  // también para lo heredado desde la auditoría del 19-nov-2026).
  assert.deepEqual(diffs, POR_INCLUIDOS);
});

test("cada rol abre solo lo suyo", async (t) => {
  if (!needsDb(t)) return;
  for (const name of ALL) {
    for (const [, method, path, allowed] of ROUTES) {
      const code = await status(method, path, `rol-${name}`);
      assert.equal(passes(code), allowed.includes(name), `rol-${name} ${method} ${path}: ${code}`);
    }
  }
});

test("Reset DB no se abre con ningún rol de Liquidaciones", async (t) => {
  if (!needsDb(t)) return;
  for (const name of ALL) {
    for (const [method, path] of CLOSED_ROUTES) {
      assert.equal(await status(method, path, `rol-${name}`), 403, `rol-${name} ${method} ${path}`);
    }
  }
});

test("con la ficha desactivada el rol no vale; un vendedor no entra", async (t) => {
  if (!needsDb(t)) return;
  for (const [, method, path] of ROUTES) {
    assert.equal(await status(method, path, "rol-off"), 403, `rol-off ${method} ${path}`);
    assert.equal(await status(method, path, "seller", "SELLER"), 403, `seller ${method} ${path}`);
  }
});
