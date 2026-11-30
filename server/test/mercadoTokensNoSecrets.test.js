// Test de integración HTTP de /v2/tokens (Engineering Baseline,
// LYNX-TOKENS-01): antes devolvía SELECT * de mercado_token, con
// access_token y refresh_token crudos, al navegador de cada admin con
// db_access. Ahora solo dice si la cuenta está vinculada (`linked`), con qué
// usuario de ML y hasta cuándo vale el token; los permisos no cambian.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const tokenRoutes = require("../current/seller/tokens");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [], accountIds: [] };
const ACCESS = `APP_USR-prueba-access-${Date.now()}`;
const REFRESH = `TG-prueba-refresh-${Date.now()}`;

let adminToken, sellerToken;
let cuentaVinculada, cuentaSinRefresh;

async function crearUsuario(rol) {
  const marca = `ml-tokens-test-${Date.now()}-${Math.random()}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  return rows[0].id;
}

async function crearCuentaConToken(mlUserId, refresh) {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('Mercadolibre', $1, true) RETURNING id`,
    [`Account ML Tokens Test ${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(rows[0].id);
  await pool.query(
    `INSERT INTO public.mercado_token (account_id, user_id, access_token, refresh_token, expires_at) VALUES ($1, $2, $3, $4, 1900000000)`,
    [rows[0].id, mlUserId, ACCESS, refresh]
  );
  return rows[0].id;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const adminId = await crearUsuario("ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, true)`, [adminId]);
  adminToken = jwt.sign({ id: adminId, username: "test-admin", rol: "ADMIN", active: true }, JWT_SECRET);
  const sellerId = await crearUsuario("SELLER");
  sellerToken = jwt.sign({ id: sellerId, username: "test-seller", rol: "SELLER", active: true }, JWT_SECRET);

  const base = 9000000000 + Math.floor(Math.random() * 100000000);
  cuentaVinculada = await crearCuentaConToken(base, REFRESH);
  cuentaSinRefresh = await crearCuentaConToken(base + 1, null);

  const app = express();
  app.use(express.json());
  app.use("/v2/tokens", verifyToken, tokenRoutes);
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
  await pool.query(`DELETE FROM public.mercado_token WHERE account_id = ANY($1::int[])`, [created.accountIds]);
  await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
  await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

async function get(path, token) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, text: await res.text() };
}

test("GET /v2/tokens/:id: dice si está vinculada y con qué usuario, sin los tokens", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { status, text } = await get(`/v2/tokens/${cuentaVinculada}`, adminToken);
  assert.equal(status, 200);
  assert.equal(text.includes(ACCESS) || text.includes(REFRESH), false, "ningún token en la respuesta");
  const { tokens } = JSON.parse(text);
  assert.equal(tokens.linked, true);
  assert.equal(Number(tokens.account_id), cuentaVinculada);
  assert.ok(tokens.user_id);
  assert.equal(Number(tokens.expires_at), 1900000000);
  assert.equal("access_token" in tokens, false);
  assert.equal("refresh_token" in tokens, false);

  const sinRefresh = JSON.parse((await get(`/v2/tokens/${cuentaSinRefresh}`, adminToken)).text).tokens;
  assert.equal(sinRefresh.linked, false, "sin refresh_token no cuenta como vinculada");
});

test("GET /v2/tokens: el listado tampoco trae tokens", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { status, text } = await get(`/v2/tokens`, adminToken);
  assert.equal(status, 200);
  assert.equal(text.includes(ACCESS) || text.includes(REFRESH), false);
  for (const row of JSON.parse(text).tokens) {
    assert.equal("access_token" in row, false);
    assert.equal("refresh_token" in row, false);
  }
});

test("/v2/tokens sigue siendo solo de un ADMIN con db_access", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal((await get(`/v2/tokens/${cuentaVinculada}`, sellerToken)).status, 403);
});
