// Fase 5 ("LYNX — Master Plan: External API 2.0", Webhooks salientes).
// Contra Postgres real, mismo arnés que el resto de server/test. Usa un
// servidor HTTP local propio como "receptor" (nunca una URL productiva de
// Perfectto, ni ninguna URL pública real).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

require("dotenv").config();
const { pool } = require("../config/database");
const { transition, OPS } = require("../current/delivery/opsService");
const { recomputeAndEmit, processPendingRecomputes } = require("../current/delivery/webhookEvents");
const { deliverOne, deliverPendingWebhooks, requeueWebhookDelivery, MAX_ATTEMPTS } = require("../current/delivery/webhookDispatch");
const { signPayload, verifySignature, assertSafeWebhookUrl, isPrivateIp, WebhookUrlError } = require("../current/delivery/webhookSecurity");

let dbAvailable = true;
const created = { storeIds: [], deliveryIds: [], accountIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});

test.after(async () => {
  if (dbAvailable) {
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.accountIds.length) {
      await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    }
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
  }
  await pool.end();
});

async function crearAccount() {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api',$1,true) RETURNING id`,
    [`WebhookTest ${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDelivery({ accountId = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, account_id) VALUES ('WebhookTest', $1) RETURNING id`,
    [accountId]
  );
  created.deliveryIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [rows[0].id]);
  return rows[0].id;
}

async function crearSuscripcion(accountId, { url, events = ["delivery.created", "delivery.status_changed", "delivery.delivered", "delivery.failed_attempt", "delivery.cancelled"], secret = "whsec_test", active = true } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_webhook_subscriptions (account_id, url, secret, events, active) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [accountId, url, secret, events, active]
  );
  return rows[0].id;
}

async function limpiarWebhooks(deliveryId) {
  await pool.query(`DELETE FROM public.webhook_deliveries WHERE event_id IN (SELECT id FROM public.webhook_events WHERE delivery_id = $1)`, [deliveryId]);
  await pool.query(`DELETE FROM public.webhook_events WHERE delivery_id = $1`, [deliveryId]);
  await pool.query(`DELETE FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [deliveryId]);
}

// =========================================================================
// Seguridad: firma, SSRF
// =========================================================================

test("webhookSecurity: firma válida verifica correctamente", () => {
  const { header } = signPayload("whsec_abc", '{"a":1}');
  assert.equal(verifySignature("whsec_abc", '{"a":1}', header), true);
});

test("webhookSecurity: secret incorrecto no verifica", () => {
  const { header } = signPayload("whsec_abc", '{"a":1}');
  assert.equal(verifySignature("whsec_otro", '{"a":1}', header), false);
});

test("webhookSecurity: body alterado no verifica (detecta tamper)", () => {
  const { header } = signPayload("whsec_abc", '{"a":1}');
  assert.equal(verifySignature("whsec_abc", '{"a":2}', header), false);
});

test("webhookSecurity: timestamp vencido no verifica aunque el hash sea correcto", () => {
  const old = Math.floor(Date.now() / 1000) - 10_000;
  const { header } = signPayload("whsec_abc", '{"a":1}', { timestamp: old });
  assert.equal(verifySignature("whsec_abc", '{"a":1}', header, { toleranceSeconds: 300 }), false);
});

test("webhookSecurity: isPrivateIp detecta loopback, RFC1918 y metadata cloud (link-local)", () => {
  assert.equal(isPrivateIp("127.0.0.1"), true);
  assert.equal(isPrivateIp("10.0.0.5"), true);
  assert.equal(isPrivateIp("172.16.0.1"), true);
  assert.equal(isPrivateIp("192.168.1.1"), true);
  assert.equal(isPrivateIp("169.254.169.254"), true); // metadata AWS/GCP
  assert.equal(isPrivateIp("8.8.8.8"), false);
  assert.equal(isPrivateIp("::1"), true);
});

test("webhookSecurity: assertSafeWebhookUrl rechaza una URL que resuelve a localhost", async (t) => {
  await assert.rejects(() => assertSafeWebhookUrl("https://localhost/hook"), WebhookUrlError);
});

test("webhookSecurity: assertSafeWebhookUrl rechaza http:// sin allowInsecure", async (t) => {
  await assert.rejects(() => assertSafeWebhookUrl("http://example.com/hook"), WebhookUrlError);
});

test("webhookSecurity: assertSafeWebhookUrl con allowInsecure permite http:// y localhost (solo para tests)", async (t) => {
  const parsed = await assertSafeWebhookUrl("http://localhost/hook", { allowInsecure: true });
  assert.equal(parsed.hostname, "localhost");
});

// =========================================================================
// webhookEvents: recomputeAndEmit -- qué emite, qué NO emite, a quién
// =========================================================================

test("recomputeAndEmit: Delivery recién creado (last_notified_public_status NULL) -> delivery.created", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    assert.equal(result.emitted, 1);
    assert.equal(result.events[0].eventType, "delivery.created");
    const row = await pool.query(`SELECT last_notified_public_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(row.rows[0].last_notified_public_status, "READY_TO_PRINT");
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

test("recomputeAndEmit: sin cambio real de public_status -> NO emite (dedup real, no solo por ops_status)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId); // crea (delivery.created)
    const second = await recomputeAndEmit(client, deliveryId); // nada cambió
    await client.query("COMMIT");
    assert.equal(second.emitted, 0);
    const count = await pool.query(`SELECT count(*)::int AS n FROM public.webhook_events WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(count.rows[0].n, 1, "solo el evento de creación, ningún duplicado");
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

test("recomputeAndEmit: COLLECTED -> ARRIVED_WAREHOUSE (ambos PICKED_UP) NO genera un segundo evento", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await transition(client, deliveryId, OPS.COLLECTED, { source: "scanner" });
    // Primera llamada: created(READY_TO_PRINT) + status_changed(PICKED_UP),
    // dos checkpoints reales -- ya no colapsan en uno solo (ver Fase 7.1).
    const first = await recomputeAndEmit(client, deliveryId);
    assert.equal(first.publicStatus, "PICKED_UP");
    await transition(client, deliveryId, OPS.ARRIVED_WAREHOUSE, { source: "scanner" });
    const result = await recomputeAndEmit(client, deliveryId); // sigue PICKED_UP
    await client.query("COMMIT");
    assert.equal(result.emitted, 0, "COLLECTED->ARRIVED_WAREHOUSE son el mismo public_status (PICKED_UP)");
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

test("recomputeAndEmit: DELIVERED -> event_type='delivery.delivered', nunca 'delivery.status_changed'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId); // consume el 'delivery.created' inicial
    await transition(client, deliveryId, OPS.COLLECTED, { source: "scanner" });
    await transition(client, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "scanner" });
    await transition(client, deliveryId, OPS.DELIVERED, { source: "driver_app" });
    const result = await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    // Tres checkpoints reales en esta sola llamada (PICKED_UP, OUT_FOR_DELIVERY,
    // DELIVERED) -- exactamente lo que el diseño anterior perdía: acá las
    // tres quedan, ninguna se pisa (Fase 7.1).
    assert.equal(result.emitted, 3);
    assert.equal(result.publicStatus, "DELIVERED");
    assert.equal(result.events.map((e) => e.eventType).join(","), "delivery.status_changed,delivery.status_changed,delivery.delivered");
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

test("recomputeAndEmit: NOT_DELIVERED con intento real (route_stop_deliveries.outcome) -> 'delivery.failed_attempt'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId); // consume el 'delivery.created' inicial
    await transition(client, deliveryId, OPS.COLLECTED, { source: "scanner" });
    await transition(client, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "scanner" });
    // Ruta/parada mínimas, descartables -- solo para poder pasar un
    // routeStopId real a transition(), exactamente como recordOutcome
    // (routeService.js) lo hace de verdad: la fila de delivery_ops_events
    // queda con ESE route_stop_id, y recién DESPUÉS (misma transacción,
    // mismo orden real) se escribe route_stop_deliveries.outcome para esa
    // parada. Fase 7.1: el recompute reconstruye "attempted" por EVENTO
    // usando ese route_stop_id puntual, no el último outcome general.
    const route = await client.query(
      `INSERT INTO public.routes (type, scheduled_date) VALUES ('DELIVERY', CURRENT_DATE) RETURNING id`
    );
    const stop = await client.query(
      `INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1,1,'DELIVERY') RETURNING id`,
      [route.rows[0].id]
    );
    await transition(client, deliveryId, OPS.NOT_DELIVERED, { source: "driver_app", routeId: route.rows[0].id, routeStopId: stop.rows[0].id });
    await client.query(
      `INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id, outcome, outcome_at) VALUES ($1,$2,'NOT_DELIVERED',NOW())`,
      [stop.rows[0].id, deliveryId]
    );
    const result = await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    assert.equal(result.publicStatus, "FAILED_ATTEMPT");
    assert.equal(result.events[result.events.length - 1].eventType, "delivery.failed_attempt");
    await pool.query(`DELETE FROM public.routes WHERE id = $1`, [route.rows[0].id]); // cascada: route_stops + route_stop_deliveries
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

// Mismo caso, pero con VARIOS intentos antes de drenar -- cada NOT_DELIVERED
// tiene que leerse con SU PROPIO route_stop_id, nunca "el último outcome
// general" (eso mezclaría el resultado de un intento con el de otro).
test("recomputeAndEmit: dos intentos fallidos antes de drenar -- cada uno se reconstruye con SU PROPIO route_stop_id", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  let routeId;
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId);
    await transition(client, deliveryId, OPS.COLLECTED, { source: "scanner" });
    await transition(client, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "scanner" });

    const route = await client.query(`INSERT INTO public.routes (type, scheduled_date) VALUES ('DELIVERY', CURRENT_DATE) RETURNING id`);
    routeId = route.rows[0].id;
    const stop1 = await client.query(`INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1,1,'DELIVERY') RETURNING id`, [routeId]);
    await transition(client, deliveryId, OPS.NOT_DELIVERED, { source: "driver_app", routeId, routeStopId: stop1.rows[0].id });
    await client.query(`INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id, outcome, outcome_at) VALUES ($1,$2,'NOT_DELIVERED',NOW())`, [stop1.rows[0].id, deliveryId]);

    // Reintento: vuelve a reparto (sin resultado todavía) y falla de nuevo,
    // en una parada DISTINTA de la misma ruta.
    await transition(client, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "scanner" });
    const stop2 = await client.query(`INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1,2,'DELIVERY') RETURNING id`, [routeId]);
    await transition(client, deliveryId, OPS.NOT_DELIVERED, { source: "driver_app", routeId, routeStopId: stop2.rows[0].id });
    await client.query(`INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id, outcome, outcome_at) VALUES ($1,$2,'NOT_DELIVERED',NOW())`, [stop2.rows[0].id, deliveryId]);

    const result = await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    // PICKED_UP, OUT_FOR_DELIVERY, FAILED_ATTEMPT, OUT_FOR_DELIVERY, FAILED_ATTEMPT
    // -- los dos intentos SÍ quedan, ninguno se pisa ni se confunde con el otro.
    assert.equal(result.events.map((e) => e.publicStatus).join(","), "PICKED_UP,OUT_FOR_DELIVERY,FAILED_ATTEMPT,OUT_FOR_DELIVERY,FAILED_ATTEMPT");
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
    if (routeId) await pool.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]);
  }
});

test("recomputeAndEmit: NOT_DELIVERED SIN evidencia de intento -> sigue siendo OUT_FOR_DELIVERY, nunca failed_attempt", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await transition(client, deliveryId, OPS.COLLECTED, { source: "scanner" });
    await transition(client, deliveryId, OPS.OUT_FOR_DELIVERY, { source: "scanner" });
    await recomputeAndEmit(client, deliveryId); // marca OUT_FOR_DELIVERY como notificado
    await transition(client, deliveryId, OPS.NOT_DELIVERED, { source: "admin", notes: "recorrido cancelado, sin intento" });
    const result = await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    // OUT_FOR_DELIVERY -> OUT_FOR_DELIVERY (NOT_DELIVERED sin intento mapea
    // al mismo público): no hay cambio real, no emite.
    assert.equal(result.emitted, 0);
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

test("recomputeAndEmit: CANCELLED -> 'delivery.cancelled'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId); // consume el 'delivery.created' inicial
    await transition(client, deliveryId, OPS.CANCELLED, { source: "api", actor: "store:1" });
    const result = await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    assert.equal(result.events[0].eventType, "delivery.cancelled");
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
  }
});

test("recomputeAndEmit: fan-out solo a suscripciones del account_id del Delivery, nunca de otra cuenta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const accountA = await crearAccount();
  const accountB = await crearAccount();
  const deliveryId = await crearDelivery({ accountId: accountA });
  const subA = await crearSuscripcion(accountA, { url: "https://a.example.com/hook" });
  const subB = await crearSuscripcion(accountB, { url: "https://b.example.com/hook" });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId);
    await client.query("COMMIT");
    const rows = await pool.query(`SELECT subscription_id FROM public.webhook_deliveries wd JOIN public.webhook_events e ON e.id = wd.event_id WHERE e.delivery_id = $1`, [deliveryId]);
    assert.deepEqual(rows.rows.map((r) => r.subscription_id), [subA]);
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
    await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE id = ANY($1::int[])`, [[subA, subB]]);
  }
});

test("recomputeAndEmit: suscripción que no pidió ESE event_type no recibe la entrega", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const accountId = await crearAccount();
  const deliveryId = await crearDelivery({ accountId });
  const sub = await crearSuscripcion(accountId, { url: "https://c.example.com/hook", events: ["delivery.delivered"] });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await recomputeAndEmit(client, deliveryId); // delivery.created, no suscripto
    await client.query("COMMIT");
    const rows = await pool.query(`SELECT 1 FROM public.webhook_deliveries wd JOIN public.webhook_events e ON e.id = wd.event_id WHERE e.delivery_id = $1`, [deliveryId]);
    assert.equal(rows.rows.length, 0);
  } finally {
    client.release();
    await limpiarWebhooks(deliveryId);
    await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE id = $1`, [sub]);
  }
});

test("processPendingRecomputes: drena la cola real encolada por transition(), punta a punta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const deliveryId = await crearDelivery();
  const client = await pool.connect();
  await client.query("BEGIN");
  await transition(client, deliveryId, OPS.CANCELLED, { source: "api", actor: "store:1" });
  await client.query("COMMIT");
  client.release();
  try {
    const pending = await pool.query(`SELECT 1 FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(pending.rows.length, 1, "transition() encoló la marca real");
    const result = await processPendingRecomputes(pool);
    assert.ok(result.processed >= 1);
    const after = await pool.query(`SELECT 1 FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(after.rows.length, 0, "la marca se borra después de procesarse");
  } finally {
    await limpiarWebhooks(deliveryId);
  }
});

// =========================================================================
// webhookDispatch: entrega HTTP real contra un servidor local
// =========================================================================

function startTestServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}
function serverUrl(server, path = "/hook") {
  return `http://127.0.0.1:${server.address().port}${path}`;
}
function stopServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("deliverOne: entrega exitosa (200) -> status DELIVERED, firma verificable por el receptor", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let received = null;
  const server = await startTestServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received = { headers: req.headers, body };
      res.writeHead(200).end("ok");
    });
  });
  try {
    const accountId = await crearAccount();
    const deliveryId = await crearDelivery({ accountId });
    const sub = await crearSuscripcion(accountId, { url: serverUrl(server), secret: "whsec_e2e" });
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload)
       VALUES ($1,$2,'delivery.created','READY_TO_PRINT',$3) RETURNING id`,
      [deliveryId, accountId, JSON.stringify({ event_type: "delivery.created", version: "1", occurred_at: new Date().toISOString(), data: { delivery_id: String(deliveryId) } })]
    );
    const wd = await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2) RETURNING id`, [evt.rows[0].id, sub]);

    const client = await pool.connect();
    const row = await client.query(
      `SELECT wd.id, wd.attempts, wd.event_id, wd.subscription_id, s.url, s.secret, e.payload
         FROM public.webhook_deliveries wd JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
         JOIN public.webhook_events e ON e.id = wd.event_id WHERE wd.id = $1`,
      [wd.rows[0].id]
    );
    await client.query("BEGIN");
    const outcome = await deliverOne(client, row.rows[0], { allowInsecure: true });
    await client.query("COMMIT");
    client.release();

    assert.equal(outcome, "DELIVERED");
    assert.ok(received);
    assert.equal(verifySignature("whsec_e2e", received.body, received.headers["x-lynx-signature"]), true);
    const parsed = JSON.parse(received.body);
    assert.equal(parsed.event_id, `evt_${evt.rows[0].id}`);
    assert.equal(parsed.event_type, "delivery.created");
  } finally {
    await stopServer(server);
  }
});

test("deliverOne: 500 del receptor -> RETRY con backoff, nunca DEAD en el primer intento", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const server = await startTestServer((req, res) => { req.resume(); res.writeHead(500).end("error"); });
  try {
    const accountId = await crearAccount();
    const deliveryId = await crearDelivery({ accountId });
    const sub = await crearSuscripcion(accountId, { url: serverUrl(server), secret: "whsec_retry" });
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    const wd = await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2) RETURNING id`, [evt.rows[0].id, sub]);
    const client = await pool.connect();
    const row = await client.query(
      `SELECT wd.id, wd.attempts, wd.event_id, wd.subscription_id, s.url, s.secret, e.payload
         FROM public.webhook_deliveries wd JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
         JOIN public.webhook_events e ON e.id = wd.event_id WHERE wd.id = $1`,
      [wd.rows[0].id]
    );
    await client.query("BEGIN");
    const outcome = await deliverOne(client, row.rows[0], { allowInsecure: true });
    await client.query("COMMIT");
    const after = await client.query(`SELECT status, attempts, next_attempt_at, last_status_code FROM public.webhook_deliveries WHERE id = $1`, [wd.rows[0].id]);
    client.release();
    assert.equal(outcome, "RETRY");
    assert.equal(after.rows[0].status, "PENDING");
    assert.equal(after.rows[0].attempts, 1);
    assert.equal(after.rows[0].last_status_code, 500);
    assert.ok(new Date(after.rows[0].next_attempt_at) > new Date());
  } finally {
    await stopServer(server);
  }
});

test("deliverOne: agota MAX_ATTEMPTS -> DEAD, y un reenvío administrativo la vuelve a abrir", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const server = await startTestServer((req, res) => { req.resume(); res.writeHead(500).end("error"); });
  try {
    const accountId = await crearAccount();
    const deliveryId = await crearDelivery({ accountId });
    const sub = await crearSuscripcion(accountId, { url: serverUrl(server), secret: "whsec_dead" });
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    // attempts ya en MAX_ATTEMPTS-1: el próximo intento agota el límite.
    const wd = await pool.query(
      `INSERT INTO public.webhook_deliveries (event_id, subscription_id, attempts) VALUES ($1,$2,$3) RETURNING id`,
      [evt.rows[0].id, sub, MAX_ATTEMPTS - 1]
    );
    const client = await pool.connect();
    const row = await client.query(
      `SELECT wd.id, wd.attempts, wd.event_id, wd.subscription_id, s.url, s.secret, e.payload
         FROM public.webhook_deliveries wd JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
         JOIN public.webhook_events e ON e.id = wd.event_id WHERE wd.id = $1`,
      [wd.rows[0].id]
    );
    await client.query("BEGIN");
    const outcome = await deliverOne(client, row.rows[0], { allowInsecure: true });
    await client.query("COMMIT");
    client.release();
    assert.equal(outcome, "DEAD");

    const requeued = await requeueWebhookDelivery(pool, wd.rows[0].id);
    assert.equal(requeued, true);
    const after = await pool.query(`SELECT status, attempts FROM public.webhook_deliveries WHERE id = $1`, [wd.rows[0].id]);
    assert.equal(after.rows[0].status, "PENDING");
    assert.equal(after.rows[0].attempts, MAX_ATTEMPTS, "el reenvío no borra el historial de intentos previos");
  } finally {
    await stopServer(server);
  }
});

test("deliverOne: suscripción desactivada -> DEAD sin siquiera intentar el HTTP (vía deliverPendingWebhooks)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let hit = false;
  const server = await startTestServer((req, res) => { hit = true; req.resume(); res.writeHead(200).end("ok"); });
  try {
    const accountId = await crearAccount();
    const deliveryId = await crearDelivery({ accountId });
    const sub = await crearSuscripcion(accountId, { url: serverUrl(server), secret: "whsec_inactive", active: false });
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    const wd = await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2) RETURNING id`, [evt.rows[0].id, sub]);
    await deliverPendingWebhooks(pool, { allowInsecure: true });
    const after = await pool.query(`SELECT status FROM public.webhook_deliveries WHERE id = $1`, [wd.rows[0].id]);
    assert.equal(after.rows[0].status, "DEAD");
    assert.equal(hit, false, "nunca debe llegar a hacer el POST si la suscripción está desactivada");
  } finally {
    await stopServer(server);
  }
});

test("deliverPendingWebhooks: dos llamadas REALES concurrentes no reprocesan una fila cuyo backoff ya quedó fijado por la otra (Fase 7.3, defecto encontrado durante certificación)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Reproduce el hallazgo de la certificación de Fase 7.3 con DOS llamadas
  // de verdad concurrentes a la función pública (no una reconstrucción
  // manual de la query): se necesitan DOS filas due porque con una sola,
  // FOR UPDATE SKIP LOCKED ya evita la superposición en el instante -- el
  // bug aparece cuando el "perdedor" de la fila lenta (Y) se adelanta a la
  // rápida (X), la procesa, y el "ganador" de Y -- que todavía tiene a X
  // en SU PROPIO snapshot `due`, tomado al mismo tiempo que el del
  // perdedor -- llega a X recién DESPUÉS de que el otro ya le fijó un
  // backoff futuro. Y responde lento a propósito para abrir esa ventana.
  let hitsX = 0, hitsY = 0;
  const server = await startTestServer((req, res) => {
    req.resume();
    if (req.url === "/x") { hitsX++; res.writeHead(500).end("error"); return; }
    hitsY++;
    setTimeout(() => res.writeHead(500).end("error"), 400);
  });
  try {
    const accountId = await crearAccount();
    const deliveryId = await crearDelivery({ accountId });
    const subX = await crearSuscripcion(accountId, { url: serverUrl(server, "/x"), secret: "whsec_race_x" });
    const subY = await crearSuscripcion(accountId, { url: serverUrl(server, "/y"), secret: "whsec_race_y" });
    const evtX = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    const evtY = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    // Y vence primero (next_attempt_at más temprano) para que ambos
    // workers la visiten ANTES que a X en su propio for-loop.
    const wdY = await pool.query(
      `INSERT INTO public.webhook_deliveries (event_id, subscription_id, next_attempt_at) VALUES ($1,$2,NOW() - INTERVAL '2 seconds') RETURNING id`,
      [evtY.rows[0].id, subY]
    );
    const wdX = await pool.query(
      `INSERT INTO public.webhook_deliveries (event_id, subscription_id, next_attempt_at) VALUES ($1,$2,NOW() - INTERVAL '1 second') RETURNING id`,
      [evtX.rows[0].id, subX]
    );

    // Dos llamadas REALES a deliverPendingWebhooks, lanzadas casi a la
    // vez -- ninguna espera a la otra.
    await Promise.all([
      deliverPendingWebhooks(pool, { allowInsecure: true }),
      deliverPendingWebhooks(pool, { allowInsecure: true }),
    ]);

    assert.equal(hitsX, 1, "X nunca debe recibir un segundo POST inmediato una vez que su backoff quedó fijado por el otro worker");
    assert.equal(hitsY, 1, "Y (protegida por SKIP LOCKED mientras está mid-flight) tampoco debe duplicarse");

    const afterX = await pool.query(`SELECT attempts, status FROM public.webhook_deliveries WHERE id = $1`, [wdX.rows[0].id]);
    assert.equal(afterX.rows[0].attempts, 1, "attempts de X no debe haberse incrementado dos veces");
    assert.equal(afterX.rows[0].status, "PENDING");
  } finally {
    await stopServer(server);
  }
});

test("deliverOne: no sigue una redirección (protección SSRF por redirect)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let followedRedirect = false;
  const server = await startTestServer((req, res) => {
    req.resume();
    if (req.url === "/hook") { res.writeHead(302, { Location: "/internal" }).end(); }
    else { followedRedirect = true; res.writeHead(200).end("ok"); }
  });
  try {
    const accountId = await crearAccount();
    const deliveryId = await crearDelivery({ accountId });
    const sub = await crearSuscripcion(accountId, { url: serverUrl(server, "/hook"), secret: "whsec_redir" });
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    const wd = await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2) RETURNING id`, [evt.rows[0].id, sub]);
    const client = await pool.connect();
    const row = await client.query(
      `SELECT wd.id, wd.attempts, wd.event_id, wd.subscription_id, s.url, s.secret, e.payload
         FROM public.webhook_deliveries wd JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
         JOIN public.webhook_events e ON e.id = wd.event_id WHERE wd.id = $1`,
      [wd.rows[0].id]
    );
    await client.query("BEGIN");
    const outcome = await deliverOne(client, row.rows[0], { allowInsecure: true });
    await client.query("COMMIT");
    client.release();
    assert.equal(followedRedirect, false);
    assert.equal(outcome, "RETRY", "un 302 nunca se sigue -- se trata como fallo, a reintentar");
  } finally {
    await stopServer(server);
  }
});
