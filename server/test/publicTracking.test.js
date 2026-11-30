// Fase 6 ("LYNX — Master Plan: External API 2.0", Tracking público).
// Contra Postgres real. Monta en un solo server de test tanto el router
// autenticado por Store Token (/v2/store/external) como el público sin
// ningún auth (/v2/public/tracking) -- igual que conviven en producción --
// para poder probar el flujo real: se crea un Delivery vía External API,
// se usa el tracking_url que devuelve, y se consulta sin credenciales.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
process.env.PUBLIC_TRACKING_BASE_URL = "http://localhost:4000";

const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyStoreToken } = require("../auth/middleware");
const { hashStoreToken } = require("../auth/storeTokenHash");
const externalRoutes = require("../current/seller/external");
const publicTrackingRoutes = require("../current/delivery/publicTracking");
const {
  generateTrackingToken, buildTrackingUrl, ensureTrackingToken, ensureTrackingTokensBulk,
  revokeTrackingToken, regenerateTrackingToken, resolveTrackingToken,
} = require("../current/delivery/trackingToken");
const { checkAndConsume: checkAndConsumeTracking } = require("../current/delivery/publicTrackingRateLimit");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;

const created = { deliveryIds: [], storeIds: [], tariffIds: [], accountIds: [] };

function signStoreToken({ storeId, tarifaId, nombreFantasia = "Tracking Test" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, tarifa_id: tarifaId }, JWT_SECRET);
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use("/v2/store/external", verifyStoreToken, externalRoutes);
  app.use("/v2/public/tracking", publicTrackingRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.webhook_events WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.delivery_tracking_tokens WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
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
    if (created.tariffIds.length) {
      await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
      await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    }
    await pool.end();
  }
});

async function crearDeliverySimple(storeId = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, store_id) VALUES ('TrackingTest', $1) RETURNING id`,
    [storeId]
  );
  created.deliveryIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [rows[0].id]);
  return rows[0].id;
}

async function setDeliveryStatus(deliveryId, fields) {
  const cols = Object.keys(fields);
  const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(", ");
  await pool.query(`UPDATE public.delivery_status SET ${sets} WHERE delivery_id = $1`, [deliveryId, ...cols.map((c) => fields[c])]);
}

async function fetchJson(path) {
  const res = await fetch(`${baseUrl}${path}`);
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

// =========================================================================
// trackingToken.js -- unidad
// =========================================================================

test("trackingToken: generateTrackingToken da tokens únicos, URL-safe, de alta entropía", () => {
  const a = generateTrackingToken();
  const b = generateTrackingToken();
  assert.notEqual(a, b);
  assert.ok(a.length >= 28);
  assert.match(a, /^[A-Za-z0-9_-]+$/); // base64url: nunca +, /, =
});

test("trackingToken: buildTrackingUrl null sin base configurada, armado correcto con base", () => {
  const prev = process.env.PUBLIC_TRACKING_BASE_URL;
  delete process.env.PUBLIC_TRACKING_BASE_URL;
  assert.equal(buildTrackingUrl("abc"), null);
  process.env.PUBLIC_TRACKING_BASE_URL = "https://lynxlogistic.com/";
  assert.equal(buildTrackingUrl("abc"), "https://lynxlogistic.com/track/abc");
  assert.equal(buildTrackingUrl(null), null);
  process.env.PUBLIC_TRACKING_BASE_URL = prev;
});

test("trackingToken: ensureTrackingToken crea uno solo y lo reutiliza en llamadas repetidas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const t1 = await ensureTrackingToken(pool, deliveryId);
  const t2 = await ensureTrackingToken(pool, deliveryId);
  assert.ok(t1);
  assert.equal(t1, t2); // nunca un token distinto en la segunda consulta
});

test("trackingToken: ensureTrackingTokensBulk resuelve varios Deliveries en una sola pasada, sin pisar los que ya tenían", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const d1 = await crearDeliverySimple();
  const d2 = await crearDeliverySimple();
  const existing = await ensureTrackingToken(pool, d1); // d1 ya tiene token antes del bulk

  const map = await ensureTrackingTokensBulk(pool, [d1, d2]);
  assert.equal(map.get(d1), existing); // no se regeneró
  assert.ok(map.get(d2));
  assert.notEqual(map.get(d1), map.get(d2));
});

test("trackingToken: revoke + regenerate invalidan el anterior y emiten uno nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const original = await ensureTrackingToken(pool, deliveryId);

  const revoked = await revokeTrackingToken(pool, deliveryId);
  assert.equal(revoked, true);
  assert.equal(await resolveTrackingToken(pool, original), null); // el viejo ya no resuelve

  const nuevo = await ensureTrackingToken(pool, deliveryId); // sin ninguno activo, crea uno nuevo
  assert.notEqual(nuevo, original);

  const regenerated = await regenerateTrackingToken(pool, deliveryId);
  assert.notEqual(regenerated, nuevo);
  assert.equal(await resolveTrackingToken(pool, nuevo), null);
  assert.equal(await resolveTrackingToken(pool, regenerated), deliveryId);
});

test("trackingToken: resolveTrackingToken es null para inexistente, revocado o formato inválido", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal(await resolveTrackingToken(pool, "no-existe-nunca"), null);
  assert.equal(await resolveTrackingToken(pool, "x".repeat(200)), null); // formato inválido (muy largo)
  assert.equal(await resolveTrackingToken(pool, ""), null);
  assert.equal(await resolveTrackingToken(pool, null), null);
});

// =========================================================================
// publicTrackingRateLimit.js
// =========================================================================

test("publicTrackingRateLimit: permite hasta el límite y bloquea a partir de ahí, ventana propia por clave", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const key = `test-key-${Date.now()}-${Math.random()}`;
  const r1 = await checkAndConsumeTracking(key, { limit: 2, windowSeconds: 60 });
  const r2 = await checkAndConsumeTracking(key, { limit: 2, windowSeconds: 60 });
  const r3 = await checkAndConsumeTracking(key, { limit: 2, windowSeconds: 60 });
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);
  assert.ok(r3.retryAfterSeconds > 0);

  const otraClave = `test-key-${Date.now()}-${Math.random()}-otra`;
  const rOtra = await checkAndConsumeTracking(otraClave, { limit: 2, windowSeconds: 60 });
  assert.equal(rOtra.allowed, true); // clave distinta, ventana propia
});

// =========================================================================
// Endpoint público -- HTTP end-to-end
// =========================================================================

test("GET /v2/public/tracking/:token -- token inexistente da 404 genérico, sin distinguir motivo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { status, json, headers } = await fetchJson("/v2/public/tracking/no-existe-este-token");
  assert.equal(status, 404);
  assert.equal(json.ok, false);
  assert.equal(headers.get("cache-control"), "no-store");
});

test("GET /v2/public/tracking/:token -- Delivery recién creado, sin etiqueta: READY_TO_PRINT, timeline de un solo hito", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);

  const { status, json, headers } = await fetchJson(`/v2/public/tracking/${token}`);
  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.tracking.public_status, "READY_TO_PRINT");
  assert.equal(json.tracking.delivered_at, null);
  assert.equal(json.tracking.timeline.length, 1);
  assert.equal(json.tracking.timeline[0].public_status, "READY_TO_PRINT");
  assert.equal(headers.get("x-robots-tag"), "noindex");
});

test("GET /v2/public/tracking/:token -- token revocado da el mismo 404 genérico que uno inexistente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  await revokeTrackingToken(pool, deliveryId);

  const { status, json } = await fetchJson(`/v2/public/tracking/${token}`);
  assert.equal(status, 404);
  assert.equal(json.ok, false);
});

test("GET /v2/public/tracking/:token -- DELIVERED expone delivered_at igual a completed_at", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  const completedAt = new Date();
  await setDeliveryStatus(deliveryId, { ops_status: "DELIVERED", completed_at: completedAt });

  const { json } = await fetchJson(`/v2/public/tracking/${token}`);
  assert.equal(json.tracking.public_status, "DELIVERED");
  assert.equal(new Date(json.tracking.delivered_at).getTime(), completedAt.getTime());
});

// Fase 7 (certificación): hallazgo real -- completed_at SOLO lo escribe el
// escaneo real del chofer (routeService.recordOutcome). El camino de
// reconciliación de Mercado Libre/Flex (opsService.reconcileFromProvider)
// también transiciona a DELIVERED pero nunca toca esa columna -- sin el
// fallback, delivered_at salía null para esos envíos aunque public_status
// ya fuera DELIVERED. Regresión de la corrección en loadDeliveryForTracking.
test("GET /v2/public/tracking/:token -- DELIVERED sin completed_at (camino de reconcileFromProvider) cae al último delivery_ops_events", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  await setDeliveryStatus(deliveryId, { ops_status: "DELIVERED" }); // completed_at NUNCA se setea, a propósito
  const opsAt = new Date();
  await pool.query(
    `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, at)
     VALUES ($1,'OUT_FOR_DELIVERY','DELIVERED','system','test',$2)`,
    [deliveryId, opsAt]
  );

  const { json } = await fetchJson(`/v2/public/tracking/${token}`);
  assert.equal(json.tracking.public_status, "DELIVERED");
  assert.ok(json.tracking.delivered_at, "no debe quedar null solo porque completed_at nunca se escribió");
  assert.equal(new Date(json.tracking.delivered_at).getTime(), opsAt.getTime());

  await pool.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = $1`, [deliveryId]);
});

test("GET /v2/public/tracking/:token -- con webhook_events reales, la cronología viene de ahí (no del fallback)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);

  await pool.query(
    `INSERT INTO public.webhook_events (delivery_id, event_type, public_status, previous_public_status, payload, occurred_at)
     VALUES ($1,'delivery.created','READY_TO_PRINT',NULL,'{}', NOW() - INTERVAL '2 hours'),
            ($1,'delivery.status_changed','TO_PICKUP','READY_TO_PRINT','{}', NOW() - INTERVAL '1 hour')`,
    [deliveryId]
  );
  await setDeliveryStatus(deliveryId, { ops_status: "ENTERED", label_printed_at: new Date() }); // TO_PICKUP actual

  const { json } = await fetchJson(`/v2/public/tracking/${token}`);
  assert.equal(json.tracking.timeline.length, 2);
  assert.equal(json.tracking.timeline[0].public_status, "READY_TO_PRINT");
  assert.equal(json.tracking.timeline[1].public_status, "TO_PICKUP");
  assert.equal(json.tracking.public_status, "TO_PICKUP");
});

test("GET /v2/public/tracking/:token -- con promesa persistida (STANDARD), el shape pickup viene completo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { rows } = await pool.query(`SELECT id FROM public.delivery_services WHERE code = 'STANDARD'`);
  const serviceId = rows[0].id;
  const deliveryId = await crearDeliverySimple();
  const token = await ensureTrackingToken(pool, deliveryId);
  await pool.query(
    `INSERT INTO public.delivery_promises (delivery_id, service_id, promised_date, rule_snapshot)
     VALUES ($1,$2,CURRENT_DATE + 1, '{}')`,
    [deliveryId, serviceId]
  );

  const { json } = await fetchJson(`/v2/public/tracking/${token}`);
  assert.equal(json.tracking.promise.available, true);
  assert.equal(json.tracking.promise.service_code, "STANDARD");
  assert.ok(json.tracking.promise.pickup?.estimated_date);
  assert.equal(json.tracking.promise.delivery_commitment, null);
});

// =========================================================================
// Integración con External API -- POST/GET /deliveries ya incluyen tracking_url
// =========================================================================

let tariffId, storeId, token, accountId;

test.before(async () => {
  if (!dbAvailable) return;
  const t = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',1000,2000,3000,4000) RETURNING id`,
    [`TEST-TRACKING-${Date.now()}`]
  );
  tariffId = t.rows[0].id;
  created.tariffIds.push(tariffId);
  await pool.query(`INSERT INTO public.postal_codes (code) VALUES ('1000') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1000','CABA')`, [tariffId]);

  const s = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, tarifa_id, active)
     VALUES ($1,'Dirección de prueba 123','1001',$2,TRUE) RETURNING id`,
    [`Tracking Store ${Date.now()}`, tariffId]
  );
  storeId = s.rows[0].id;
  created.storeIds.push(storeId);
  // Mismo invariante que store.js garantiza al crear una Store real --
  // sin esto, resolveEnabledService('STANDARD') rechaza el alta.
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled)
     SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
    [storeId]
  );

  const acc = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api',$1,true) RETURNING id`,
    [`Tracking Account ${Date.now()}`]
  );
  accountId = acc.rows[0].id;
  created.accountIds.push(accountId);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [storeId, accountId]);

  // Fase 7.2 (simplificación definitiva): sin fallback a texto plano.
  token = signStoreToken({ storeId, tarifaId: tariffId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);
});

async function postJson(path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function getJson(path) {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test("POST /deliveries -- devuelve tracking_url y el público resuelve exactamente ese Delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const body = { account_id: accountId, nombre_destinatario: "Juan", direccion: "Calle 123", codigo_postal: "1000", cantidad_bultos: 1, importe_cobranza: 0 };
  const { status, json } = await postJson("/v2/store/external/deliveries", body, { "Idempotency-Key": `track-${Date.now()}-${Math.random()}` });
  assert.equal(status, 201);
  created.deliveryIds.push(json.deliveryID);
  assert.ok(json.tracking_url);
  assert.equal(json.tracking_url, json.delivery.tracking_url);

  const tok = json.tracking_url.split("/track/")[1];
  const pub = await fetchJson(`/v2/public/tracking/${tok}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.json.tracking.lynx_code, json.lynx_code);
});

test("GET /deliveries/:id -- devuelve el MISMO tracking_url en consultas repetidas (nunca uno nuevo)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const body = { account_id: accountId, nombre_destinatario: "Ana", direccion: "Calle 456", codigo_postal: "1000", cantidad_bultos: 1, importe_cobranza: 0 };
  const { json: created1 } = await postJson("/v2/store/external/deliveries", body, { "Idempotency-Key": `track2-${Date.now()}-${Math.random()}` });
  created.deliveryIds.push(created1.deliveryID);

  const { json: get1 } = await getJson(`/v2/store/external/deliveries/${created1.deliveryID}`);
  const { json: get2 } = await getJson(`/v2/store/external/deliveries/${created1.deliveryID}`);
  assert.equal(get1.delivery.tracking_url, created1.tracking_url);
  assert.equal(get1.delivery.tracking_url, get2.delivery.tracking_url);
});

test("GET /deliveries (list) -- no crea tokens: un histórico sin token sale sin tracking_url; GET /deliveries/:id sí lo genera", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDeliverySimple(storeId); // insertado directo por SQL, sin pasar por POST -- simula "anterior a Fase 6"

  const { status, json } = await getJson("/v2/store/external/deliveries");
  assert.equal(status, 200);
  const row = json.deliveries.find((d) => d.id === deliveryId);
  assert.ok(row, "el Delivery histórico debe aparecer en el listado");
  assert.equal(row.tracking_url, null, "el listado solo lee: no genera tokens");
  const n = await pool.query(`SELECT count(*)::int AS n FROM public.delivery_tracking_tokens WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(n.rows[0].n, 0);

  const one = await getJson(`/v2/store/external/deliveries/${deliveryId}`);
  assert.ok(one.json.delivery.tracking_url, "el detalle lo genera la primera vez, como siempre");
  const again = await getJson("/v2/store/external/deliveries");
  assert.equal(again.json.deliveries.find((d) => d.id === deliveryId).tracking_url, one.json.delivery.tracking_url);
});

test("POST /deliveries/:id/tracking/regenerate -- invalida el enlace anterior y entrega uno nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const body = { account_id: accountId, nombre_destinatario: "Pedro", direccion: "Calle 789", codigo_postal: "1000", cantidad_bultos: 1, importe_cobranza: 0 };
  const { json: creado } = await postJson("/v2/store/external/deliveries", body, { "Idempotency-Key": `track3-${Date.now()}-${Math.random()}` });
  created.deliveryIds.push(creado.deliveryID);
  const tokenViejo = creado.tracking_url.split("/track/")[1];

  const { status, json } = await postJson(`/v2/store/external/deliveries/${creado.deliveryID}/tracking/regenerate`, {});
  assert.equal(status, 200);
  const tokenNuevo = json.tracking_url.split("/track/")[1];
  assert.notEqual(tokenNuevo, tokenViejo);

  const viejo = await fetchJson(`/v2/public/tracking/${tokenViejo}`);
  assert.equal(viejo.status, 404);
  const nuevo = await fetchJson(`/v2/public/tracking/${tokenNuevo}`);
  assert.equal(nuevo.status, 200);
});
