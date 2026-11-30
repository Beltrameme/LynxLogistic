// Cambio de clave (auditoría de permisos 19-nov-2026, NUC-07): solo la propia,
// pidiendo la actual salvo en el cambio obligado (temporal o clave vieja que
// no cumple la política); a otro, ni con todos los permisos. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `cl${Date.now().toString(36)}`;
let server, base, dbOk = true;
const ids = {};

async function crear(name, password, rol = "SELLER") {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, $3, $4, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, await bcrypt.hash(password, 10), rol]
  );
  ids[name] = Number(rows[0].id);
}
async function call(method, path, token, body) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const login = async (name, password) => (await call("POST", "/v2/auth/login", null, { username: `${TAG}-${name}`, password })).json;

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await crear("comun", "Propia12345");
  await crear("vieja", "0000");
  await crear("total", "Total12345", "ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile) VALUES ($1, TRUE, TRUE, TRUE, TRUE, TRUE, 'ADMIN_TOTAL')`, [ids.total]);
  const app = express();
  app.use(express.json());
  app.use("/v2/auth", require("../auth/auth"));
  app.use("/v2/users", verifyToken, require("../current/users"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("la propia pide la actual", async (t) => {
  if (skip(t)) return;
  const { token, user } = await login("comun", "Propia12345");
  assert.equal(user.must_change_password, false);
  const path = `/v2/users/${ids.comun}/change-password`;
  assert.equal((await call("PUT", path, token, { password: "Nueva12345" })).status, 400);
  assert.equal((await call("PUT", path, token, { password: "Nueva12345", current_password: "otra" })).status, 400);
  assert.equal((await call("PUT", path, token, { password: "Nueva12345", current_password: "Propia12345" })).status, 200);
  assert.ok((await login("comun", "Nueva12345")).token);
});

test("cambio obligado: clave vieja que no cumple la política, sin pedir la actual", async (t) => {
  if (skip(t)) return;
  const { token, user } = await login("vieja", "0000");
  assert.equal(user.must_change_password, true);
  assert.equal((await call("PUT", `/v2/users/${ids.vieja}/change-password`, token, { password: "Segura12345" })).status, 200);
});

test("cambio obligado: clave temporal, sin pedir la actual; a otro, nunca", async (t) => {
  if (skip(t)) return;
  const total = (await login("total", "Total12345")).token;
  assert.equal((await call("PUT", `/v2/users/${ids.comun}/change-password`, total, { password: "Definida123" })).status, 403);
  const reset = await call("PUT", `/v2/users/${ids.comun}/reset-password`, total);
  assert.equal(reset.status, 200);
  const temp = await login("comun", reset.json.temp_password);
  assert.equal(temp.user.must_change_password, true);
  assert.equal((await call("PUT", `/v2/users/${ids.comun}/change-password`, temp.token, { password: "Final12345" })).status, 200);
});
