// Rutas que habían quedado abiertas a cualquier ADMIN o por casilla:
//   - GET /v2/admins/:id      la ficha de otro pide permiso de usuarios
//   - GET /v2/routes/:id      el detalle pide el permiso de ese tipo (o Depósito)
//   - /v2/providers           usuarios.administradores en vez de la casilla
// Solo se mira si el guard deja pasar (403 o no). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { legacyPermissions } = require("../auth/permissions");

const TAG = `cs${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const fichas = {};
const routes = {};

const ROLES = {
  rec: ["recorridos.ver"],
  col: ["colectas.ver"],
  tur: ["turbo.ver"],
  dep: ["deposito.ver"],
  adm: ["usuarios.administradores"],
  acc: ["usuarios.accesos"],
  cho: ["usuarios.choferes"],
  lyn: ["envios.lynxpack"],
};
const FLAGS = { db: { db: true }, us: { us: true }, wh: { wh: true }, none: {} };

async function createAdmin(name, flags = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Cabos', $2, 'x', 'ADMIN', TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]
  );
  const id = Number(rows[0].id);
  const ficha = await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
     VALUES ($1, $2, $3, $4, false, true) RETURNING id`,
    [id, flags.db === true, flags.us === true, flags.wh === true]
  );
  users[name] = id;
  fichas[name] = Number(ficha.rows[0].id);
}

async function status(method, path, user) {
  const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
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
  for (const [name, flags] of Object.entries(FLAGS)) await createAdmin(name, flags);
  for (const [name, permissions] of Object.entries(ROLES)) {
    const role = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
    await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [role.rows[0].id, permissions]);
    await createAdmin(`rol-${name}`);
    await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[`rol-${name}`], role.rows[0].id]);
  }
  for (const type of ["DELIVERY", "PICKUP", "TURBO"]) {
    const { rows } = await pool.query(`SELECT id::int AS id FROM public.routes WHERE type = $1 ORDER BY id DESC LIMIT 1`, [type]);
    if (rows[0]) routes[type] = rows[0].id;
  }

  const app = express();
  app.use(express.json());
  app.use("/v2/admins", verifyToken, require("../current/admin"));
  app.use("/v2/providers", verifyToken, require("../current/provider"));
  app.use("/v2/routes", verifyToken, require("../current/routes/routes"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG}%`]);
    await pool.query(`DELETE FROM public.admin_data WHERE user_id IN (SELECT id FROM public.users WHERE username LIKE $1)`, [`${TAG}-%`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const needsDb = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return false; } return true; };
const passes = (code) => code !== 401 && code !== 403;

test("Carga, Etiquetas y LynxPack salen de db_access", () => {
  const con = (admin) => legacyPermissions({ rol: "ADMIN", admin: { active: true, ...admin } });
  assert.ok(con({ db_access: true }).includes("envios.cargar"));
  assert.ok(!con({}).includes("envios.cargar"));
  assert.ok(!con({ user_access: true, warehouse_access: true, finance_access: true }).includes("envios.cargar"));
  // LynxPack: todo el módulo pedía db_access; el permiso ahora lo refleja.
  assert.ok(con({ db_access: true }).includes("envios.lynxpack"));
  assert.ok(!con({}).includes("envios.lynxpack"));
});

test("la ficha propia la lee cualquiera; la de otro, quien administra usuarios internos o da accesos", async (t) => {
  if (!needsDb(t)) return;
  for (const user of Object.keys(users)) {
    assert.equal(passes(await status("GET", `/v2/admins/${fichas[user]}`, user)), true, `${user} lee la suya`);
  }
  const puede = ["us", "rol-adm", "rol-acc"];
  for (const user of Object.keys(users)) {
    if (user === "db") continue; // la ficha ajena que se pide es la de `db`
    const code = await status("GET", `/v2/admins/${fichas.db}`, user);
    assert.equal(passes(code), puede.includes(user), `${user} lee la ficha de otro: ${code}`);
  }
});

test("el detalle de un recorrido pide el permiso de su tipo, o uno de Depósito", async (t) => {
  if (!needsDb(t)) return;
  const porTipo = { DELIVERY: "rol-rec", PICKUP: "rol-col", TURBO: "rol-tur" };
  if (!Object.keys(routes).length) return t.skip("la base no tiene recorridos");
  for (const [type, routeId] of Object.entries(routes)) {
    for (const user of Object.keys(users)) {
      const esperado = ["db", "wh", "rol-dep", porTipo[type]].includes(user);
      const code = await status("GET", `/v2/routes/${routeId}`, user);
      assert.equal(passes(code), esperado, `${user} ve un ${type}: ${code}`);
    }
  }
});

test("proveedores: lo administra quien administra usuarios internos", async (t) => {
  if (!needsDb(t)) return;
  const puede = ["us", "rol-adm"];
  for (const user of Object.keys(users)) {
    for (const [method, path] of [["GET", "/v2/providers"], ["PUT", "/v2/providers/999999999/activate"], ["DELETE", "/v2/providers/999999999"]]) {
      const code = await status(method, path, user);
      assert.equal(passes(code), puede.includes(user), `${user} ${method} ${path}: ${code}`);
    }
  }
});
