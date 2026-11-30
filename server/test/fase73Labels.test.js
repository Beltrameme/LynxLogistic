// Fase 7.3 (certificación final, sección 10 — Etiquetas): no alcanza con
// que el endpoint devuelva 200 -- hay que verificar que el contenido sea
// realmente utilizable (SVG bien formado, HTML descargable con TODOS los
// bultos, aislamiento real). Mismas convenciones de fixture que
// test/storeExternalApi.test.js: monta solo verifyStoreToken + el router
// externo, contra Postgres real.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyStoreToken } = require("../auth/middleware");
const externalRoutes = require("../current/seller/external");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;

const created = { deliveryIds: [], storeIds: [], tariffIds: [], accountIds: [] };

function signStoreToken({ storeId, tarifaId, nombreFantasia = "Label Test" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, tarifa_id: tarifaId }, JWT_SECRET);
}

async function crearTarifa() {
  const nombre = `TEST-LABEL-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',1111,2222,3333,4444) RETURNING id`,
    [nombre]
  );
  created.tariffIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [rows[0].id]);
  return rows[0].id;
}

async function crearStore(tarifaId) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, tarifa_id, active)
     VALUES ($1,'Dirección de prueba 123','1001',$2,true) RETURNING id`,
    [`Store Label Test ${Date.now()}-${Math.random()}`, tarifaId]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled) SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
    [storeId]
  );
  const token = signStoreToken({ storeId, tarifaId });
  await pool.query(
    `UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`,
    [storeId, crypto.createHash("sha256").update(token, "utf8").digest("hex")]
  );
  return { storeId, token };
}

async function crearAccount(storeId) {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api',$1,true) RETURNING id`,
    [`Account Label Test ${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [storeId, rows[0].id]);
  return rows[0].id;
}

function freshIdemKey() {
  return `test-label-idem-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function postDelivery(token, body) {
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "Idempotency-Key": freshIdemKey() },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  return { res, json };
}

function deliveryBody(accountId, overrides = {}) {
  return {
    account_id: accountId,
    nombre_destinatario: "Juan Pérez",
    direccion: "Av. Siempre Viva 742",
    codigo_postal: "1001",
    localidad: "CABA",
    tipo_envio: "estandar",
    cantidad_bultos: 1,
    importe_cobranza: 0,
    ...overrides,
  };
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use("/v2/store/external", verifyStoreToken, externalRoutes);
  await new Promise((resolve) => { server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); }); });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    if (created.accountIds.length) {
      await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = ANY($1::int[])`, [created.accountIds]);
      await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    }
    if (created.tariffIds.length) {
      await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
      await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    }
    await pool.end();
  }
});

let storeA, accountA, storeB;

test.before(async () => {
  if (!dbAvailable) return;
  const tarifaId = await crearTarifa();
  storeA = await crearStore(tarifaId);
  accountA = await crearAccount(storeA.storeId);
  const tarifaBId = await crearTarifa();
  storeB = await crearStore(tarifaBId);
});

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

// =========================================================================
// 1. SVG default -- bien formado, con el lynx_code real adentro
// =========================================================================

test("GET /deliveries/:id/label (sin format): SVG bien formado, Content-Type correcto, contiene el lynx_code real", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA));
  created.deliveryIds.push(json.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label`, { headers: authHeaders(storeA.token) });
  const body = await res.text();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/svg+xml; charset=utf-8");
  assert.ok(body.startsWith("<svg"), "el body debe ser un SVG bien formado, no solo cualquier texto 200");
  assert.ok(body.includes("</svg>"), "el SVG debe estar cerrado");
  assert.ok(body.includes(json.lynx_code), "el SVG debe mostrar el lynx_code real del envío, no un placeholder");
});

// =========================================================================
// 2. ?format=thermal / ?format=a4 -- HTML descargable con TODOS los bultos
// =========================================================================

test("GET /deliveries/:id/label?format=thermal: HTML descargable con los 3 bultos, cada uno con su propia página", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA, { cantidad_bultos: 3 }));
  created.deliveryIds.push(json.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label?format=thermal`, { headers: authHeaders(storeA.token) });
  const html = await res.text();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const disposition = res.headers.get("content-disposition");
  assert.ok(disposition && disposition.includes("attachment") && disposition.includes(`etiqueta-${json.lynx_code}-thermal.html`), `Content-Disposition debe nombrar un archivo sensato, fue: ${disposition}`);

  // 3 bultos -> 3 páginas .label-page, cada una con su propio badge BULTO x/3.
  const paginas = (html.match(/class="label-page"/g) || []).length;
  assert.equal(paginas, 3, "deben aparecer las 3 páginas (una por bulto), no solo 1");
  assert.equal((html.match(/BULTO 1\/3/) || []).length, 1);
  assert.equal((html.match(/BULTO 2\/3/) || []).length, 1);
  assert.equal((html.match(/BULTO 3\/3/) || []).length, 1);
  assert.ok(html.includes(json.lynx_code), "el HTML debe contener el lynx_code real");
});

test("GET /deliveries/:id/label?format=a4: HTML descargable con grilla de celdas, una por bulto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA, { cantidad_bultos: 3 }));
  created.deliveryIds.push(json.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label?format=a4`, { headers: authHeaders(storeA.token) });
  const html = await res.text();

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  const disposition = res.headers.get("content-disposition");
  assert.ok(disposition && disposition.includes(`etiqueta-${json.lynx_code}-a4.html`));

  const celdas = (html.match(/class="label-cell"/g) || []).length;
  assert.equal(celdas, 3, "deben aparecer las 3 celdas A4 (una por bulto), no solo 1");
  assert.equal((html.match(/BULTO 1\/3/) || []).length, 1);
  assert.equal((html.match(/BULTO 2\/3/) || []).length, 1);
  assert.equal((html.match(/BULTO 3\/3/) || []).length, 1);
});

// =========================================================================
// 3. format inválido -> 400 claro
// =========================================================================

test("GET /deliveries/:id/label?format=invalidvalue: 400 con error claro, nunca se interpreta como el default", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA));
  created.deliveryIds.push(json.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label?format=invalidvalue`, { headers: authHeaders(storeA.token) });
  const body = await res.json();

  assert.equal(res.status, 400);
  assert.ok(body.error && /thermal/.test(body.error) && /a4/.test(body.error), `el error debe listar los valores aceptados, fue: ${body.error}`);
});

// =========================================================================
// 4. ?bulto=N -- SVGs realmente distintos por bulto
// =========================================================================

test("GET /deliveries/:id/label?bulto=N: cada bulto devuelve un SVG REALMENTE distinto, no el mismo repetido", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA, { cantidad_bultos: 2 }));
  created.deliveryIds.push(json.deliveryID);

  const res1 = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label?bulto=1`, { headers: authHeaders(storeA.token) });
  const svg1 = await res1.text();
  const res2 = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label?bulto=2`, { headers: authHeaders(storeA.token) });
  const svg2 = await res2.text();

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.notEqual(svg1, svg2, "bulto=1 y bulto=2 deben devolver cuerpos distintos (badge BULTO 1/2 vs 2/2)");
  assert.ok(svg1.includes("BULTO 1/2"));
  assert.ok(svg2.includes("BULTO 2/2"));
});

// =========================================================================
// 5-6. Inexistente / de otra Store -> 404
// =========================================================================

test("GET /deliveries/:id/label de un id inexistente: 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/999999999/label`, { headers: authHeaders(storeA.token) });
  assert.equal(res.status, 404);
});

test("GET /deliveries/:id/label de un Delivery de OTRA Store: 404 (nunca 403, mismo criterio de no revelar existencia)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA));
  created.deliveryIds.push(json.deliveryID);

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label`, { headers: authHeaders(storeB.token) });
  assert.equal(res.status, 404);
});

// =========================================================================
// 7. Después de cancelado -- comportamiento observado, no corregido
// =========================================================================

test("GET /deliveries/:id/label después de cancelado: sigue devolviendo la etiqueta (reimpresión), comportamiento observado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { json } = await postDelivery(storeA.token, deliveryBody(accountA));
  created.deliveryIds.push(json.deliveryID);

  const cancelRes = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/cancel`, {
    method: "POST", headers: { "Content-Type": "application/json", ...authHeaders(storeA.token) }, body: JSON.stringify({}),
  });
  assert.equal(cancelRes.status, 200, "la cancelación previa a custodia debe ser exitosa para que este test sea válido");

  const res = await fetch(`${baseUrl}/v2/store/external/deliveries/${json.deliveryID}/label`, { headers: authHeaders(storeA.token) });
  const body = await res.text();
  assert.equal(res.status, 200, "la etiqueta de un envío cancelado sigue siendo descargable/reimprimible -- labelFor() no consulta ops_status");
  assert.ok(body.startsWith("<svg"));
});
