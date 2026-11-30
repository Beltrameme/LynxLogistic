// Roles dormidos (auditoría de permisos 19-nov-2026, NUC-04 y NUC-06): un
// interno sin ficha conserva sus roles y el control de «quién puede más» los
// cuenta igual; y nadie pasa de interno a chofer o vendedor, ni al revés.
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { potentialPermissions } = require("../auth/permissions");

const TAG = `rd${Date.now().toString(36)}`;
const users = {};
const roles = {};
let server, base, dbOk = true;

async function createUser(name, rol = "ADMIN") {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  users[name] = Number(rows[0].id);
}
const ficha = (user) => pool.query(
  `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
   VALUES ($1, FALSE, FALSE, FALSE, FALSE, TRUE, NULL)`, [users[user]]);
async function role(name, permissions) {
  const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
  roles[name] = rows[0].id;
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [rows[0].id, permissions]);
}
const assign = (user, name) => pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[user], roles[name]]);
async function call(who, method, path, body) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const datos = (name, rol) => ({ user: { username: `${TAG}-${name}`, first_name: "A", last_name: "B", email: `${TAG}-${name}@example.invalid`, phone: "1", rol } });

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await role("usuarios", ["usuarios.administradores", "usuarios.choferes", "usuarios.vendedores"]);
  await role("plata", ["liquidaciones.ajustar"]);
  // Edita internos, choferes y vendedores; nada más.
  await createUser("editor"); await ficha("editor"); await assign("editor", "usuarios");
  // Interno sin ficha con un rol que el editor no tiene.
  await createUser("dormido"); await assign("dormido", "plata");
  await createUser("interno"); await ficha("interno");
  await createUser("chofer", "DRIVER");
  await createUser("vendedor", "SELLER");
  const app = express();
  app.use(express.json());
  app.use("/v2/users", verifyToken, require("../current/users"));
  app.use("/v2/admins", verifyToken, require("../current/admin"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("los roles de un interno sin ficha cuentan, con lo que incluyen", async (t) => {
  if (skip(t)) return;
  const p = await potentialPermissions({ id: users.dormido, rol: "ADMIN" });
  assert.ok(p.includes("liquidaciones.ajustar"));
  assert.ok(p.includes("liquidaciones.ver"));
});

test("no se toca a un interno sin ficha que tiene roles que uno no tiene", async (t) => {
  if (skip(t)) return;
  assert.equal((await call("editor", "PUT", `/v2/users/${users.dormido}/reset-password`, {})).status, 403);
  assert.equal((await call("editor", "PUT", `/v2/users/${users.dormido}`, datos("dormido", "ADMIN"))).status, 403);
  const r = await call("editor", "POST", "/v2/admins", { userID: users.dormido, profile: null });
  assert.equal(r.status, 403);
  const n = await pool.query(`SELECT count(*) FROM public.admin_data WHERE user_id = $1`, [users.dormido]);
  assert.equal(Number(n.rows[0].count), 0);
});

test("un interno no pasa a chofer ni a vendedor, ni al revés", async (t) => {
  if (skip(t)) return;
  for (const rol of ["DRIVER", "SELLER"]) {
    assert.equal((await call("editor", "PUT", `/v2/users/${users.interno}`, datos("interno", rol))).status, 409, rol);
  }
  assert.equal((await call("editor", "PUT", `/v2/users/${users.interno}`, datos("interno", undefined))).status, 409, "sin tipo");
  assert.equal((await call("editor", "PUT", `/v2/users/${users.chofer}`, datos("chofer", "ADMIN"))).status, 409);
  assert.equal((await call("editor", "PUT", `/v2/users/${users.vendedor}`, datos("vendedor", "ADMIN"))).status, 409);
  const tipos = await pool.query(`SELECT username, rol FROM public.users WHERE id = ANY($1::int[]) ORDER BY id`, [[users.interno, users.chofer, users.vendedor]]);
  assert.deepEqual(tipos.rows.map((u) => u.rol), ["ADMIN", "DRIVER", "SELLER"]);
});

test("chofer y vendedor se siguen cambiando entre sí, y un interno se edita igual", async (t) => {
  if (skip(t)) return;
  assert.equal((await call("editor", "PUT", `/v2/users/${users.chofer}`, datos("chofer", "SELLER"))).status, 200);
  assert.equal((await call("editor", "PUT", `/v2/users/${users.chofer}`, datos("chofer", "DRIVER"))).status, 200);
  assert.equal((await call("editor", "PUT", `/v2/users/${users.interno}`, datos("interno", "ADMIN"))).status, 200);
});
