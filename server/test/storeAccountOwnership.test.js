// Test de integración HTTP end-to-end de la corrección de ownership en
// GET /v2/stores/:id/account y del nuevo POST /v2/stores/:id/account/api
// (ver "LYNX — FASE 1: External API + Accounts"). Antes, GET /:id/account
// aceptaba SELLER sin chequear sellerOwnsStore -- cualquier SELLER podía
// leer las Accounts de cualquier Store ajeno. Monta solo verifyToken + el
// router de /v2/stores (no todo server/index.js), mismo patrón que
// storeExternalApi.test.js / deliveryLabelsPrinting.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const storeRoutes = require("../current/seller/store");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

// IDs creados por este archivo -- nunca determinísticos (ver auditoría
// "LYNX — Auditoría integration/mvp-legacy" sobre contaminación por IDs
// fijos). Se limpian en test.after, en orden hijo -> padre.
const created = {
  userIds: [],
  sellerIds: [],
  storeIds: [],
  accountIds: [],
};

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

let seq = 0;
async function crearUsuario(rol = "SELLER") {
  seq += 1;
  const marca = `store-account-owner-test-${Date.now()}-${seq}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  const userId = rows[0].id;
  created.userIds.push(userId);
  // Un administrador como los de prod (casillas de datos, usuarios y depósito):
  // desde la tanda 4 (19-nov) las rutas compartidas le piden un permiso.
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active) VALUES ($1, TRUE, TRUE, TRUE, FALSE, TRUE)`,
      [userId]
    );
  }
  return userId;
}

async function crearSeller(userId) {
  const { rows } = await pool.query(
    `INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`,
    [userId]
  );
  const sellerId = rows[0].id;
  created.sellerIds.push(sellerId);
  return sellerId;
}

async function crearStore(nombre) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id`,
    [nombre || `Store Account Owner Test ${Date.now()}-${Math.random()}`]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  return storeId;
}

async function vincular(sellerId, storeId) {
  await pool.query(
    `INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`,
    [sellerId, storeId]
  );
}

async function crearAccount({ storeId, provider = "api", nombre }) {
  const displayName = nombre || `Account Owner Test ${Date.now()}-${Math.random()}`;
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ($1, $2, true) RETURNING id`,
    [provider, displayName]
  );
  const accountId = rows[0].id;
  created.accountIds.push(accountId);
  if (storeId) {
    await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [storeId, accountId]);
  }
  return accountId;
}

function tokenDe(userId, rol) {
  return jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);
}

// Fixtures compartidos entre todos los tests de este archivo.
let duenoUserId, duenoSellerId, duenoToken;
let otroUserId, otroSellerId, otroToken;
let adminUserId, adminToken;
let storePropio, storeAjeno;
let accountPropia;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  duenoUserId = await crearUsuario("SELLER");
  duenoSellerId = await crearSeller(duenoUserId);
  duenoToken = tokenDe(duenoUserId, "SELLER");

  otroUserId = await crearUsuario("SELLER");
  otroSellerId = await crearSeller(otroUserId);
  otroToken = tokenDe(otroUserId, "SELLER");

  adminUserId = await crearUsuario("ADMIN");
  adminToken = tokenDe(adminUserId, "ADMIN");

  storePropio = await crearStore("Store Propio Owner Test");
  storeAjeno = await crearStore("Store Ajeno Owner Test");
  await vincular(duenoSellerId, storePropio);
  await vincular(otroSellerId, storeAjeno);

  accountPropia = await crearAccount({ storeId: storePropio });

  const app = express();
  app.use(express.json());
  app.use("/v2/stores", verifyToken, storeRoutes);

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
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
  }
  if (created.accountIds.length) {
    await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = ANY($1::int[])`, [created.accountIds]);
    await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
  }
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::int[])`, [created.storeIds]);
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  if (created.sellerIds.length) {
    await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
  }
  if (created.userIds.length) {
    await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
  }
});

// ---------------------------------------------------------------------------
// GET /:id/account
// ---------------------------------------------------------------------------

test("GET /:id/account -- SELLER dueño ve las accounts de su propio store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores/${storePropio}/account`, { headers: authHeaders(duenoToken) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.accounts.some((a) => a.id === accountPropia));
});

test("GET /:id/account -- SELLER ajeno recibe 403, sin filtrar accounts del store ajeno", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores/${storePropio}/account`, { headers: authHeaders(otroToken) });
  const body = await res.json();
  assert.equal(res.status, 403);
  assert.equal(body.ok, false);
  assert.equal(body.accounts, undefined);
});

test("GET /:id/account -- ADMIN no está restringido por ownership", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores/${storePropio}/account`, { headers: authHeaders(adminToken) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.accounts.some((a) => a.id === accountPropia));
});

// ---------------------------------------------------------------------------
// POST /:id/account/api
// ---------------------------------------------------------------------------

test("POST /:id/account/api -- SELLER dueño crea y vincula una Account forzada a provider='api'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores/${storePropio}/account/api`, {
    method: "POST",
    headers: { ...authHeaders(duenoToken), "Content-Type": "application/json" },
    // Intenta mandar un provider distinto -- el backend debe ignorarlo
    // siempre y forzar 'api' (ver comentario en store.js:341-347: un
    // SELLER nunca puede simular una integración ML/WooCommerce real).
    body: JSON.stringify({ display_name: "Mi integración casera", provider: "mercadolibre" }),
  });
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.equal(body.ok, true);
  assert.equal(body.account.provider, "api");
  created.accountIds.push(body.account.id);

  const vinculo = await pool.query(
    `SELECT 1 FROM public.store_has_accounts WHERE store_id = $1 AND account_id = $2`,
    [storePropio, body.account.id]
  );
  assert.equal(vinculo.rows.length, 1);
});

test("POST /:id/account/api -- SELLER ajeno recibe 403, no crea ninguna Account", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await pool.query(`SELECT count(*)::int AS n FROM public.account_data`);
  const res = await fetch(`${baseUrl}/v2/stores/${storePropio}/account/api`, {
    method: "POST",
    headers: { ...authHeaders(otroToken), "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: "Intento ajeno" }),
  });
  const body = await res.json();
  assert.equal(res.status, 403);
  assert.equal(body.ok, false);
  const despues = await pool.query(`SELECT count(*)::int AS n FROM public.account_data`);
  assert.equal(despues.rows[0].n, antes.rows[0].n);
});

test("POST /:id/account/api -- falta display_name -> 400, sin crear nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await pool.query(`SELECT count(*)::int AS n FROM public.account_data`);
  const res = await fetch(`${baseUrl}/v2/stores/${storePropio}/account/api`, {
    method: "POST",
    headers: { ...authHeaders(duenoToken), "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.equal(body.ok, false);
  const despues = await pool.query(`SELECT count(*)::int AS n FROM public.account_data`);
  assert.equal(despues.rows[0].n, antes.rows[0].n);
});

test("POST /:id/account/api -- ADMIN también puede usar el atajo, provider sigue forzado a 'api'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores/${storeAjeno}/account/api`, {
    method: "POST",
    headers: { ...authHeaders(adminToken), "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: "Account creada por ADMIN", provider: "woocommerce" }),
  });
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.equal(body.ok, true);
  assert.equal(body.account.provider, "api");
  created.accountIds.push(body.account.id);
});
