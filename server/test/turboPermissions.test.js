// Turbo por permisos: las rutas de administración de /v2/turbo dejaron de
// pedir la casilla db_access y piden turbo.ver / turbo.despachar /
// turbo.configurar. Dos cosas a comprobar:
//   1. Nadie pierde ni gana acceso por las casillas: para cada combinación,
//      la respuesta es la misma que daba requireAdminPermit("db_access").
//   2. Un rol abre exactamente lo suyo, y las rutas de otros módulos que las
//      pantallas de Turbo necesitan (aviso al chofer, lista de choferes,
//      prender/apagar el Turbo de una tienda), sin abrir el resto.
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
const Turbo = require("../current/turbo/turbo");

const TAG = `tp${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const roles = {};

// Rutas de administración de Turbo y el permiso que pide cada una.
const VER = ["turbo.ver"], DESP = ["turbo.despachar"], CONF = ["turbo.configurar"];
const TURBO_ROUTES = [
  ["GET", "/v2/turbo/config", [...VER, ...DESP, ...CONF]],
  ["PUT", "/v2/turbo/config", CONF],
  ["GET", "/v2/turbo/windows", CONF],
  ["PUT", "/v2/turbo/windows", CONF],
  ["GET", "/v2/turbo/windows/suggest", CONF],
  ["GET", "/v2/turbo/stores", CONF],
  ["GET", "/v2/turbo/store-drivers", CONF],
  ["GET", "/v2/turbo/store-drivers/1", CONF],
  ["PUT", "/v2/turbo/store-drivers/1", CONF],
  ["GET", "/v2/turbo/dispatches", [...DESP, "operacion.ver"]],
  ["GET", "/v2/turbo/today", [...VER, "choferes.ver_mapa"]],
  ["GET", "/v2/turbo/live", VER],
  ["GET", "/v2/turbo/live/driver/999999999", VER],
  ["GET", "/v2/turbo/dispatches/999999999/offers", DESP],
  ["POST", "/v2/turbo/dispatches/999999999/reoffer", DESP],
  ["POST", "/v2/turbo/dispatches/manual", DESP],
  ["POST", "/v2/turbo/dispatches/offer", DESP],
  ["POST", "/v2/turbo/dispatches", DESP],
];
// Rutas de otros módulos que las pantallas de Turbo usan.
const EXTERNAL_ROUTES = [
  ["POST", "/v2/drivers/999999999/ping", [...VER, ...DESP]],
  ["GET", "/v2/routes/drivers", [...DESP, ...CONF]],
  ["PUT", "/v2/stores/999999999/turbo-enabled", DESP],
];
// Rutas vecinas que NO se abren con un rol de Turbo.
const CLOSED_ROUTES = [
  ["GET", "/v2/stores"],
  ["GET", "/v2/routes?type=DELIVERY"],
  ["GET", "/v2/routes?type=PICKUP"],
];

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Turbo', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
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
  // Una por cada casilla, todas juntas, ninguna, ficha desactivada y sin ficha.
  await createAdmin("db", { db: true });
  await createAdmin("us", { us: true });
  await createAdmin("wh", { wh: true });
  await createAdmin("fi", { fi: true });
  await createAdmin("all", { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" });
  await createAdmin("none");
  await createAdmin("off", { db: true, active: false });
  await createAdmin("noficha", { noFicha: true });
  // Sin casillas, con un rol cada uno.
  await createRole("ver", VER);
  await createRole("despachar", DESP);
  await createRole("configurar", CONF);
  for (const r of ["ver", "despachar", "configurar"]) { await createAdmin(`rol-${r}`); await assign(`rol-${r}`, r); }
  // Ficha desactivada con rol: el rol no vale.
  await createAdmin("rol-off", { active: false });
  await assign("rol-off", "ver");
  // Un vendedor: no entra a nada de administración.
  const seller = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Seller', $2, 'x', 'SELLER', TRUE) RETURNING id`,
    [`${TAG}-seller`, `${TAG}-seller@example.invalid`]
  );
  users.seller = Number(seller.rows[0].id);

  const app = express();
  app.use(express.json());
  // Guard de referencia: lo que pedía cada ruta de Turbo antes del cambio.
  app.all("/ref/db", verifyToken, requireAdminPermit("db_access"), (_req, res) => res.json({ ok: true }));
  app.use("/v2/turbo", verifyToken, Turbo.createRouter({ pool }));
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
  app.use("/v2/routes", verifyToken, require("../current/routes/routes"));
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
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

test("por casillas nada cambia: cada ruta de Turbo deja pasar a los mismos que db_access", async (t) => {
  if (!needsDb(t)) return;
  for (const user of ["db", "us", "wh", "fi", "all", "none", "off", "noficha"]) {
    const before = passes(await status("GET", "/ref/db", user));
    for (const [method, path] of [...TURBO_ROUTES, ...EXTERNAL_ROUTES]) {
      const code = await status(method, path, user);
      assert.equal(passes(code), before, `${user} ${method} ${path}: antes ${before ? "pasaba" : "403"}, ahora ${code}`);
      assert.notEqual(code, 500, `${user} ${method} ${path} devolvió 500`);
    }
  }
});

test("un rol abre exactamente las rutas de su permiso", async (t) => {
  if (!needsDb(t)) return;
  for (const [user, key] of [["rol-ver", "turbo.ver"], ["rol-despachar", "turbo.despachar"], ["rol-configurar", "turbo.configurar"]]) {
    for (const [method, path, keys] of [...TURBO_ROUTES, ...EXTERNAL_ROUTES]) {
      const code = await status(method, path, user);
      assert.equal(passes(code), keys.includes(key), `${user} ${method} ${path}: ${code}`);
    }
  }
});

test("un rol de Turbo no abre las rutas vecinas; la vista la cambia quien configura Turbo", async (t) => {
  if (!needsDb(t)) return;
  for (const user of ["rol-ver", "rol-despachar", "rol-configurar"]) {
    for (const [method, path] of CLOSED_ROUTES) {
      assert.equal(await status(method, path, user), 403, `${user} ${method} ${path}`);
    }
  }
  assert.equal(await status("PUT", "/v2/turbo/config/vista", "rol-ver"), 403, "ver no alcanza");
  assert.equal(await status("PUT", "/v2/turbo/config/vista", "rol-despachar"), 403, "despachar no alcanza");
  assert.ok(passes(await status("PUT", "/v2/turbo/config/vista", "rol-configurar")), "configurar sí");
  assert.ok(passes(await status("PUT", "/v2/turbo/config/vista", "db")), "la casilla de datos trae turbo.configurar");
  assert.ok(passes(await status("PUT", "/v2/turbo/config/vista", "all")));
});

test("con la ficha desactivada el rol no vale; un vendedor no entra", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path] of TURBO_ROUTES) {
    assert.equal(await status(method, path, "rol-off"), 403, `rol-off ${method} ${path}`);
    assert.equal(await status(method, path, "seller", "SELLER"), 403, `seller ${method} ${path}`);
  }
});

test("la lista de tiendas de Turbo trae solo id, nombre y activa", async (t) => {
  if (!needsDb(t)) return;
  const token = jwt.sign({ id: users["rol-configurar"], username: "x", rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v2/turbo/stores`, { headers: { authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(res.status, 200);
  if (body.stores.length) assert.deepEqual(Object.keys(body.stores[0]).sort(), ["active", "id", "nombre_fantasia"]);
});

test("detalle de un despacho: el admin entra con permiso de Turbo y no sin él", async (t) => {
  if (!needsDb(t)) return;
  const { rows } = await pool.query(`SELECT id FROM public.routes WHERE type = 'TURBO' ORDER BY id DESC LIMIT 1`).catch(() => ({ rows: [] }));
  if (!rows[0]) return t.skip("no hay despachos Turbo en esta base");
  const path = `/v2/turbo/dispatches/${rows[0].id}`;
  const expected = { db: true, "rol-ver": true, "rol-despachar": true, "rol-configurar": false, none: false };
  for (const [user, ok] of Object.entries(expected)) {
    const code = await status("GET", path, user);
    if (code === 404) return t.skip("ese recorrido no es un despacho Turbo");
    assert.equal(code === 200, ok, `${user}: ${code}`);
  }
});
