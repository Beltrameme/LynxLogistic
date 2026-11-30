// Configuración por permisos: un permiso por pantalla (Tiendas, Listas de
// precios, Zonas, Depósitos, Monitoreo, Asistente) y uno aparte para las
// credenciales de la tienda. A comprobar:
//   1. Por casillas nada cambia: cada ruta deja pasar a los mismos que antes.
//   2. Cada rol abre solo su pantalla (más la lista auxiliar que esa pantalla usa).
//   3. El token de la API externa no se abre con el permiso de Tiendas.
//   4. Lo de otras áreas (vendedores, liquidaciones) sigue con su casilla.
// Solo se mira si el guard deja pasar (403 o no). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit, requireProfile, PROFILES } = require("../auth/roles");

const TAG = `cf${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const roles = {};

const ROLES = {
  ti: ["tiendas.gestionar"],
  cr: ["tiendas.credenciales"],
  pr: ["precios.gestionar"],
  zo: ["zonas.gestionar"],
  de: ["depositos.gestionar"],
  mo: ["sistema.monitoreo"],
  as: ["asistente.gestionar"],
};
const ALL = Object.keys(ROLES);
const N = "999999999";

// [guard de antes, método, ruta, roles que pasan]
const ROUTES = [
  // Tiendas
  ["/ref/db", "GET", "/v2/stores?page=1&pageSize=1", ["ti", "mo"]],
  ["/ref/db", "PUT", `/v2/stores/${N}`, ["ti"]],
  // Ubicación de tiendas: pasaron de la casilla a tiendas.gestionar (tanda 2, 19-nov).
  ["/ref/db", "GET", "/v2/stores/location/proposals", ["ti"]],
  ["/ref/db", "POST", `/v2/stores/${N}/location/review`, ["ti"]],
  ["/ref/db", "DELETE", `/v2/stores/${N}`, ["ti"]],
  ["/ref/db", "PUT", `/v2/stores/${N}/activate`, ["ti"]],
  ["/ref/db", "PUT", `/v2/stores/${N}/turbo-enabled`, ["ti"]],
  ["/ref/db", "DELETE", `/v2/stores/${N}/account`, ["ti"]],
  ["/ref/db", "PUT", `/v2/stores/${N}/tariff`, ["ti"]],
  ["/ref/db", "GET", "/v2/accounts", ["ti"]],
  ["/ref/db", "PUT", `/v2/accounts/${N}`, ["ti"]],
  ["/ref/db", "DELETE", `/v2/accounts/${N}`, ["ti"]],
  ["/ref/db", "PUT", `/v2/accounts/${N}/entry`, ["ti"]],
  ["/ref/db", "DELETE", `/v2/accounts/${N}/store`, ["ti"]],
  ["/ref/db", "GET", "/v2/tokens", ["ti"]],
  ["/ref/db", "GET", `/v2/tokens/${N}`, ["ti"]],
  ["/ref/db", "PUT", `/v2/store-cutoffs/${N}`, ["ti"]],
  // Credenciales
  ["/ref/db", "GET", `/v2/stores/${N}/external-token`, ["cr"]],
  ["/ref/db", "POST", `/v2/stores/${N}/external-token`, ["cr"]],
  ["/ref/db", "DELETE", `/v2/stores/${N}/external-token`, ["cr"]],
  ["/ref/db", "DELETE", `/v2/tokens/${N}`, ["cr"]],
  // Listas de precios
  ["/ref/db", "GET", "/v2/tariffs", ["pr", "ti"]],
  ["/ref/db", "PUT", `/v2/tariffs/${N}`, ["pr"]],
  ["/ref/db", "DELETE", `/v2/tariffs/${N}`, ["pr"]],
  ["/ref/db", "GET", `/v2/tariffs/${N}/zones`, ["pr"]],
  ["/ref/db", "PUT", `/v2/tariffs/${N}/zones`, ["pr"]],
  ["/ref/db", "DELETE", `/v2/tariffs/${N}/postal-codes`, ["pr"]],
  // Zonas
  ["/ref/db", "GET", "/v2/zones", ["zo", "pr"]],
  ["/ref/db", "GET", "/v2/zones/polygons", ["zo"]],
  ["/ref/db", "GET", "/v2/zones/map-points", ["zo"]],
  ["/ref/db", "GET", `/v2/zones/${N}`, ["zo"]],
  ["/ref/db", "PUT", `/v2/zones/${N}`, ["zo"]],
  ["/ref/db", "DELETE", `/v2/zones/${N}`, ["zo"]],
  ["/ref/db", "GET", "/v2/zones/settings", ["zo"]],
  ["/ref/db", "GET", "/v2/routes/drivers", ["zo"]],
  // Depósitos
  ["/ref/db-us", "GET", "/v2/warehouses", ["de"]],
  ["/ref/db", "PUT", `/v2/warehouses/${N}`, ["de"]],
  ["/ref/db", "DELETE", `/v2/warehouses/${N}`, ["de"]],
  ["/ref/db", "GET", `/v2/warehouses/${N}/pickers`, ["de"]],
  // Ya la abría db_access desde Recorridos (recorridos.gestionar se hereda de esa casilla).
  ["/ref/wh-db", "GET", "/v2/deliveries/geo/search?q=x", ["ti", "de"]],
  // Monitoreo
  ["/ref/db", "GET", "/v2/integrations/lightdata/status", ["mo"]],
  ["/ref/db", "GET", "/v2/integrations/lightdata/unmapped-clients", ["mo"]],
  ["/ref/db", "GET", "/v2/integrations/lightdata/reconciliation", ["mo"]],
  ["/ref/db", "GET", "/v2/integrations/lightdata/reconciliation/daily", ["mo"]],
  ["/ref/db", "GET", "/v2/integrations/exceptions?reason=STORE_UNMAPPED&limit=1", ["mo"]],
  ["/ref/db", "PUT", `/v2/integrations/exceptions/${N}`, ["mo"]],
  ["/ref/db", "GET", "/v2/feedback", ["mo"]],
  ["/ref/db", "PATCH", `/v2/feedback/${N}`, ["mo"]],
  // Asistente
  ["/ref/total", "GET", "/v2/assistant/admin/material", ["as"]],
  ["/ref/total", "GET", "/v2/assistant/admin/material/versions", ["as"]],
];
// Lo que ningún rol de Configuración abre: es de otras áreas.
const CLOSED_ROUTES = [
  ["POST", `/v2/stores/${N}/seller`],
  ["GET", "/v2/users"],
  ["GET", "/v2/sellers"],
  ["GET", "/v1/liquidaciones/config/stores"],
  ["PUT", `/v2/tariffs/${N}/premio-elite`],
  ["GET", "/v2/dropoff-tariff/catalog"],
];

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Cfg', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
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
  app.all("/ref/db-us", verifyToken, requireAdminPermit("db_access", "user_access"), ok);
  app.all("/ref/wh-db", verifyToken, requireAdminPermit("warehouse_access", "db_access"), ok);
  app.all("/ref/total", verifyToken, requireProfile(PROFILES.ADMIN_TOTAL), ok);
  // Montadas igual que en index.js.
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
  app.use("/v2/accounts", verifyToken, require("../current/seller/account"));
  app.use("/v2/tokens", verifyToken, require("../current/seller/tokens"));
  app.use("/v2/store-cutoffs", verifyToken, require("../current/routes/cutoffs"));
  app.use("/v2/tariffs", verifyToken, require("../current/tariff").router);
  app.use("/v2/zones", verifyToken, require("../current/zones/zones"));
  app.use("/v2/routes", verifyToken, require("../current/routes/routes"));
  app.use("/v2/warehouses", verifyToken, require("../current/warehouse/warehouses"));
  app.use("/v2/deliveries", verifyToken, require("../current/delivery/delivery"));
  app.use("/v2/integrations", verifyToken, require("../current/integrations/routes"));
  app.use("/v2/integrations/lightdata", verifyToken, require("../integrations/lightdata").router);
  app.use("/v2/feedback", verifyToken, require("../current/feedback/feedback"));
  app.use("/v2/assistant/admin", verifyToken, require("../current/assistant/assistantAdmin"));
  app.use("/v2/users", verifyToken, require("../current/users"));
  app.use("/v2/sellers", verifyToken, require("../current/seller/sellers"));
  app.use("/v2/dropoff-tariff", verifyToken, require("../current/warehouse/dropoffTariff"));
  app.use("/v1/liquidaciones", verifyToken, require("../legacy/liquidaciones/liquidaciones.routes"));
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

test("por casillas nada cambia: cada ruta deja pasar a los mismos que antes", async (t) => {
  if (!needsDb(t)) return;
  for (const user of Object.keys(FLAG_USERS)) {
    const before = {};
    for (const [ref, method, path] of ROUTES) {
      before[ref] ??= passes(await status("GET", ref, user));
      const code = await status(method, path, user);
      assert.equal(passes(code), before[ref], `${user} ${method} ${path}: antes ${before[ref] ? "pasaba" : "403"}, ahora ${code}`);
    }
  }
});

test("cada rol abre solo su pantalla y la lista auxiliar que usa", async (t) => {
  if (!needsDb(t)) return;
  for (const name of ALL) {
    for (const [, method, path, allowed] of ROUTES) {
      const code = await status(method, path, `rol-${name}`);
      assert.equal(passes(code), allowed.includes(name), `rol-${name} ${method} ${path}: ${code}`);
    }
  }
});

test("lo de otras áreas no se abre con un rol de Configuración", async (t) => {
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
