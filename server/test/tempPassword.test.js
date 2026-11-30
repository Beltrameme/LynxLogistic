// Clave temporal del reseteo (server/auth/tempPassword.js), por HTTP real:
// cada reseteo da una clave distinta, que vence, que solo sirve para definir
// la propia y que deja de servir al cambiarla.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const Auth = require("../auth/auth");
const CurrentUsers = require("../current/users");
const passwordPolicy = require("../auth/passwordPolicy");
const tempPassword = require("../auth/tempPassword");

let dbAvailable = true;
let server;
let base;
let adminId;
const created = [];

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const app = express();
  app.use(express.json());
  app.use("/v2/auth", Auth);
  app.use("/v2/users", verifyToken, CurrentUsers);
  // Una ruta cualquiera detrás de verifyToken: lo que NO se puede con clave temporal.
  app.get("/v2/cualquiera", verifyToken, (req, res) => res.json({ ok: true }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;

  adminId = await newUser("ADMIN");
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, active)
     VALUES ($1, true, true, true, true, 'ADMIN_TOTAL', true)`,
    [adminId]
  );
});

test.after(async () => {
  if (created.length) {
    await pool.query("DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])", [created]).catch(() => {});
    await pool.query("DELETE FROM public.users WHERE id = ANY($1::int[])", [created]).catch(() => {});
  }
  if (server) server.close();
  await pool.end();
});

let seq = 0;
async function newUser(rol) {
  const username = `tmp-pass-${Date.now()}-${++seq}`;
  const hash = await bcrypt.hash("Inicial123", 4);
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, phone, password, rol)
     VALUES ($1, 'T', 'P', $2, '1100000000', $3, $4) RETURNING id`,
    [username, `${username}@test.local`, hash, rol]
  );
  created.push(rows[0].id);
  return rows[0].id;
}

async function usernameOf(id) {
  const { rows } = await pool.query("SELECT username FROM public.users WHERE id = $1", [id]);
  return rows[0].username;
}

async function adminToken() {
  const { rows } = await pool.query("SELECT token_version FROM public.users WHERE id = $1", [adminId]);
  return jwt.sign({ id: adminId, rol: "ADMIN", ver: rows[0].token_version }, process.env.JWT_SECRET, { expiresIn: "5m" });
}

async function call(method, path, token, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const login = (username, password) => call("POST", "/v2/auth/login", null, { username, password });

test("La clave generada cumple la política y no se repite", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const p = tempPassword.generate();
    assert.equal(passwordPolicy.validate(p).valid, true, p);
    assert.doesNotMatch(p, /[0O1lI]/, "sin caracteres que se confunden");
    seen.add(p);
  }
  assert.equal(seen.size, 200);
});

test("Cada reseteo da una clave distinta, guarda solo el hash y deja de servir la anterior", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = await newUser("DRIVER");
  const username = await usernameOf(id);
  const first = await call("PUT", `/v2/users/${id}/reset-password`, await adminToken());
  const second = await call("PUT", `/v2/users/${id}/reset-password`, await adminToken());
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.ok(first.json.temp_password && second.json.temp_password);
  assert.notEqual(first.json.temp_password, second.json.temp_password);
  assert.ok(new Date(second.json.expires_at) > new Date(), "vence en el futuro");

  const { rows } = await pool.query("SELECT password FROM public.users WHERE id = $1", [id]);
  assert.notEqual(rows[0].password, second.json.temp_password, "en la base va el hash");

  assert.equal((await login(username, "Inicial123")).status, 401, "la clave de antes ya no entra");
  assert.equal((await login(username, first.json.temp_password)).status, 401, "la temporal anterior tampoco");
  if (process.env.RESET_PASSWORD) {
    assert.equal((await login(username, process.env.RESET_PASSWORD)).status, 401, "la clave fija compartida ya no existe");
  }
  const ok = await login(username, second.json.temp_password);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.must_change_password, true);
  assert.equal(ok.json.user.password_temporary, true, "la app distingue la temporal de una clave vieja débil");
});

test("Con clave temporal la sesión solo sirve para cambiar la propia contraseña", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = await newUser("DRIVER");
  const otro = await newUser("DRIVER");
  const username = await usernameOf(id);
  const reset = await call("PUT", `/v2/users/${id}/reset-password`, await adminToken());
  const temp = reset.json.temp_password;
  const session = (await login(username, temp)).json.token;

  const blocked = await call("GET", "/v2/cualquiera", session);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.code, "PASSWORD_CHANGE_REQUIRED");
  assert.equal((await call("GET", `/v2/users/${id}`, session)).status, 403, "ni sus propios datos");
  assert.equal((await call("PUT", `/v2/users/${otro}/change-password`, session, { password: "Otra12345" })).status, 403, "ni la clave de otro");
  assert.equal((await call("POST", "/v2/auth/renew", session)).status, 200, "renovar la sesión sí");

  const same = await call("PUT", `/v2/users/${id}/change-password`, session, { password: temp });
  assert.equal(same.status, 400, "no puede quedarse con la temporal");
  const weak = await call("PUT", `/v2/users/${id}/change-password`, session, { password: "corta" });
  assert.equal(weak.status, 400);

  const changed = await call("PUT", `/v2/users/${id}/change-password`, session, { password: "Propia12345" });
  assert.equal(changed.status, 200);

  assert.equal((await login(username, temp)).status, 401, "la temporal es de un solo uso");
  const again = await login(username, "Propia12345");
  assert.equal(again.status, 200);
  assert.equal(again.json.user.must_change_password, false);
  assert.equal(again.json.user.password_temporary, undefined);
  assert.equal((await call("GET", "/v2/cualquiera", again.json.token)).status, 200, "con la propia vuelve a andar todo");
});

test("Una clave temporal vencida no entra", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = await newUser("SELLER");
  const username = await usernameOf(id);
  const reset = await call("PUT", `/v2/users/${id}/reset-password`, await adminToken());
  await pool.query("UPDATE public.users SET temp_password_expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1", [id]);
  const res = await login(username, reset.json.temp_password);
  assert.equal(res.status, 401);
  assert.match(res.json.error, /venció/);
  assert.equal((await login(username, "cualquiera")).status, 401);

  // Un reseteo nuevo la vuelve a habilitar.
  const nuevo = await call("PUT", `/v2/users/${id}/reset-password`, await adminToken());
  assert.equal((await login(username, nuevo.json.temp_password)).status, 200);
});

// Auditoría de permisos 19-nov-2026, NUC-07: a otro no se le define la clave.
test("A otro no se le define la contraseña: sigue la temporal", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = await newUser("SELLER");
  await call("PUT", `/v2/users/${id}/reset-password`, await adminToken());
  const set = await call("PUT", `/v2/users/${id}/change-password`, await adminToken(), { password: "Definida123" });
  assert.equal(set.status, 403);
  const { rows } = await pool.query("SELECT temp_password_expires_at FROM public.users WHERE id = $1", [id]);
  assert.notEqual(rows[0].temp_password_expires_at, null);
});

test("El reseteo de un usuario que no existe responde 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const res = await call("PUT", `/v2/users/2147483000/reset-password`, await adminToken());
  assert.equal(res.status, 404);
});
