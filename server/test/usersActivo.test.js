// Desactivar y reactivar usuarios (auditoría de permisos 19-nov-2026,
// PAN-02): dejan el estado que dicen, repetidos también, con los mismos
// controles de siempre. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `ua${Date.now().toString(36)}`;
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
async function put(who, path) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v2/users${path}`, { method: "PUT", headers: { authorization: `Bearer ${token}` } });
  return res.status;
}
const activo = async (name) => (await pool.query(`SELECT active FROM public.users WHERE id = $1`, [users[name]])).rows[0].active;

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await role("choferes", ["usuarios.choferes"]);
  await role("internos", ["usuarios.administradores"]);
  await role("plata", ["liquidaciones.ajustar"]);
  await createUser("editor"); await ficha("editor"); await assign("editor", "choferes"); await assign("editor", "internos");
  await createUser("jefe"); await ficha("jefe"); await assign("jefe", "plata");
  await createUser("chofer", "DRIVER");
  await createUser("vendedor", "SELLER");
  const app = express();
  app.use(express.json());
  app.use("/v2/users", verifyToken, require("../current/users"));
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

test("desactivar y reactivar dejan el estado que dicen, aunque se repitan", async (t) => {
  if (skip(t)) return;
  for (let i = 0; i < 2; i++) {
    assert.equal(await put("editor", `/${users.chofer}/deactivate`), 200);
    assert.equal(await activo("chofer"), false);
  }
  for (let i = 0; i < 2; i++) {
    assert.equal(await put("editor", `/${users.chofer}/reactivate`), 200);
    assert.equal(await activo("chofer"), true);
  }
});

test("mismos controles: tipo, quien puede más, uno mismo, inexistente", async (t) => {
  if (skip(t)) return;
  assert.equal(await put("editor", `/${users.vendedor}/deactivate`), 403, "vendedor sin permiso de vendedores");
  assert.equal(await put("editor", `/${users.jefe}/deactivate`), 403, "alguien con más accesos");
  assert.equal(await put("editor", `/${users.editor}/deactivate`), 403, "uno mismo");
  assert.equal(await put("editor", `/999999999/deactivate`), 404);
  assert.equal(await activo("vendedor"), true);
  assert.equal(await activo("jefe"), true);
  assert.equal(await activo("editor"), true);
});
