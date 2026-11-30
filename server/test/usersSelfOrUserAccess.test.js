// Test de integración HTTP de /v2/users/:id y /:id/role (auditoría del
// 31-oct, S1): antes cualquier DRIVER o SELLER recorría /v2/users/1..N y se
// llevaba el hash de la contraseña, el mail y el teléfono de cada usuario, y
// con /:id/role el DNI, CUIL y CBU de los choferes. Ahora:
// - uno mismo, o un ADMIN con user_access (selfOrUserAccess, el mismo de
//   change-password);
// - el hash no sale nunca, tampoco en el listado del admin.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const userRoutes = require("../current/users");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [] };
let ids = {};
let tokens = {};

let seq = 0;
async function crearUsuario(rol) {
  seq += 1;
  const marca = `users-self-test-${Date.now()}-${seq}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, '$2a$10$hashdeprueba', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  return rows[0].id;
}

const tokenDe = (userId, rol) => jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  ids.chofer = await crearUsuario("DRIVER");
  await pool.query(`INSERT INTO public.driver_data (user_id, CBU) VALUES ($1, '0000003100000000000001')`, [ids.chofer]);
  ids.otroChofer = await crearUsuario("DRIVER");
  ids.seller = await crearUsuario("SELLER");
  await pool.query(`INSERT INTO public.seller_data (user_id) VALUES ($1)`, [ids.seller]);
  ids.admin = await crearUsuario("ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, user_access) VALUES ($1, true)`, [ids.admin]);
  ids.adminSinUsers = await crearUsuario("ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, user_access) VALUES ($1, false)`, [ids.adminSinUsers]);
  for (const [k, rol] of [["chofer", "DRIVER"], ["otroChofer", "DRIVER"], ["seller", "SELLER"], ["admin", "ADMIN"], ["adminSinUsers", "ADMIN"]]) {
    tokens[k] = tokenDe(ids[k], rol);
  }

  const app = express();
  app.use(express.json());
  app.use("/v2/users", verifyToken, userRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (!dbAvailable) return;
  await pool.query(`DELETE FROM public.driver_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.seller_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

async function get(path, token) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

test("GET /v2/users/:id: cada uno se ve a sí mismo, sin el hash", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const k of ["chofer", "seller", "adminSinUsers"]) {
    const { status, body, text } = await get(`/v2/users/${ids[k]}`, tokens[k]);
    assert.equal(status, 200, k);
    assert.equal(body.user.id, ids[k]);
    assert.equal("password" in body.user, false, k);
    assert.equal(text.includes("hashdeprueba"), false, k);
  }
});

test("GET /v2/users/:id y /:id/role de otro: 403 para chofer, tienda y admin sin user_access", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const k of ["otroChofer", "seller", "adminSinUsers"]) {
    for (const path of [`/v2/users/${ids.chofer}`, `/v2/users/${ids.chofer}/role`]) {
      const { status, body } = await get(path, tokens[k]);
      assert.equal(status, 403, `${k} ${path}`);
      assert.equal(body.user, undefined);
      assert.equal(body.data, undefined);
    }
  }
});

test("GET /v2/users/:id/role: el propio y el admin con user_access lo ven", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const propio = await get(`/v2/users/${ids.chofer}/role`, tokens.chofer);
  assert.equal(propio.status, 200);
  assert.equal(propio.body.rol, "DRIVER");
  assert.ok(propio.body.data);
  const seller = await get(`/v2/users/${ids.seller}/role`, tokens.seller);
  assert.equal(seller.status, 200);
  assert.ok(seller.body.data.id, "la tienda sigue sacando su seller id");
  const admin = await get(`/v2/users/${ids.chofer}/role`, tokens.admin);
  assert.equal(admin.status, 200);
});

test("el admin con user_access ve a otros, y ni ahí ni en el listado sale el hash", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const uno = await get(`/v2/users/${ids.chofer}`, tokens.admin);
  assert.equal(uno.status, 200);
  assert.equal("password" in uno.body.user, false);
  const todos = await get(`/v2/users`, tokens.admin);
  assert.equal(todos.status, 200);
  assert.ok(todos.body.usuarios.some((u) => u.id === ids.chofer));
  for (const u of todos.body.usuarios) assert.equal("password" in u, false);
  assert.equal(todos.text.includes("hashdeprueba"), false);
});
