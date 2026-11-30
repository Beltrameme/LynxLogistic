// Sesiones renovables y revocables (auditoría oct-2026, C7 + N-AUTH-3): HTTP
// real contra un Express mínimo con los routers reales, mismo patrón que
// usersPasswordFlow.test.js. Se saltea entero sin DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit } = require("../auth/roles");
const Auth = require("../auth/auth");
const Utils = require("../current/utils");

const PASSWORD = "Sesion2026x";

let dbAvailable = true;
let server;
let base;

test.before(async () => {
  try {
    await pool.query("SELECT token_version FROM public.users LIMIT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const app = express();
  app.use(express.json());
  app.use("/v2/auth", Auth);
  app.use("/v2/utils", Utils);
  app.get("/private", verifyToken, (req, res) => res.json({ ok: true, id: req.user.id }));
  app.get("/users-area", verifyToken, requireAdminPermit("user_access"), (req, res) => res.json({ ok: true }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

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

async function withUser(t, rol, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const username = `test-sesion-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, $3, $4) RETURNING id`,
    [username, `${username}@test.local`, await bcrypt.hash(PASSWORD, 4), rol]
  );
  const id = rows[0].id;
  try {
    await fn({ id, username });
  } finally {
    await pool.query(`DELETE FROM public.admin_data WHERE user_id = $1`, [id]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [id]);
  }
}

const login = async (username) => (await call("POST", "/v2/auth/login", null, { username, password: PASSWORD })).json.token;

test("login: el token lleva ver = token_version y abre rutas privadas", async (t) => {
  await withUser(t, "DRIVER", async ({ id, username }) => {
    const token = await login(username);
    assert.equal(jwt.decode(token).ver, 0);
    const res = await call("GET", "/private", token);
    assert.equal(res.status, 200);
    assert.equal(res.json.id, id);
  });
});

test("renew: devuelve un token nuevo, con vida completa y los datos al día", async (t) => {
  await withUser(t, "DRIVER", async ({ id, username }) => {
    const short = jwt.sign({ id, username, rol: "DRIVER", ver: 0, must_change_password: true }, process.env.JWT_SECRET, { expiresIn: "2m" });
    await pool.query(`UPDATE public.users SET first_name = 'Renovado' WHERE id = $1`, [id]);
    const res = await call("POST", "/v2/auth/renew", short);
    assert.equal(res.status, 200);
    const renewed = jwt.decode(res.json.token);
    assert.ok(renewed.exp - renewed.iat > 120, "la vida del token nuevo es la de JWT_EXPIRES_IN");
    assert.equal(renewed.ver, 0);
    assert.equal(renewed.first_name, "Renovado");
    assert.equal(renewed.must_change_password, true, "must_change_password se conserva");
    assert.equal(res.json.user.id, id);
    assert.equal(res.json.user.ver, undefined, "ver no viaja en el usuario");
    assert.equal((await call("GET", "/private", res.json.token)).status, 200);
  });
});

test("renew: un token vencido no se renueva", async (t) => {
  await withUser(t, "DRIVER", async ({ id }) => {
    const expired = jwt.sign({ id, rol: "DRIVER", ver: 0, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_SECRET);
    assert.equal((await call("POST", "/v2/auth/renew", expired)).status, 401);
  });
});

test("cambiar la contraseña corta las sesiones abiertas (y la renovación)", async (t) => {
  await withUser(t, "SELLER", async ({ id, username }) => {
    const token = await login(username);
    await pool.query(`UPDATE public.users SET password = 'otra' WHERE id = $1`, [id]);
    const res = await call("GET", "/private", token);
    assert.equal(res.status, 401);
    assert.equal(res.json.error, "Sesión revocada");
    assert.equal((await call("POST", "/v2/auth/renew", token)).status, 401);
  });
});

test("desactivar corta la sesión, y reactivar no la revive", async (t) => {
  await withUser(t, "DRIVER", async ({ id, username }) => {
    const token = await login(username);
    await pool.query(`UPDATE public.users SET active = NOT active WHERE id = $1`, [id]);
    assert.equal((await call("GET", "/private", token)).status, 401);
    await pool.query(`UPDATE public.users SET active = NOT active WHERE id = $1`, [id]);
    assert.equal((await call("GET", "/private", token)).status, 401);
    const fresh = await login(username);
    assert.equal(jwt.decode(fresh).ver, 2);
    assert.equal((await call("GET", "/private", fresh)).status, 200);
  });
});

test("cambiar el rol corta la sesión; editar otros datos no", async (t) => {
  await withUser(t, "DRIVER", async ({ id, username }) => {
    const token = await login(username);
    await pool.query(`UPDATE public.users SET first_name = 'X', phone = '123', rol = 'DRIVER' WHERE id = $1`, [id]);
    assert.equal((await call("GET", "/private", token)).status, 200, "guardar la ficha sin cambiar el rol no corta");
    await pool.query(`UPDATE public.users SET rol = 'SELLER' WHERE id = $1`, [id]);
    assert.equal((await call("GET", "/private", token)).status, 401);
  });
});

test("un token emitido antes de token_version (sin ver) sigue valiendo hasta el primer cambio", async (t) => {
  await withUser(t, "DRIVER", async ({ id }) => {
    const legacy = jwt.sign({ id, rol: "DRIVER" }, process.env.JWT_SECRET, { expiresIn: "5m" });
    assert.equal((await call("GET", "/private", legacy)).status, 200);
    await pool.query(`UPDATE public.users SET password = 'otra' WHERE id = $1`, [id]);
    assert.equal((await call("GET", "/private", legacy)).status, 401);
  });
});

test("un usuario que no existe, o un token de API de tienda, no pasan verifyToken", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const ghost = jwt.sign({ id: 999999999, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  assert.equal((await call("GET", "/private", ghost)).status, 401);
  const store = jwt.sign({ type: "store_external", store_id: 1 }, process.env.JWT_SECRET);
  assert.equal((await call("GET", "/private", store)).status, 401);
});

test("un admin con la ficha de admin desactivada no ejerce sus capacidades", async (t) => {
  await withUser(t, "ADMIN", async ({ id, username }) => {
    await pool.query(`INSERT INTO public.admin_data (user_id, user_access) VALUES ($1, TRUE)`, [id]);
    const token = await login(username);
    assert.equal((await call("GET", "/users-area", token)).status, 200);
    await pool.query(`UPDATE public.admin_data SET active = FALSE WHERE user_id = $1`, [id]);
    assert.equal((await call("GET", "/users-area", token)).status, 403);
  });
});

test("app-version: informa la versión mínima configurada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const prev = { min: process.env.APP_MIN_VERSION, url: process.env.APP_UPDATE_URL };
  try {
    delete process.env.APP_MIN_VERSION;
    delete process.env.APP_UPDATE_URL;
    assert.deepEqual((await call("GET", "/v2/utils/app-version")).json, { ok: true, min: null, updateUrl: null });
    process.env.APP_MIN_VERSION = "1.2.0";
    process.env.APP_UPDATE_URL = "https://example.com/lynx.apk";
    assert.deepEqual((await call("GET", "/v2/utils/app-version")).json, { ok: true, min: "1.2.0", updateUrl: "https://example.com/lynx.apk" });
  } finally {
    if (prev.min === undefined) delete process.env.APP_MIN_VERSION; else process.env.APP_MIN_VERSION = prev.min;
    if (prev.url === undefined) delete process.env.APP_UPDATE_URL; else process.env.APP_UPDATE_URL = prev.url;
  }
});
