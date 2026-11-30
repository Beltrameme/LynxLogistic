// Ids que no son enteros (auditoría de permisos 19-nov-2026, NUC-10): se
// rechazan en el control, antes de llegar al SQL. Con PG16 «1_0» es 10.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `id${Date.now().toString(36)}`;
let server, base, dbOk = true, editor;

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  const { rows } = await pool.query(`INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'ADMIN', TRUE) RETURNING id`, [`${TAG}-editor`, `${TAG}-editor@example.invalid`]);
  editor = Number(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, active) VALUES ($1, TRUE)`, [editor]);
  const r = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} rol`]);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [r.rows[0].id, ["usuarios.choferes", "usuarios.administradores"]]);
  await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [editor, r.rows[0].id]);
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

test("ids de usuario y de ficha que no son enteros: 400", async (t) => {
  if (!dbOk) return t.skip("sin base de datos disponible");
  const token = jwt.sign({ id: editor, username: `${TAG}-editor`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const put = (path) => fetch(`${base}${path}`, { method: "PUT", headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
  for (const id of ["1_0", "1e1", "0x0A", "abc"]) {
    assert.equal(await put(`/v2/users/${id}/reset-password`), 400, id);
    assert.equal(await put(`/v2/admins/${id}/activate`), 400, id);
  }
});
