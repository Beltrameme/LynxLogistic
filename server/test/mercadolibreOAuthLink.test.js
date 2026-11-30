// Test de integración de la vinculación de Mercado Libre (Engineering
// Baseline, LYNX-OAUTH-01). Antes /auth/mercadolibre/link no pedía sesión y
// el `state` era el base64 de {accountId}: cualquiera armaba el de la cuenta
// de otra tienda, autorizaba con su ML y quedaba colgado de ella. Ahora:
// - /link pide sesión: ADMIN con db_access o el SELLER dueño de la cuenta;
// - el state es un token aleatorio guardado en ml_oauth_states, con
//   vencimiento y de un solo uso;
// - el callback rechaza un state armado a mano, vencido o ya usado ANTES de
//   llamar a Mercado Libre (estas pruebas no salen a internet).
// Monta verifyToken adentro del router, igual que server/index.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { router: mlRouter, claimOAuthState } = require("../utils/mercadolibre");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [], sellerIds: [], storeIds: [], accountIds: [] };

let seq = 0;
async function crearUsuario(rol) {
  seq += 1;
  const marca = `ml-oauth-test-${Date.now()}-${seq}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  return rows[0].id;
}

async function crearAdmin(dbAccess) {
  const userId = await crearUsuario("ADMIN");
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, $2)`, [userId, dbAccess]);
  return userId;
}

async function crearSellerConCuenta() {
  const userId = await crearUsuario("SELLER");
  const seller = await pool.query(`INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [userId]);
  created.sellerIds.push(seller.rows[0].id);
  const store = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id`,
    [`Store ML OAuth Test ${Date.now()}-${Math.random()}`]
  );
  created.storeIds.push(store.rows[0].id);
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [seller.rows[0].id, store.rows[0].id]);
  const account = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('Mercadolibre', $1, true) RETURNING id`,
    [`Account ML OAuth Test ${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(account.rows[0].id);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [store.rows[0].id, account.rows[0].id]);
  return { userId, accountId: account.rows[0].id };
}

const tokenDe = (userId, rol) => jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);

let tokens = {};
let cuentaPropia, cuentaAjena;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const propio = await crearSellerConCuenta();
  const ajeno = await crearSellerConCuenta();
  cuentaPropia = propio.accountId;
  cuentaAjena = ajeno.accountId;
  tokens = {
    seller: tokenDe(propio.userId, "SELLER"),
    admin: tokenDe(await crearAdmin(true), "ADMIN"),
    adminSinDb: tokenDe(await crearAdmin(false), "ADMIN"),
    chofer: tokenDe(await crearUsuario("DRIVER"), "DRIVER"),
  };

  const app = express();
  app.use(express.json());
  app.use("/auth/mercadolibre", mlRouter);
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
  await pool.query(`DELETE FROM public.ml_oauth_states WHERE account_id = ANY($1::int[])`, [created.accountIds]);
  await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = ANY($1::int[])`, [created.accountIds]);
  await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
  await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
  await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

async function link(accountId, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}/auth/mercadolibre/link`, { method: "POST", headers, body: JSON.stringify({ id: accountId }) });
  return { status: res.status, body: await res.json() };
}

const stateDe = (url) => new URL(url).searchParams.get("state");

async function callback(state) {
  const qs = new URLSearchParams({ code: "codigo-de-prueba" });
  if (state !== undefined) qs.set("state", state);
  const res = await fetch(`${baseUrl}/auth/mercadolibre/callback?${qs}`, { redirect: "manual" });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test("/link sin sesión da 401 y no arma ningún link", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { status, body } = await link(cuentaPropia, null);
  assert.equal(status, 401);
  assert.equal(body.url, undefined);
});

test("/link: el SELLER de otra cuenta, el ADMIN sin db_access y el DRIVER reciben 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal((await link(cuentaAjena, tokens.seller)).status, 403);
  assert.equal((await link(cuentaPropia, tokens.adminSinDb)).status, 403);
  assert.equal((await link(cuentaPropia, tokens.chofer)).status, 403);
});

test("/link: el SELLER dueño y el ADMIN con db_access reciben un state opaco guardado con vencimiento", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const token of [tokens.seller, tokens.admin]) {
    const { status, body } = await link(cuentaPropia, token);
    assert.equal(status, 200);
    const state = stateDe(body.url);
    assert.match(state, /^[0-9a-f]{64}$/);
    assert.equal(Buffer.from(state, "base64").toString("utf-8").includes("accountId"), false);
    const { rows } = await pool.query(
      `SELECT account_id::int AS account_id, used_at, expires_at > NOW() AS vigente,
              expires_at > NOW() + INTERVAL '6 days' AND expires_at <= NOW() + INTERVAL '7 days' AS siete_dias
         FROM public.ml_oauth_states WHERE token = $1`,
      [state]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].account_id, cuentaPropia);
    assert.equal(rows[0].used_at, null);
    assert.equal(rows[0].vigente, true);
    // Una semana: el link se copia y se le manda al cliente, que lo abre
    // cuando puede (con 10 minutos llegaba vencido).
    assert.equal(rows[0].siete_dias, true);
  }
});

test("/link: una cuenta que no existe da 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal((await link(2147483000, tokens.admin)).status, 404);
});

test("callback: sin state, con el base64 viejo o con un token inventado da 400 antes de llamar a ML", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const viejo = Buffer.from(JSON.stringify({ accountId: cuentaAjena })).toString("base64");
  for (const state of [undefined, viejo, "f".repeat(64)]) {
    const { status } = await callback(state);
    assert.equal(status, 400, String(state));
  }
});

test("callback: un state vencido o ya usado da 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const vencido = stateDe((await link(cuentaPropia, tokens.admin)).body.url);
  await pool.query(`UPDATE public.ml_oauth_states SET expires_at = NOW() - INTERVAL '1 minute' WHERE token = $1`, [vencido]);
  assert.equal((await callback(vencido)).status, 400);

  const usado = stateDe((await link(cuentaPropia, tokens.admin)).body.url);
  await pool.query(`UPDATE public.ml_oauth_states SET used_at = NOW() WHERE token = $1`, [usado]);
  assert.equal((await callback(usado)).status, 400);
});

test("claimOAuthState: un state vale una sola vez, aunque lleguen dos a la vez", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const state = stateDe((await link(cuentaPropia, tokens.seller)).body.url);
  const resultados = await Promise.all([claimOAuthState(pool, state), claimOAuthState(pool, state)]);
  assert.deepEqual(resultados.filter((r) => r !== null), [cuentaPropia]);
  assert.equal(await claimOAuthState(pool, state), null);
  assert.equal(await claimOAuthState(pool, ["a", "b"]), null);
});
