// Rutas compartidas entre administrador y chofer o vendedor (tanda 4, 19-nov-2026).
// Antes a un ADMIN no se le pedía nada: un picker, o un admin sin casillas, veía
// datos de choferes, tiendas, cuentas, tarifas y envíos (auditoría SEC-03, SEC-04,
// SEC-06). Ahora al ADMIN se le pide un permiso; chofer y vendedor siguen con su
// control de lo propio. A comprobar:
//   1. Quien tiene la casilla de datos (o la de usuarios donde corresponde) sigue pasando.
//   2. El picker y el admin sin casillas ya no pasan.
//   3. Cada ruta se abre con el rol de su permiso.
//   4. Chofer y vendedor solo ven sus tarifas.
// Solo se mira si el guard deja pasar (403 o no). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `sr${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const roles = {};
const N = "999999999";

// [método, ruta, permisos que la abren para un ADMIN]
const ROUTES = [
  ["GET", `/v2/tariffs/${N}`, ["precios.gestionar", "envios.cargar", "liquidaciones.ver"]],
  ["GET", "/v2/tariffs/lookup/1406", ["envios.cargar", "precios.gestionar", "liquidaciones.ver", "liquidaciones.ajustar"]],
  ["GET", `/v2/drivers/${N}`, ["usuarios.choferes"]],
  ["GET", `/v2/drivers/${N}/extra`, ["usuarios.choferes"]],
  ["GET", `/v2/drivers/${N}/deliveries`, ["usuarios.choferes", "envios.ver"]],
  ["GET", `/v2/sellers/${N}`, ["usuarios.vendedores", "tiendas.gestionar"]],
  ["GET", `/v2/stores/${N}`, ["tiendas.gestionar"]],
  ["GET", `/v2/stores/${N}/account`, ["tiendas.gestionar", "envios.cargar"]],
  ["GET", `/v2/stores/${N}/deliveries`, ["envios.ver"]],
  ["GET", `/v2/accounts/${N}`, ["tiendas.gestionar"]],
  ["GET", `/v2/accounts/${N}/deliveries`, ["envios.ver"]],
  ["GET", `/v2/store-cutoffs/${N}`, ["tiendas.gestionar", "colectas.ver"]],
  ["GET", `/v2/deliveries/${N}`, ["envios.ver", "deposito.ver"]],
  ["POST", "/v2/deliveries", ["envios.cargar"]],
];
const ROLES = {
  precios: ["precios.gestionar"], cargar: ["envios.cargar"], liqver: ["liquidaciones.ver"],
  choferes: ["usuarios.choferes"], envver: ["envios.ver"], vendedores: ["usuarios.vendedores"],
  tiendas: ["tiendas.gestionar"], colver: ["colectas.ver"], depver: ["deposito.ver"],
};
const ROLE_OF = Object.fromEntries(Object.entries(ROLES).map(([name, keys]) => [keys[0], name]));

async function createUser(name, rol = "ADMIN", flags = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Shr', $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  const id = Number(rows[0].id);
  if (rol === "ADMIN" && flags) {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
       VALUES ($1, $2, $3, $4, $5, TRUE, $6)`,
      [id, flags.db === true, flags.us === true, flags.wh === true, flags.fi === true, flags.profile ?? null]
    );
  }
  users[name] = id;
  return id;
}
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
  // Las combinaciones que hay en prod (19-nov): sin perfil con datos, usuarios y depósito; picker solo depósito.
  await createUser("sinperfil", "ADMIN", { db: true, us: true, wh: true });
  await createUser("picker", "ADMIN", { wh: true, profile: "PICKER" });
  await createUser("nada", "ADMIN", {});
  for (const [name, keys] of Object.entries(ROLES)) {
    const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
    roles[name] = Number(rows[0].id);
    await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [roles[name], keys]);
    await createUser(`rol-${name}`, "ADMIN", {});
    await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[`rol-${name}`], roles[name]]);
  }
  await createUser("chofer", "DRIVER");
  await createUser("vendedor", "SELLER");

  const app = express();
  app.use(express.json());
  app.use("/v2/tariffs", verifyToken, require("../current/tariff").router);
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
  app.use("/v2/sellers", verifyToken, require("../current/seller/sellers"));
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
  app.use("/v2/accounts", verifyToken, require("../current/seller/account"));
  app.use("/v2/store-cutoffs", verifyToken, require("../current/routes/cutoffs"));
  app.use("/v2/deliveries", verifyToken, require("../current/delivery/delivery"));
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

test("quien tiene las casillas de datos, usuarios y depósito sigue pasando", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path] of ROUTES) {
    const code = await status(method, path, "sinperfil");
    assert.ok(passes(code), `sinperfil ${method} ${path}: ${code}`);
    assert.notEqual(code, 500, `sinperfil ${method} ${path} devolvió 500`);
  }
});

test("el picker y el admin sin casillas ya no pasan, salvo el detalle de un envío para el picker", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path, keys] of ROUTES) {
    assert.equal(await status(method, path, "nada"), 403, `nada ${method} ${path}`);
    const picker = await status(method, path, "picker");
    assert.equal(passes(picker), keys.includes("deposito.ver"), `picker ${method} ${path}: ${picker}`);
  }
});

test("cada ruta se abre con el rol de alguno de sus permisos, y no con los demás", async (t) => {
  if (!needsDb(t)) return;
  for (const [method, path, keys] of ROUTES) {
    for (const [name, roleKeys] of Object.entries(ROLES)) {
      const code = await status(method, path, `rol-${name}`);
      assert.equal(passes(code), keys.includes(roleKeys[0]), `rol-${name} ${method} ${path}: ${code}`);
    }
  }
  assert.ok(ROLE_OF["usuarios.choferes"]);
});

test("chofer y vendedor: una tarifa ajena da 404 y el lookup no trae tarifas ajenas", async (t) => {
  if (!needsDb(t)) return;
  const { rows } = await pool.query(`SELECT id FROM public.tariffs ORDER BY id LIMIT 1`);
  if (!rows.length) return t.skip("la base no tiene tarifas");
  for (const [user, rol] of [["chofer", "DRIVER"], ["vendedor", "SELLER"]]) {
    assert.equal(await status("GET", `/v2/tariffs/${rows[0].id}`, user, rol), 404, `${user} tarifa ajena`);
    const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol }, process.env.JWT_SECRET, { expiresIn: "5m" });
    const res = await fetch(`${base}/v2/tariffs/lookup/1406`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).results, [], `${user} no ve tarifas de otros`);
  }
});
