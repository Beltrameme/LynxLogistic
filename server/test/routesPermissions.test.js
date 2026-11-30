// Recorridos y Colectas por permisos. Repartos, colectas y Turbo comparten
// las rutas de /v2/routes; lo que cambia es el tipo del recorrido. A comprobar:
//   1. Por casillas nada cambia: cada ruta deja pasar a los mismos que antes.
//   2. Cada rol abre solo lo de su módulo: uno de Colectas no toca un reparto
//      ni al revés, y ninguno toca un Turbo.
//   3. «Ver» no alcanza para crear, editar, asignar ni borrar.
//   4. La lista trae solo los tipos que el usuario puede ver.
// Solo se mira si el guard deja pasar (403 o no): lo que hace cada ruta
// después tiene sus propias pruebas. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit } = require("../auth/roles");
const { computeEffective } = require("../auth/permissions");

const TAG = `rp${Date.now().toString(36)}`;
const DAY = "2001-02-03"; // una fecha sin datos reales
let server, base, dbOk = true;
const users = {};
const roles = {};
const routeIds = {};

const ROLES = {
  rver: ["recorridos.ver"],
  rges: ["recorridos.gestionar"],
  cver: ["colectas.ver"],
  cges: ["colectas.gestionar"],
  cfij: ["colectas.fijas"],
};
const ALL = Object.keys(ROLES);
const REPARTO_VER = ["rver", "rges"], REPARTO = ["rges"];
const COLECTA_VER = ["cver", "cges", "cfij"], COLECTA = ["cges"], PLANTILLA = ["cges", "cfij"];

// [método, ruta, roles que pasan, cuerpo]. D, P y T se reemplazan por el id
// de un reparto, una colecta y un Turbo creados para la prueba.
const DB_ROUTES = [
  ["GET", "/v2/routes", ALL],
  ["GET", "/v2/routes?type=DELIVERY", REPARTO_VER],
  ["GET", "/v2/routes?type=PICKUP", COLECTA_VER],
  ["GET", "/v2/routes?type=TURBO", []],
  ["POST", "/v2/routes", REPARTO, { type: "DELIVERY" }],
  ["POST", "/v2/routes", COLECTA, { type: "PICKUP" }],
  ["POST", "/v2/routes", [], { type: "TURBO" }],
  ["GET", "/v2/routes/drivers", ALL],
  ["GET", "/v2/routes/stores", ALL],
  ["POST", "/v2/routes/street/shape", REPARTO_VER],
  ["POST", "/v2/routes/street/matrix", REPARTO_VER],
  ["GET", "/v2/routes/attachable", REPARTO],
  ["GET", "/v2/routes/attachable?type=TURBO", []],
  ["POST", "/v2/routes/from-shelf", REPARTO],
  ["GET", "/v2/routes/en-vivo", ["cver", "cges"]],
  ["GET", "/v2/routes/en-vivo/tiendas/1?date=2026-11-16", ["cver", "cges"]],
  ["GET", "/v2/routes/D/offers", REPARTO_VER],
  ["GET", "/v2/routes/P/offers", COLECTA_VER],
  ["GET", "/v2/routes/T/offers", []],
  ["PUT", "/v2/routes/D/status", REPARTO],
  ["PUT", "/v2/routes/P/status", COLECTA],
  ["PUT", "/v2/routes/T/status", []],
  ["PUT", "/v2/routes/D/stops/order", REPARTO],
  ["PUT", "/v2/routes/P/stops/order", COLECTA],
  ["POST", "/v2/routes/D/stops", REPARTO],
  ["POST", "/v2/routes/P/stops", COLECTA],
  ["POST", "/v2/routes/D/deliveries", REPARTO],
  ["POST", "/v2/routes/P/deliveries", COLECTA],
  ["POST", "/v2/routes/D/offer", REPARTO],
  ["PUT", "/v2/routes/D/expected-count", REPARTO],
  ["PUT", "/v2/routes/D/driver", REPARTO],
  ["PUT", "/v2/routes/P/driver", PLANTILLA],
  ["PUT", "/v2/routes/T/driver", []],
  ["DELETE", "/v2/routes/D/stops/999999999", REPARTO],
  ["DELETE", "/v2/routes/P/stops/999999999", COLECTA],
  ["GET", "/v2/route-templates", COLECTA_VER],
  ["GET", "/v2/route-templates/999999999", COLECTA_VER],
  ["POST", "/v2/route-templates", PLANTILLA],
  ["PUT", "/v2/route-templates/999999999", PLANTILLA],
  ["DELETE", "/v2/route-templates/999999999", PLANTILLA],
  ["POST", "/v2/route-templates/generate", PLANTILLA, { date: "no-es-fecha" }],
  ["POST", "/v2/route-templates/request-confirmation-bulk", COLECTA, { date: DAY }],
  ["GET", "/v2/route-suggestions/routes/999999999", REPARTO_VER],
  ["POST", "/v2/route-suggestions/drafts", REPARTO],
  ["GET", "/v2/zones/settings", REPARTO_VER],
];
// Rutas de otros módulos, con el guard que tenían (y conservan).
const OTHER_ROUTES = [
  ["/ref/db-us", "GET", "/v2/warehouses", REPARTO_VER],
  ["/ref/wh-db", "GET", "/v2/warehouse/shelves", REPARTO],
  ["/ref/db-us", "GET", "/v2/driver-home", REPARTO],
];
// Borrar un recorrido: solo se prueba que NO pase quien no debe.
const DELETE_DENIED = [
  ["/v2/routes/D", ["rver", "cver", "cges", "cfij"]],
  ["/v2/routes/P", ["rver", "rges", "cver", "cfij"]],
  ["/v2/routes/T", ALL],
];
// Vecinas que ningún rol de estos módulos abre.
const CLOSED_ROUTES = [
  ["GET", "/v2/stores"],
  ["GET", "/v2/zones"],
  ["POST", "/v2/routes/conciliacion/preview"],
  ["GET", "/v2/turbo/live"],
  ["GET", "/v2/ops/day"],
];

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Rutas', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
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

const pathOf = (p) => p.replace("/D", `/${routeIds.DELIVERY}`).replace("/P", `/${routeIds.PICKUP}`).replace("/T", `/${routeIds.TURBO}`);

async function call(method, path, user, body = {}, rol = "ADMIN") {
  const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol }, process.env.JWT_SECRET, { expiresIn: "5m" });
  return fetch(`${base}${pathOf(path)}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}
const status = async (...a) => (await call(...a)).status;

test.before(async () => {
  try {
    await pool.query("SELECT 1 FROM public.access_roles LIMIT 1");
  } catch {
    dbOk = false;
    return;
  }
  await createAdmin("db", { db: true });
  await createAdmin("us", { us: true });
  await createAdmin("wh", { wh: true });
  await createAdmin("fi", { fi: true });
  await createAdmin("all", { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" });
  await createAdmin("none");
  await createAdmin("off", { db: true, active: false });
  await createAdmin("noficha", { noFicha: true });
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
  for (const type of ["DELIVERY", "PICKUP", "TURBO"]) {
    const { rows } = await pool.query(
      `INSERT INTO public.routes (type, scheduled_date, created_by) VALUES ($1, $2, $3) RETURNING id`, [type, DAY, `${TAG}-seed`]
    );
    routeIds[type] = Number(rows[0].id);
  }

  const app = express();
  app.use(express.json());
  // Guards de referencia: lo que pedía cada ruta antes del cambio.
  const ok = (_req, res) => res.json({ ok: true });
  app.all("/ref/db", verifyToken, requireAdminPermit("db_access"), ok);
  app.all("/ref/db-us", verifyToken, requireAdminPermit("db_access", "user_access"), ok);
  app.all("/ref/wh-db", verifyToken, requireAdminPermit("warehouse_access", "db_access"), ok);
  // Montadas igual que en index.js.
  app.use("/v2/routes", verifyToken, require("../current/routes/routes"));
  app.use("/v2/route-templates", verifyToken, require("../current/routes/templates")({ pool, notify: null }));
  app.use("/v2/route-suggestions", verifyToken, require("../current/routes/driverSuggestions"));
  app.use("/v2/warehouse", verifyToken, require("../current/warehouse/warehouse"));
  app.use("/v2/warehouses", verifyToken, require("../current/warehouse/warehouses"));
  app.use("/v2/zones", verifyToken, require("../current/zones/zones"));
  app.use("/v2/driver-home", verifyToken, require("../current/driver/home"));
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
  app.use("/v2/turbo", verifyToken, require("../current/turbo/turbo"));
  app.use("/v2/ops", verifyToken, require("../current/ops/day"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.routes WHERE created_by LIKE $1`, [`${TAG}-%`]).catch(() => {});
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG}%`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const needsDb = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return false; } return true; };
const passes = (code) => code !== 401 && code !== 403;
const FLAG_USERS = ["db", "us", "wh", "fi", "all", "none", "off", "noficha"];

test("gestionar trae ver; ver no trae gestionar", () => {
  const admin = { rol: "ADMIN", admin: { active: true } };
  assert.ok(computeEffective(admin, ["recorridos.gestionar"]).includes("recorridos.ver"));
  assert.ok(computeEffective(admin, ["colectas.gestionar"]).includes("colectas.ver"));
  assert.ok(!computeEffective(admin, ["recorridos.ver"]).includes("recorridos.gestionar"));
  assert.ok(!computeEffective(admin, ["colectas.fijas"]).includes("colectas.gestionar"));
});

test("por casillas nada cambia: cada ruta deja pasar a los mismos que antes", async (t) => {
  if (!needsDb(t)) return;
  const all = [...DB_ROUTES.map((r) => ["/ref/db", ...r]), ...OTHER_ROUTES];
  for (const user of FLAG_USERS) {
    const before = {};
    for (const [ref, method, path, , body] of all) {
      before[ref] ??= passes(await status("GET", ref, user));
      const code = await status(method, path, user, body);
      assert.equal(passes(code), before[ref], `${user} ${method} ${path}: antes ${before[ref] ? "pasaba" : "403"}, ahora ${code}`);
    }
  }
});

test("cada rol abre solo lo de su módulo y de su tipo de recorrido", async (t) => {
  if (!needsDb(t)) return;
  for (const name of ALL) {
    for (const [method, path, allowed, body] of [...DB_ROUTES, ...OTHER_ROUTES.map((r) => r.slice(1))]) {
      const code = await status(method, path, `rol-${name}`, body);
      assert.equal(passes(code), allowed.includes(name), `rol-${name} ${method} ${path}: ${code}`);
    }
  }
});

test("borrar un recorrido: ni quien solo ve ni el rol del otro módulo", async (t) => {
  if (!needsDb(t)) return;
  for (const [path, denied] of DELETE_DENIED) {
    for (const name of denied) assert.equal(await status("DELETE", path, `rol-${name}`), 403, `rol-${name} DELETE ${path}`);
  }
  // Un recorrido que no existe llega a la ruta (404), no se queda en el guard.
  assert.equal(await status("DELETE", "/v2/routes/999999999", "rol-rges"), 404);
  assert.equal(await status("DELETE", "/v2/routes/999999999", "rol-rver"), 403);
});

test("la lista trae solo los tipos que cada uno puede ver", async (t) => {
  if (!needsDb(t)) return;
  const typesOf = async (user) => {
    const body = await (await call("GET", `/v2/routes?date=${DAY}`, user)).json();
    return [...new Set(body.routes.map((r) => r.type))].sort();
  };
  assert.deepEqual(await typesOf("db"), ["DELIVERY", "PICKUP", "TURBO"]);
  assert.deepEqual(await typesOf("rol-rver"), ["DELIVERY"]);
  assert.deepEqual(await typesOf("rol-cver"), ["PICKUP"]);
  assert.deepEqual(await typesOf("rol-cfij"), ["PICKUP"]);
});

test("la lista de tiendas de recorridos no trae la ficha completa", async (t) => {
  if (!needsDb(t)) return;
  const res = await call("GET", "/v2/routes/stores", "rol-cver");
  const body = await res.json();
  assert.equal(res.status, 200);
  if (body.stores.length) {
    assert.deepEqual(Object.keys(body.stores[0]).sort(), ["active", "codigo_postal", "direccion", "id", "latitude", "longitude", "nombre_fantasia"]);
  }
});

test("un rol de estos módulos no abre las rutas vecinas", async (t) => {
  if (!needsDb(t)) return;
  for (const name of ALL) {
    for (const [method, path] of CLOSED_ROUTES) {
      assert.equal(await status(method, path, `rol-${name}`), 403, `rol-${name} ${method} ${path}`);
    }
  }
});

test("con la ficha desactivada el rol no vale; un vendedor no entra", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path, , body] of DB_ROUTES) {
    assert.equal(await status(method, path, "rol-off", body), 403, `rol-off ${method} ${path}`);
    assert.equal(await status(method, path, "seller", body, "SELLER"), 403, `seller ${method} ${path}`);
  }
});
