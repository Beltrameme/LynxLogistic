// Fase 7 ("LYNX — Master Plan: External API 2.0", Certificación integral).
// Pruebas de integración END-TO-END reales: encadenan TODO el camino que
// recorrería Perfectto -- catálogo -> cotización -> alta -> consulta ->
// etiqueta -> transiciones operativas reales -> evento -> entrega de
// webhook (contra un receptor HTTP local propio, NUNCA una URL de
// Perfectto) -> tracking público -- para los cuatro servicios. Esto es
// distinto de los tests unitarios/contractuales ya existentes (promise
// Service, quoteService, webhooks.test.js, storeExternalApi.test.js,
// publicTracking.test.js): acá se prueba la CADENA completa de una sola
// vez, que es justamente lo que esos archivos no cubren por separado.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

require("dotenv").config();
process.env.PUBLIC_TRACKING_BASE_URL = "http://localhost:4000";

const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyStoreToken } = require("../auth/middleware");
const { hashStoreToken } = require("../auth/storeTokenHash");
const externalRoutes = require("../current/seller/external");
const publicTrackingRoutes = require("../current/delivery/publicTracking");
const { transition, OPS } = require("../current/delivery/opsService");
const { processPendingRecomputes } = require("../current/delivery/webhookEvents");
const { deliverPendingWebhooks } = require("../current/delivery/webhookDispatch");
const { verifySignature } = require("../current/delivery/webhookSecurity");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;

const created = { deliveryIds: [], storeIds: [], tariffIds: [], accountIds: [], routeIds: [] };

function signStoreToken({ storeId, tarifaId, nombreFantasia = "Cert Test" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, tarifa_id: tarifaId }, JWT_SECRET);
}
function authHeaders(token) { return { Authorization: `Bearer ${token}` }; }
function freshIdemKey() { return `fase7-idem-${Date.now()}-${Math.random().toString(36).slice(2)}`; }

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
    if (created.routeIds.length) {
      await pool.query(`DELETE FROM public.routes WHERE id = ANY($1::int[])`, [created.routeIds]);
    }
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.webhook_events WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE account_id IN (SELECT id FROM public.account_data WHERE id = ANY($1::int[]))`, [created.accountIds]);
      await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_cutoffs WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.delivery_commitment_windows WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_services WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    if (created.accountIds.length) {
      await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE account_id = ANY($1::int[])`, [created.accountIds]);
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

// ---------------------------------------------------------------------
// Fixtures (mismos patrones ya validados en storeExternalApi.test.js,
// replicados acá -- cada archivo de test de este proyecto es autónomo)
// ---------------------------------------------------------------------

async function crearTarifa() {
  const nombre = `FASE7-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo)
     VALUES ($1,'STORE',1111,2222,3333,4444,2500) RETURNING id`,
    [nombre]
  );
  created.tariffIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.postal_codes (code) VALUES ('1001') ON CONFLICT DO NOTHING`);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [rows[0].id]);
  return rows[0].id;
}

const TURBO_STORE_LAT = -34.6037;
const TURBO_STORE_LNG = -58.3816;
const TURBO_NEAR_LAT = TURBO_STORE_LAT - 0.02;

async function crearStoreCompleta(tariffId) {
  const s = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, tarifa_id, active, latitude, longitude)
     VALUES ($1,'Dirección de prueba 123','1001',$2,TRUE,$3,$4) RETURNING id`,
    [`Cert Store ${Date.now()}-${Math.random()}`, tariffId, TURBO_STORE_LAT, TURBO_STORE_LNG]
  );
  const storeId = s.rows[0].id;
  created.storeIds.push(storeId);

  // STANDARD siempre habilitado (invariante real de store.js al crear una Store).
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled) SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
    [storeId]
  );
  // TURBO habilitado para esta Store (dispatch_ready global se activa en cada test con conTurboHabilitado).
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled) SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'TURBO'`,
    [storeId]
  );
  // SAME_DAY/NEXT_DAY habilitados con cobertura CABA y multiplicador real.
  for (const [code, mult] of [["SAME_DAY", 1.5], ["NEXT_DAY", 1.2]]) {
    await pool.query(
      `INSERT INTO public.store_services (store_id, service_id, enabled, eligible_tiers, price_multiplier)
       SELECT $1, id, TRUE, ARRAY['CABA'], $3 FROM public.delivery_services WHERE code = $2`,
      [storeId, code, mult]
    );
  }
  // Corte y ventana de entrega generosos los 7 días -- el test no depende del día real.
  for (let weekday = 0; weekday <= 6; weekday++) {
    await pool.query(
      `INSERT INTO public.store_cutoffs (store_id, weekday, window_seq, cutoff_time, active) VALUES ($1,$2,1,'23:59',true)`,
      [storeId, weekday]
    );
    for (const code of ["SAME_DAY", "NEXT_DAY"]) {
      await pool.query(
        `INSERT INTO public.delivery_commitment_windows (store_id, service_id, weekday, deliver_by, active)
         SELECT $1, id, $3, '23:59', TRUE FROM public.delivery_services WHERE code = $2
         ON CONFLICT (store_id, service_id, weekday) DO UPDATE SET deliver_by = '23:59', active = TRUE`,
        [storeId, code, weekday]
      );
    }
  }

  const acc = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api',$1,true) RETURNING id`,
    [`Cert Account ${Date.now()}-${Math.random()}`]
  );
  const accountId = acc.rows[0].id;
  created.accountIds.push(accountId);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [storeId, accountId]);

  // Fase 7.2 (simplificación definitiva): auth/middleware.js solo
  // autentica contra el hash -- sin fallback a texto plano.
  const token = signStoreToken({ storeId, tarifaId: tariffId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);

  return { storeId, accountId, token, tariffId };
}

async function conTurboHabilitado(fn) {
  const prevDispatchReady = await pool.query(`SELECT dispatch_ready FROM public.delivery_services WHERE code = 'TURBO'`);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code = 'TURBO'`);
  await pool.query(`UPDATE public.turbo_config SET active = TRUE WHERE id = 1`);
  const win = await pool.query(
    `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
     SELECT EXTRACT(DOW FROM NOW())::int, '00:00', '23:59', '23:59', TRUE RETURNING id`
  );
  try { await fn(); } finally {
    await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $1 WHERE code = 'TURBO'`, [prevDispatchReady.rows[0].dispatch_ready]);
    await pool.query(`UPDATE public.turbo_config SET active = FALSE WHERE id = 1`);
    await pool.query(`DELETE FROM public.turbo_delivery_windows WHERE id = $1`, [win.rows[0].id]);
  }
}

async function conFase4Habilitado(fn) {
  const prev = await pool.query(`SELECT code, dispatch_ready FROM public.delivery_services WHERE code IN ('SAME_DAY','NEXT_DAY')`);
  await pool.query(`UPDATE public.delivery_services SET dispatch_ready = TRUE WHERE code IN ('SAME_DAY','NEXT_DAY')`);
  try { await fn(); } finally {
    for (const row of prev.rows) {
      await pool.query(`UPDATE public.delivery_services SET dispatch_ready = $2 WHERE code = $1`, [row.code, row.dispatch_ready]);
    }
  }
}

async function esperar(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function esperarHasta(condFn, { timeoutMs = 3000, intervalMs = 50 } = {}) {
  const start = Date.now();
  for (;;) {
    if (await condFn()) return;
    if (Date.now() - start >= timeoutMs) throw new Error(`esperarHasta: no se cumplió en ${timeoutMs}ms`);
    await esperar(intervalMs);
  }
}

function startReceiver() {
  const hits = [];
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        hits.push({ headers: req.headers, body: JSON.parse(body) });
        res.writeHead(200).end("ok");
      });
    });
    srv.listen(0, "127.0.0.1", () => resolve({ srv, hits, url: `http://127.0.0.1:${srv.address().port}/hook` }));
  });
}
function stopReceiver(srv) { return new Promise((resolve) => srv.close(resolve)); }

async function crearSuscripcion(accountId, url, secret = "whsec_fase7") {
  const { rows } = await pool.query(
    `INSERT INTO public.store_webhook_subscriptions (account_id, url, secret, events)
     VALUES ($1,$2,$3,ARRAY['delivery.created','delivery.status_changed','delivery.delivered','delivery.failed_attempt','delivery.cancelled'])
     RETURNING id`,
    [accountId, url, secret]
  );
  return rows[0].id;
}

// Drena las dos fases (recompute + entrega HTTP real) UNA vez -- simula un
// tick del job. allowInsecure:true porque el receptor de test es http://
// sobre 127.0.0.1 (ver webhookSecurity.js) -- nunca se usaría así en real.
async function drenarWebhooks() {
  await processPendingRecomputes(pool);
  return deliverPendingWebhooks(pool, { allowInsecure: true });
}

async function postJson(token, path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(token), ...headers },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => null) };
}
async function getJson(token, path) {
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeaders(token) });
  return { res, json: await res.json().catch(() => null) };
}

function deliveryBodyFor(accountId, overrides = {}) {
  return {
    account_id: accountId, nombre_destinatario: "Destinatario Cert", direccion: "Calle Cert 123",
    codigo_postal: "1001", cantidad_bultos: 1, importe_cobranza: 0, ...overrides,
  };
}

// =========================================================================
// Sección 4/5 — E2E completo por servicio
// =========================================================================

test("E2E STANDARD -- catálogo, cotización, alta, reintento idempotente, transiciones reales, webhook y tracking consistentes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const receiver = await startReceiver();
  const subId = await crearSuscripcion(store.accountId, receiver.url);
  try {
    // 1. Catálogo: STANDARD debe estar listado (dispatch_ready=TRUE global + enabled).
    const services = await getJson(store.token, "/v2/store/external/services");
    assert.equal(services.res.status, 200);
    assert.ok(services.json.services.some((s) => s.code === "STANDARD"));

    // 2-4. Opciones -> quote_id real.
    const options = await postJson(store.token, "/v2/store/external/delivery-options", { postal_code: "1001", service_codes: ["STANDARD"] });
    assert.equal(options.res.status, 200);
    const opt = options.json.options.find((o) => o.service_code === "STANDARD");
    assert.equal(opt.eligible, true);
    assert.ok(opt.quote_id);
    assert.equal(opt.promise.pickup !== null, true, "STANDARD promete retiro, nunca entrega");
    assert.equal(opt.promise.delivery_commitment, null, "STANDARD no debe traer una promesa de entrega ficticia");

    // 5. Alta usando el quote_id.
    const idemKey = freshIdemKey();
    const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId, { quote_id: opt.quote_id }), { "Idempotency-Key": idemKey });
    assert.equal(alta.res.status, 201);
    const deliveryId = alta.json.deliveryID;
    created.deliveryIds.push(deliveryId);
    assert.ok(alta.json.tracking_url);

    // 6. Reintento con la MISMA Idempotency-Key -- mismo Delivery, nunca un segundo.
    const retry = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId, { quote_id: opt.quote_id }), { "Idempotency-Key": idemKey });
    assert.equal(retry.res.status, 200);
    assert.equal(retry.json.delivery.id, deliveryId);
    const countRows = await pool.query(`SELECT COUNT(*)::int AS n FROM public.deliveries WHERE id = $1`, [deliveryId]);
    assert.equal(countRows.rows[0].n, 1);

    // 7. Consulta puntual.
    const get1 = await getJson(store.token, `/v2/store/external/deliveries/${deliveryId}`);
    assert.equal(get1.res.status, 200);
    assert.equal(get1.json.delivery.tracking_url, alta.json.tracking_url);

    // 8. Etiqueta real.
    const label = await fetch(`${baseUrl}/v2/store/external/deliveries/${deliveryId}/label?format=thermal`, { headers: authHeaders(store.token) });
    assert.equal(label.status, 200);
    assert.match(label.headers.get("content-type") ?? "", /html/);

    // 9-10. Tracking (autenticado y público) deben coincidir.
    const token = alta.json.tracking_url.split("/track/")[1];
    const pubBefore = await fetch(`${baseUrl}/v2/public/tracking/${token}`);
    const pubBeforeJson = await pubBefore.json();
    // Etapa C: bajar la etiqueta por la API la deja «en preparación».
    assert.equal(get1.json.delivery.public_status, "READY_TO_PRINT");
    assert.equal(pubBeforeJson.tracking.public_status, "TO_PICKUP");
    const get2 = await getJson(store.token, `/v2/store/external/deliveries/${deliveryId}`);
    assert.equal(get2.json.delivery.public_status, pubBeforeJson.tracking.public_status);

    // 11-15. Transición operativa real, drenando el job DESPUÉS de cada paso
    // (camino feliz: el worker llega a tiempo) -> cada cambio público real
    // debe generar su propio evento y notificarse al receptor.
    const pasos = [OPS.COLLECTED, OPS.ARRIVED_WAREHOUSE, OPS.ASSIGNED_TO_ROUTE, OPS.OUT_FOR_DELIVERY, OPS.DELIVERED];
    for (const to of pasos) {
      await transition(pool, deliveryId, to, { source: "system", actor: "fase7" });
      await drenarWebhooks();
    }

    const eventos = await pool.query(`SELECT event_type, public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
    // delivery.created (alta) + PICKED_UP (COLLECTED/ARRIVED_WAREHOUSE colapsan, nunca duplican) + delivery.delivered.
    // ASSIGNED_TO_ROUTE -> público ASSIGNED, distinto de PICKED_UP -- sí debe aparecer.
    const statusesVistos = eventos.rows.map((r) => r.public_status);
    assert.ok(statusesVistos.includes("PICKED_UP"), `esperaba PICKED_UP en ${JSON.stringify(statusesVistos)}`);
    assert.ok(statusesVistos.includes("ASSIGNED"), `esperaba ASSIGNED en ${JSON.stringify(statusesVistos)}`);
    assert.ok(statusesVistos.includes("OUT_FOR_DELIVERY"));
    assert.ok(statusesVistos.includes("DELIVERED"));
    assert.equal(new Set(statusesVistos).size, statusesVistos.length, "nunca el mismo public_status dos veces (sin duplicados)");

    // El receptor debe haber recibido AL MENOS el evento terminal, con firma válida.
    assert.ok(receiver.hits.length >= 1);
    const last = receiver.hits[receiver.hits.length - 1];
    assert.equal(verifySignature("whsec_fase7", JSON.stringify(last.body), last.headers["x-lynx-signature"]), true);

    // 16. Tracking público refleja el estado final.
    const pubAfter = await fetch(`${baseUrl}/v2/public/tracking/${token}`);
    const pubAfterJson = await pubAfter.json();
    assert.equal(pubAfterJson.tracking.public_status, "DELIVERED");
    assert.ok(pubAfterJson.tracking.delivered_at);

    // 17. Cancelación inválida: ya hay custodia/entrega -> 409.
    const cancel = await postJson(store.token, `/v2/store/external/deliveries/${deliveryId}/cancel`, {});
    assert.equal(cancel.res.status, 409);
  } finally {
    await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE id = $1`, [subId]);
    await stopReceiver(receiver.srv);
  }
});

test("E2E STANDARD -- cancelación válida antes de custodia (ENTERED)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  assert.equal(alta.res.status, 201);
  created.deliveryIds.push(alta.json.deliveryID);

  const cancel = await postJson(store.token, `/v2/store/external/deliveries/${alta.json.deliveryID}/cancel`, { reason: "test" });
  assert.equal(cancel.res.status, 200);
  assert.equal(cancel.json.delivery.public_status, "CANCELLED");

  // Reintento de cancelación -> 409, nunca un segundo evento de cancelación.
  const cancel2 = await postJson(store.token, `/v2/store/external/deliveries/${alta.json.deliveryID}/cancel`, {});
  assert.equal(cancel2.res.status, 409);
});

test("E2E TURBO -- despacho real, promesa delivery_commitment, cancelación pre-custodia", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conTurboHabilitado(async () => {
    const tariffId = await crearTarifa();
    const store = await crearStoreCompleta(tariffId);
    const receiver = await startReceiver();
    const subId = await crearSuscripcion(store.accountId, receiver.url);
    try {
      const options = await postJson(store.token, "/v2/store/external/delivery-options", {
        postal_code: "1001", delivery_latitude: TURBO_NEAR_LAT, delivery_longitude: TURBO_STORE_LNG, service_codes: ["TURBO"],
      });
      const opt = options.json.options.find((o) => o.service_code === "TURBO");
      assert.equal(opt.eligible, true);
      assert.equal(opt.tier, null, "TURBO cotiza plano, nunca por tier");

      const alta = await postJson(store.token, "/v2/store/external/deliveries",
        deliveryBodyFor(store.accountId, { service_code: "TURBO", delivery_latitude: TURBO_NEAR_LAT, delivery_longitude: TURBO_STORE_LNG }),
        { "Idempotency-Key": freshIdemKey() });
      assert.equal(alta.res.status, 201);
      const deliveryId = alta.json.deliveryID;
      created.deliveryIds.push(deliveryId);
      assert.equal(alta.json.promise.delivery_commitment !== null, true);

      await esperarHasta(async () => {
        const r = await pool.query(`SELECT route_id FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
        if (r.rows.length) created.routeIds.push(r.rows[0].route_id);
        return r.rows.length > 0;
      });
      const dispatch = await pool.query(`SELECT status FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId]);
      assert.equal(dispatch.rows.length, 1);

      // ops_status sigue ENTERED durante oferta/asignación (Turbo nunca pasa
      // por ASSIGNED_TO_ROUTE) -- cancelación pre-custodia debe funcionar.
      const cancel = await postJson(store.token, `/v2/store/external/deliveries/${deliveryId}/cancel`, {});
      assert.equal(cancel.res.status, 200, "Turbo sin custodia física debe poder autocancelarse (Fase 3.6)");

      await drenarWebhooks();
      const eventos = await pool.query(`SELECT public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
      assert.ok(eventos.rows.some((r) => r.public_status === "CANCELLED"));
    } finally {
      await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE id = $1`, [subId]);
      await stopReceiver(receiver.srv);
    }
  });
});

test("E2E SAME_DAY -- cobertura por tier, multiplicador de precio, promesa delivery_commitment persistida", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const tariffId = await crearTarifa();
    const store = await crearStoreCompleta(tariffId);

    const options = await postJson(store.token, "/v2/store/external/delivery-options", { postal_code: "1001", service_codes: ["SAME_DAY"] });
    const opt = options.json.options.find((o) => o.service_code === "SAME_DAY");
    assert.equal(opt.eligible, true);
    assert.equal(opt.tier, "CABA");
    assert.equal(opt.price, 1111 * 1.5, "precio = tarifa por tier × price_multiplier, sin redondeos raros");

    const alta = await postJson(store.token, "/v2/store/external/deliveries",
      deliveryBodyFor(store.accountId, { service_code: "SAME_DAY", quote_id: opt.quote_id }), { "Idempotency-Key": freshIdemKey() });
    assert.equal(alta.res.status, 201);
    created.deliveryIds.push(alta.json.deliveryID);
    assert.equal(alta.json.promise.delivery_commitment !== null, true);

    // La promesa persistida no se recalcula en un GET posterior -- mismo valor.
    const get1 = await getJson(store.token, `/v2/store/external/deliveries/${alta.json.deliveryID}`);
    assert.deepEqual(get1.json.promise.delivery_commitment, alta.json.promise.delivery_commitment);
  });
});

test("E2E SAME_DAY -- tier no habilitado para la Store rechaza con 422 explícito", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const tariffId = await crearTarifa();
    const store = await crearStoreCompleta(tariffId);
    // GBA3 no está en eligible_tiers (solo CABA) -- se fuerza vía un CP de otro tier.
    await pool.query(`INSERT INTO public.postal_codes (code) VALUES ('9999') ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'9999','GBA3')`, [tariffId]);

    const alta = await postJson(store.token, "/v2/store/external/deliveries",
      deliveryBodyFor(store.accountId, { service_code: "SAME_DAY", codigo_postal: "9999" }), { "Idempotency-Key": freshIdemKey() });
    assert.equal(alta.res.status, 422);
    assert.match(alta.json.error, /SAME_DAY/);
  });
});

test("E2E NEXT_DAY -- promesa de entrega al día siguiente respetando ventana comprometida", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await conFase4Habilitado(async () => {
    const tariffId = await crearTarifa();
    const store = await crearStoreCompleta(tariffId);

    const alta = await postJson(store.token, "/v2/store/external/deliveries",
      deliveryBodyFor(store.accountId, { service_code: "NEXT_DAY" }), { "Idempotency-Key": freshIdemKey() });
    assert.equal(alta.res.status, 201);
    created.deliveryIds.push(alta.json.deliveryID);
    assert.equal(alta.json.promise.delivery_commitment !== null, true);
    assert.ok(alta.json.promise.delivery_commitment.date);

    const get1 = await getJson(store.token, `/v2/store/external/deliveries/${alta.json.deliveryID}`);
    assert.equal(get1.json.promise.delivery_commitment.date, alta.json.promise.delivery_commitment.date);
  });
});

// =========================================================================
// Sección 8 (parcial) -- identidad del integrador por el camino HTTP real,
// no por inserción directa (ya cubierto a nivel unitario en webhooks.test.js)
// =========================================================================

test("E2E -- dos integradores (account_id) en la MISMA Store, creados vía HTTP real: cada uno recibe solo sus propios eventos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);

  const acc2 = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api',$1,true) RETURNING id`,
    [`Cert Account B ${Date.now()}`]
  );
  const accountB = acc2.rows[0].id;
  created.accountIds.push(accountB);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [store.storeId, accountB]);

  const recA = await startReceiver();
  const recB = await startReceiver();
  const subA = await crearSuscripcion(store.accountId, recA.url, "whsec_a");
  const subB = await crearSuscripcion(accountB, recB.url, "whsec_b");
  try {
    const altaA = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
    created.deliveryIds.push(altaA.json.deliveryID);
    const altaB = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(accountB), { "Idempotency-Key": freshIdemKey() });
    created.deliveryIds.push(altaB.json.deliveryID);

    await drenarWebhooks();

    assert.equal(recA.hits.length, 1, "la suscripción de A solo ve el Delivery de A");
    assert.equal(recA.hits[0].body.data.delivery_id, String(altaA.json.deliveryID));
    assert.equal(recB.hits.length, 1, "la suscripción de B solo ve el Delivery de B");
    assert.equal(recB.hits[0].body.data.delivery_id, String(altaB.json.deliveryID));
  } finally {
    await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE id = ANY($1::int[])`, [[subA, subB]]);
    await stopReceiver(recA.srv);
    await stopReceiver(recB.srv);
  }
});

// =========================================================================
// Sección 8/9 -- defecto P0 CORREGIDO en Fase 7.1 (ver webhookEvents.js):
// varias transiciones reales antes de drenar el job ya NO colapsan en un
// solo evento mal etiquetado -- el recompute recorre delivery_ops_events
// desde el último punto procesado y emite un evento por cada cambio real
// de public_status en esa secuencia. Este test reproduce EXACTAMENTE el
// escenario que antes perdía información, y confirma que ahora no la pierde.
// =========================================================================

test("P0 CORREGIDO -- varias transiciones reales antes de drenar el job conservan TODAS las transiciones públicas, bien etiquetadas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  const deliveryId = alta.json.deliveryID;
  created.deliveryIds.push(deliveryId);

  // Cuatro transiciones reales encadenadas, SIN drenar el job entre medio
  // -- exactamente el escenario "el worker no llega a tiempo" (su intervalo
  // real es de 10s; un scanner o Turbo pueden encadenar varios estados en
  // menos tiempo que eso).
  await transition(pool, deliveryId, OPS.COLLECTED, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.ARRIVED_WAREHOUSE, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.ASSIGNED_TO_ROUTE, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.DELIVERED, { source: "system", actor: "fase7" });

  // delivery_ops_events SÍ tiene las 5 transiciones completas -- el dato
  // crudo nunca se perdió, el problema estaba solo en la capa de eventos
  // públicos (ya corregido).
  const opsEvents = await pool.query(`SELECT to_status FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
  assert.deepEqual(opsEvents.rows.map((r) => r.to_status), ["COLLECTED", "ARRIVED_WAREHOUSE", "ASSIGNED_TO_ROUTE", "OUT_FOR_DELIVERY", "DELIVERED"]);

  await drenarWebhooks();

  const events = await pool.query(`SELECT event_type, public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
  // Ahora: delivery.created con el estado REAL de creación (READY_TO_PRINT,
  // nunca el final), seguido de un evento por cada transición pública
  // real -- PICKED_UP (COLLECTED/ARRIVED_WAREHOUSE colapsan, nunca
  // duplican), ASSIGNED, OUT_FOR_DELIVERY, DELIVERED. Nada se pierde.
  assert.deepEqual(
    events.rows.map((r) => `${r.event_type}:${r.public_status}`),
    ["delivery.created:READY_TO_PRINT", "delivery.status_changed:PICKED_UP", "delivery.status_changed:ASSIGNED", "delivery.status_changed:OUT_FOR_DELIVERY", "delivery.delivered:DELIVERED"]
  );
});

test("P0 CORREGIDO -- creación seguida inmediatamente de entrega (sin pasos intermedios) también queda bien etiquetada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  const deliveryId = alta.json.deliveryID;
  created.deliveryIds.push(deliveryId);

  await transition(pool, deliveryId, OPS.COLLECTED, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.DELIVERED, { source: "system", actor: "fase7" });
  await drenarWebhooks();

  const events = await pool.query(`SELECT event_type, public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
  assert.equal(events.rows[0].event_type, "delivery.created");
  assert.equal(events.rows[0].public_status, "READY_TO_PRINT", "delivery.created conserva la semántica original, nunca el estado final");
  assert.equal(events.rows[events.rows.length - 1].event_type, "delivery.delivered");
});

test("P0 CORREGIDO -- dos workers concurrentes procesando el mismo Delivery no duplican ni desordenan eventos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  const deliveryId = alta.json.deliveryID;
  created.deliveryIds.push(deliveryId);

  await transition(pool, deliveryId, OPS.COLLECTED, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.DELIVERED, { source: "system", actor: "fase7" });

  // FOR UPDATE SKIP LOCKED sobre delivery_webhook_pending serializa por
  // Delivery -- dos "workers" disparados a la vez nunca procesan la misma
  // fila dos veces.
  await Promise.all([drenarWebhooks(), drenarWebhooks()]);

  const events = await pool.query(`SELECT event_type, public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
  assert.deepEqual(
    events.rows.map((r) => r.public_status),
    ["READY_TO_PRINT", "PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED"]
  );
});

test("P0 CORREGIDO -- un rollback operativo nunca genera un evento público", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  const deliveryId = alta.json.deliveryID;
  created.deliveryIds.push(deliveryId);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await transition(client, deliveryId, OPS.COLLECTED, { source: "system", actor: "fase7" });
    await client.query("ROLLBACK"); // la marca y la transición nunca se confirman
  } finally {
    client.release();
  }

  await drenarWebhooks();
  const events = await pool.query(`SELECT public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
  // Solo el delivery.created real (del alta por HTTP, que sí confirmó) --
  // el COLLECTED con rollback nunca llegó a existir.
  assert.deepEqual(events.rows.map((r) => r.public_status), ["READY_TO_PRINT"]);
});

test("P0 CORREGIDO -- el tracking público muestra la cronología completa sin que haya ninguna suscripción de webhooks", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  const deliveryId = alta.json.deliveryID;
  created.deliveryIds.push(deliveryId);

  // Sin ninguna fila en store_webhook_subscriptions para esta Store/cuenta
  // -- el historial se captura igual, nunca depende de que exista un
  // integrador suscripto.
  await transition(pool, deliveryId, OPS.COLLECTED, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "system", actor: "fase7" });
  await transition(pool, deliveryId, OPS.DELIVERED, { source: "system", actor: "fase7" });
  await processPendingRecomputes(pool); // solo la fase de recálculo -- nunca se intenta ningún envío HTTP

  const token = alta.json.tracking_url.split("/track/")[1];
  const pubRes = await fetch(`${baseUrl}/v2/public/tracking/${token}`);
  const pub = await pubRes.json();
  assert.equal(pub.tracking.public_status, "DELIVERED");
  assert.equal(pub.tracking.timeline.length, 4, "cronología completa, incluso sin ninguna suscripción de webhooks");
});

// =========================================================================
// Sección 6 -- idempotencia y concurrencia
// =========================================================================

test("Idempotencia -- misma key + payload distinto -> 409, nada se crea ni modifica", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const key = freshIdemKey();
  const first = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId, { nombre_destinatario: "Original" }), { "Idempotency-Key": key });
  assert.equal(first.res.status, 201);
  created.deliveryIds.push(first.json.deliveryID);

  const second = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId, { nombre_destinatario: "Distinto" }), { "Idempotency-Key": key });
  assert.equal(second.res.status, 409);

  const row = await pool.query(`SELECT nombre_destinatario FROM public.deliveries WHERE id = $1`, [first.json.deliveryID]);
  assert.equal(row.rows[0].nombre_destinatario, "Original", "el Delivery original no se modificó");
  const count = await pool.query(`SELECT COUNT(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [store.storeId]);
  assert.equal(count.rows[0].n, 1);
});

test("Concurrencia -- dos POST simultáneos con la MISMA Idempotency-Key crean un único Delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const key = freshIdemKey();
  const body = deliveryBodyFor(store.accountId);

  const [a, b] = await Promise.all([
    postJson(store.token, "/v2/store/external/deliveries", body, { "Idempotency-Key": key }),
    postJson(store.token, "/v2/store/external/deliveries", body, { "Idempotency-Key": key }),
  ]);
  const ids = [a, b].map((r) => r.json.deliveryID ?? r.json.delivery?.id).filter(Boolean);
  assert.equal(new Set(ids).size, 1, "ambas respuestas deben referirse al MISMO Delivery");
  created.deliveryIds.push(ids[0]);

  const count = await pool.query(`SELECT COUNT(*)::int AS n FROM public.deliveries WHERE store_id = $1 AND idempotency_key = $2`, [store.storeId, key]);
  assert.equal(count.rows[0].n, 1, "nunca dos filas por la misma Idempotency-Key, ni bajo carrera real");
  assert.ok([a.res.status, b.res.status].includes(201), "una de las dos debe ser la creación real (201)");
});

test("Quote -- usarla dos veces da 409, usarla vencida da 410, usarla desde otra Store da 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const storeA = await crearStoreCompleta(tariffId);
  const tariffId2 = await crearTarifa();
  const storeB = await crearStoreCompleta(tariffId2);

  // Doble uso.
  const opt1 = await postJson(storeA.token, "/v2/store/external/delivery-options", { postal_code: "1001", service_codes: ["STANDARD"] });
  const quoteId1 = opt1.json.options[0].quote_id;
  const alta1 = await postJson(storeA.token, "/v2/store/external/deliveries", deliveryBodyFor(storeA.accountId, { quote_id: quoteId1 }), { "Idempotency-Key": freshIdemKey() });
  assert.equal(alta1.res.status, 201);
  created.deliveryIds.push(alta1.json.deliveryID);
  const altaReuso = await postJson(storeA.token, "/v2/store/external/deliveries", deliveryBodyFor(storeA.accountId, { quote_id: quoteId1 }), { "Idempotency-Key": freshIdemKey() });
  assert.equal(altaReuso.res.status, 409);
  assert.match(altaReuso.json.error, /ya fue utilizada/);

  // Vencida (se backdatea expires_at a mano -- no hace falta esperar 15 minutos reales).
  const opt2 = await postJson(storeA.token, "/v2/store/external/delivery-options", { postal_code: "1001", service_codes: ["STANDARD"] });
  const quoteId2 = opt2.json.options[0].quote_id;
  await pool.query(`UPDATE public.delivery_quotes SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [quoteId2]);
  const altaVencida = await postJson(storeA.token, "/v2/store/external/deliveries", deliveryBodyFor(storeA.accountId, { quote_id: quoteId2 }), { "Idempotency-Key": freshIdemKey() });
  assert.equal(altaVencida.res.status, 410);
  assert.match(altaVencida.json.error, /venció/);

  // Cross-Store: quote de A, token de B.
  const opt3 = await postJson(storeA.token, "/v2/store/external/delivery-options", { postal_code: "1001", service_codes: ["STANDARD"] });
  const quoteId3 = opt3.json.options[0].quote_id;
  const altaCross = await postJson(storeB.token, "/v2/store/external/deliveries", deliveryBodyFor(storeB.accountId, { quote_id: quoteId3 }), { "Idempotency-Key": freshIdemKey() });
  assert.equal(altaCross.res.status, 404, "una quote de otra Store nunca debe confirmarse ni usarse -- 404 genérico, no 403");
});

test("Concurrencia -- dos cancelaciones simultáneas del mismo Delivery: una 200, la otra 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const store = await crearStoreCompleta(tariffId);
  const alta = await postJson(store.token, "/v2/store/external/deliveries", deliveryBodyFor(store.accountId), { "Idempotency-Key": freshIdemKey() });
  created.deliveryIds.push(alta.json.deliveryID);

  const [a, b] = await Promise.all([
    postJson(store.token, `/v2/store/external/deliveries/${alta.json.deliveryID}/cancel`, {}),
    postJson(store.token, `/v2/store/external/deliveries/${alta.json.deliveryID}/cancel`, {}),
  ]);
  const statuses = [a.res.status, b.res.status].sort();
  assert.deepEqual(statuses, [200, 409], "exactamente una cancelación gana, la otra ve 'ya cancelado'");
});

test("Store Token -- sin token, token de formato inválido, y Store de otro token no pueden operar sobre esta Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa();
  const storeA = await crearStoreCompleta(tariffId);
  const tariffId2 = await crearTarifa();
  const storeB = await crearStoreCompleta(tariffId2);

  const sinToken = await fetch(`${baseUrl}/v2/store/external/services`);
  assert.equal(sinToken.status, 401);

  const invalido = await fetch(`${baseUrl}/v2/store/external/services`, { headers: { Authorization: "Bearer esto-no-es-un-jwt" } });
  assert.equal(invalido.status, 401);

  // Token de B (válido, real) consultando un Delivery de A -> 404 genérico.
  const altaA = await postJson(storeA.token, "/v2/store/external/deliveries", deliveryBodyFor(storeA.accountId), { "Idempotency-Key": freshIdemKey() });
  created.deliveryIds.push(altaA.json.deliveryID);
  const cruzado = await getJson(storeB.token, `/v2/store/external/deliveries/${altaA.json.deliveryID}`);
  assert.equal(cruzado.res.status, 404);
});
