// Test de integración HTTP del dueño en las rutas de tiendas, cuentas y
// sellers que acepta un SELLER (Engineering Baseline, LYNX-IDOR-01). Antes,
// un SELLER cualquiera pedía /v2/accounts/:id/store de otra tienda y se
// llevaba su external_token (la clave de la API de la tienda); y con
// /v2/stores/:id, /:id/seller, /:id/deliveries, /v2/accounts/:id,
// /:id/deliveries y /v2/sellers/:id leía fichas, CUIT y envíos ajenos.
// Monta solo verifyToken + los tres routers, mismo patrón que
// storeAccountOwnership.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const storeRoutes = require("../current/seller/store");
const accountRoutes = require("../current/seller/account");
const sellerRoutes = require("../current/seller/sellers");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [], sellerIds: [], storeIds: [], accountIds: [], deliveryIds: [] };

let seq = 0;
async function crearUsuario(rol) {
  seq += 1;
  const marca = `seller-idor-test-${Date.now()}-${seq}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  // Un administrador como los de prod (casillas de datos, usuarios y depósito):
  // desde la tanda 4 (19-nov) las rutas compartidas le piden un permiso.
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active) VALUES ($1, TRUE, TRUE, TRUE, FALSE, TRUE)`,
      [rows[0].id]
    );
  }
  return rows[0].id;
}

async function crearSeller(userId) {
  const { rows } = await pool.query(`INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [userId]);
  created.sellerIds.push(rows[0].id);
  return rows[0].id;
}

async function crearStore(nombre) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, external_token) VALUES ($1, true, $2) RETURNING id`,
    [nombre, `token-de-prueba-${Date.now()}-${Math.random()}`]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearAccount(storeId) {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api', $1, true) RETURNING id`,
    [`Account IDOR Test ${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [storeId, rows[0].id]);
  return rows[0].id;
}

async function crearDelivery(storeId, accountId) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (store_id, account_id, nombre_destinatario) VALUES ($1, $2, 'Destinatario de prueba') RETURNING id`,
    [storeId, accountId]
  );
  created.deliveryIds.push(rows[0].id);
  return Number(rows[0].id);
}

const tokenDe = (userId, rol) => jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);

let duenoToken, otroToken, adminToken;
let duenoSellerId;
let storePropio, accountPropia, deliveryPropio;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const duenoUserId = await crearUsuario("SELLER");
  duenoSellerId = await crearSeller(duenoUserId);
  duenoToken = tokenDe(duenoUserId, "SELLER");

  const otroUserId = await crearUsuario("SELLER");
  const otroSellerId = await crearSeller(otroUserId);
  otroToken = tokenDe(otroUserId, "SELLER");

  adminToken = tokenDe(await crearUsuario("ADMIN"), "ADMIN");

  storePropio = await crearStore("Store Propio IDOR Test");
  const storeAjeno = await crearStore("Store Ajeno IDOR Test");
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [duenoSellerId, storePropio]);
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [otroSellerId, storeAjeno]);
  accountPropia = await crearAccount(storePropio);
  deliveryPropio = await crearDelivery(storePropio, accountPropia);

  const app = express();
  app.use(express.json());
  app.use("/v2/stores", verifyToken, storeRoutes);
  app.use("/v2/accounts", verifyToken, accountRoutes);
  app.use("/v2/sellers", verifyToken, sellerRoutes);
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
  await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::bigint[])`, [created.deliveryIds]);
  await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
  await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

async function get(path, token) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
}

// Cada ruta: el SELLER dueño entra, el SELLER ajeno recibe 403 sin datos y el
// ADMIN sigue viendo todo.
const RUTAS = [
  { nombre: "GET /v2/stores/:id", path: () => `/v2/stores/${storePropio}`, campo: "store" },
  { nombre: "GET /v2/stores/:id/seller", path: () => `/v2/stores/${storePropio}/seller`, campo: "sellers" },
  { nombre: "GET /v2/stores/:id/deliveries", path: () => `/v2/stores/${storePropio}/deliveries`, campo: "deliveries" },
  { nombre: "GET /v2/accounts/:id", path: () => `/v2/accounts/${accountPropia}`, campo: "account" },
  { nombre: "GET /v2/accounts/:id/store", path: () => `/v2/accounts/${accountPropia}/store`, campo: "stores" },
  { nombre: "GET /v2/accounts/:id/deliveries", path: () => `/v2/accounts/${accountPropia}/deliveries`, campo: "deliveries" },
  { nombre: "GET /v2/sellers/:id", path: () => `/v2/sellers/${duenoSellerId}`, campo: "seller" },
];

for (const ruta of RUTAS) {
  test(`${ruta.nombre} -- el SELLER dueño entra, otro SELLER recibe 403 y el ADMIN entra`, async (t) => {
    if (!dbAvailable) return t.skip("DB no disponible");
    const propio = await get(ruta.path(), duenoToken);
    assert.equal(propio.status, 200);
    assert.ok(propio.body[ruta.campo], `trae ${ruta.campo}`);

    const ajeno = await get(ruta.path(), otroToken);
    assert.equal(ajeno.status, 403);
    assert.equal(ajeno.body.ok, false);
    assert.equal(ajeno.body[ruta.campo], undefined);

    const admin = await get(ruta.path(), adminToken);
    assert.equal(admin.status, 200);
    assert.ok(admin.body[ruta.campo]);
  });
}

test("los envíos de la tienda y de la cuenta le llegan al dueño", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const path of [`/v2/stores/${storePropio}/deliveries`, `/v2/accounts/${accountPropia}/deliveries`]) {
    const { body } = await get(path, duenoToken);
    assert.ok(body.deliveries.some((d) => Number(d.id) === deliveryPropio), path);
  }
});

test("external_token no sale por /v2/stores/:id, /v2/accounts/:id/store ni /v2/sellers/:id/store, ni al ADMIN", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const pedidos = [
    [`/v2/stores/${storePropio}`, duenoToken, (b) => [b.store]],
    [`/v2/accounts/${accountPropia}/store`, duenoToken, (b) => b.stores],
    [`/v2/accounts/${accountPropia}/store`, adminToken, (b) => b.stores],
    [`/v2/sellers/${duenoSellerId}/store`, duenoToken, (b) => b.stores],
  ];
  for (const [path, token, filas] of pedidos) {
    const { status, body } = await get(path, token);
    assert.equal(status, 200, path);
    const rows = filas(body);
    assert.ok(rows.length > 0 && rows.some((s) => Number(s.id) === storePropio), path);
    for (const s of rows) assert.equal("external_token" in s, false, path);
  }
});
