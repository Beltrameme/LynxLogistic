// Depósito por permisos: un permiso por tarea, y el depósito asignado como
// dato del usuario. A comprobar:
//   1. Por casillas y perfiles nada cambia: pasa quien pasaba.
//   2. Cada permiso, dado con un rol, abre solo su tarea.
//   3. Operar (recibir, cargar el baúl) pide el permiso Y un depósito asignado
//      y activo; ya no hace falta el perfil Picker.
//   4. Una ficha desactivada no opera, y la casilla de depósito de un chofer
//      ya no da nada.
// Solo se mira si el guard deja pasar: lo que hace cada ruta después tiene sus
// propias pruebas. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { computeEffective, PICKER_PROFILE_KEYS } = require("../auth/permissions");

const TAG = `dp${Date.now().toString(36)}`;
let server, base, dbOk = true, warehouseId = null, inactiveWarehouseId = null;
const users = {};
const roles = {};

// Un rol por permiso (r-<nombre>), sin casillas ni perfil.
const ROLE_KEYS = {
  ver: "deposito.ver", est: "deposito.estanterias", rec: "deposito.recibir", ubi: "deposito.ubicaciones",
  baul: "deposito.baul", bop: "deposito.baul_operar", bcfg: "deposito.baul_configurar",
  crec: "colectas.recibir", conc: "colectas.conciliar",
};
// Usuarios por casillas y perfil (como hoy).
//   wh      casilla de depósito, sin perfil
//   db      casilla de datos
//   picker  perfil Picker + casilla de depósito + depósito asignado
//   coord   perfil Coordinador + casilla de datos
//   total   Administrador total con todo
//   none    ficha sin nada
const LEGACY_USERS = ["wh", "db", "picker", "coord", "total", "none"];

// [método, ruta, por casillas/perfil pasan, por rol pasan]
const VIEW_ROLES = ["ver", "est", "rec"];             // estanterias y recibir traen ver
const BAUL_ROLES = ["baul", "bop", "bcfg"];           // operar y configurar traen consultar
const ROUTES = [
  ["GET", "/v2/warehouse/shelves", ["wh", "db", "picker", "coord", "total"], VIEW_ROLES],
  ["GET", "/v2/warehouse/zones", ["wh", "db", "picker", "coord", "total"], VIEW_ROLES],
  ["GET", "/v2/warehouse/shelf-for/1000", ["wh", "db", "picker", "coord", "total"], VIEW_ROLES],
  ["POST", "/v2/warehouse/shelves", ["wh", "db", "picker", "coord", "total"], ["est"]],
  ["PUT", "/v2/warehouse/shelves/999999999", ["wh", "db", "picker", "coord", "total"], ["est"]],
  ["DELETE", "/v2/warehouse/shelves/999999999", ["wh", "db", "picker", "coord", "total"], ["est"]],
  ["GET", "/v2/warehouse/misplaced", ["wh", "picker", "total"], VIEW_ROLES],
  ["GET", "/v2/warehouse/flex/not-shipped", ["wh", "picker", "total"], VIEW_ROLES],
  ["GET", "/v2/deliveries/geo/pending", ["wh", "picker", "total"], ["ubi"]],
  ["PUT", "/v2/deliveries/999999999/geo", ["wh", "picker", "total"], ["ubi"]],
  ["GET", "/v2/baul", ["wh", "db", "picker", "coord", "total"], BAUL_ROLES],
  ["GET", "/v2/baul/config", ["wh", "db", "picker", "coord", "total"], BAUL_ROLES],
  ["PUT", "/v2/baul/config", ["db", "coord", "total"], ["bcfg"]],
  ["POST", "/v2/baul/movements/999999999/void", ["db", "coord", "total"], ["bcfg"]],
  ["GET", "/v2/routes/999999999/stops/999999999/recepcion", ["picker", "coord", "total"], ["crec"]],
  ["POST", "/v2/routes/999999999/stops/999999999/recepcion/cerrar", ["picker", "coord", "total"], ["crec"]],
  ["POST", "/v2/routes/999999999/stops/999999999/recepcion/atribuir", ["coord", "total"], ["conc"]],
  ["GET", "/v2/routes/999999999/stops/999999999/conciliacion", ["coord", "total"], ["conc"]],
  ["POST", "/v2/routes/999999999/stops/999999999/conciliacion/aprobar", ["coord", "total"], ["conc"]],
  ["POST", "/v2/routes/conciliacion/preview", ["coord", "total"], ["conc"]],
];
// Operar: el permiso que pide cada ruta (además del depósito asignado).
const OPERATE = [
  ["POST", "/v2/warehouse/receive", "rec"],
  ["POST", "/v2/warehouse/move", "rec"],
  ["GET", "/v2/warehouse/colectas", "rec"],
  ["PUT", "/v2/warehouse/deliveries/999999999/shelf", "rec"],
  ["POST", "/v2/baul/drivers/999999999/cash", "bop"],
  ["POST", "/v2/baul/drivers/999999999/items", "bop"],
];

async function createUser(name, rol = "ADMIN") {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Deposito', $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  users[name] = Number(rows[0].id);
  return users[name];
}
async function createAdmin(name, f = {}) {
  const id = await createUser(name);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile, warehouse_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, f.db === true, f.us === true, f.wh === true, f.fi === true, f.active !== false, f.profile ?? null, f.warehouse ?? null]
  );
  return id;
}
async function createRole(name, permissions) {
  const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
  roles[name] = Number(rows[0].id);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [roles[name], permissions]);
}
const assign = (user, role) =>
  pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[user], roles[role]]);

async function call(method, path, user, body = {}, rol = "ADMIN") {
  const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const status = async (...a) => (await call(...a)).status;
const passes = (code) => code !== 401 && code !== 403;

test.before(async () => {
  try {
    await pool.query("SELECT 1 FROM public.access_roles LIMIT 1");
  } catch {
    dbOk = false;
    return;
  }
  warehouseId = Number((await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1, 'CROSSDOCK', TRUE) RETURNING id`, [`${TAG}-dep`])).rows[0].id);
  inactiveWarehouseId = Number((await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1, 'CROSSDOCK', FALSE) RETURNING id`, [`${TAG}-dep-off`])).rows[0].id);

  await createAdmin("wh", { wh: true });
  await createAdmin("db", { db: true });
  await createAdmin("picker", { wh: true, profile: "PICKER", warehouse: warehouseId });
  await createAdmin("coord", { db: true, profile: "COORDINADOR" });
  await createAdmin("total", { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" });
  await createAdmin("none");
  // Variantes para «operar».
  await createAdmin("picker-sin-dep", { wh: true, profile: "PICKER" });
  await createAdmin("picker-dep-off", { wh: true, profile: "PICKER", warehouse: inactiveWarehouseId });
  await createAdmin("picker-off", { wh: true, profile: "PICKER", warehouse: warehouseId, active: false });
  await createAdmin("coord-dep", { db: true, profile: "COORDINADOR", warehouse: warehouseId });

  for (const [name, key] of Object.entries(ROLE_KEYS)) {
    await createRole(name, [key]);
    // Con depósito asignado: así «operar» se decide solo por el permiso.
    await createAdmin(`r-${name}`, { warehouse: warehouseId });
    await assign(`r-${name}`, name);
  }
  await createAdmin("r-rec-sin-dep");
  await assign("r-rec-sin-dep", "rec");
  await createAdmin("r-rec-off", { warehouse: warehouseId, active: false });
  await assign("r-rec-off", "rec");

  const driver = await createUser("driver", "DRIVER");
  await pool.query(`INSERT INTO public.driver_data (user_id, warehouse_access) VALUES ($1, TRUE)`, [driver]);

  const app = express();
  app.use(express.json());
  // Montadas igual que en index.js.
  app.use("/v2/routes", verifyToken, require("../current/routes/routes"));
  app.use("/v2/warehouse", verifyToken, require("../current/warehouse/warehouse"));
  app.use("/v2/baul", verifyToken, require("../current/baul/baul"));
  app.use("/v2/deliveries", verifyToken, require("../current/delivery/delivery"));
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
  app.use("/v2/admins", verifyToken, require("../current/admin"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG}%`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
    await pool.query(`DELETE FROM public.warehouses WHERE name LIKE $1`, [`${TAG}-%`]).catch(() => {});
  }
  await pool.end();
});

const needsDb = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return false; } return true; };

test("gestionar trae ver, y lo que da el perfil Picker sale del catálogo", () => {
  const admin = { rol: "ADMIN", admin: { active: true } };
  assert.ok(computeEffective(admin, ["deposito.estanterias"]).includes("deposito.ver"));
  assert.ok(computeEffective(admin, ["deposito.recibir"]).includes("deposito.ver"));
  assert.ok(computeEffective(admin, ["deposito.baul_operar"]).includes("deposito.baul"));
  assert.ok(computeEffective(admin, ["colectas.conciliar"]).includes("colectas.ver"));
  assert.ok(!computeEffective(admin, ["deposito.ver"]).includes("deposito.estanterias"));
  assert.ok(!computeEffective(admin, ["deposito.baul"]).includes("deposito.baul_operar"));
  assert.ok(!computeEffective(admin, ["colectas.recibir"]).includes("colectas.conciliar"));
  // Con lo incluido: el perfil Picker también ve el depósito y consulta el baúl.
  assert.deepEqual([...PICKER_PROFILE_KEYS].sort(), ["colectas.recibir", "deposito.baul", "deposito.baul_operar", "deposito.recibir", "deposito.ver"]);
  // Y lo heredado también trae lo incluido: un Picker sin la casilla «Depósito» ve el depósito.
  const picker = computeEffective({ rol: "ADMIN", admin: { active: true, profile: "PICKER" } }, []);
  for (const k of ["deposito.ver", "deposito.baul"]) assert.ok(picker.includes(k), k);
});

test("por casillas y perfiles nada cambia: pasa quien pasaba", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path, legacy] of ROUTES) {
    for (const user of LEGACY_USERS) {
      const code = await status(method, path, user);
      assert.equal(passes(code), legacy.includes(user), `${user} ${method} ${path}: ${code}`);
    }
  }
});

test("cada permiso, dado con un rol, abre solo su tarea", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path, , byRole] of ROUTES) {
    for (const name of Object.keys(ROLE_KEYS)) {
      const code = await status(method, path, `r-${name}`);
      assert.equal(passes(code), byRole.includes(name), `r-${name} ${method} ${path}: ${code}`);
    }
  }
});

test("operar: el permiso y un depósito asignado; ya no hace falta ser Picker", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path, key] of OPERATE) {
    // Por perfil, como siempre: solo el Picker (con depósito).
    assert.ok(passes(await status(method, path, "picker")), `picker ${method} ${path}`);
    for (const user of ["wh", "db", "coord", "coord-dep", "total", "none"]) {
      assert.equal(await status(method, path, user), 403, `${user} ${method} ${path}`);
    }
    // Por rol: solo el del permiso de esa ruta.
    for (const name of Object.keys(ROLE_KEYS)) {
      const code = await status(method, path, `r-${name}`);
      assert.equal(passes(code), name === key, `r-${name} ${method} ${path}: ${code}`);
    }
  }
});

test("operar sin depósito asignado, o con uno inactivo, es 400 con el motivo; con la ficha desactivada, 403", async (t) => {
  if (!needsDb(t)) return;
  for (const user of ["picker-sin-dep", "r-rec-sin-dep"]) {
    const r = await call("POST", "/v2/warehouse/receive", user);
    assert.equal(r.status, 400, user);
    assert.match(r.body.error, /depósito asignado/);
  }
  const off = await call("POST", "/v2/warehouse/receive", "picker-dep-off");
  assert.equal(off.status, 400);
  assert.match(off.body.error, /inactivo/);
  // Antes un Picker con la ficha desactivada seguía recibiendo.
  assert.equal(await status("POST", "/v2/warehouse/receive", "picker-off"), 403);
  assert.equal(await status("POST", "/v2/warehouse/receive", "r-rec-off"), 403);
  assert.equal(await status("POST", "/v2/baul/drivers/999999999/cash", "picker-off"), 403);
});

test("un Coordinador recibe con un rol y su depósito, sin pasar a ser Picker", async (t) => {
  if (!needsDb(t)) return;
  assert.equal(await status("POST", "/v2/warehouse/receive", "coord-dep"), 403);
  await assign("coord-dep", "rec");
  assert.ok(passes(await status("POST", "/v2/warehouse/receive", "coord-dep")));
  // Sigue siendo Coordinador: concilia, y no carga el baúl.
  assert.ok(passes(await status("POST", "/v2/routes/conciliacion/preview", "coord-dep")));
  assert.equal(await status("POST", "/v2/baul/drivers/999999999/cash", "coord-dep"), 403);
});

test("quien no administra depósitos queda limitado al suyo; quien sí, elige", async (t) => {
  if (!needsDb(t)) return;
  const other = inactiveWarehouseId;
  // Rol «ver» con depósito asignado: no puede mirar otro.
  const limited = await call("GET", `/v2/warehouse/shelves?warehouse_id=${other}`, "r-ver");
  assert.equal(limited.status, 403);
  const own = await call("GET", "/v2/warehouse/shelves", "r-ver");
  assert.equal(own.status, 200);
  assert.equal(own.body.warehouse_id, warehouseId);
  // Coordinador con db_access (administra depósitos) y uno asignado: elige, y sin elegir ve el suyo.
  const chosen = await call("GET", `/v2/warehouse/shelves?warehouse_id=${other}`, "coord-dep");
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.warehouse_id, other);
  assert.equal((await call("GET", "/v2/warehouse/shelves", "coord-dep")).body.warehouse_id, warehouseId);
});

test("la casilla de depósito de un chofer ya no da nada, y no se puede volver a marcar", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path] of [...ROUTES, ...OPERATE]) {
    assert.equal(await status(method, path, "driver", {}, "DRIVER"), 403, `driver ${method} ${path}`);
  }
  await createAdmin("us", { us: true });
  const r = await call("PUT", "/v2/drivers/1/warehouse-access", "us", { warehouse_access: true });
  assert.equal(r.status, 410);
  assert.equal(await status("PUT", "/v2/drivers/1/warehouse-access", "none", { warehouse_access: true }), 403);
});

test("dar accesos: lo que da el perfil Picker no cuenta como «accesos que no tenés»", async (t) => {
  if (!needsDb(t)) return;
  // «us» da accesos y tiene la casilla de depósito, pero no es Picker ni Coordinador.
  await pool.query(`UPDATE public.admin_data SET warehouse_access = TRUE WHERE user_id = $1`, [users.us]);
  const { rows } = await pool.query(`SELECT id FROM public.admin_data WHERE user_id = $1`, [users["picker-sin-dep"]]);
  const r = await call("PUT", `/v2/admins/${rows[0].id}`, "us", {
    admin: { db_access: false, user_access: false, warehouse_access: true, finance_access: false, profile: "PICKER", warehouse_id: warehouseId },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // Al Coordinador (concilia, cosa que «us» no puede) no lo toca.
  const coord = await pool.query(`SELECT id FROM public.admin_data WHERE user_id = $1`, [users.coord]);
  const denied = await call("PUT", `/v2/admins/${coord.rows[0].id}`, "us", {
    admin: { db_access: true, user_access: false, warehouse_access: false, finance_access: false, profile: "COORDINADOR", warehouse_id: warehouseId },
  });
  assert.equal(denied.status, 403);
});
