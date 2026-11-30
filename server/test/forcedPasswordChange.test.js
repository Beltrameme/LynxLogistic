// Cambio obligatorio de contraseña (ver informe "LYNX — Fase 1.2.9"): HTTP
// real contra los routers reales (Auth + CurrentUsers), mismo patrón que
// usersPasswordFlow.test.js. Prueba el circuito completo: login con una
// contraseña heredada insegura -> must_change_password:true -> autoservicio
// de cambio de contraseña SIN user_access -> login con la nueva ->
// must_change_password:false. Y que un admin sin user_access sigue sin
// poder tocar la contraseña de OTRO usuario (nada cambió para ese caso).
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

let dbAvailable = true;
let server;
let base;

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
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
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

test("Login con contraseña heredada insegura -> must_change_password:true; autoservicio sin user_access -> login con la nueva -> must_change_password:false", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `testforcedpw${stamp}`;
  const hash = await bcrypt.hash("0000", 10); // heredada, no cumple política
  let userId;
  try {
    const u = await pool.query(
      `INSERT INTO public.users (username, first_name, last_name, email, phone, password, rol) VALUES ($1,$2,$3,$4,$5,$6,'SELLER') RETURNING id`,
      [username, "Test", "Forced", `${username}@test.local`, "1100000000", hash]
    );
    userId = u.rows[0].id;

    // Login con la contraseña heredada -> debe marcar must_change_password.
    const login1 = await call("POST", "/v2/auth/login", null, { username, password: "0000" });
    assert.equal(login1.status, 200);
    assert.equal(login1.json.ok, true);
    assert.equal(login1.json.user.must_change_password, true, "una contraseña que no cumple la política debe marcar must_change_password");
    const tokenInsecure = login1.json.token;

    // Autoservicio: cambia SU PROPIA contraseña sin tener user_access
    // (es SELLER, ni siquiera podría tenerlo) — antes del cambio de Fase
    // 1.2.9 esto daba 403.
    const change = await call("PUT", `/v2/users/${userId}/change-password`, tokenInsecure, { password: "Testpass1" });
    assert.equal(change.status, 200, "un usuario debe poder cambiar SU PROPIA contraseña sin user_access");

    // Login con la nueva contraseña -> ya no debe pedir cambio.
    const login2 = await call("POST", "/v2/auth/login", null, { username, password: "Testpass1" });
    assert.equal(login2.status, 200);
    assert.equal(login2.json.user.must_change_password, false, "una contraseña que SÍ cumple la política no debe marcar must_change_password");
  } finally {
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
});

test("Autoservicio de contraseña: un usuario NO puede cambiar la contraseña de OTRO (sigue exigiendo user_access, sin cambios)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const usernameA = `testforcedpwA${stamp}`;
  const usernameB = `testforcedpwB${stamp}`;
  const hash = await bcrypt.hash("Testpass1", 10);
  let userIdA, userIdB;
  try {
    const a = await pool.query(`INSERT INTO public.users (username, first_name, last_name, email, phone, password, rol) VALUES ($1,'A','A',$2,'1100000000',$3,'SELLER') RETURNING id`, [usernameA, `${usernameA}@test.local`, hash]);
    userIdA = a.rows[0].id;
    const b = await pool.query(`INSERT INTO public.users (username, first_name, last_name, email, phone, password, rol) VALUES ($1,'B','B',$2,'1100000000',$3,'SELLER') RETURNING id`, [usernameB, `${usernameB}@test.local`, hash]);
    userIdB = b.rows[0].id;

    const tokenA = sign({ id: userIdA, rol: "SELLER" });
    const res = await call("PUT", `/v2/users/${userIdB}/change-password`, tokenA, { password: "Testpass2" });
    assert.equal(res.status, 403, "A no debe poder cambiar la contraseña de B sin user_access");
  } finally {
    if (userIdA) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdA]);
    if (userIdB) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdB]);
  }
});

test("Reset password: la clave temporal del reset siempre marca must_change_password", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `testresetpw${stamp}`;
  const hash = await bcrypt.hash("Testpass1", 10);
  let userId;
  try {
    const u = await pool.query(`INSERT INTO public.users (username, first_name, last_name, email, phone, password, rol) VALUES ($1,'R','R',$2,'1100000000',$3,'SELLER') RETURNING id`, [username, `${username}@test.local`, hash]);
    userId = u.rows[0].id;
    const adminToken = sign({ id: 1, rol: "ADMIN" });

    const reset = await call("PUT", `/v2/users/${userId}/reset-password`, adminToken);
    assert.equal(reset.status, 200);

    const login = await call("POST", "/v2/auth/login", null, { username, password: reset.json.temp_password });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.must_change_password, true, "una clave temporal obliga a cambiarla aunque cumpla la política");
  } finally {
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
});
