// Circuito real de contraseña — Usuarios (ver informe "LYNX — Fase 1.1:
// Usuarios y Seguridad"): HTTP real contra un Express mínimo montando los
// routers reales (CurrentUsers + Auth), mismo patrón que
// authProfiles.test.js. Contraseñas de ejemplo fijas (válidas e inválidas)
// que sirven de contrato — si alguien cambia la política de un lado sin el
// otro, este test es la red que lo detecta. Se saltea entero sin DB
// disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const CurrentUsers = require("../current/users");
const Auth = require("../auth/auth");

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
  app.use("/v2/users", verifyToken, CurrentUsers);
  app.use("/v2/auth", Auth);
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
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// Contrato de política (debe coincidir con server/auth/passwordPolicy.js Y
// src/utils/passwordPolicy.ts): 8+ caracteres, 1 mayúscula, 1 minúscula, 1
// número.
const WEAK_PASSWORDS = ["short1A", "alllowercase1", "ALLUPPERCASE1", "NoNumbersHere"];
const STRONG_PASSWORD = "Testpass1";
const STRONG_PASSWORD_2 = "Testpass2";

test("Circuito completo: crear -> login -> editar (sin tocar password) -> cambiar contraseña -> login con la nueva -> login con la vieja falla -> reset -> login con reset", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `testpwflow${stamp}`;
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  let userId;

  try {
    // Contraseña débil -> rechazada, nada se crea.
    for (const weak of WEAK_PASSWORDS) {
      const rejected = await call("POST", "/v2/users", adminToken, {
        username: `${username}_weak`,
        first_name: "Test",
        last_name: "Weak",
        email: `${username}_weak@test.local`,
        phone: "1100000000",
        rol: "SELLER",
        password: weak,
      });
      assert.equal(rejected.status, 400, `contraseña débil "${weak}" debe rechazarse`);
      assert.equal(rejected.json.ok, false);
    }
    const stillNothing = await pool.query(`SELECT id FROM public.users WHERE username = $1`, [`${username}_weak`]);
    assert.equal(stillNothing.rows.length, 0, "ningún intento con contraseña débil debe haber creado el usuario");

    // Contraseña fuerte -> se crea.
    const created = await call("POST", "/v2/users", adminToken, {
      username,
      first_name: "Test",
      last_name: "PasswordFlow",
      email: `${username}@test.local`,
      phone: "1100000000",
      rol: "SELLER",
      password: STRONG_PASSWORD,
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.ok, true);
    userId = created.json.userID;
    assert.ok(userId);

    // Login con la contraseña recién creada.
    const login1 = await call("POST", "/v2/auth/login", null, { username, password: STRONG_PASSWORD });
    assert.equal(login1.status, 200);
    assert.equal(login1.json.ok, true);
    assert.ok(login1.json.token);

    // Editar datos generales SIN tocar la contraseña -> no debe requerir
    // password, y el login viejo debe seguir funcionando después.
    const editNoPassword = await call("PUT", `/v2/users/${userId}`, adminToken, {
      user: { username, first_name: "Test", last_name: "PasswordFlowEdited", email: `${username}@test.local`, phone: "1100000000", rol: "SELLER" },
    });
    assert.equal(editNoPassword.status, 200);
    const loginAfterEditNoPassword = await call("POST", "/v2/auth/login", null, { username, password: STRONG_PASSWORD });
    assert.equal(loginAfterEditNoPassword.status, 200, "editar sin tocar contraseña no debe invalidar la contraseña existente");

    // Quien administra no le cambia la clave a otro (NUC-07): solo resetea.
    const byAdmin = await call("PUT", `/v2/users/${userId}/change-password`, adminToken, { password: STRONG_PASSWORD_2 });
    assert.equal(byAdmin.status, 403);

    // La propia: con una débil -> rechazado, la vieja sigue activa.
    const own = login1.json.token;
    const weakChange = await call("PUT", `/v2/users/${userId}/change-password`, own, { password: "weak", current_password: STRONG_PASSWORD });
    assert.equal(weakChange.status, 400);
    const loginStillOld = await call("POST", "/v2/auth/login", null, { username, password: STRONG_PASSWORD });
    assert.equal(loginStillOld.status, 200, "un cambio de contraseña rechazado no debe haber tocado la contraseña real");

    // Sin la actual, o con una equivocada -> rechazado.
    assert.equal((await call("PUT", `/v2/users/${userId}/change-password`, own, { password: STRONG_PASSWORD_2 })).status, 400);
    assert.equal((await call("PUT", `/v2/users/${userId}/change-password`, own, { password: STRONG_PASSWORD_2, current_password: "otra-cosa" })).status, 400);

    // Con la actual y una fuerte -> ok.
    const changePassword = await call("PUT", `/v2/users/${userId}/change-password`, own, { password: STRONG_PASSWORD_2, current_password: STRONG_PASSWORD });
    assert.equal(changePassword.status, 200);
    assert.equal(changePassword.json.ok, true);

    // Login con la nueva contraseña.
    const login2 = await call("POST", "/v2/auth/login", null, { username, password: STRONG_PASSWORD_2 });
    assert.equal(login2.status, 200);
    assert.equal(login2.json.ok, true);
    assert.ok(login2.json.token);

    // Login con la contraseña vieja -> debe fallar.
    const loginOldFails = await call("POST", "/v2/auth/login", null, { username, password: STRONG_PASSWORD });
    assert.equal(loginOldFails.status, 401);
    assert.equal(loginOldFails.json.ok, false);

    // Reset -> clave temporal al azar, devuelta una sola vez en la respuesta.
    const reset = await call("PUT", `/v2/users/${userId}/reset-password`, adminToken);
    assert.equal(reset.status, 200);
    assert.equal(reset.json.ok, true);
    assert.ok(reset.json.temp_password, "el reset devuelve la clave temporal");

    const loginReset = await call("POST", "/v2/auth/login", null, { username, password: reset.json.temp_password });
    assert.equal(loginReset.status, 200, "después del reset, debe poder loguearse con la clave temporal");
    assert.equal(loginReset.json.ok, true);

    // La contraseña anterior al reset ya no sirve.
    const loginPreResetFails = await call("POST", "/v2/auth/login", null, { username, password: STRONG_PASSWORD_2 });
    assert.equal(loginPreResetFails.status, 401);
  } finally {
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
    await pool.query("DELETE FROM public.users WHERE username = $1", [`${username}_weak`]).catch(() => {});
  }
});

test("Backend: POST /v2/users valida la política server-side (independiente de lo que haya validado React)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  for (const weak of WEAK_PASSWORDS) {
    const res = await call("POST", "/v2/users", adminToken, {
      username: `directbackend${Date.now()}`,
      first_name: "X",
      last_name: "Y",
      email: `x${Date.now()}@test.local`,
      phone: "1100000000",
      rol: "SELLER",
      password: weak,
    });
    assert.equal(res.status, 400);
    assert.ok(res.json.error, "debe traer un mensaje de error específico, no genérico");
  }
});

test("Backend: PUT /:id/change-password valida la política server-side", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  // A otro, nunca (NUC-07); la política de la propia la cubre el flujo de arriba.
  const res = await call("PUT", "/v2/users/999999/change-password", adminToken, { password: "weak" });
  assert.equal(res.status, 403);
  assert.ok(res.json.error);
});
