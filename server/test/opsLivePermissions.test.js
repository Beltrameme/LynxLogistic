// Operación en vivo por permisos: Operación del día, Choferes en vivo y la
// Torre de control dejaron de pedir la casilla db_access y piden
// operacion.ver, choferes.ver_mapa o choferes.configurar_gps. A comprobar:
//   1. Nadie pierde ni gana acceso por las casillas: para cada combinación,
//      la respuesta es la misma que daba el guard de antes.
//   2. Un rol abre exactamente lo suyo, y las rutas de otros módulos que
//      estas pantallas necesitan (domicilios, trazado por calles, aviso al
//      chofer, estado de LightData, Turbos del día), sin abrir el resto.
//   3. Ver el mapa no alcanza para cambiar el horario del GPS.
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

const TAG = `op${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const roles = {};

const OPS = "operacion.ver", MAPA = "choferes.ver_mapa", GPS = "choferes.configurar_gps";
// Rutas que antes pedían db_access y el permiso que pide cada una ahora.
const DB_ROUTES = [
  ["GET", "/v2/ops/day", [OPS]],
  ["GET", "/v2/ops/map-layers", [MAPA]],
  ["GET", "/v1/control-tower/drivers", [OPS]],
  ["GET", "/v1/lightdata/status", [OPS]],
  ["GET", "/v2/driver-locations/last", [MAPA]],
  ["GET", "/v2/driver-locations/999999999/last", [MAPA]],
  ["GET", "/v2/driver-locations/999999999/history", [MAPA]],
  ["GET", "/v2/driver-locations/config", [MAPA, GPS]],
  ["PUT", "/v2/driver-locations/config", [GPS]],
  ["POST", "/v2/routes/street/matrix", [MAPA]],
  ["POST", "/v2/routes/street/shape", [MAPA]],
  ["POST", "/v2/drivers/999999999/ping", [MAPA]],
  ["GET", "/v2/turbo/today", [MAPA]],
  ["GET", "/v2/turbo/dispatches", [OPS]],
];
// Domicilios de los choferes: antes user_access o db_access.
const HOME_ROUTES = [
  ["GET", "/v2/driver-home", [MAPA]],
  ["GET", "/v2/driver-home/999999999", [MAPA]],
];
// Rutas vecinas que NO se abren con un rol de Operación en vivo.
const CLOSED_ROUTES = [
  ["PUT", "/v2/driver-home/999999999"],
  ["GET", "/v2/ops/deliveries/999999999/history"],
  ["GET", "/v2/routes"],
  ["GET", "/v2/routes/drivers"],
  ["GET", "/v2/turbo/live"],
  ["GET", "/v2/turbo/config"],
];

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Ops', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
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
  await createRole("ops", [OPS]);
  await createRole("mapa", [MAPA]);
  await createRole("gps", [GPS]);
  for (const r of ["ops", "mapa", "gps"]) { await createAdmin(`rol-${r}`); await assign(`rol-${r}`, r); }
  await createAdmin("rol-off", { active: false });
  await assign("rol-off", "ops");
  await assign("rol-off", "mapa");
  await assign("rol-off", "gps");
  const seller = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Seller', $2, 'x', 'SELLER', TRUE) RETURNING id`,
    [`${TAG}-seller`, `${TAG}-seller@example.invalid`]
  );
  users.seller = Number(seller.rows[0].id);

  const app = express();
  app.use(express.json());
  // Guards de referencia: lo que pedía cada ruta antes del cambio.
  app.all("/ref/db", verifyToken, requireAdminPermit("db_access"), (_req, res) => res.json({ ok: true }));
  app.all("/ref/home", verifyToken, requireAdminPermit("user_access", "db_access"), (_req, res) => res.json({ ok: true }));
  // Montadas igual que en index.js.
  app.use("/v1/lightdata", require("../legacy/lightdata/lightdata.routes"));
  app.use("/v1/control-tower", verifyToken, require("../legacy/controlTower/controlTower.routes"));
  app.use("/v2/ops", verifyToken, require("../current/ops/day"));
  app.use("/v2/driver-locations", verifyToken, require("../current/driver/locations"));
  app.use("/v2/driver-home", verifyToken, require("../current/driver/home"));
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
  app.use("/v2/routes", verifyToken, require("../current/routes/routes"));
  app.use("/v2/turbo", verifyToken, require("../current/turbo/turbo"));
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
const FLAG_USERS = ["db", "us", "wh", "fi", "all", "none", "off", "noficha"];

test("por casillas nada cambia: cada ruta deja pasar a los mismos que antes", async (t) => {
  if (!needsDb(t)) return;
  for (const [ref, list] of [["/ref/db", DB_ROUTES], ["/ref/home", HOME_ROUTES]]) {
    for (const user of FLAG_USERS) {
      const before = passes(await status("GET", ref, user));
      for (const [method, path] of list) {
        const code = await status(method, path, user);
        assert.equal(passes(code), before, `${user} ${method} ${path}: antes ${before ? "pasaba" : "403"}, ahora ${code}`);
      }
    }
  }
});

test("un rol abre exactamente las rutas de su permiso", async (t) => {
  if (!needsDb(t)) return;
  for (const [user, key] of [["rol-ops", OPS], ["rol-mapa", MAPA], ["rol-gps", GPS]]) {
    for (const [method, path, keys] of [...DB_ROUTES, ...HOME_ROUTES]) {
      const code = await status(method, path, user);
      assert.equal(passes(code), keys.includes(key), `${user} ${method} ${path}: ${code}`);
    }
  }
});

test("ver el mapa no alcanza para cambiar el horario del GPS", async (t) => {
  if (!needsDb(t)) return;
  assert.equal(await status("PUT", "/v2/driver-locations/config", "rol-mapa"), 403);
  assert.equal(await status("PUT", "/v2/driver-locations/config", "rol-ops"), 403);
  // Con el permiso, el cuerpo vacío llega a la validación (400), no al guard.
  assert.equal(await status("PUT", "/v2/driver-locations/config", "rol-gps"), 400);
});

test("un rol de Operación en vivo no abre las rutas vecinas", async (t) => {
  if (!needsDb(t)) return;
  for (const user of ["rol-ops", "rol-mapa", "rol-gps"]) {
    for (const [method, path] of CLOSED_ROUTES) {
      assert.equal(await status(method, path, user), 403, `${user} ${method} ${path}`);
    }
  }
});

test("con la ficha desactivada el rol no vale; un vendedor no entra", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path] of [...DB_ROUTES, ...HOME_ROUTES]) {
    assert.equal(await status(method, path, "rol-off"), 403, `rol-off ${method} ${path}`);
    assert.equal(await status(method, path, "seller", "SELLER"), 403, `seller ${method} ${path}`);
  }
});

test("las pantallas responden bien a quien entra por rol", async (t) => {
  if (!needsDb(t)) return;
  assert.equal(await status("GET", "/v2/ops/day", "rol-ops"), 200);
  assert.equal(await status("GET", "/v1/control-tower/drivers", "rol-ops"), 200);
  assert.equal(await status("GET", "/v2/driver-locations/last", "rol-mapa"), 200);
  assert.equal(await status("GET", "/v2/ops/map-layers", "rol-mapa"), 200);
  assert.equal(await status("GET", "/v2/driver-home", "rol-mapa"), 200);
  assert.equal(await status("GET", "/v2/driver-locations/config", "rol-gps"), 200);
});
