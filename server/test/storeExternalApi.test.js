// Test de integración HTTP end-to-end de la API Externa Lynx V1 (ver
// auditoría "LYNX — Auditoría API Externa Lynx V1"): monta solo
// verifyStoreToken + el router de /v2/store/external (no todo
// server/index.js) y le pega con fetch real. Cubre la cadena completa
// Store External Token -> middleware -> endpoint -> resolvePrice/
// services -> PostgreSQL, igual que lightdata.routes.test.js.
//
// Alcance: SOLO Store External Token / Delivery Lynx. No toca LynxPack/
// Andreani/Correo -- fuera de alcance explícito de esta implementación.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyStoreToken } = require("../auth/middleware");
const externalRoutes = require("../current/seller/external");
const { resolvePrice } = require("../current/tariff");
const zoneService = require("../current/zones/zoneService");
const { checkAndConsume, BUCKET_DEFAULTS } = require("../current/delivery/rateLimitService");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

// IDs creados por este archivo -- nunca determinísticos (evita colisión
// con datos reales de este lynx_dev compartido, ver "LYNX — Auditoría
// integration/mvp-legacy" sobre contaminación por IDs fijos). Se limpian
// en test.after, en orden hijo -> padre.
const created = {
  deliveryIds: [],
  storeIds: [],
  tariffIds: [],
  zoneIds: [],
  accountIds: [],
};

function signStoreToken({ storeId, tarifaId, nombreFantasia = "Store Test", categoria = null }) {
  return jwt.sign(
    { type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, categoria, tarifa_id: tarifaId },
    JWT_SECRET
  );
}

async function crearTarifa(overrides = {}) {
  const base = { price_caba: 1111, price_gba1: 2222, price_gba2: 3333, price_gba3: 4444, ...overrides };
  const nombre = `TEST-EXT-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',$2,$3,$4,$5) RETURNING id`,
    [nombre, base.price_caba, base.price_gba1, base.price_gba2, base.price_gba3]
  );
  const id = rows[0].id;
  created.tariffIds.push(id);
  return id;
}

async function crearStore({ tarifaId, active = true }) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, tarifa_id, active)
     VALUES ($1,'Dirección de prueba 123','1001',$2,$3) RETURNING id`,
    [`Store Test ${Date.now()}-${Math.random()}`, tarifaId, active]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);

  // Fase 1.1: mismo invariante que store.js garantiza al crear una Store
  // real (ver store.js POST /) -- este fixture inserta directo en
  // store_data, así que lo replica a mano para no romper POST /deliveries.
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled)
     SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
    [storeId]
  );

  // Fase 7.2 (simplificación definitiva, 11-nov): auth/middleware.js ya
  // no tiene fallback a texto plano -- el fixture tiene que escribir
  // directamente el hash, nunca external_token, para que el Store Token
  // de este helper autentique de verdad.
  const realToken = signStoreToken({ storeId, tarifaId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, crypto.createHash("sha256").update(realToken, "utf8").digest("hex")]);

  return { storeId, token: realToken };
}

async function crearAccount({ storeId, provider = "api", active = true, nombre }) {
  const displayName = nombre || `Account Test ${Date.now()}-${Math.random()}`;
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ($1,$2,$3) RETURNING id`,
    [provider, displayName, active]
  );
  const accountId = rows[0].id;
  created.accountIds.push(accountId);
  if (storeId) {
    await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [storeId, accountId]);
  }
  return accountId;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const app = express();
  // Mismo límite que index.js en producción (50mb, compartido con otros
  // endpoints que sí necesitan payloads grandes) -- si acá se dejara el
  // default de body-parser (100kb), un body grande nunca llegaría al
  // middleware propio de external.js (MAX_EXTERNAL_PAYLOAD_BYTES, Fase
  // 0.5-C): lo bloquearía antes el parser genérico, con una respuesta
  // distinta a la que la API realmente devuelve en producción.
  app.use(express.json({ limit: "50mb" }));
  app.use("/v2/store/external", verifyStoreToken, externalRoutes);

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
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.tariffIds.length) {
      await pool.query(`DELETE FROM public.tariff_zones WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
      await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
    }
    if (created.zoneIds.length) {
      await pool.query(`DELETE FROM public.zone_postal_codes WHERE zone_id = ANY($1::int[])`, [created.zoneIds]);
    }
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    if (created.accountIds.length) {
      await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = ANY($1::int[])`, [created.accountIds]);
      await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    }
    if (created.zoneIds.length) {
      await pool.query(`DELETE FROM public.zones WHERE id = ANY($1::int[])`, [created.zoneIds]);
    }
    if (created.tariffIds.length) {
      await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    }
    await pool.end();
  }
});

// ---------------------------------------------------------------------
// Fixtures compartidos por todo el archivo: una tarifa con un CP legacy
// (cargado a mano) y un CP que llega vía una Zone vinculada -- igual que
// auditamos que ya conviven en tariff_postal_codes.
// ---------------------------------------------------------------------
let tariffAId, zoneId, storeA, storeB, tariffBId, accountA, accountB;

test.before(async () => {
  if (!dbAvailable) return;

  tariffAId = await crearTarifa({ price_caba: 1111, price_gba1: 2222, price_gba2: 3333, price_gba3: 4444 });

  // CP legacy: cargado a mano, directo en tariff_postal_codes.
  await pool.query(
    `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`,
    [tariffAId]
  );

  // CP vía Zone: se crea la Zone, se le asigna el CP, y se vincula a la
  // tarifa con el MISMO setTariffZones() que usa la pantalla real -- no
  // se inserta nada a mano en tariff_postal_codes, para probar la
  // sincronización real, no una simulación de ella.
  const zoneNombre = `TEST-EXT-ZONA-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const zoneRes = await pool.query(
    `INSERT INTO public.zones (name, created_by) VALUES ($1,'test') RETURNING id`,
    [zoneNombre]
  );
  zoneId = zoneRes.rows[0].id;
  created.zoneIds.push(zoneId);
  await pool.query(`INSERT INTO public.zone_postal_codes (zone_id, postal_code) VALUES ($1,'1002')`, [zoneId]);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await zoneService.setTariffZones(client, tariffAId, [{ zone_id: zoneId, tier: "GBA1" }]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  storeA = await crearStore({ tarifaId: tariffAId });
  accountA = await crearAccount({ storeId: storeA.storeId, provider: "api", nombre: "Account A" });

  tariffBId = await crearTarifa({ price_caba: 9191, price_gba1: 9292, price_gba2: 9393, price_gba3: 9494 });
  await pool.query(
    `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`,
    [tariffBId]
  );
  storeB = await crearStore({ tarifaId: tariffBId });
  accountB = await crearAccount({ storeId: storeB.storeId, provider: "api", nombre: "Account B" });
});

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

function freshIdemKey() {
  return `test-idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Idempotency-Key es obligatoria (decisión de producto confirmada 06/10):
// por default cada llamada manda una clave fresca distinta, para que los
// tests de CREATE/GET/LABEL/external_reference no se pisen entre sí sin
// querer. idempotencyKey: null la omite a propósito (test de validación).
async function postDelivery(token, body, { idempotencyKey = freshIdemKey() } = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...authHeaders(token),
    ...(idempotencyKey !== null ? { "Idempotency-Key": idempotencyKey } : {}),
  };
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { res, json: await res.json() };
}

// ---------------------------------------------------------------------
// PRICE RESOLVER (función directa, no HTTP)
// ---------------------------------------------------------------------

test("resolvePrice: CP CABA cargado a mano (legacy)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r = await resolvePrice(pool, tariffAId, "1001");
  assert.equal(r.covered, true);
  assert.equal(r.tier, "CABA");
  assert.equal(r.price, 1111);
  assert.equal(r.currency, "ARS");
});

test("resolvePrice: CP GBA1 que llega vía Zone vinculada (modelo nuevo)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r = await resolvePrice(pool, tariffAId, "1002");
  assert.equal(r.covered, true, "el CP de la Zone debe resolver igual que uno cargado a mano");
  assert.equal(r.tier, "GBA1");
  assert.equal(r.price, 2222);
});

test("resolvePrice: CP sin cobertura", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r = await resolvePrice(pool, tariffAId, "9999");
  assert.equal(r.covered, false);
  assert.equal(r.postal_code, "9999");
});

// ---------------------------------------------------------------------
// QUOTE
// ---------------------------------------------------------------------

test("POST /quote: CP cubierto devuelve covered/tier/price/currency", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(storeA.token) },
    body: JSON.stringify({ postal_code: "1001" }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.covered, true);
  assert.equal(json.postal_code, "1001");
  assert.equal(json.tier, "CABA");
  assert.equal(json.price, 1111);
  assert.equal(json.currency, "ARS");
});

test("POST /quote: usa la tarifa ACTUAL de store_data, no el tarifa_id congelado en el JWT", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  // El token de storeA fue firmado con tarifa_id = tariffAId. Se cambia la
  // tarifa de la Store en DB SIN reemitir el token -- exactamente el
  // escenario que la auditoría marcó como riesgo (FASE 2).
  await pool.query(`UPDATE public.store_data SET tarifa_id = $2 WHERE id = $1`, [storeA.storeId, tariffBId]);

  try {
    const res = await fetch(`${baseUrl}/v2/store/external/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(storeA.token) },
      body: JSON.stringify({ postal_code: "1001" }),
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.price, 9191, "debe cotizar con tariffB (la tarifa actual en DB), no con tariffA (la del JWT)");
  } finally {
    await pool.query(`UPDATE public.store_data SET tarifa_id = $2 WHERE id = $1`, [storeA.storeId, tariffAId]);
  }
});

test("POST /quote: CP sin cobertura devuelve covered:false", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(storeA.token) },
    body: JSON.stringify({ postal_code: "9999" }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.covered, false);
  assert.equal(json.postal_code, "9999");
});

// ---------------------------------------------------------------------
// CREATE
// ---------------------------------------------------------------------

// account_id default = accountA (vinculada a storeA) -- los tests que
// posteen con storeB deben pasar account_id explícito (accountB), igual
// que en producción: el integrador siempre elige la Account, nunca hay
// default implícito server-side.
function deliveryBody(overrides = {}) {
  return {
    account_id: accountA,
    nombre_destinatario: "Juan Pérez",
    direccion: "Av. Siempre Viva 742",
    codigo_postal: "1001",
    localidad: "CABA",
    tipo_envio: "estandar",
    ...overrides,
  };
}

test("POST /deliveries: sin Idempotency-Key responde 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { res, json } = await postDelivery(storeA.token, deliveryBody(), { idempotencyKey: null });
  assert.equal(res.status, 400);
  assert.match(json.error, /Idempotency-Key/);
});

test("POST /deliveries: crea el Delivery con store_id del token y persiste el precio resuelto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { res, json } = await postDelivery(storeA.token, deliveryBody());
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.store_id, storeA.storeId);
  assert.equal(json.tier, "CABA");
  assert.equal(json.price, 1111);
  assert.ok(json.lynx_code);
  assert.equal(json.label_url, `/v2/store/external/deliveries/${json.deliveryID}/label`);

  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(
    `SELECT store_id, precio_cliente FROM public.deliveries d JOIN public.delivery_financials df ON df.delivery_id = d.id WHERE d.id = $1`,
    [json.deliveryID]
  );
  assert.equal(Number(db.rows[0].store_id), storeA.storeId);
  assert.equal(Number(db.rows[0].precio_cliente), 1111, "el precio persistido debe ser el que resolvió el server, no uno enviado por el cliente");
});

test("POST /deliveries: el precio persistido coincide exactamente con /quote para el mismo CP", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const quoteRes = await fetch(`${baseUrl}/v2/store/external/quote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(storeA.token) },
    body: JSON.stringify({ postal_code: "1002" }),
  });
  const quote = await quoteRes.json();

  const { json: created_ } = await postDelivery(storeA.token, deliveryBody({ codigo_postal: "1002" }));
  created.deliveryIds.push(created_.deliveryID);

  assert.equal(created_.price, quote.price);
  assert.equal(created_.tier, quote.tier);
});

test("POST /deliveries: el cliente no puede forzar el precio (campo ignorado)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { res, json } = await postDelivery(storeA.token, deliveryBody({ precio_cliente: 1, price: 1, total: 999999 }));
  assert.equal(res.status, 201);
  assert.equal(json.price, 1111, "el precio real es el resuelto server-side, nunca el que mandó el cliente");
  created.deliveryIds.push(json.deliveryID);
});

test("POST /deliveries: sin cobertura NO crea el Delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);

  const { res, json } = await postDelivery(storeA.token, deliveryBody({ codigo_postal: "9999" }));
  assert.equal(res.status, 422);
  assert.equal(json.covered, false);

  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n, "no debe haberse insertado ningún Delivery nuevo");
});

test("POST /deliveries: valida campos obligatorios (destinatario/dirección/CP)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  // Lleva Idempotency-Key válida a propósito -- este test aísla
  // exclusivamente la validación de campos del cuerpo, no la del header
  // (esa tiene su propio test: "sin Idempotency-Key responde 400").
  const { res, json } = await postDelivery(storeA.token, { localidad: "CABA" });
  assert.equal(res.status, 400);
  assert.match(json.error, /nombre_destinatario/);
  assert.match(json.error, /direccion/);
  assert.match(json.error, /código postal/);
});

// ---------------------------------------------------------------------
// CAMPOS NUEVOS: telefono_destinatario / cantidad_bultos / importe_cobranza
// / provincia (ver "LYNX — cambio mínimo External API/etiquetas")
// ---------------------------------------------------------------------

test("compatibilidad retroactiva: sin los campos nuevos, cantidad_bultos default 1 y el resto queda null", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { res, json } = await postDelivery(storeA.token, deliveryBody());
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.cantidad_bultos, 1, "un integrador que no manda cantidad_bultos sigue creando un envío de 1 bulto");
  assert.equal(json.telefono_destinatario, null);
  assert.equal(json.importe_cobranza, null);
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(
    `SELECT cantidad_bultos, telefono_destinatario FROM public.deliveries WHERE id = $1`,
    [json.deliveryID]
  );
  assert.equal(db.rows[0].cantidad_bultos, 1);
  assert.equal(db.rows[0].telefono_destinatario, null);
});

test("teléfono y provincia: se persisten cuando el integrador los manda", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { res, json } = await postDelivery(
    storeA.token,
    deliveryBody({ telefono_destinatario: "+54 11 5555-1234", provincia: "Buenos Aires" })
  );
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.telefono_destinatario, "+54 11 5555-1234");
  assert.equal(json.provincia, "Buenos Aires");
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(`SELECT telefono_destinatario, provincia FROM public.deliveries WHERE id = $1`, [json.deliveryID]);
  assert.equal(db.rows[0].telefono_destinatario, "+54 11 5555-1234");
  assert.equal(db.rows[0].provincia, "Buenos Aires");
});

test("cantidad_bultos inválida (0, negativa, no entera) es rechazada con 400, no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);

  for (const invalido of [0, -1, 1.5, "no-numero"]) {
    const { res, json } = await postDelivery(storeA.token, deliveryBody({ cantidad_bultos: invalido }));
    assert.equal(res.status, 400, `cantidad_bultos=${invalido} debe rechazarse`);
    assert.match(json.error, /cantidad_bultos/);
  }

  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n, "ningún Delivery debe haberse creado con cantidad_bultos inválida");
});

test("cantidad_bultos=3: se persiste y se refleja en la respuesta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ cantidad_bultos: 3 }));
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.cantidad_bultos, 3);
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(`SELECT cantidad_bultos FROM public.deliveries WHERE id = $1`, [json.deliveryID]);
  assert.equal(db.rows[0].cantidad_bultos, 3);
});

test("importe_cobranza: se persiste en delivery_financials (numeric), nunca en deliveries", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ importe_cobranza: 15000 }));
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.importe_cobranza, 15000);
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(`SELECT importe_cobranza FROM public.delivery_financials WHERE delivery_id = $1`, [json.deliveryID]);
  assert.equal(Number(db.rows[0].importe_cobranza), 15000);
});

test("importe_cobranza negativo es rechazado con 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ importe_cobranza: -500 }));
  assert.equal(res.status, 400);
  assert.match(json.error, /importe_cobranza/);
});

// ---------------------------------------------------------------------
// ACCOUNT (ver auditoría "LYNX — External API / Store-Account")
// ---------------------------------------------------------------------

test("GET /accounts: devuelve solo las Accounts vinculadas a esta Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/accounts`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(json.accounts.some((a) => Number(a.id) === accountA));
  assert.ok(!json.accounts.some((a) => Number(a.id) === accountB), "no debe traer Accounts de otra Store");
  assert.ok(json.accounts.every((a) => "provider" in a && "name" in a && !("external_token" in a)));
});

test("POST /deliveries: sin account_id responde 400, no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);

  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: undefined }));
  assert.equal(res.status, 400);
  assert.match(json.error, /account_id/);

  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("POST /deliveries: account_id que no pertenece a esta Store es rechazado (400), sin revelar si existe en otra Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountB }));
  assert.equal(res.status, 400);
  assert.match(json.error, /account_id/);
  assert.doesNotMatch(json.error, /Store B|otra tienda/i);
});

test("POST /deliveries: account_id inexistente es rechazado igual que uno ajeno", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody({ account_id: 999999999 }));
  assert.equal(res.status, 400);
});

test("POST /deliveries: persiste account_id y lo devuelve en la respuesta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody());
  assert.equal(res.status, 201);
  assert.equal(json.account_id, accountA);
  created.deliveryIds.push(json.deliveryID);

  const db = await pool.query(`SELECT account_id FROM public.deliveries WHERE id = $1`, [json.deliveryID]);
  assert.equal(Number(db.rows[0].account_id), accountA);
});

test("idempotencia: la misma Idempotency-Key en DOS Accounts distintas de la MISMA Store no colisiona", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const accountA2 = await crearAccount({ storeId: storeA.storeId, provider: "woocommerce", nombre: "Account A2" });
  const idemKey = freshIdemKey();

  const { res: res1, json: json1 } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA }), { idempotencyKey: idemKey });
  assert.equal(res1.status, 201);
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA2 }), { idempotencyKey: idemKey });
  assert.equal(res2.status, 201, "misma key, otra Account de la misma Store -> debe crear un Delivery distinto, no un replay");
  assert.notEqual(json2.deliveryID, json1.deliveryID);
  created.deliveryIds.push(json2.deliveryID);
});

test("external_reference: la misma referencia en DOS Accounts distintas de la MISMA Store no colisiona", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const accountA3 = await crearAccount({ storeId: storeA.storeId, provider: "woocommerce", nombre: "Account A3" });
  const ref = `PEDIDO-TEST-MULTI-ACCOUNT-${Date.now()}`;

  const { res: res1, json: json1 } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, external_reference: ref }));
  assert.equal(res1.status, 201);
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA3, external_reference: ref }));
  assert.equal(res2.status, 201, "misma referencia, otra Account de la misma Store -> no debe chocar");
  created.deliveryIds.push(json2.deliveryID);
});

// ---------------------------------------------------------------------
// GET DELIVERY
// ---------------------------------------------------------------------

test("GET /deliveries/:id: la Store propietaria lo consulta correctamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}`, {
    headers: authHeaders(storeA.token),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.delivery.id, createdDelivery.deliveryID);
  assert.equal(json.delivery.nombre_destinatario, "Juan Pérez");
  assert.equal(json.delivery.price, 1111);
});

test("GET /deliveries/:id: una Store ajena recibe 404 (nunca revela existencia)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}`, {
    headers: authHeaders(storeB.token),
  });
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------
// LABEL
// ---------------------------------------------------------------------

test("GET /deliveries/:id/label: la Store propietaria descarga el SVG", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeA.token),
  });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.match(body, /^<svg/);
});

test("GET /deliveries/:id/label: una Store ajena recibe 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeB.token),
  });
  assert.equal(res.status, 404);
});

// Ver "LYNX — etiquetas, corrección de criterio visual": con 1 solo bulto
// el badge "BULTO x/N" se OCULTA (decisión explícita del usuario, pisa la
// elección anterior de mostrar siempre "BULTO 1/1") -- solo se vuelve
// visible cuando cantidad_bultos > 1.
test("GET /deliveries/:id/label: 1 bulto -> 1 etiqueta, SIN badge de bulto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeA.token),
  });
  const svg = await res.text();
  assert.equal(res.status, 200);
  assert.doesNotMatch(svg, /BULTO/);
});

test("cantidad_bultos=3: 3 etiquetas, mismo lynx_code/QR en las tres, solo cambia BULTO x/3", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody({ cantidad_bultos: 3 }));
  created.deliveryIds.push(createdDelivery.deliveryID);
  const code = createdDelivery.lynx_code;
  assert.ok(code);

  const svgs = [];
  for (const bulto of [1, 2, 3]) {
    const res = await fetch(
      `${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label?bulto=${bulto}`,
      { headers: authHeaders(storeA.token) }
    );
    assert.equal(res.status, 200);
    const svg = await res.text();
    assert.match(svg, /^<svg/);
    assert.match(svg, new RegExp(`BULTO ${bulto}/3`), `debe mostrar BULTO ${bulto}/3`);
    assert.ok(svg.includes(code), "las tres etiquetas comparten el mismo lynx_code");
    svgs.push(svg);
  }

  // Mismo QR (mismo payload codificado) en las tres -- nunca se crea un
  // segundo código ni un segundo QR por tener varios bultos.
  const qrModuleCounts = svgs.map((s) => (s.match(/<rect/g) || []).length);
  assert.ok(qrModuleCounts.every((n) => n === qrModuleCounts[0]), "el QR (misma cantidad de módulos) es idéntico en los 3 bultos");
});

test("importe_cobranza ausente: la etiqueta NO muestra COBRAR", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeA.token),
  });
  const svg = await res.text();
  assert.doesNotMatch(svg, /COBRAR/);
});

test("importe_cobranza positivo: la etiqueta muestra COBRAR con el monto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody({ importe_cobranza: 25000 }));
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeA.token),
  });
  const svg = await res.text();
  assert.match(svg, /COBRAR/);
  assert.match(svg, /25\.000/);
});

test("zona: CP cubierto por la tarifa de la Store muestra la banda de zona (CABA)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody({ codigo_postal: "1001" }));
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeA.token),
  });
  const svg = await res.text();
  assert.match(svg, />CABA</, "debe mostrar la zona resuelta vía resolvePrice, igual que /quote");
});

// ---------------------------------------------------------------------
// LABEL ?format= (thermal/a4) -- descarga para integradores (ver "LYNX --
// A4 no funciona / endpoint de etiqueta para integradores"). Sin `format`
// el comportamiento es EXACTAMENTE el de siempre (SVG crudo) -- eso ya lo
// cubren los tests de arriba; acá solo lo nuevo.
// ---------------------------------------------------------------------

test("GET /deliveries/:id/label sin format: sigue devolviendo el SVG crudo de siempre (compatibilidad)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label`, {
    headers: authHeaders(storeA.token),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  const body = await res.text();
  assert.match(body, /^<svg/);
});

test("GET /deliveries/:id/label?format=thermal: documento descargable con los N bultos, mismo lynx_code", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody({ cantidad_bultos: 3 }));
  created.deliveryIds.push(createdDelivery.deliveryID);
  const code = createdDelivery.lynx_code;

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label?format=thermal`, {
    headers: authHeaders(storeA.token),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("content-disposition"), `attachment; filename="etiqueta-${code}-thermal.html"`);
  const html = await res.text();
  assert.equal((html.match(/class="label-page"/g) || []).length, 3, "los 3 bultos, nunca uno solo");
  assert.equal((html.match(/viewBox="0 0 400 600"/g) || []).length, 3, "usa el renderer térmico, no el A4");
  assert.match(html, /BULTO 1\/3/);
  assert.match(html, /BULTO 2\/3/);
  assert.match(html, /BULTO 3\/3/);
  assert.ok(html.includes(`@page { size: 100mm 150mm`), "CSS de página 100x150, no A4");
});

test("GET /deliveries/:id/label?format=a4: documento descargable con los N bultos, layout A4 real (no la térmica escalada)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody({ cantidad_bultos: 3 }));
  created.deliveryIds.push(createdDelivery.deliveryID);
  const code = createdDelivery.lynx_code;

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label?format=a4`, {
    headers: authHeaders(storeA.token),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("content-disposition"), `attachment; filename="etiqueta-${code}-a4.html"`);
  const html = await res.text();
  assert.equal((html.match(/class="label-cell"/g) || []).length, 3, "los 3 bultos, nunca uno solo");
  assert.equal((html.match(/viewBox="0 0 540 210"/g) || []).length, 3, "usa renderA4Cell, no la térmica estirada (bug corregido)");
  assert.doesNotMatch(html, /viewBox="0 0 400 600"/, "nunca debe colarse una térmica en el documento A4");
  assert.ok(html.includes("@page { size: A4"), "CSS de página A4");
});

test("GET /deliveries/:id/label?format=a4: 1 bulto -> 1 celda", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label?format=a4`, {
    headers: authHeaders(storeA.token),
  });
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.equal((html.match(/class="label-cell"/g) || []).length, 1);
});

test("GET /deliveries/:id/label?format=pdf: formato inválido responde 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label?format=pdf`, {
    headers: authHeaders(storeA.token),
  });
  const json = await res.json();
  assert.equal(res.status, 400);
  assert.match(json.error, /format inválido/);
});

test("GET /deliveries/:id/label?format=a4: una Store ajena recibe 404 (mismo aislamiento que el formato de siempre)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: createdDelivery } = await postDelivery(storeA.token, deliveryBody());
  created.deliveryIds.push(createdDelivery.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/label?format=a4`, {
    headers: authHeaders(storeB.token),
  });
  assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------
// IDEMPOTENCIA
// ---------------------------------------------------------------------

test("POST /deliveries: la misma Idempotency-Key repetida no duplica el Delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const idemKey = freshIdemKey();
  const body = deliveryBody();

  const { res: res1, json: json1 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res1.status, 201);
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res2.status, 200, "el reintento no debe crear un segundo Delivery");
  assert.equal(json2.delivery.id, json1.deliveryID);

  const count = await pool.query(
    `SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1 AND idempotency_key = $2`,
    [storeA.storeId, idemKey]
  );
  assert.equal(count.rows[0].n, 1);
});

// -- Cierre de Fase 0: Idempotency-Key reusada con un payload DISTINTO --

test("Fase 0 / idempotencia: misma Idempotency-Key con payload semánticamente distinto -> 409, sin crear ni modificar nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const idemKey = freshIdemKey();
  const { res: res1, json: json1 } = await postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Juan Pérez" }), { idempotencyKey: idemKey });
  assert.equal(res1.status, 201);
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Otra Persona Distinta" }), { idempotencyKey: idemKey });
  assert.equal(res2.status, 409);
  assert.match(json2.error, /distinto/i);

  // Nada se tocó: sigue existiendo solo el original, con su destinatario original.
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1 AND idempotency_key = $2`, [storeA.storeId, idemKey]);
  assert.equal(rows[0].n, 1);
  const check = await pool.query(`SELECT nombre_destinatario FROM public.deliveries WHERE id = $1`, [json1.deliveryID]);
  assert.equal(check.rows[0].nombre_destinatario, "Juan Pérez");
});

test("Fase 0 / idempotencia: mismo payload, misma clave -> sigue siendo 200 legítimo, no 409 (no falsos positivos)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const idemKey = freshIdemKey();
  const body = deliveryBody({ nombre_destinatario: "Idéntico Dos Veces" });
  const { res: res1, json: json1 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res1.status, 201);
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res2.status, 200);
  assert.equal(json2.delivery.id, json1.deliveryID);
});

test("Fase 0 / idempotencia: registro sin fingerprint persistido (anterior a este cambio) preserva el reintento legítimo y lo completa para el futuro", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const idemKey = freshIdemKey();
  const { json: json1 } = await postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Legacy Sin Fingerprint" }), { idempotencyKey: idemKey });
  created.deliveryIds.push(json1.deliveryID);
  // Simula una fila creada ANTES de este cambio: nunca tuvo fingerprint.
  await pool.query(`UPDATE public.deliveries SET idempotency_fingerprint = NULL WHERE id = $1`, [json1.deliveryID]);

  // Reintento con el payload original: política de compatibilidad -- sin
  // fingerprint para comparar, se trata como legítimo (no rompe lo que ya
  // funcionaba), y de paso se completa el fingerprint.
  const { res: res2, json: json2 } = await postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Legacy Sin Fingerprint" }), { idempotencyKey: idemKey });
  assert.equal(res2.status, 200);
  assert.equal(json2.delivery.id, json1.deliveryID);

  const filled = await pool.query(`SELECT idempotency_fingerprint FROM public.deliveries WHERE id = $1`, [json1.deliveryID]);
  assert.ok(filled.rows[0].idempotency_fingerprint, "debe quedar completado para detectar un futuro payload distinto");

  // Un reintento posterior con payload distinto SÍ se detecta ahora.
  const { res: res3, json: json3 } = await postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Payload Distinto Después Del Backfill" }), { idempotencyKey: idemKey });
  assert.equal(res3.status, 409);
  assert.match(json3.error, /distinto/i);
});

test("Fase 0 / idempotencia: dos altas concurrentes con la misma clave y payloads DISTINTOS -- una 201, la otra 409, nunca dos 201 ni un crash", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const idemKey = freshIdemKey();
  const [a, b] = await Promise.all([
    postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Concurrente A" }), { idempotencyKey: idemKey }),
    postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "Concurrente B" }), { idempotencyKey: idemKey }),
  ]);
  const statuses = [a.res.status, b.res.status].sort();
  assert.deepEqual(statuses, [201, 409], "una debe crear, la otra debe ver el conflicto -- nunca dos 201");

  const winner = a.res.status === 201 ? a.json : b.json;
  created.deliveryIds.push(winner.deliveryID);

  const count = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1 AND idempotency_key = $2`, [storeA.storeId, idemKey]);
  assert.equal(count.rows[0].n, 1, "nunca se crea un segundo Delivery, ni con payloads distintos");
});

// ---------------------------------------------------------------------
// EXTERNAL_REFERENCE
// ---------------------------------------------------------------------

test("external_reference: persiste y se puede buscar vía GET /deliveries?external_reference=", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const ref = `PEDIDO-TEST-${Date.now()}`;
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ external_reference: ref }));
  assert.equal(res.status, 201);
  assert.equal(json.external_reference, ref);
  created.deliveryIds.push(json.deliveryID);

  const listRes = await fetch(
    `${baseUrl}/v2/store/external/deliveries?external_reference=${encodeURIComponent(ref)}`,
    { headers: authHeaders(storeA.token) }
  );
  const list = await listRes.json();
  assert.equal(listRes.status, 200);
  assert.equal(list.deliveries.length, 1);
  assert.equal(list.deliveries[0].id, json.deliveryID);
});

test("external_reference: no se duplica dentro de la misma Store (409)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const ref = `PEDIDO-TEST-DUP-${Date.now()}`;
  // Idempotency-Key distinta en cada request a propósito: así el 409 prueba
  // la restricción de external_reference, no el camino de replay idempotente.
  const { res: res1, json: json1 } = await postDelivery(storeA.token, deliveryBody({ external_reference: ref }));
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2 } = await postDelivery(storeA.token, deliveryBody({ external_reference: ref }));
  assert.equal(res2.status, 409);
});

test("external_reference: dos Stores distintas pueden usar la misma referencia sin conflicto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const ref = `PEDIDO-TEST-SHARED-${Date.now()}`;

  const { res: resA, json: jsonA } = await postDelivery(storeA.token, deliveryBody({ external_reference: ref }));
  assert.equal(resA.status, 201);
  created.deliveryIds.push(jsonA.deliveryID);

  const { res: resB, json: jsonB } = await postDelivery(storeB.token, deliveryBody({ account_id: accountB, external_reference: ref }));
  assert.equal(resB.status, 201, "la misma referencia en otra Store no debe chocar");
  created.deliveryIds.push(jsonB.deliveryID);
});

// ---------------------------------------------------------------------
// AUTH / AISLAMIENTO
// ---------------------------------------------------------------------

test("auth: token válido accede normalmente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(storeA.token) });
  assert.equal(res.status, 200);
});

test("auth: token inválido/malformado es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders("esto-no-es-un-jwt") });
  assert.equal(res.status, 401);
});

test("auth: token revocado (no coincide con external_token en DB) es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const nuevaTarifaId = await crearTarifa();
  const temp = await crearStore({ tarifaId: nuevaTarifaId });
  const tokenViejo = temp.token;

  // Simula POST /:id/external-token (regenerar): se pisa external_token_hash
  // con uno nuevo sin que el viejo haya dejado de circular (Fase 7.2: la
  // única columna que autenticación lee es el hash).
  const tokenNuevo = signStoreToken({ storeId: temp.storeId, tarifaId: nuevaTarifaId, nombreFantasia: "otro" });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [temp.storeId, crypto.createHash("sha256").update(tokenNuevo, "utf8").digest("hex")]);

  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(tokenViejo) });
  assert.equal(res.status, 401, "el token reemplazado por una regeneración debe quedar rechazado");
});

test("auth: external_token almacenado con longitud distinta al token enviado es rechazado (rama de guarda de timingSafeEqual)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const tarifaId = await crearTarifa();
  const temp = await crearStore({ tarifaId });

  // El token que se envía está correctamente firmado (pasa jwt.verify), pero
  // lo que quedó guardado en store_data.external_token_hash tiene otro
  // largo -- timingSafeEqual lanzaría si se le pasan buffers de distinta
  // longitud, así que verifyStoreToken debe cortar en la guarda de
  // longitud, nunca llegar a invocarlo con buffers desparejos.
  const hashOf = (t) => crypto.createHash("sha256").update(t, "utf8").digest("hex");
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [
    temp.storeId,
    hashOf(temp.token) + "ab",
  ]);
  t.after(async () => {
    await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [temp.storeId, hashOf(temp.token)]);
  });

  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(temp.token) });
  assert.equal(res.status, 401);
});

test("auth: Store inactiva es rechazada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const inactiveTariffId = await crearTarifa();
  const inactive = await crearStore({ tarifaId: inactiveTariffId, active: false });

  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(inactive.token) });
  assert.equal(res.status, 403);
});

test("aislamiento: Store A no puede listar/consultar/descargar nada de Store B", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const { json: deliveryB } = await postDelivery(storeB.token, deliveryBody({ account_id: accountB }));
  created.deliveryIds.push(deliveryB.deliveryID);

  const list = await fetch(`${baseUrl}/v2/store/external/deliveries`, { headers: authHeaders(storeA.token) });
  const listJson = await list.json();
  assert.ok(
    !listJson.deliveries.some((d) => Number(d.id) === deliveryB.deliveryID),
    "el listado de Store A no debe incluir deliveries de Store B"
  );

  const get = await fetch(`${baseUrl}/v2/store/external/deliveries/${deliveryB.deliveryID}`, { headers: authHeaders(storeA.token) });
  assert.equal(get.status, 404);

  const label = await fetch(`${baseUrl}/v2/store/external/deliveries/${deliveryB.deliveryID}/label`, { headers: authHeaders(storeA.token) });
  assert.equal(label.status, 404);
});

// ---------------------------------------------------------------------
// COMPATIBILIDAD (endpoints existentes, sin cambios de contrato)
// ---------------------------------------------------------------------

test("compatibilidad: GET /tariffs sigue funcionando igual que antes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(json.tariff);
  assert.ok(json.tariff.postal_codes);
});

test("compatibilidad: GET /deliveries sin filtro sigue listando todo, igual que antes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(json.deliveries));
});

// ---------------------------------------------------------------------
// FASE 0 -- ver "LYNX — Master Plan: External API 2.0" y el plan separado
// "Cierre operativo External API · Perfectto — Fase 0".
// ---------------------------------------------------------------------

async function setOpsStatus(deliveryId, opsStatus) {
  await pool.query(`UPDATE public.delivery_status SET ops_status = $2 WHERE delivery_id = $1`, [deliveryId, opsStatus]);
}

async function crearDeliveryEntered(overrides = {}) {
  const { json } = await postDelivery(storeA.token, deliveryBody(overrides));
  created.deliveryIds.push(json.deliveryID);
  return json.deliveryID;
}

async function cancelHttp(token, deliveryId, { reason } = {}) {
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${deliveryId}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(reason !== undefined ? { reason } : {}),
  });
  return { res, json: await res.json() };
}

// -- 4.1 Tarifas: token con tarifa_id congelada en null sigue funcionando --

test("Fase 0 / tarifas: token firmado con tarifa_id:null sigue devolviendo la tarifa vigente de la Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // verifyStoreToken (Fase 7.2, sin fallback legacy) exige coincidencia
  // exacta contra el HASH de store_data.external_token_hash -- para
  // simular el token "viejo" real de Perfectto (vigente, pero firmado
  // cuando la tarifa era otra), hay que escribir el hash de ESE token
  // específico, no el de storeA.token. Se restaura al hash real de
  // storeA al final para no afectar el resto de los tests de este archivo.
  const staleToken = signStoreToken({ storeId: storeA.storeId, tarifaId: null });
  const hashOf = (t) => crypto.createHash("sha256").update(t, "utf8").digest("hex");
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeA.storeId, hashOf(staleToken)]);
  t.after(async () => {
    await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeA.storeId, hashOf(storeA.token)]);
  });

  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(staleToken) });
  const json = await res.json();
  assert.equal(res.status, 200, "no debe depender de la tarifa congelada en el JWT");
  assert.equal(json.tariff.id, tariffAId);
});

test("Fase 0 / tarifas: Store sin tarifa asignada sigue devolviendo 404 con el token en vivo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeSinTarifa = await crearStore({ tarifaId: null });
  const res = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(storeSinTarifa.token) });
  assert.equal(res.status, 404);
});

// -- 4.2 Estados públicos --

test("Fase 0 / estados: ENTERED sin etiqueta impresa es READY_TO_PRINT", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.equal(json.delivery.public_status, "READY_TO_PRINT");
  assert.equal(json.delivery.label_printed_at, null);
});

test("Fase 0 / estados: ENTERED con etiqueta impresa es TO_PICKUP, sin inventar una transición de ops_status", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  await pool.query(`UPDATE public.delivery_status SET label_printed_at = NOW() WHERE delivery_id = $1`, [id]);
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.equal(json.delivery.public_status, "TO_PICKUP");
  assert.ok(json.delivery.label_printed_at);
  // La columna real no cambió -- la impresión nunca es una transición de ops_status.
  const { rows } = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id]);
  assert.equal(rows[0].ops_status, "ENTERED");
});

test("Etapa C: la primera vez que se baja la etiqueta por la API pasa a TO_PICKUP; volver a bajarla no cambia nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  await pool.query(`DELETE FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id]);

  const r1 = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}/label`, { headers: authHeaders(storeA.token) });
  assert.equal(r1.status, 200);
  await r1.text();
  const a = (await pool.query(
    `SELECT ds.ops_status, ds.label_printed_at,
            (SELECT count(*)::int FROM public.delivery_webhook_pending w WHERE w.delivery_id = ds.delivery_id) AS pend,
            (SELECT count(*)::int FROM public.delivery_ops_events e WHERE e.delivery_id = ds.delivery_id) AS eventos
       FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];
  assert.ok(a.label_printed_at, "queda marcada");
  assert.equal(a.ops_status, "ENTERED", "no es una transición operativa");
  assert.equal(a.pend, 1, "encola el aviso");

  const get = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}`, { headers: authHeaders(storeA.token) });
  assert.equal((await get.json()).delivery.public_status, "TO_PICKUP");

  await pool.query(`DELETE FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id]);
  const r2 = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}/label?format=thermal`, { headers: authHeaders(storeA.token) });
  assert.equal(r2.status, 200);
  await r2.text();
  const b = (await pool.query(
    `SELECT ds.label_printed_at,
            (SELECT count(*)::int FROM public.delivery_webhook_pending w WHERE w.delivery_id = ds.delivery_id) AS pend,
            (SELECT count(*)::int FROM public.delivery_ops_events e WHERE e.delivery_id = ds.delivery_id) AS eventos
       FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];
  assert.equal(b.label_printed_at.getTime(), a.label_printed_at.getTime(), "la fecha de la primera vez no se pisa");
  assert.equal(b.pend, 0, "no encola un segundo aviso");
  assert.equal(b.eventos, a.eventos, "ningún evento operativo nuevo");
});

const PUBLIC_STATUS_CASES = [
  ["COLLECTED", "PICKED_UP"],
  ["ARRIVED_WAREHOUSE", "PICKED_UP"],
  ["SHELVED", "PICKED_UP"],
  ["ASSIGNED_TO_ROUTE", "ASSIGNED"],
  ["OUT_FOR_DELIVERY", "OUT_FOR_DELIVERY"],
  ["DELIVERED", "DELIVERED"],
  // Integración con el MVP operativo (Problema A): forzar NOT_DELIVERED sin
  // ningún resultado real de reparto es exactamente "se cerró/canceló el
  // recorrido con el paquete todavía retirado" (ops.leaveRoute) -- custodia
  // sigue con el chofer, nunca hubo un intento. El público más fiel que ya
  // existe en el catálogo es OUT_FOR_DELIVERY, no FAILED_ATTEMPT (ver el
  // test dedicado más abajo para el caso CON intento real).
  ["NOT_DELIVERED", "OUT_FOR_DELIVERY"],
  ["CANCELLED", "CANCELLED"],
];

for (const [opsStatus, expectedPublic] of PUBLIC_STATUS_CASES) {
  test(`Fase 0 / estados: ops_status ${opsStatus} se expone como public_status ${expectedPublic}`, async (t) => {
    if (!dbAvailable) return t.skip("DB no disponible");
    const id = await crearDeliveryEntered();
    await setOpsStatus(id, opsStatus);
    const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}`, { headers: authHeaders(storeA.token) });
    const json = await res.json();
    assert.equal(json.delivery.public_status, expectedPublic);
    // Compatibilidad: status/substatus legacy siguen ahí, sin tocar.
    assert.ok("status" in json.delivery);
  });
}

// Integración con el MVP operativo (Problema A): CON un intento real de
// entrega (route_stop_deliveries.outcome='NOT_DELIVERED' en la parada DELIVERY
// más reciente), NOT_DELIVERED sí se expone como FAILED_ATTEMPT -- a
// diferencia del caso de arriba (NOT_DELIVERED forzado sin ningún resultado,
// que ahora es OUT_FOR_DELIVERY). Misma clave de ops_status, dos públicos
// distintos según si hubo intento o no (ver attempt.js/isAttempted).
test("Fase 0 / estados: NOT_DELIVERED CON un intento real de entrega sí es FAILED_ATTEMPT", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  await setOpsStatus(id, "NOT_DELIVERED");

  const route = await pool.query(
    `INSERT INTO public.routes (type, scheduled_date) VALUES ('DELIVERY', CURRENT_DATE) RETURNING id`
  );
  const routeId = route.rows[0].id;
  const stop = await pool.query(
    `INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1, 1, 'DELIVERY') RETURNING id`,
    [routeId]
  );
  await pool.query(
    `INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id, outcome, outcome_at)
     VALUES ($1, $2, 'NOT_DELIVERED', NOW())`,
    [stop.rows[0].id, id]
  );
  t.after(async () => {
    await pool.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]);
  });

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${id}`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.equal(json.delivery.public_status, "FAILED_ATTEMPT");
});

// -- 4.3 Cancelación --

test("Fase 0 / cancelación: éxito desde ENTERED, auditado con source=api", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  const { res, json } = await cancelHttp(storeA.token, id, { reason: "pedido de prueba" });
  assert.equal(res.status, 200);
  assert.equal(json.delivery.public_status, "CANCELLED");

  const { rows } = await pool.query(
    `SELECT source, actor, notes, to_status FROM public.delivery_ops_events
      WHERE delivery_id = $1 ORDER BY id DESC LIMIT 1`,
    [id]
  );
  assert.equal(rows[0].to_status, "CANCELLED");
  assert.equal(rows[0].source, "api");
  assert.equal(rows[0].actor, `store:${storeA.storeId}`);
  assert.equal(rows[0].notes, "pedido de prueba");
});

test("Fase 0 / cancelación: no deja rutas, ofertas ni registros económicos inconsistentes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();

  const before = await pool.query(`SELECT precio_cliente, importe_cobranza FROM public.delivery_financials WHERE delivery_id = $1`, [id]);
  assert.ok(before.rows.length, "delivery_financials debe existir antes de cancelar");

  const { res } = await cancelHttp(storeA.token, id, { reason: "chequeo de integridad económica" });
  assert.equal(res.status, 200);

  // El registro económico queda intacto -- nunca se borra ni se pone en 0 al cancelar.
  const after = await pool.query(`SELECT precio_cliente, importe_cobranza FROM public.delivery_financials WHERE delivery_id = $1`, [id]);
  assert.equal(after.rows.length, 1);
  assert.equal(String(after.rows[0].precio_cliente), String(before.rows[0].precio_cliente));

  // Sin ninguna reserva de ruta/oferta viva -- por construcción (ENTERED no
  // pudo haber tenido ninguna), pero se verifica con evidencia, no se asume.
  const reservas = await pool.query(
    `SELECT count(*)::int AS n FROM public.route_stop_deliveries WHERE delivery_id = $1 AND outcome IS NULL AND released_at IS NULL`,
    [id]
  );
  assert.equal(reservas.rows[0].n, 0);

  // Un único evento CANCELLED -- no quedan eventos a medias ni duplicados.
  const eventos = await pool.query(`SELECT to_status FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY id`, [id]);
  assert.deepEqual(eventos.rows.map((r) => r.to_status), ["CANCELLED"]);
});

const CANCEL_BLOCKED_CASES = ["COLLECTED", "ARRIVED_WAREHOUSE", "SHELVED", "ASSIGNED_TO_ROUTE", "OUT_FOR_DELIVERY", "DELIVERED", "NOT_DELIVERED"];

for (const opsStatus of CANCEL_BLOCKED_CASES) {
  test(`Fase 0 / cancelación: bloqueada con 409 desde ${opsStatus} (Lynx ya tiene custodia)`, async (t) => {
    if (!dbAvailable) return t.skip("DB no disponible");
    const id = await crearDeliveryEntered();
    await setOpsStatus(id, opsStatus);
    const { res, json } = await cancelHttp(storeA.token, id);
    assert.equal(res.status, 409);
    assert.match(json.error, /retiró|custodia/i);

    const { rows } = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id]);
    assert.equal(rows[0].ops_status, opsStatus, "el estado no debe cambiar cuando se bloquea");
  });
}

test("Fase 0 / cancelación: doble cancelación -- la segunda da 409 'ya fue cancelado', no un crash", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  const first = await cancelHttp(storeA.token, id);
  assert.equal(first.res.status, 200);

  const second = await cancelHttp(storeA.token, id);
  assert.equal(second.res.status, 409);
  assert.match(second.json.error, /ya fue cancelado/i);
});

test("Fase 0 / cancelación: 404 si el envío es de otra Store (no revela existencia)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  const { res, json } = await cancelHttp(storeB.token, id);
  assert.equal(res.status, 404);
  assert.equal(json.error, "No existe ese envío");

  const { rows } = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id]);
  assert.equal(rows[0].ops_status, "ENTERED", "la Store ajena no debe haber podido cancelarlo");
});

test("Fase 3.6 / cancelación: Delivery Turbo ANTES de ofertar (ENTERED, sin turbo_dispatches) se cancela con éxito -- autocancelación segura ya implementada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  // Desde Fase 3.6, un Turbo todavía no despachado (ninguna oferta, ningún
  // chofer) se cancela exactamente igual que un STANDARD -- el bloqueo
  // incondicional de Fase 0/3 quedó reemplazado por la autocancelación
  // segura (ver cancelService.js, cancelTurboRoute).
  await pool.query(`UPDATE public.deliveries SET is_turbo = TRUE WHERE id = $1`, [id]);
  const { res } = await cancelHttp(storeA.token, id);
  assert.equal(res.status, 200);
  const row = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id]);
  assert.equal(row.rows[0].ops_status, "CANCELLED");
});

test("Fase 3.6 / cancelación: Delivery Turbo DESPUÉS de custodia (ops_status=COLLECTED) sigue bloqueado con 409 -- mismo mensaje genérico de custodia, sin diferenciar por servicio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();
  await pool.query(`UPDATE public.deliveries SET is_turbo = TRUE WHERE id = $1`, [id]);
  await setOpsStatus(id, "COLLECTED");
  const { res, json } = await cancelHttp(storeA.token, id);
  assert.equal(res.status, 409);
  assert.match(json.error, /Lynx ya retiró este envío/);
});

// -- 4.4 Idempotencia: mismo superset de campos en alta y en reintento --

test("Fase 0 / idempotencia: el alta (201) y el reintento (200) comparten el mismo superset de campos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const idemKey = freshIdemKey();
  const body = deliveryBody();

  const { res: res1, json: json1 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res1.status, 201);
  created.deliveryIds.push(json1.deliveryID);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res2.status, 200);

  for (const field of ["qr_payload", "currency", "geo_status"]) {
    assert.ok(field in json1, `alta debe tener ${field}`);
    assert.ok(field in json2, `retry debe tener ${field} (antes faltaba)`);
    assert.equal(json2[field], json1[field]);
  }
  assert.ok(json1.delivery, "el alta ahora también trae delivery");
  assert.ok(json2.delivery);
  assert.equal(json1.delivery.id, json1.deliveryID);
  assert.equal(json2.delivery.id, json1.deliveryID);
});

// -- Concurrencia --

test("Fase 0 / concurrencia: dos cancelaciones simultáneas -- una gana, la otra ve 409, nunca las dos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered();

  const [a, b] = await Promise.all([cancelHttp(storeA.token, id), cancelHttp(storeA.token, id)]);
  const statuses = [a.res.status, b.res.status].sort();
  assert.deepEqual(statuses, [200, 409], "exactamente una debe ganar");

  const { rows } = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id]);
  assert.equal(rows[0].ops_status, "CANCELLED");
});

// Orquestación manual de dos conexiones crudas para forzar el interleaving
// exacto -- no Promise.all sin control, que no prueba nada sobre el orden.
// Prueba ambos órdenes posibles de "cancelar vs. una transición real
// (ENTERED -> COLLECTED, p. ej. un retiro)" y confirma que el resultado es
// siempre consistente, con timeout explícito para detectar un hang real.
async function raceCancelVsTransition({ cancelFirst }) {
  const id = await crearDeliveryEntered();
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`, [id]);

    const cancelPromise = cancelHttp(storeA.token, id);

    // Confirma que la cancelación queda realmente bloqueada por el lock que
    // sostiene `holder` -- no que "da la casualidad" de que todavía no resolvió.
    const blocked = await Promise.race([
      cancelPromise.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("still-blocked"), 300)),
    ]);
    assert.equal(blocked, "still-blocked", "la cancelación debería estar bloqueada por el lock");

    if (cancelFirst) {
      // Suelta el lock sin tocar el estado -- la cancelación (ya en cola)
      // gana la carrera.
      await holder.query("COMMIT");
      const { res, json } = await Promise.race([
        cancelPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: posible deadlock")), 3000)),
      ]);
      assert.equal(res.status, 200);
      assert.equal(json.delivery.public_status, "CANCELLED");
    } else {
      // La transición compite primero: corre la transición real bajo el
      // mismo lock, confirma, y SOLO DESPUÉS suelta -- la cancelación
      // encolada tiene que ver el nuevo estado, nunca el viejo.
      await holder.query(`UPDATE public.delivery_status SET ops_status = 'COLLECTED' WHERE delivery_id = $1`, [id]);
      await holder.query("COMMIT");
      const { res, json } = await Promise.race([
        cancelPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: posible deadlock")), 3000)),
      ]);
      assert.equal(res.status, 409);
      assert.match(json.error, /retiró|custodia/i);
    }
  } finally {
    try { await holder.query("ROLLBACK"); } catch {}
    holder.release();
  }
}

test("Fase 0 / concurrencia determinística: la cancelación gana la carrera contra una transición real -> CANCELLED consistente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await raceCancelVsTransition({ cancelFirst: true });
});

test("Fase 0 / concurrencia determinística: la transición real gana la carrera -> cancelación ve 409, nunca sobrescribe", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await raceCancelVsTransition({ cancelFirst: false });
});

// ---------------------------------------------------------------------
// Fase 0.5-B: rate limiting por Store+bucket (rateLimitService.js).
// ---------------------------------------------------------------------

test("Fase 0.5-B / rate limit: checkAndConsume permite hasta el límite y bloquea desde limit+1", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = -1001; // contador sin FK a store_data -- no hace falta una Store real
  const bucket = `test-bucket-${Date.now()}`;
  const limit = 3;
  t.after(async () => {
    await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = $1 AND bucket = $2`, [storeId, bucket]);
  });

  for (let i = 1; i <= limit; i++) {
    const r = await checkAndConsume(pool, { storeId, bucket, limit, windowSeconds: 60 });
    assert.equal(r.allowed, true, `request ${i} de ${limit} debería estar permitida`);
    assert.equal(r.retryAfterSeconds, 0);
  }

  const blocked = await checkAndConsume(pool, { storeId, bucket, limit, windowSeconds: 60 });
  assert.equal(blocked.allowed, false, "la request limit+1 debe quedar bloqueada");
  assert.ok(blocked.retryAfterSeconds > 0, "debe informar en cuántos segundos se libera la ventana");
});

test("Fase 0.5-B / rate limit: el consumo de una Store no afecta el contador de otra Store en el mismo bucket", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const bucket = `test-bucket-iso-${Date.now()}`;
  const storeId1 = -1002;
  const storeId2 = -1003;
  t.after(async () => {
    await pool.query(`DELETE FROM public.external_api_rate_limit WHERE bucket = $1`, [bucket]);
  });

  const agotada = await checkAndConsume(pool, { storeId: storeId1, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(agotada.allowed, true);
  const otraAgotada = await checkAndConsume(pool, { storeId: storeId1, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(otraAgotada.allowed, false, "Store 1 ya agotó su límite de 1");

  const r = await checkAndConsume(pool, { storeId: storeId2, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(r.allowed, true, "Store 2 no heredó el consumo de Store 1 en el mismo bucket");
});

test("Fase 0.5-B / rate limit HTTP: GET /tariffs devuelve 429 con Retry-After al exceder el bucket 'read'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tarifaId = await crearTarifa();
  const store = await crearStore({ tarifaId });
  const limit = BUCKET_DEFAULTS.read.limit;

  let last;
  for (let i = 0; i < limit; i++) {
    last = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(store.token) });
  }
  assert.equal(last.status, 200, "la request número `limit` todavía debe pasar");

  const blocked = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(store.token) });
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).ok, false);
  const retryAfter = Number(blocked.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter > 0, "debe traer Retry-After en segundos");
});

test("Fase 0.5-B / rate limit HTTP: una Store distinta no se ve afectada por el límite agotado de otra", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tarifaId = await crearTarifa();
  const storeAgotada = await crearStore({ tarifaId });
  const storeLibre = await crearStore({ tarifaId });
  const limit = BUCKET_DEFAULTS.read.limit;

  for (let i = 0; i < limit; i++) {
    await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(storeAgotada.token) });
  }
  const propiaBloqueada = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(storeAgotada.token) });
  assert.equal(propiaBloqueada.status, 429);

  const otraStore = await fetch(`${baseUrl}/v2/store/external/tariffs`, { headers: authHeaders(storeLibre.token) });
  assert.equal(otraStore.status, 200, "el límite agotado de una Store no debe afectar a otra");
});

// ---------------------------------------------------------------------
// Fase 0.5-C: validación estructurada de formato/largo (intakeValidation.js
// extendido, usado solo desde external.js).
// ---------------------------------------------------------------------

test("Fase 0.5-C / validación: telefono_destinatario con letras es rechazado con 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ telefono_destinatario: "llamame-ya" }));
  assert.equal(res.status, 400);
  assert.match(json.error, /telefono_destinatario/);
});

test("Fase 0.5-C / validación: telefono_destinatario con formato real (+54 9 11 1234-5678) es aceptado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ telefono_destinatario: "+54 9 11 1234-5678" }));
  assert.equal(res.status, 201);
});

test("Fase 0.5-C / validación: delivery_latitude fuera de rango físico (-90..90) es rechazado con 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ delivery_latitude: 999, delivery_longitude: -58.4 }));
  assert.equal(res.status, 400);
  assert.match(json.error, /delivery_latitude/);
});

test("Fase 0.5-C / validación: delivery_longitude no numérica es rechazada con 400 (antes rompía el INSERT con un error de tipo)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ delivery_latitude: -34.6, delivery_longitude: "no-es-un-numero" }));
  assert.equal(res.status, 400);
  assert.match(json.error, /delivery_longitude/);
});

test("Fase 0.5-C / validación: coordenadas 0/0 (como manda ML con dirección protegida) se siguen aceptando igual que hoy", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody({ delivery_latitude: 0, delivery_longitude: 0 }));
  assert.equal(res.status, 201);
});

test("Fase 0.5-C / validación: coordenadas ausentes se siguen aceptando igual que hoy", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody());
  assert.equal(res.status, 201);
});

test("Fase 0.5-C / validación: direccion más larga que la columna real (255) es rechazada con 400, no con un 500 de Postgres", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ direccion: "A".repeat(300) }));
  assert.equal(res.status, 400);
  assert.match(json.error, /direccion/);
});

test("Fase 0.5-C / validación: nombre_destinatario de 255 caracteres exactos (el límite real) es aceptado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody({ nombre_destinatario: "N".repeat(255) }));
  assert.equal(res.status, 201);
});

test("Fase 0.5-C / validación: external_reference más larga que el límite (500) es rechazada con 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ external_reference: "R".repeat(600) }));
  assert.equal(res.status, 400);
  assert.match(json.error, /external_reference/);
});

test("Fase 0.5-C / payload: un body mayor a 100KB es rechazado con 413, sin llegar a ningún validador de campo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody({ aditional_notes: "X".repeat(150 * 1024) }));
  assert.equal(res.status, 413);
});

// Integración con el MVP operativo (Problema C): tipo_envio="flex" está
// reservado para lo que de verdad llegó por la logística propia de Mercado
// Libre -- routeService.js/dayService.js/resolveScan.js/receiveService.js
// ramifican custodia y sincronización con ML específicamente por ese valor.
// Sin este rechazo, cualquier Store podía mandarlo y contaminar esa lógica
// (y las métricas de Liquidaciones Flex) con un envío que nunca pasó por ahí.
test("Problema C / tipo_envio: \"flex\" es rechazado con 400 -- no se puede simular un envío de Mercado Libre por External API", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ tipo_envio: "flex" }));
  assert.equal(res.status, 400);
  assert.match(json.error, /tipo_envio/);
});

test("Problema C / tipo_envio: \"Flex\"/\"FLEX\" también se rechaza -- la comparación no distingue mayúsculas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody({ tipo_envio: "FLEX" }));
  assert.equal(res.status, 400);
});

test("Problema C / tipo_envio: un canal propio declarado por la Store (ej. \"turbo\") sigue aceptándose igual que hoy", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ tipo_envio: "turbo" }));
  assert.equal(res.status, 201);
  assert.equal(json.delivery.tipo_envio, "turbo");
});

// ---------------------------------------------------------------------
// Fase 1.1/1.3: Service Catalog + Promise Engine, integración HTTP contra
// la External API.
// ---------------------------------------------------------------------

test("Fase 1.1 / GET /services: lista solo STANDARD (único dispatch_ready hoy)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/services`, { headers: authHeaders(storeA.token) });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.deepEqual(json.services.map((s) => s.code), ["STANDARD"]);
});

test("Fase 1.3 / POST /deliveries: sin service_code, el alta sigue funcionando igual que siempre y la promesa viene como no-disponible (sin store_cutoffs configurado)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA }));
  assert.equal(res.status, 201, "nunca debe romperse un alta que no manda service_code");
  assert.equal(json.promise.available, false);
  assert.equal(json.promise.service_code, "STANDARD");
});

test("Fase 1.3 / POST /deliveries: service_code='standard' (minúscula) se normaliza y funciona igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, service_code: "standard" }));
  assert.equal(res.status, 201);
  assert.equal(json.promise.service_code, "STANDARD");
});

test("Fase 1.1 / POST /deliveries: service_code de un servicio futuro (SAME_DAY) se rechaza con 400 claro, nunca se crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // TURBO quedó dispatch_ready=TRUE desde el cierre de Fase 3 -- SAME_DAY
  // sigue siendo el ejemplo real de "servicio futuro, todavía no listo".
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, service_code: "SAME_DAY" }));
  assert.equal(res.status, 400);
  assert.match(json.error, /SAME_DAY/);
  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n, "no debe haberse insertado ningún Delivery");
});

test("Fase 1.1 / POST /deliveries: service_code inexistente se rechaza con 400 claro", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, service_code: "NO_EXISTE" }));
  assert.equal(res.status, 400);
});

test("Fase 1.3 / POST /deliveries: si el corte está configurado y la compra es antes, la promesa viene disponible con la fecha correcta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { replaceCutoffs } = require("../current/routes/routeService");
  // Cubre cualquier día de la semana con corte 23:59 -- determinístico sin
  // depender de qué día corre el test.
  await replaceCutoffs(pool, storeA.storeId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "23:59" })));
  t.after(async () => { await replaceCutoffs(pool, storeA.storeId, []); });

  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA }));
  assert.equal(res.status, 201);
  assert.equal(json.promise.available, true);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(json.promise.promised_date), "promised_date debe ser YYYY-MM-DD plano, no un timestamp");
});

test("Fase 1.3 / POST /deliveries: un reintento idempotente devuelve la MISMA promesa que la primera respuesta, nunca la recalcula", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { replaceCutoffs } = require("../current/routes/routeService");
  await replaceCutoffs(pool, storeA.storeId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "23:59" })));
  t.after(async () => { await replaceCutoffs(pool, storeA.storeId, []); });

  const idemKey = freshIdemKey();
  const body = deliveryBody({ account_id: accountA });
  const { res: res1, json: json1 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res1.status, 201);

  const { res: res2, json: json2 } = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(res2.status, 200);
  assert.deepEqual(json2.promise, json1.promise, "la promesa del reintento tiene que ser idéntica a la del alta original");
});

test("Fase 1.1 / service deshabilitado para la Store: 400 claro, nunca se acepta en silencio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await pool.query(
    `UPDATE public.store_services SET enabled = FALSE
       WHERE store_id = $1 AND service_id = (SELECT id FROM public.delivery_services WHERE code = 'STANDARD')`,
    [storeA.storeId]
  );
  t.after(async () => {
    await pool.query(
      `UPDATE public.store_services SET enabled = TRUE
         WHERE store_id = $1 AND service_id = (SELECT id FROM public.delivery_services WHERE code = 'STANDARD')`,
      [storeA.storeId]
    );
  });
  const { res } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA }));
  assert.equal(res.status, 400);
});

test("Fase 1.3 / un servicio dispatch_ready que exige promesa obligatoria rechaza el alta si no se puede calcular (requires_promise=true)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const temp = await pool.query(
    `INSERT INTO public.delivery_services (code, name, dispatch_ready, requires_promise)
     VALUES ('TEST_REQUIRES_PROMISE', 'Test', TRUE, TRUE) RETURNING id`
  );
  const serviceId = temp.rows[0].id;
  await pool.query(`INSERT INTO public.store_services (store_id, service_id, enabled) VALUES ($1,$2,TRUE)`, [storeA.storeId, serviceId]);
  t.after(async () => {
    await pool.query(`DELETE FROM public.store_services WHERE service_id = $1`, [serviceId]);
    await pool.query(`DELETE FROM public.delivery_services WHERE id = $1`, [serviceId]);
  });

  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, service_code: "TEST_REQUIRES_PROMISE" }));
  assert.equal(res.status, 422, "no hay lógica de promesa implementada para este servicio todavía -- no se puede garantizar, no se crea nada");
  assert.match(json.error, /TEST_REQUIRES_PROMISE/);
  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

// ---------------------------------------------------------------------
// Fase 2, ajuste 2: distinción explícita retiro/entrega en el contrato de
// `promise` (promiseService.toPublicPromiseJson) -- agrega campos, no
// rompe nada de Fase 1.
// ---------------------------------------------------------------------

test("Fase 2 / promise: pickup.estimated_date y delivery_commitment presentes, sin romper promised_date de Fase 1", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA }));
  assert.equal(res.status, 201);
  assert.equal(json.promise.delivery_commitment, null, "ningún servicio tiene hoy una ventana de ENTREGA real calculable");
  if (json.promise.available) {
    assert.equal(json.promise.pickup.estimated_date, json.promise.promised_date, "pickup.estimated_date es el mismo valor que promised_date (Fase 1), con un nombre que no se confunde con una promesa de entrega");
  } else {
    assert.equal(json.promise.pickup, null);
  }
});

// ---------------------------------------------------------------------
// Fase 2.2: POST /delivery-options -- HTTP real.
// ---------------------------------------------------------------------

async function postDeliveryOptions(token, body) {
  const res = await fetch(`${baseUrl}/v2/store/external/delivery-options`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json() };
}

test("Fase 2.2 / delivery-options: CP cubierto devuelve STANDARD elegible con price/promise/quote_id reales", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  assert.equal(res.status, 200);
  const standard = json.options.find((o) => o.service_code === "STANDARD");
  assert.ok(standard);
  assert.equal(standard.eligible, true);
  assert.equal(standard.price, 1111);
  assert.equal(standard.currency, "ARS");
  assert.ok(standard.quote_id);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(standard.quote_expires_at));
});

test("Fase 2.2 / delivery-options: CP sin cobertura devuelve eligible:false con el motivo correcto, sin quote_id", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDeliveryOptions(storeA.token, { postal_code: "9999" });
  assert.equal(res.status, 200);
  const standard = json.options.find((o) => o.service_code === "STANDARD");
  assert.equal(standard.eligible, false);
  assert.match(standard.reason, /cobertura/);
  assert.equal(standard.quote_id, undefined);
});

test("Fase 2.2 / delivery-options: pedir explícitamente un servicio futuro (SAME_DAY) responde 'todavía no está disponible', nunca lo omite en silencio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // TURBO quedó dispatch_ready=TRUE desde el cierre de Fase 3 -- SAME_DAY
  // sigue siendo el ejemplo real de "servicio futuro, todavía no listo".
  const { res, json } = await postDeliveryOptions(storeA.token, { postal_code: "1001", service_codes: ["STANDARD", "SAME_DAY"] });
  assert.equal(res.status, 200);
  const sameDay = json.options.find((o) => o.service_code === "SAME_DAY");
  assert.ok(sameDay);
  assert.equal(sameDay.eligible, false);
  assert.match(sameDay.reason, /no está disponible/);
});

test("Fase 2.2 / delivery-options: código postal inválido responde 400 claro", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res } = await postDeliveryOptions(storeA.token, { postal_code: "abc" });
  assert.equal(res.status, 400);
});

// ---------------------------------------------------------------------
// Fase 2.3: quote_id opcional en POST /deliveries.
// ---------------------------------------------------------------------

test("Fase 2.3 / POST /deliveries con quote_id: usa el precio/promesa EXACTOS de la cotización, no un recálculo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  const standard = options.options.find((o) => o.service_code === "STANDARD");

  // Se cambia la tarifa de storeA DESPUÉS de cotizar -- si el alta
  // recalculara, vería un precio distinto. No debe hacerlo.
  const tarifaTemporal = await crearTarifa({ price_caba: 99999 });
  await pool.query(`UPDATE public.store_data SET tarifa_id = $2 WHERE id = $1`, [storeA.storeId, tarifaTemporal]);
  t.after(async () => {
    await pool.query(`UPDATE public.store_data SET tarifa_id = $2 WHERE id = $1`, [storeA.storeId, tariffAId]);
  });

  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: standard.quote_id }));
  assert.equal(res.status, 201);
  assert.equal(json.price, 1111, "el alta debe usar el precio de la cotización, no el 99999 de la tarifa cambiada después");
  assert.deepEqual(json.promise, standard.promise, "la promesa del alta debe ser exactamente la de la cotización");
});

test("Fase 2.3 / POST /deliveries: quote_id inexistente -> 404 claro, no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  const { res } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: crypto.randomUUID() }));
  assert.equal(res.status, 404);
  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("Fase 2.3 / POST /deliveries: quote_id ya usado -> 409, nunca crea un segundo Delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  const standard = options.options.find((o) => o.service_code === "STANDARD");

  const first = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: standard.quote_id }));
  assert.equal(first.res.status, 201);

  const before = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  const second = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: standard.quote_id }));
  assert.equal(second.res.status, 409);
  const after = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [storeA.storeId]);
  assert.equal(after.rows[0].n, before.rows[0].n, "el segundo intento con la misma cotización no debe crear nada");
});

test("Fase 2.3 / POST /deliveries: quote_id de otro código postal -> 422, no se puede reusar para un destino distinto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  const standard = options.options.find((o) => o.service_code === "STANDARD");

  const { res } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, codigo_postal: "1002", quote_id: standard.quote_id }));
  assert.equal(res.status, 422);
});

test("Fase 2.3 / POST /deliveries: quote_id vencido -> 410, nunca un alta silenciosa con otro precio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  const standard = options.options.find((o) => o.service_code === "STANDARD");
  await pool.query(`UPDATE public.delivery_quotes SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [standard.quote_id]);

  const { res } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: standard.quote_id }));
  assert.equal(res.status, 410);
});

test("Fase 2.3 / POST /deliveries sin quote_id: comportamiento idéntico a Fase 1 -- resuelve el precio en vivo, cero regresión", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody({ account_id: accountA }));
  assert.equal(res.status, 201);
  assert.equal(json.price, 1111, "CP 1001 de storeA sigue resolviendo en vivo contra tariffAId (CABA), igual que en Fase 0/1");
});

test("Fase 2.3 / reintento idempotente con quote_id: devuelve el mismo Delivery y NO vuelve a consumir la cotización", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  const standard = options.options.find((o) => o.service_code === "STANDARD");

  const idemKey = freshIdemKey();
  const body = deliveryBody({ account_id: accountA, quote_id: standard.quote_id });
  const first = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(first.res.status, 201);

  const consumedAtAfterFirst = await pool.query(`SELECT consumed_at FROM public.delivery_quotes WHERE id = $1`, [standard.quote_id]);

  const second = await postDelivery(storeA.token, body, { idempotencyKey: idemKey });
  assert.equal(second.res.status, 200);
  assert.deepEqual(second.json.promise, first.json.promise);

  const consumedAtAfterSecond = await pool.query(`SELECT consumed_at FROM public.delivery_quotes WHERE id = $1`, [standard.quote_id]);
  assert.equal(
    consumedAtAfterSecond.rows[0].consumed_at.getTime(),
    consumedAtAfterFirst.rows[0].consumed_at.getTime(),
    "el reintento no debe volver a tocar consumed_at"
  );
});

test("Fase 2.3 / concurrencia HTTP: dos POST /deliveries simultáneos con el MISMO quote_id -- uno crea el Delivery (201), el otro ve 409, nunca los dos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
  const standard = options.options.find((o) => o.service_code === "STANDARD");

  // Dos requests HTTP reales, cada una con su propia Idempotency-Key (son
  // dos intentos DISTINTOS de usar la misma cotización, no un reintento) --
  // disparadas en simultáneo, sin esperar a que termine la primera.
  const [a, b] = await Promise.all([
    postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: standard.quote_id })),
    postDelivery(storeA.token, deliveryBody({ account_id: accountA, quote_id: standard.quote_id })),
  ]);
  const statuses = [a.res.status, b.res.status].sort();
  assert.deepEqual(statuses, [201, 409], "exactamente una de las dos debe crear el Delivery");

  const count = await pool.query(
    `SELECT count(*)::int AS n FROM public.delivery_financials df
       JOIN public.deliveries d ON d.id = df.delivery_id
      WHERE d.store_id = $1 AND df.precio_cliente = 1111`,
    [storeA.storeId]
  );
  assert.ok(count.rows[0].n >= 1, "al menos un Delivery real se creó con el precio de la cotización");
});

// ---------------------------------------------------------------------
// Fase 3.3: POST /deliveries con service_code="TURBO" -- is_turbo derivado
// + activación real del despacho Turbo (dispatchWithPool). dispatch_ready
// se levanta solo DENTRO de cada test, nunca queda en TRUE fuera de ellos.
// ---------------------------------------------------------------------

const TURBO_STORE_LAT = -34.6037;
const TURBO_STORE_LNG = -58.3816;
const TURBO_NEAR_LAT = TURBO_STORE_LAT - 0.02; // ~2.2km

async function conTurboHabilitado(fn) {
  // dispatch_ready se restaura a su valor REAL previo, no a FALSE a
  // fuego: desde el cierre de Fase 3 (3.5) ese valor es TRUE en esta base
  // de desarrollo -- un hardcode acá lo pisaría mal para tests que corran
  // después. turbo_config.active sí es seguro restaurarlo siempre a
  // FALSE: es el interruptor general del despacho automático, deliberadamente
  // apagado por default, sin relación con el Service Catalog.
  const prevDispatchReady = await pool.query(`SELECT dispatch_ready FROM public.delivery_services WHERE code = 'TURBO'`);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code = 'TURBO'`);
  await pool.query(`UPDATE public.turbo_config SET active = TRUE WHERE id = 1`);
  const win = await pool.query(
    `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
     SELECT EXTRACT(DOW FROM NOW())::int, '00:00', '23:59', '23:59', TRUE RETURNING id`
  );
  try {
    await fn();
  } finally {
    await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $1 WHERE code = 'TURBO'`, [prevDispatchReady.rows[0].dispatch_ready]);
    await pool.query(`UPDATE public.turbo_config SET active = FALSE WHERE id = 1`);
    await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
  }
}

async function crearStoreTurbo() {
  const tariffId = await crearTarifa();
  await pool.query(`UPDATE public.tariffs SET price_turbo = 2500 WHERE id = $1`, [tariffId]);
  const store = await crearStore({ tarifaId: tariffId });
  await pool.query(`UPDATE public.store_data SET latitude = $2, longitude = $3 WHERE id = $1`, [store.storeId, TURBO_STORE_LAT, TURBO_STORE_LNG]);
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled) SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'TURBO'`,
    [store.storeId]
  );
  const account = await crearAccount({ storeId: store.storeId });
  return { ...store, tariffId, accountId: account };
}

async function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fase 3.6, revisión de la falla intermitente reportada en una corrida de
// 4 de Fase 3: la activación del despacho es fire-and-forget (post-commit,
// sin await en el handler) a propósito -- un `esperar(300)` de tiempo FIJO
// antes de leer turbo_dispatches es una carrera real, no una espera: bajo
// más carga del sistema (una corrida grande con muchos archivos, como la
// que reportó la falla) la activación puede tardar más que ese fijo y el
// assert lee la fila antes de que exista, sin que haya ningún bug de
// aplicación de por medio. Se reemplaza por un poll acotado -- espera la
// CONDICIÓN real, nunca un tiempo fijo, y si de verdad nunca llega, tira
// un error claro en vez de dejar pasar un falso-positivo en silencio.
async function esperarHasta(condFn, { timeoutMs = 3000, intervalMs = 50 } = {}) {
  const start = Date.now();
  for (;;) {
    if (await condFn()) return;
    if (Date.now() - start >= timeoutMs) {
      throw new Error(`esperarHasta: la condición no se cumplió dentro de ${timeoutMs}ms`);
    }
    await esperar(intervalMs);
  }
}

async function esperarDespachoTurboDe(deliveryId, { timeoutMs = 3000 } = {}) {
  await esperarHasta(async () => {
    const r = await pool.query(`SELECT 1 FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
    return r.rows.length > 0;
  }, { timeoutMs });
}

// Un despacho Turbo real deja una fila en `routes` (con sus route_stops/
// route_stop_pickups/route_offers, todas con CASCADE sobre route_id) --
// el teardown global del archivo borra Stores por id y se rompe si queda
// una `route_stop_pickups.store_id` viva apuntando a ella. Se limpia la
// ruta ACÁ, dentro del propio test, antes de que el teardown global llegue
// a la Store.
async function limpiarRutaTurboDe(deliveryId) {
  await pool.query(
    `DELETE FROM public.routes WHERE id IN (SELECT route_id FROM public.turbo_dispatches WHERE delivery_id = $1)`,
    [deliveryId]
  );
}

test("Fase 3.3 / POST /deliveries con service_code='TURBO': crea el Delivery con is_turbo=true y activa el despacho real", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboHabilitado(async () => {
    const store = await crearStoreTurbo();
    const { res, json } = await postDelivery(store.token, deliveryBody({
      account_id: store.accountId, service_code: "TURBO",
      delivery_latitude: TURBO_NEAR_LAT, delivery_longitude: TURBO_STORE_LNG,
    }));
    assert.equal(res.status, 201);
    t.after(async () => { await limpiarRutaTurboDe(json.deliveryID); });
    assert.equal(json.promise.delivery_commitment !== null, true, "TURBO debe traer delivery_commitment, no pickup");

    const row = await pool.query(`SELECT is_turbo FROM public.deliveries WHERE id = $1`, [json.deliveryID]);
    assert.equal(row.rows[0].is_turbo, true);

    // La activación es fire-and-forget (post-commit, sin await en el
    // handler) -- se espera la CONDICIÓN real (poll acotado), nunca un
    // tiempo fijo, para no depender de cuánta carga tenga el sistema en
    // el momento de la corrida.
    await esperarDespachoTurboDe(json.deliveryID);
    const dispatch = await pool.query(`SELECT status FROM public.turbo_dispatches WHERE delivery_id = $1`, [json.deliveryID]);
    assert.equal(dispatch.rows.length, 1, "debe haberse activado un turbo_dispatches real, no solo el flag");
  });
});

test("Fase 3.3 / POST /deliveries con service_code='TURBO': un reintento idempotente NO vuelve a activar el despacho", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboHabilitado(async () => {
    const store = await crearStoreTurbo();
    const idemKey = freshIdemKey();
    const body = deliveryBody({
      account_id: store.accountId, service_code: "TURBO",
      delivery_latitude: TURBO_NEAR_LAT, delivery_longitude: TURBO_STORE_LNG,
    });

    const first = await postDelivery(store.token, body, { idempotencyKey: idemKey });
    assert.equal(first.res.status, 201);
    t.after(async () => { await limpiarRutaTurboDe(first.json.deliveryID); });
    // Espera a que el PRIMER despacho exista de verdad antes de disparar
    // el reintento -- poll acotado, no un tiempo fijo (ver esperarHasta).
    await esperarDespachoTurboDe(first.json.deliveryID);

    const second = await postDelivery(store.token, body, { idempotencyKey: idemKey });
    assert.equal(second.res.status, 200);
    // Sin wait acá a propósito: el camino de reintento idempotente
    // devuelve la fila existente y retorna ANTES de llegar a ninguna
    // lógica de despacho (confirmado leyendo external.js) -- no hay
    // ningún trabajo asincrónico pendiente que esperar.

    const count = await pool.query(`SELECT count(*)::int AS n FROM public.turbo_dispatches WHERE delivery_id = $1`, [first.json.deliveryID]);
    assert.equal(count.rows[0].n, 1, "el reintento no debe haber creado un segundo turbo_dispatches");
  });
});

// Fase 8, cierre: un TURBO creado vía quote_id tiene que conservar EXACTAMENTE
// las coordenadas de destino que se usaron para cotizar (consumeQuote ya las
// exige iguales en su WHERE -- este test prueba el circuito completo, no la
// función aislada) y nunca puede quedar pendiente de geolocalización: TURBO
// exige coordenadas válidas antes de cotizar (priceForTurbo/hasCoords), así
// que si llegó a cotizarse, geo_status ya tiene que ser 'resolved'.
test("Fase 8 / POST /deliveries con TURBO vía quote_id: conserva las coordenadas de la cotización y nunca queda pendiente de geolocalización", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboHabilitado(async () => {
    const store = await crearStoreTurbo();
    const { res: optRes, json: optJson } = await postDeliveryOptions(store.token, {
      postal_code: "1001",
      delivery_latitude: TURBO_NEAR_LAT,
      delivery_longitude: TURBO_STORE_LNG,
      service_codes: ["TURBO"],
    });
    assert.equal(optRes.status, 200);
    const turbo = optJson.options.find((o) => o.service_code === "TURBO");
    assert.ok(turbo?.eligible, "precondición: TURBO elegible con esas coordenadas");
    assert.ok(turbo.quote_id);

    const { res, json } = await postDelivery(store.token, deliveryBody({
      account_id: store.accountId, service_code: "TURBO", quote_id: turbo.quote_id,
      delivery_latitude: TURBO_NEAR_LAT, delivery_longitude: TURBO_STORE_LNG,
    }));
    assert.equal(res.status, 201, JSON.stringify(json));
    // La activación del despacho es fire-and-forget (post-commit) -- hay
    // que esperar la CONDICIÓN real antes de limpiar la ruta, igual que el
    // resto de los tests de TURBO (ver esperarDespachoTurboDe arriba), o la
    // ruta puede crearse recién DESPUÉS de este cleanup y romper el
    // teardown global del archivo al borrar la Store.
    await esperarDespachoTurboDe(json.deliveryID);
    t.after(async () => { await limpiarRutaTurboDe(json.deliveryID); });

    const row = await pool.query(
      `SELECT d.delivery_latitude, d.delivery_longitude, d.is_turbo, s.geo_status
         FROM public.deliveries d JOIN public.delivery_status s ON s.delivery_id = d.id
        WHERE d.id = $1`,
      [json.deliveryID]
    );
    assert.equal(row.rows[0].is_turbo, true);
    assert.equal(Number(row.rows[0].delivery_latitude), TURBO_NEAR_LAT, "misma latitud usada para cotizar");
    assert.equal(Number(row.rows[0].delivery_longitude), TURBO_STORE_LNG, "misma longitud usada para cotizar");
    assert.equal(row.rows[0].geo_status, "resolved", "un TURBO creado con éxito nunca puede quedar pendiente de geolocalización");
  });
});

// Fase 8, cierre: a diferencia de TURBO, STANDARD sigue pudiendo crear
// envíos SIN coordenadas -- geoService las trata como opcionales para
// retiro (pending), y crear un envío pendiente de geolocalizar sigue siendo
// un flujo real y soportado (se resuelve después, a mano o por geocoding).
// Este test fija ese comportamiento para que una futura regresión de Fase 8
// no lo rompa sin que un test lo note.
test("Fase 8 / POST /deliveries STANDARD sin coordenadas: sigue permitido, queda geo_status pending (compatibilidad total)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody());
  assert.equal(res.status, 201, JSON.stringify(json));
  const row = await pool.query(
    `SELECT geo_status FROM public.delivery_status WHERE delivery_id = $1`,
    [json.deliveryID]
  );
  assert.equal(row.rows[0].geo_status, "pending");
});

// ---------------------------------------------------------------------
// Fase 4: POST /delivery-options, /quote, /deliveries, /:id, /cancel con
// service_code SAME_DAY/NEXT_DAY. Mismo patrón que Fase 3 (conTurboHabilitado):
// dispatch_ready se levanta SOLO dentro de cada test, nunca queda en TRUE
// fuera de ellos. Cutoffs/ventanas se configuran para los 7 días de la
// semana (al límite del día) para que el test valga sin importar el día
// real de ejecución -- buildOptions/computePromise siempre usan `new Date()`.
// ---------------------------------------------------------------------

async function conFase4Habilitado(fn) {
  const prev = await pool.query(`SELECT code, dispatch_ready FROM public.delivery_services WHERE code IN ('SAME_DAY','NEXT_DAY')`);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code IN ('SAME_DAY','NEXT_DAY')`);
  try {
    await fn();
  } finally {
    for (const row of prev.rows) {
      await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $2 WHERE code = $1`, [row.code, row.dispatch_ready]);
    }
  }
}

// eligibleTiers default ["CABA"]: a partir de la corrección de la Etapa A1
// (cierre de Fase 4), NULL ya no significa "sin restricción" para estos
// servicios -- significa "sin cobertura configurada todavía". El default
// de este fixture tiene que declarar explícitamente la zona que usan los
// demás tests (CP 1001 -> CABA), nunca depender del valor NULL.
async function crearStoreFase4({ sameDayMultiplier = 1.5, nextDayMultiplier = 1.2, eligibleTiers = ["CABA"] } = {}) {
  const tariffId = await crearTarifa();
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [tariffId]);
  const store = await crearStore({ tarifaId: tariffId });
  const account = await crearAccount({ storeId: store.storeId });
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled, eligible_tiers, price_multiplier)
     SELECT $1, id, TRUE, $3, $2 FROM public.delivery_services WHERE code = 'SAME_DAY'`,
    [store.storeId, sameDayMultiplier, eligibleTiers]
  );
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled, eligible_tiers, price_multiplier)
     SELECT $1, id, TRUE, $3, $2 FROM public.delivery_services WHERE code = 'NEXT_DAY'`,
    [store.storeId, nextDayMultiplier, eligibleTiers]
  );
  // Corte y ventana de entrega generosos, para los 7 días -- el test no
  // depende de qué día real se ejecute.
  await pool.query(`DELETE FROM public.store_cutoffs WHERE store_id = $1`, [store.storeId]);
  for (let weekday = 0; weekday <= 6; weekday++) {
    await pool.query(
      `INSERT INTO public.store_cutoffs (store_id, weekday, window_seq, cutoff_time, active) VALUES ($1,$2,1,'23:59',true)`,
      [store.storeId, weekday]
    );
    for (const code of ["SAME_DAY", "NEXT_DAY"]) {
      await pool.query(
        `INSERT INTO public.delivery_commitment_windows (store_id, service_id, weekday, deliver_by, active)
         SELECT $1, id, $3, '23:59', TRUE FROM public.delivery_services WHERE code = $2
         ON CONFLICT (store_id, service_id, weekday) DO UPDATE SET deliver_by = '23:59', active = TRUE`,
        [store.storeId, code, weekday]
      );
    }
  }
  return { ...store, tariffId, accountId: account };
}

test("Fase 4 / GET /delivery-options con service_codes=SAME_DAY,NEXT_DAY: devuelve ambos elegibles con price/promise/quote_id", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4();
    const res = await fetch(`${baseUrl}/v2/store/external/delivery-options`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(store.token) },
      body: JSON.stringify({ postal_code: "1001", service_codes: ["SAME_DAY", "NEXT_DAY"] }),
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    const sameDay = json.options.find((o) => o.service_code === "SAME_DAY");
    const nextDay = json.options.find((o) => o.service_code === "NEXT_DAY");
    assert.equal(sameDay.eligible, true);
    assert.equal(sameDay.price, 1111 * 1.5);
    assert.ok(sameDay.promise.delivery_commitment);
    assert.equal(nextDay.eligible, true);
    assert.equal(nextDay.price, 1111 * 1.2);
  });
});

test("Fase 4 / GET /services: SAME_DAY/NEXT_DAY no aparecen mientras dispatch_ready siga FALSE (estado real fuera de este test)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const store = await crearStoreFase4();
  const res = await fetch(`${baseUrl}/v2/store/external/services`, { headers: authHeaders(store.token) });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.services.some((s) => s.code === "SAME_DAY" || s.code === "NEXT_DAY"), false);
});

test("Fase 4 / POST /deliveries con service_code='SAME_DAY' vía quote_id: crea el Delivery con is_turbo=false y persiste la promesa de entrega", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4();
    const optRes = await fetch(`${baseUrl}/v2/store/external/delivery-options`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(store.token) },
      body: JSON.stringify({ postal_code: "1001", service_codes: ["SAME_DAY"] }),
    });
    const optJson = await optRes.json();
    const sameDay = optJson.options.find((o) => o.service_code === "SAME_DAY");
    assert.equal(sameDay.eligible, true, JSON.stringify(optJson));

    const { res, json } = await postDelivery(store.token, deliveryBody({
      account_id: store.accountId, service_code: "SAME_DAY", quote_id: sameDay.quote_id,
    }));
    assert.equal(res.status, 201, JSON.stringify(json));
    created.deliveryIds.push(json.deliveryID);
    assert.equal(json.price, sameDay.price);
    assert.ok(json.promise.delivery_commitment, "SAME_DAY debe traer delivery_commitment, no pickup");
    assert.equal(json.promise.pickup, null);

    const row = await pool.query(`SELECT is_turbo FROM public.deliveries WHERE id = $1`, [json.deliveryID]);
    assert.equal(row.rows[0].is_turbo, false, "SAME_DAY nunca debe derivar is_turbo=true ni tocar el motor de Turbo");
  });
});

test("Fase 4 / POST /deliveries con service_code='NEXT_DAY' sin quote_id: resuelve en vivo, persiste la misma promesa que delivery-options habría mostrado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4();
    const { res, json } = await postDelivery(store.token, deliveryBody({ account_id: store.accountId, service_code: "NEXT_DAY" }));
    assert.equal(res.status, 201, JSON.stringify(json));
    created.deliveryIds.push(json.deliveryID);
    assert.equal(json.price, 1111 * 1.2);
    assert.ok(json.promise.delivery_commitment);
  });
});

test("Fase 4 / POST /deliveries con service_code='SAME_DAY', tier fuera de eligible_tiers configurado: 422 explícito, no crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4({ eligibleTiers: ["GBA2", "GBA3"] }); // CABA (1001) no elegible
    const { res, json } = await postDelivery(store.token, deliveryBody({ account_id: store.accountId, service_code: "SAME_DAY" }));
    assert.equal(res.status, 422, JSON.stringify(json));
    assert.match(json.error, /no ofrece SAME_DAY/);
    const count = await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE account_id = $1`, [store.accountId]);
    assert.equal(count.rows[0].n, 0, "un rechazo de cobertura no debe dejar ningún Delivery creado");
  });
});

// Etapa A1 (cierre de Fase 4): habilitar el servicio con price_multiplier
// pero SIN eligible_tiers configurado (NULL, el valor que queda si nadie
// lo cargó) debe rechazar, nunca dar cobertura ilimitada sobre toda la
// tarifa de la Store.
test("Fase 4 / POST /deliveries con service_code='SAME_DAY' habilitado pero SIN eligible_tiers configurado: 422, nunca cobertura ilimitada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4({ eligibleTiers: null });
    const { res, json } = await postDelivery(store.token, deliveryBody({ account_id: store.accountId, service_code: "SAME_DAY" }));
    assert.equal(res.status, 422, JSON.stringify(json));
    assert.match(json.error, /no configuró zonas de cobertura/);
  });
});

test("Fase 4 / reintento idempotente de un alta SAME_DAY devuelve la MISMA promesa persistida, nunca la recalcula", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4();
    const idemKey = freshIdemKey();
    const body = deliveryBody({ account_id: store.accountId, service_code: "SAME_DAY" });

    const first = await postDelivery(store.token, body, { idempotencyKey: idemKey });
    assert.equal(first.res.status, 201, JSON.stringify(first.json));
    created.deliveryIds.push(first.json.deliveryID);

    const second = await postDelivery(store.token, body, { idempotencyKey: idemKey });
    assert.equal(second.res.status, 200);
    assert.deepEqual(second.json.promise, first.json.promise, "el reintento debe devolver exactamente la misma promesa ya persistida");
  });
});

test("Fase 4 / GET /deliveries/:id de un SAME_DAY refleja la misma promesa que devolvió el alta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4();
    const { json: created1 } = await postDelivery(store.token, deliveryBody({ account_id: store.accountId, service_code: "SAME_DAY" }));
    created.deliveryIds.push(created1.deliveryID);

    const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${created1.deliveryID}`, { headers: authHeaders(store.token) });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(json.promise, created1.promise);
  });
});

test("Fase 4 / POST /deliveries/:id/cancel de un SAME_DAY todavía ENTERED: 200, mismo camino STANDARD de siempre (is_turbo=false)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const store = await crearStoreFase4();
    const { json: createdDelivery } = await postDelivery(store.token, deliveryBody({ account_id: store.accountId, service_code: "SAME_DAY" }));
    created.deliveryIds.push(createdDelivery.deliveryID);

    const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${createdDelivery.deliveryID}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(store.token) },
      body: JSON.stringify({ reason: "test" }),
    });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const row = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [createdDelivery.deliveryID]);
    assert.equal(row.rows[0].ops_status, "CANCELLED");
  });
});

test("Fase 4 / regresión: STANDARD y TURBO sin cambios -- misma forma de respuesta y mismo precio de siempre tras la extensión de Fase 4", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await postDelivery(storeA.token, deliveryBody());
  assert.equal(res.status, 201, JSON.stringify(json));
  created.deliveryIds.push(json.deliveryID);
  assert.equal(json.tier, "CABA");
  assert.equal(json.price, 1111);
  // STANDARD sigue siendo kind="pickup" (nunca delivery_commitment) después
  // de Fase 4, disponible o no -- no se afirma disponibilidad porque
  // storeA no tiene por qué tener cutoffs configurados para hoy.
  assert.equal(json.promise.delivery_commitment, null, "STANDARD nunca debe pasar a ser delivery_commitment después de Fase 4");
  assert.equal(json.promise.service_code, "STANDARD");
});


// ---------------------------------------------------------------------
// Auditoría 28-nov-2026
// ---------------------------------------------------------------------

test("auditoría / GET /deliveries paginado: limit, has_more y next_cursor sin repetir ni saltear", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const mios = [];
  for (let i = 0; i < 3; i++) {
    const { json } = await postDelivery(storeA.token, deliveryBody());
    created.deliveryIds.push(json.deliveryID);
    mios.push(json.deliveryID);
  }
  const all = await (await fetch(`${baseUrl}/v2/store/external/deliveries?limit=1000`, { headers: authHeaders(storeA.token) })).json();
  const total = all.deliveries.map((d) => Number(d.id));
  assert.ok(mios.every((id) => total.includes(id)));

  const vistos = [];
  let cursor = null;
  for (let vuelta = 0; vuelta < 1000; vuelta++) {
    const qs = new URLSearchParams({ limit: "2", ...(cursor ? { cursor } : {}) });
    const page = await (await fetch(`${baseUrl}/v2/store/external/deliveries?${qs}`, { headers: authHeaders(storeA.token) })).json();
    assert.ok(page.deliveries.length <= 2);
    vistos.push(...page.deliveries.map((d) => Number(d.id)));
    if (!page.has_more) { assert.equal(page.next_cursor, null); break; }
    assert.ok(page.next_cursor);
    cursor = page.next_cursor;
  }
  assert.deepEqual(vistos, total, "las páginas juntas son el listado completo, en el mismo orden");
});

test("auditoría / GET /deliveries: limit o cursor inválidos -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const qs of ["limit=0", "limit=1001", "limit=abc", "cursor=basura", `cursor=${Buffer.from(JSON.stringify({ f: "x", id: -1 })).toString("base64url")}`]) {
    const res = await fetch(`${baseUrl}/v2/store/external/deliveries?${qs}`, { headers: authHeaders(storeA.token) });
    assert.equal(res.status, 400, qs);
  }
});

test("auditoría / topes: cantidad_bultos 1..100 e importe_cobranza hasta 9999999999.99", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const malos = [{ cantidad_bultos: 101 }, { cantidad_bultos: 40000 }, { importe_cobranza: 1e10 }];
  for (const o of malos) {
    const { res, json } = await postDelivery(storeA.token, deliveryBody(o));
    assert.equal(res.status, 400, JSON.stringify(o));
    assert.match(json.error, /entre/);
  }
  const ok = await postDelivery(storeA.token, deliveryBody({ cantidad_bultos: 100 }));
  assert.equal(ok.res.status, 201);
  created.deliveryIds.push(ok.json.deliveryID);
});

test("auditoría / misma Idempotency-Key y misma cotización a la vez: los dos reciben el MISMO envío, nunca 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (let intento = 0; intento < 3; intento++) {
    const { json: options } = await postDeliveryOptions(storeA.token, { postal_code: "1001" });
    const standard = options.options.find((o) => o.service_code === "STANDARD");
    const key = freshIdemKey();
    const body = deliveryBody({ account_id: accountA, quote_id: standard.quote_id });
    const [a, b] = await Promise.all([postDelivery(storeA.token, body, { idempotencyKey: key }), postDelivery(storeA.token, body, { idempotencyKey: key })]);
    // B17: el alta y la repetición traen los dos deliveryID.
    assert.ok(a.json.deliveryID && b.json.deliveryID, "la repetición también trae deliveryID");
    const idDe = (r) => Number(r.json.deliveryID);
    for (const r of [a, b]) if (idDe(r)) created.deliveryIds.push(idDe(r));
    assert.ok([200, 201].includes(a.res.status), JSON.stringify(a.json));
    assert.ok([200, 201].includes(b.res.status), JSON.stringify(b.json));
    assert.ok(idDe(a) > 0);
    assert.equal(idDe(a), idDe(b));
  }
});

test("auditoría B11: un error de la base no llega crudo al integrador", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/99999999999999999999`, { headers: authHeaders(storeA.token) });
  const json = await res.json();
  assert.ok([400, 404, 500].includes(res.status), String(res.status));
  assert.doesNotMatch(String(json.error), /out of range|integer|bigint|relation|column|constraint/i);
});

test("auditoría B13/B17: misma Idempotency-Key con otra cotización -> 409; reintento igual -> mismo envío con deliveryID", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const op1 = (await postDeliveryOptions(storeA.token, { postal_code: "1001" })).json.options.find((o) => o.service_code === "STANDARD");
  const op2 = (await postDeliveryOptions(storeA.token, { postal_code: "1001" })).json.options.find((o) => o.service_code === "STANDARD");
  const key = freshIdemKey();
  const body = deliveryBody({ account_id: accountA, quote_id: op1.quote_id });
  const first = await postDelivery(storeA.token, body, { idempotencyKey: key });
  assert.equal(first.res.status, 201);
  created.deliveryIds.push(first.json.deliveryID);

  const again = await postDelivery(storeA.token, body, { idempotencyKey: key });
  assert.equal(again.res.status, 200);
  assert.equal(again.json.deliveryID, first.json.deliveryID);
  assert.equal(again.json.lynx_code, first.json.lynx_code);
  assert.equal(again.json.label_url, first.json.label_url);

  const otraCotizacion = await postDelivery(storeA.token, { ...body, quote_id: op2.quote_id }, { idempotencyKey: key });
  assert.equal(otraCotizacion.res.status, 409);
});

test("auditoría B13: un envío con la huella vieja (sin servicio ni cotización) sigue aceptando su reintento", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const crypto = require("crypto");
  const key = freshIdemKey();
  const body = deliveryBody({ account_id: accountA });
  const first = await postDelivery(storeA.token, body, { idempotencyKey: key });
  assert.equal(first.res.status, 201);
  created.deliveryIds.push(first.json.deliveryID);
  const LEGACY = ["account_id", "nombre_destinatario", "telefono_destinatario", "comentario_destino", "direccion", "codigo_postal", "localidad", "provincia",
    "delivery_latitude", "delivery_longitude", "aditional_notes", "tipo_envio", "external_reference", "cantidad_bultos", "importe_cobranza"];
  const norm = {}; for (const f of LEGACY) norm[f] = body[f] === undefined ? null : body[f];
  const legacy = crypto.createHash("sha256").update(JSON.stringify(norm)).digest("hex");
  await pool.query(`UPDATE public.deliveries SET idempotency_fingerprint = $2 WHERE id = $1`, [first.json.deliveryID, legacy]);
  const again = await postDelivery(storeA.token, body, { idempotencyKey: key });
  assert.equal(again.res.status, 200);
  assert.equal(again.json.deliveryID, first.json.deliveryID);
});
