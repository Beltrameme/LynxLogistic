// GET /v2/tariffs/driver (auditoría de permisos 19-nov-2026, PAN-13): las
// tarifas de chofer las lee quien cambia los datos de cobro. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `tc${Date.now().toString(36)}`;
const ids = {};
let server, base, dbOk = true;

async function persona(name, permisos) {
  const { rows } = await pool.query(`INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'ADMIN', TRUE) RETURNING id`, [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]);
  ids[name] = Number(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, active) VALUES ($1, TRUE)`, [ids[name]]);
  const r = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [r.rows[0].id, permisos]);
  await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [ids[name], r.rows[0].id]);
}
const get = (who) => fetch(`${base}/v2/tariffs/driver`, { headers: { authorization: `Bearer ${jwt.sign({ id: ids[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" })}` } });

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await persona("cobro", ["usuarios.choferes", "usuarios.choferes_cobro"]);
  await persona("altas", ["usuarios.choferes"]);
  const app = express();
  app.use(express.json());
  app.use("/v2/tariffs", verifyToken, require("../current/tariff").router);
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

test("con datos de cobro se leen solo las de chofer; con solo altas, no", async (t) => {
  if (!dbOk) return t.skip("sin base de datos disponible");
  const ok = await get("cobro");
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.ok(body.tariffs.every((x) => x.type === "DRIVER"));
  assert.equal((await get("altas")).status, 403);
});
