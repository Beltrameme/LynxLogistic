// Nombre de usuario único (11-nov-2026): en prod se crearon dos choferes con
// el mismo username y solo uno podía entrar (el login hacía LIMIT 1 sin orden).
// HTTP real contra los routers reales (Auth + CurrentUsers), mismo patrón que
// usersPasswordFlow.test.js. Necesita el índice uq_users_username_lower de
// server/migration para el caso de la carrera; el resto no depende de él.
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

const PASSWORD = "Testpass1";

function newUser(username, suffix) {
  return {
    username,
    first_name: "Test",
    last_name: "Unico",
    email: `${username.trim().toLowerCase()}${suffix}@test.local`,
    phone: "1100000000",
    rol: "SELLER",
    password: PASSWORD,
  };
}

async function cleanup(prefix) {
  await pool.query(`DELETE FROM public.users WHERE lower(username) LIKE lower($1) || '%'`, [prefix]);
}

test("Alta: un nombre de usuario repetido (mismo, otras mayúsculas o con espacios) se rechaza con 409 y no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const username = `testUnico${Date.now()}`;
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  try {
    const first = await call("POST", "/v2/users", adminToken, newUser(username, "a"));
    assert.equal(first.status, 201, JSON.stringify(first.json));

    for (const [variant, suffix] of [[username, "b"], [username.toUpperCase(), "c"], [`  ${username} `, "d"]]) {
      const again = await call("POST", "/v2/users", adminToken, newUser(variant, suffix));
      assert.equal(again.status, 409, `«${variant}» debe rechazarse`);
      assert.equal(again.json.ok, false);
      assert.match(again.json.error, /Ya existe un usuario con el nombre de usuario/);
    }
    const rows = await pool.query(`SELECT id FROM public.users WHERE lower(btrim(username)) = lower($1)`, [username]);
    assert.equal(rows.rows.length, 1, "debe haber un solo usuario con ese nombre");
  } finally {
    await cleanup(username);
  }
});

test("Alta: sin nombre de usuario -> 400; email repetido -> 409 con mensaje legible", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const username = `testUnicoMail${Date.now()}`;
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  try {
    const empty = await call("POST", "/v2/users", adminToken, { ...newUser(username, "x"), username: "   " });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, "Falta el nombre de usuario.");

    const first = await call("POST", "/v2/users", adminToken, newUser(username, "a"));
    assert.equal(first.status, 201);
    const sameMail = await call("POST", "/v2/users", adminToken, { ...newUser(`${username}otro`, "a"), email: `${username.toLowerCase()}a@test.local` });
    assert.equal(sameMail.status, 409);
    assert.equal(sameMail.json.error, "Ya existe un usuario con ese email.");
  } finally {
    await cleanup(username);
  }
});

test("Edición: renombrar a un nombre ocupado -> 409; mantener el propio (aunque cambie mayúsculas) -> 200", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const nameA = `testUnicoEdA${stamp}`;
  const nameB = `testUnicoEdB${stamp}`;
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  try {
    const a = await call("POST", "/v2/users", adminToken, newUser(nameA, "a"));
    const b = await call("POST", "/v2/users", adminToken, newUser(nameB, "b"));
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const userB = { ...newUser(nameB, "b") };
    delete userB.password;

    const clash = await call("PUT", `/v2/users/${b.json.userID}`, adminToken, { user: { ...userB, username: nameA.toUpperCase() } });
    assert.equal(clash.status, 409);
    assert.match(clash.json.error, /Ya existe un usuario con el nombre de usuario/);

    const same = await call("PUT", `/v2/users/${b.json.userID}`, adminToken, { user: { ...userB, username: nameB.toLowerCase(), first_name: "Otro" } });
    assert.equal(same.status, 200, JSON.stringify(same.json));
  } finally {
    await cleanup(`testUnicoEd`);
  }
});

test("Edición de un usuario que YA estaba repetido (de antes del chequeo): sin cambiar el nombre, se puede editar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const username = `testUnicoViejo${Date.now()}`;
  const adminToken = sign({ id: 1, rol: "ADMIN" });
  const hash = await bcrypt.hash(PASSWORD, 4);
  // Simula los repetidos de prod: sin el índice no se pueden insertar dos.
  const idx = await pool.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_users_username_lower'`);
  if (idx.rows.length) await pool.query(`DROP INDEX public.uq_users_username_lower`);
  try {
    await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, $3, 'SELLER')`, [username, `${username}1@test.local`, hash]);
    const second = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, $3, 'SELLER') RETURNING id`, [username, `${username}2@test.local`, hash]);
    const res = await call("PUT", `/v2/users/${second.rows[0].id}`, adminToken, {
      user: { username, first_name: "Editado", last_name: "X", email: `${username}2@test.local`, phone: "1", rol: "SELLER" },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  } finally {
    await cleanup(username);
    if (idx.rows.length) await pool.query(idx.rows[0].indexdef);
  }
});

test("Login con dos usuarios repetidos (de antes del índice): entra cada uno con SU contraseña", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const username = `testUnicoLogin${Date.now()}`;
  const idx = await pool.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_users_username_lower'`);
  if (idx.rows.length) await pool.query(`DROP INDEX public.uq_users_username_lower`);
  try {
    const old = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, $3, 'SELLER') RETURNING id`,
      [username, `${username}1@test.local`, await bcrypt.hash("Viejapass1", 4)]
    );
    const nuevo = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, $3, 'SELLER') RETURNING id`,
      [username, `${username}2@test.local`, await bcrypt.hash("Nuevapass1", 4)]
    );

    const l1 = await call("POST", "/v2/auth/login", null, { username, password: "Viejapass1" });
    assert.equal(l1.status, 200);
    assert.equal(l1.json.user.id, old.rows[0].id);

    const l2 = await call("POST", "/v2/auth/login", null, { username, password: "Nuevapass1" });
    assert.equal(l2.status, 200, "el segundo usuario repetido también tiene que poder entrar");
    assert.equal(l2.json.user.id, nuevo.rows[0].id);

    const bad = await call("POST", "/v2/auth/login", null, { username, password: "Otrapass1" });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.error, "Contraseña incorrecta");
  } finally {
    await cleanup(username);
    if (idx.rows.length) await pool.query(idx.rows[0].indexdef);
  }
});

test("Carrera: con el índice, el segundo INSERT igual falla en la base (23505 uq_users_username_lower)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const idx = await pool.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'uq_users_username_lower'`);
  if (!idx.rows.length) return t.skip("sin el índice (correr server/migration)");
  const username = `testUnicoRace${Date.now()}`;
  try {
    await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'SELLER')`, [username, `${username}1@test.local`]);
    await assert.rejects(
      pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'SELLER')`, [` ${username.toUpperCase()}`, `${username}2@test.local`]),
      (e) => e.code === "23505" && e.constraint === "uq_users_username_lower"
    );
  } finally {
    await cleanup(username);
    await cleanup(` ${username}`);
  }
});
