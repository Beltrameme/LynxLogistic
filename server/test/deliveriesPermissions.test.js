// Envíos por permisos: ver, editar y asignar. A comprobar:
//   1. Por casillas nada cambia: ver y editar dejan pasar a los mismos que
//      db_access; asignar chofer o cambiar la tienda, a los de user_access.
//   2. Cada rol abre solo lo suyo: «ver» no alcanza para editar, borrar ni asignar.
//   3. Las listas completas de tiendas, usuarios y choferes siguen cerradas.
// Solo se mira si el guard deja pasar (403 o no). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit } = require("../auth/roles");
const { computeEffective } = require("../auth/permissions");

const TAG = `ep${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const roles = {};

const ROLES = {
  ever: ["envios.ver"],
  eed: ["envios.editar"],
  eas: ["envios.asignar"],
  ecar: ["envios.cargar"],
};
const ALL = Object.keys(ROLES);
const VER = ["ever", "eed", "eas"];
const RANGO = "date_from=2001-01-01&date_to=2001-01-02";

// [guard de antes, método, ruta, roles que pasan]
const ROUTES = [
  ["/ref/db", "GET", `/v2/deliveries?${RANGO}`, VER],
  // Carga y Etiquetas arman su selector de tiendas con los mismos nombres.
  ["/ref/db", "GET", "/v2/deliveries/options", [...VER, "ecar"]],
  ["/ref/db", "GET", "/v2/deliveries/labels", ["ecar"]],
  ["/ref/db", "POST", "/v2/deliveries/labels/print", ["ecar"]],
  ["/ref/db", "POST", "/v2/deliveries/labels/mark-printed", ["ecar"]],
  ["/ref/db", "GET", "/v2/deliveries/label-qr?ids=999999999", VER],
  ["/ref/db", "GET", "/v2/deliveries/999999999/ml-data", VER],
  ["/ref/db", "GET", "/v1/envios-legacy?from=2001-01-01&to=2001-01-02", VER],
  ["/ref/db", "GET", "/v1/envios-legacy/999999999", VER],
  ["/ref/db", "GET", "/v1/envios-legacy/999999999/history", VER],
  ["/ref/db", "PUT", "/v2/deliveries/999999999", ["eed"]],
  ["/ref/db", "PUT", "/v2/deliveries/999999999/status", ["eed"]],
  ["/ref/db", "PUT", "/v2/deliveries/999999999/financials", ["eed"]],
  ["/ref/db", "DELETE", "/v2/deliveries/999999999", ["eed"]],
  ["/ref/us", "PUT", "/v2/deliveries/999999999/driver", ["eas"]],
  ["/ref/us", "DELETE", "/v2/deliveries/999999999/driver", ["eas"]],
  ["/ref/us", "PUT", "/v2/deliveries/999999999/store", ["eas"]],
  ["/ref/us", "PUT", "/v2/deliveries/999999999/account", ["eas"]],
  ["/ref/wh-db", "GET", "/v2/ops/deliveries/999999999/history", VER],
];
// Lo que ningún rol de Envíos abre.
const CLOSED_ROUTES = [
  ["GET", "/v2/stores"],
  ["GET", "/v2/users"],
  ["GET", "/v2/drivers"],
  ["GET", "/v2/deliveries/geo/pending"],
  ["PUT", "/v2/deliveries/999999999/geo"],
  ["GET", "/v2/deliveries/999999999/reverse-logistics"],
];

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Env', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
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

const POR_INCLUIDOS = [
  // Solo «Usuarios»: puede asignar chofer, y asignar trae ver envíos.
  "us GET /v2/deliveries?date_from=2001-01-01&date_to=2001-01-02: antes 403, ahora pasa",
  "us GET /v2/deliveries/options: antes 403, ahora pasa",
  "us GET /v2/deliveries/label-qr?ids=999999999: antes 403, ahora pasa",
  "us GET /v2/deliveries/999999999/ml-data: antes 403, ahora pasa",
  "us GET /v1/envios-legacy?from=2001-01-01&to=2001-01-02: antes 403, ahora pasa",
  "us GET /v1/envios-legacy/999999999: antes 403, ahora pasa",
  "us GET /v1/envios-legacy/999999999/history: antes 403, ahora pasa",
  "us GET /v2/ops/deliveries/999999999/history: antes 403, ahora pasa",
];
const FLAG_USERS = {
  db: { db: true }, us: { us: true }, wh: { wh: true }, fi: { fi: true },
  total: { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" },
  none: {}, off: { db: true, us: true, active: false }, noficha: { noFicha: true },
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
  app.all("/ref/us", verifyToken, requireAdminPermit("user_access"), ok);
  app.all("/ref/wh-db", verifyToken, requireAdminPermit("db_access", "warehouse_access"), ok);
  // Montadas igual que en index.js.
  app.use("/v2/deliveries", verifyToken, require("../current/delivery/delivery"));
  app.use("/v1/envios-legacy", verifyToken, require("../legacy/enviosList.routes"));
  app.use("/v2/ops", verifyToken, require("../current/ops/day"));
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
  app.use("/v2/users", verifyToken, require("../current/users"));
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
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

test("editar y asignar traen ver; ver no trae lo demás", () => {
  const admin = { rol: "ADMIN", admin: { active: true } };
  assert.ok(computeEffective(admin, ["envios.editar"]).includes("envios.ver"));
  assert.ok(computeEffective(admin, ["envios.asignar"]).includes("envios.ver"));
  const ver = computeEffective(admin, ["envios.ver"]);
  assert.ok(!ver.includes("envios.editar") && !ver.includes("envios.asignar"));
});

test("por casillas nada cambia: cada ruta deja pasar a los mismos que antes", async (t) => {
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

test("la lista de opciones trae solo nombres de tiendas y choferes", async (t) => {
  if (!needsDb(t)) return;
  const token = jwt.sign({ id: users["rol-ever"], username: "x", rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v2/deliveries/options`, { headers: { authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(res.status, 200);
  if (body.stores.length) assert.deepEqual(Object.keys(body.stores[0]).sort(), ["categoria", "id", "nombre_fantasia"]);
  if (body.drivers.length) assert.deepEqual(Object.keys(body.drivers[0]).sort(), ["first_name", "id", "last_name", "user_id", "username", "vehiculo"]);
});

test("las listas completas, la ubicación y la logística inversa no se abren con un rol de Envíos", async (t) => {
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
    // Las etiquetas sí las usa el vendedor, acotadas a sus tiendas.
    if (path.startsWith("/v2/deliveries/labels")) continue;
    assert.equal(await status(method, path, "seller", "SELLER"), 403, `seller ${method} ${path}`);
  }
});
