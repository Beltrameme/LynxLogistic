// POST /v2/deliveries -- alta manual Admin/Seller, ahora atómica y
// completa (Store+Account+precio+lynx_code en un solo request) -- ver
// "LYNX — unificación External API/Admin/Seller". Mismo patrón HTTP real
// que storeExternalApi.test.js/deliveryLabelsPrinting.test.js: monta solo
// verifyToken + el router de /v2/deliveries y le pega con fetch real
// contra lynx_dev.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const deliveryRoutes = require("../current/delivery/delivery");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { deliveryIds: [], storeIds: [], tariffIds: [], accountIds: [], userIds: [], sellerIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function crearTarifa(overrides = {}) {
  const base = { price_caba: 1111, price_gba1: 2222, price_gba2: 3333, price_gba3: 4444, ...overrides };
  const nombre = `TEST-MANUAL-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',$2,$3,$4,$5) RETURNING id`,
    [nombre, base.price_caba, base.price_gba1, base.price_gba2, base.price_gba3]
  );
  created.tariffIds.push(rows[0].id);
  return rows[0].id;
}

async function crearStore({ tarifaId, nombre } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id) VALUES ($1, true, $2) RETURNING id`,
    [nombre || `TEST-MANUAL-STORE-${Date.now()}-${Math.random()}`, tarifaId ?? null]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearAccount({ storeId, active = true, nombre } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('otros',$1,$2) RETURNING id`,
    [nombre || `TEST-MANUAL-ACC-${Date.now()}-${Math.random()}`, active]
  );
  const accountId = rows[0].id;
  created.accountIds.push(accountId);
  if (storeId) {
    await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [storeId, accountId]);
  }
  return accountId;
}

async function crearAdmin() {
  const stamp = Date.now() + Math.random();
  const username = `test-manual-admin-${stamp}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  created.userIds.push(rows[0].id);
  // Como los de prod: desde la tanda 4 (19-nov) crear envíos pide envios.cargar.
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active) VALUES ($1, TRUE, TRUE, TRUE, FALSE, TRUE)`,
    [rows[0].id]
  );
  return jwt.sign({ id: rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

// Seller real, vinculado SOLO a las Stores que se le pasen.
async function crearSeller(storeIds = []) {
  const stamp = Date.now() + Math.random();
  const username = `test-manual-seller-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','SELLER') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  const seller = await pool.query(`INSERT INTO public.seller_data (user_id, active) VALUES ($1, true) RETURNING id`, [userId]);
  const sellerId = seller.rows[0].id;
  created.sellerIds.push(sellerId);
  for (const storeId of storeIds) {
    await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1,$2)`, [sellerId, storeId]);
  }
  const token = jwt.sign({ id: userId, username, rol: "SELLER", active: true }, JWT_SECRET);
  return { userId, sellerId, token };
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const app = express();
  app.use(express.json());
  app.use("/v2/deliveries", verifyToken, deliveryRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.sellerIds.length) {
      await pool.query(`DELETE FROM public.seller_has_stores WHERE seller_id = ANY($1::int[])`, [created.sellerIds]);
      await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
    }
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    if (created.accountIds.length) await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    if (created.tariffIds.length) {
      await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
      await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    }
    await pool.end();
  }
});

let adminToken, tariffId, storeA, storeB, accountA, accountAInactive, accountB, sellerA;

test.before(async () => {
  if (!dbAvailable) return;
  adminToken = await crearAdmin();

  tariffId = await crearTarifa();
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [tariffId]);

  storeA = await crearStore({ tarifaId: tariffId, nombre: "TEST-MANUAL-A" });
  storeB = await crearStore({ tarifaId: tariffId, nombre: "TEST-MANUAL-B" });

  accountA = await crearAccount({ storeId: storeA });
  accountAInactive = await crearAccount({ storeId: storeA, active: false });
  accountB = await crearAccount({ storeId: storeB });

  sellerA = await crearSeller([storeA]);
});

function deliveryBody(overrides = {}) {
  return {
    store_id: storeA,
    account_id: accountA,
    nombre_destinatario: "Juan Pérez",
    direccion: "Av. Siempre Viva 742",
    codigo_postal: "1001",
    localidad: "CABA",
    provincia: "Buenos Aires",
    tipo_envio: "flex",
    ...overrides,
  };
}

async function postDelivery(token, body) {
  const res = await fetch(`${baseUrl}/v2/deliveries`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json() };
}

test("Admin crea Delivery completo: Store+Account+precio+lynx_code en un solo POST", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, deliveryBody());
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.store_id, storeA);
  assert.equal(json.account_id, accountA);
  assert.ok(json.lynx_code);
  assert.equal(json.tier, "CABA");
  assert.equal(json.price, 1111);
  assert.equal(json.currency, "ARS");
  assert.equal(json.cantidad_bultos, 1);
  assert.equal(json.importe_cobranza, null);
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(
    `SELECT d.store_id, d.account_id, d.lynx_code, df.precio_cliente
       FROM public.deliveries d JOIN public.delivery_financials df ON df.delivery_id = d.id
      WHERE d.id = $1`,
    [json.deliveryID]
  );
  assert.equal(Number(db.rows[0].store_id), storeA);
  assert.equal(Number(db.rows[0].account_id), accountA);
  assert.equal(db.rows[0].lynx_code, json.lynx_code);
  assert.equal(Number(db.rows[0].precio_cliente), 1111);
});

test("Seller crea Delivery en su propia Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(sellerA.token, deliveryBody());
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.store_id, storeA);
  created.deliveryIds.push(json.deliveryID);
});

test("Seller: Store ajena -> 403, no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeB]);

  const { res, json } = await postDelivery(sellerA.token, deliveryBody({ store_id: storeB, account_id: accountB }));
  assert.equal(res.status, 403, JSON.stringify(json));

  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeB]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("account_id que no pertenece a la Store es rechazado (400), no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA]);

  const { res, json } = await postDelivery(adminToken, deliveryBody({ account_id: accountB }));
  assert.equal(res.status, 400);
  assert.match(json.error, /account_id/);

  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("account inactiva es rechazada igual que una ajena", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, deliveryBody({ account_id: accountAInactive }));
  assert.equal(res.status, 400);
  assert.match(json.error, /account_id/);
});

test("CP sin cobertura: rechazado (422), no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA]);

  const { res, json } = await postDelivery(adminToken, deliveryBody({ codigo_postal: "9999" }));
  assert.equal(res.status, 422);
  assert.equal(json.covered, false);

  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA]);
  assert.equal(after.rows[0].n, before.rows[0].n, "la transacción no debe dejar nada a medio crear");
});

test("el precio lo resuelve el server, nunca el cliente (precio/costo enviados se ignoran)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, deliveryBody({ price: 1, precio_cliente: 1, costo: 999999 }));
  assert.equal(res.status, 201);
  assert.equal(json.price, 1111, "el precio real es el resuelto server-side, nunca el que mandó el cliente");
  created.deliveryIds.push(json.deliveryID);
});

test("cantidad_bultos inválida (0) es rechazada, no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, deliveryBody({ cantidad_bultos: 0 }));
  assert.equal(res.status, 400);
  assert.match(json.error, /cantidad_bultos/);
});

test("cantidad_bultos=3: se persiste y labelFor() devuelve los 3 bultos con el mismo lynx_code", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, deliveryBody({ cantidad_bultos: 3 }));
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.cantidad_bultos, 3);
  created.deliveryIds.push(json.deliveryID);

  const labels = require("../current/delivery/labelService");
  const label = await labels.labelFor(pool, json.deliveryID);
  assert.equal(label.svgs.length, 3);
  assert.ok(label.svgs.every((s) => s.includes(json.lynx_code)));
});

test("importe_cobranza: se persiste en delivery_financials", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, deliveryBody({ importe_cobranza: 15000 }));
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.importe_cobranza, 15000);
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(`SELECT importe_cobranza FROM public.delivery_financials WHERE delivery_id = $1`, [json.deliveryID]);
  assert.equal(Number(db.rows[0].importe_cobranza), 15000);
});

test("lynx_code: se genera con el mismo ensureCode(), reimprimir no le da una segunda identidad", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(adminToken, deliveryBody());
  created.deliveryIds.push(json.deliveryID);

  const labels = require("../current/delivery/labelService");
  const again = await labels.ensureCode(pool, json.deliveryID);
  assert.equal(again, json.lynx_code);
});

test("sin store_id/account_id: 400, compatibilidad con el contrato nuevo (ya no es opcional)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(adminToken, { nombre_destinatario: "X", direccion: "Y", codigo_postal: "1001" });
  assert.equal(res.status, 400);
  assert.match(json.error, /store_id/);
  assert.match(json.error, /account_id/);
});

test("seguridad: sin token es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(deliveryBody()),
  });
  assert.equal(res.status, 401);
});
