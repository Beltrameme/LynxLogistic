// Fase 7.3 ("LYNX — External API 2.0", certificación final).
// Complementa test/webhooks.test.js (que ya certifica, a nivel unitario,
// firma/SSRF/dedup-por-cambio-real/fan-out-por-account/MAX_ATTEMPTS->DEAD/
// 500->RETRY/redirect) con los escenarios que faltaban: el PIPELINE real
// (recomputeTick+deliveryTick, no deliverOne a mano) de punta a punta
// contra un receptor HTTP local, 429, timeout, deshabilitación a mitad de
// vuelo, dedup entre dos corridas reales del job, y SSRF en el endpoint
// admin real (no solo en la función).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { transition, OPS } = require("../current/delivery/opsService");
const { recomputeTick, deliveryTick } = require("../current/delivery/webhookJob");
const { deliverOne } = require("../current/delivery/webhookDispatch");
const { verifySignature } = require("../current/delivery/webhookSecurity");
const { verifyToken } = require("../auth/middleware");
const webhookSubscriptionsRoutes = require("../current/delivery/webhookSubscriptions");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;
const created = { storeIds: [], deliveryIds: [], accountIds: [], userIds: [] };

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  app.use("/v2/webhook-subscriptions", verifyToken, webhookSubscriptionsRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.accountIds.length) await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    if (created.userIds.length) {
      await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
      await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    }
    await pool.end();
  }
});

async function crearAccount() {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ('api',$1,true) RETURNING id`,
    [`F73Webhook ${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDelivery({ accountId = null } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (nombre_fantasia, account_id) VALUES ('F73Webhook', $1) RETURNING id`,
    [accountId]
  );
  created.deliveryIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [rows[0].id]);
  return rows[0].id;
}

async function crearSuscripcion(accountId, { url, events = ["delivery.created", "delivery.status_changed", "delivery.delivered", "delivery.failed_attempt", "delivery.cancelled"], secret = "whsec_f73", active = true } = {}) {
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

function startTestServer(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}
function serverUrl(srv, path = "/hook") {
  return `http://127.0.0.1:${srv.address().port}${path}`;
}
function stopServer(srv) {
  return new Promise((resolve) => srv.close(resolve));
}

// webhook_deliveries/delivery_webhook_pending son tablas GLOBALES, sin
// ningún scope de test: otros archivos de test (webhooks.test.js,
// fase7Certification.test.js) llaman a processPendingRecomputes/
// deliverPendingWebhooks DIRECTAMENTE contra el mismo Postgres de
// desarrollo, en paralelo (node --test corre archivos de test en paralelo
// por default). Una sola vuelta de recomputeTick/deliveryTick puede
// entonces no alcanzar a procesar la fila de ESTE test si hay más de
// `batchSize` filas ajenas por delante en la cola -- no es un fallo real,
// es ruido de convivir con otros archivos sobre la misma cola. Se hace
// polling acotado sobre la fila PROPIA (por id), nunca sobre contadores
// globales del job.
async function pollUntil(conditionFn, { maxAttempts = 40, onTick } = {}) {
  for (let i = 0; i < maxAttempts; i++) {
    if (onTick) await onTick();
    if (await conditionFn()) return true;
  }
  return false;
}

async function withAdminDbAccess(fn) {
  const username = `test-f73wh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  created.userIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, true)`, [rows[0].id]);
  return fn(jwt.sign({ id: rows[0].id, rol: "ADMIN" }, JWT_SECRET, { expiresIn: "5m" }));
}

// =========================================================================
// Pipeline real (recomputeTick + deliveryTick), no deliverOne a mano
// =========================================================================

test("pipeline real: creación + transición, dos vueltas del job real, entregadas en orden a un receptor HTTP con firma y timestamp válidos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const received = [];
  const srv = await startTestServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.writeHead(200).end("ok");
    });
  });
  const deliveryId = await crearDelivery({ accountId: await crearAccount() });
  const accountRow = await pool.query(`SELECT account_id FROM public.deliveries WHERE id = $1`, [deliveryId]);
  const accountId = accountRow.rows[0].account_id;
  await crearSuscripcion(accountId, { url: serverUrl(srv), secret: "whsec_pipeline" });
  try {
    // El alta por sí sola ya encola un recompute pendiente en producción
    // (enqueueWebhookRecompute dentro de la transacción de POST /deliveries);
    // acá se simula ese mismo encolado real, vía el mismo mecanismo que usa
    // transition() (delivery_webhook_pending), para no depender de HTTP.
    await pool.query(`INSERT INTO public.delivery_webhook_pending (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, [deliveryId]);

    const gotFirst = await pollUntil(() => received.length >= 1, {
      onTick: async () => { await recomputeTick(pool); await deliveryTick(pool, { allowInsecure: true }); },
    });
    assert.ok(gotFirst, "delivery.created debe terminar entregándose (puede tardar más de una vuelta si hay otras filas por delante en la cola compartida)");
    assert.equal(received.length, 1, "no debe haberse entregado más de una vez");
    const first = JSON.parse(received[0].body);
    assert.equal(first.event_type, "delivery.created");
    assert.equal(verifySignature("whsec_pipeline", received[0].body, received[0].headers["x-lynx-signature"]), true);
    const sigParts = Object.fromEntries(received[0].headers["x-lynx-signature"].split(",").map((p) => p.split("=")));
    assert.ok(Math.abs(Date.now() / 1000 - Number(sigParts.t)) < 30, "el timestamp firmado debe ser reciente");

    // Transición operativa real -- encola su propio recompute.
    const client = await pool.connect();
    await client.query("BEGIN");
    await transition(client, deliveryId, OPS.CANCELLED, { source: "api", actor: "store:test" });
    await client.query("COMMIT");
    client.release();

    const gotSecond = await pollUntil(() => received.length >= 2, {
      onTick: async () => { await recomputeTick(pool); await deliveryTick(pool, { allowInsecure: true }); },
    });
    assert.ok(gotSecond, "la cancelación debe terminar entregándose");
    assert.equal(received.length, 2, "nunca debe duplicar la primera entrega mientras espera la segunda");
    const second = JSON.parse(received[1].body);
    assert.equal(second.event_type, "delivery.cancelled");
  } finally {
    await stopServer(srv);
    await limpiarWebhooks(deliveryId);
  }
});

test("pipeline real: dos vueltas seguidas sin ninguna transición nueva -> la segunda no reentrega nada (dedup real, no solo a nivel de fila)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let hits = 0;
  const srv = await startTestServer((req, res) => { hits++; req.resume(); res.writeHead(200).end("ok"); });
  const deliveryId = await crearDelivery({ accountId: await crearAccount() });
  const accountId = (await pool.query(`SELECT account_id FROM public.deliveries WHERE id = $1`, [deliveryId])).rows[0].account_id;
  await crearSuscripcion(accountId, { url: serverUrl(srv) });
  try {
    await pool.query(`INSERT INTO public.delivery_webhook_pending (delivery_id) VALUES ($1) ON CONFLICT DO NOTHING`, [deliveryId]);
    const got = await pollUntil(() => hits >= 1, {
      onTick: async () => { await recomputeTick(pool); await deliveryTick(pool, { allowInsecure: true }); },
    });
    assert.ok(got, "la primera entrega debe terminar llegando");
    assert.equal(hits, 1);

    // Varias vueltas MÁS del job, SIN ninguna transición nueva de por medio
    // -- ninguna debe volver a tocar este receptor.
    for (let i = 0; i < 5; i++) {
      await recomputeTick(pool);
      await deliveryTick(pool, { allowInsecure: true });
    }
    assert.equal(hits, 1, "no debe haber un segundo POST si no hubo un cambio real de estado");
  } finally {
    await stopServer(srv);
    await limpiarWebhooks(deliveryId);
  }
});

// =========================================================================
// 429 -- hallazgo: el código NO distingue 429 de cualquier otro no-2xx
// =========================================================================

test("deliverOne: 429 del receptor sigue EXACTAMENTE el mismo camino que un 500 -- RETRY con el mismo backoff, sin tratamiento especial de Retry-After", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // deliverOne() se llama directo (mismo patrón que ya usa test/webhooks.test.js
  // para su test de 500), NO vía deliveryTick/deliverPendingWebhooks: esa
  // función escanea TODA la tabla webhook_deliveries por next_attempt_at<=NOW(),
  // compartida con cualquier otro archivo de test corriendo en paralelo contra
  // el mismo Postgres -- ver hallazgo de concurrencia más abajo. Llamar
  // deliverOne() directo aísla esta aserción puntual de ese ruido.
  const srv = await startTestServer((req, res) => { req.resume(); res.writeHead(429, { "Retry-After": "120" }).end("slow down"); });
  const accountId = await crearAccount();
  const deliveryId = await crearDelivery({ accountId });
  const sub = await crearSuscripcion(accountId, { url: serverUrl(srv) });
  try {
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

    assert.equal(outcome, "RETRY", "429 debe quedar como un RETRY normal, igual que un 500");
    const after = await pool.query(`SELECT status, attempts, last_status_code, next_attempt_at FROM public.webhook_deliveries WHERE id = $1`, [wd.rows[0].id]);
    assert.equal(after.rows[0].status, "PENDING");
    assert.equal(after.rows[0].attempts, 1);
    assert.equal(after.rows[0].last_status_code, 429);
    // Backoff real aplicado: 30s (índice 0 de BACKOFF_SCHEDULE_SECONDS), igual
    // que un 500 -- el código no lee el header Retry-After del receptor.
    const secondsUntilRetry = (new Date(after.rows[0].next_attempt_at) - Date.now()) / 1000;
    assert.ok(secondsUntilRetry > 20 && secondsUntilRetry <= 35, `se esperaba ~30s de backoff fijo, no el Retry-After:120 del receptor (fue ${secondsUntilRetry}s)`);
  } finally {
    await stopServer(srv);
    await limpiarWebhooks(deliveryId);
  }
});

// =========================================================================
// HALLAZGO de concurrencia (confirmado primero por una corrida real en
// paralelo contra otros archivos de test, reproducido acá de forma
// determinística): deliverPendingWebhooks() re-adquiere el lock de una fila
// SOLO por `id` + `status='PENDING'` (ver webhookDispatch.js, query interna
// del loop) -- nunca vuelve a chequear `next_attempt_at <= NOW()` en esa
// segunda lectura. Si dos "workers" (dos llamadas concurrentes a
// deliverPendingWebhooks, p.ej. dos instancias del backend, o -- como pasó
// de verdad acá -- dos archivos de test distintos corriendo en paralelo)
// listan la MISMA fila due en su SELECT externo (sin lock) antes de que
// cualquiera de las dos la procese, la segunda puede volver a entregarla
// de inmediato aunque la primera ya le haya puesto un backoff de 30s --
// el backoff recién fijado se ignora. No es pérdida de datos ni duplica
// contrario al "at-least-once" ya documentado, pero SÍ quema el
// presupuesto de MAX_ATTEMPTS más rápido de lo diseñado y puede mandar un
// segundo POST casi inmediato a un integrador que acaba de responder 429
// (exactamente lo que ese código HTTP le pide a Lynx que NO haga).
test("CONCURRENCIA -- dos 'workers' que listan la misma fila due antes de procesarla: el segundo la reprocesa ignorando el backoff recién fijado por el primero (hallazgo, no se corrige en esta pasada de certificación)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let hits = 0;
  const srv = await startTestServer((req, res) => { hits++; req.resume(); res.writeHead(500).end("error"); });
  const accountId = await crearAccount();
  const deliveryId = await crearDelivery({ accountId });
  const sub = await crearSuscripcion(accountId, { url: serverUrl(srv) });
  try {
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    const wd = await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2) RETURNING id`, [evt.rows[0].id, sub]);

    const fetchRow = () => pool.query(
      `SELECT wd.id, wd.attempts, wd.event_id, wd.subscription_id, s.url, s.secret, e.payload
         FROM public.webhook_deliveries wd JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
         JOIN public.webhook_events e ON e.id = wd.event_id WHERE wd.id = $1`,
      [wd.rows[0].id]
    );

    // Paso 1: AMBOS "workers" listan la fila ANTES de que ninguno la
    // procese -- esto es exactamente lo que hace el SELECT externo (sin
    // lock) de deliverPendingWebhooks() cuando dos llamadas corren a la
    // vez: las dos ven attempts=0, next_attempt_at<=NOW().
    const rowForWorkerA = (await fetchRow()).rows[0];
    const rowForWorkerB = (await fetchRow()).rows[0];

    // Paso 2: worker A procesa primero -- 500, RETRY, backoff de 30s.
    const clientA = await pool.connect();
    await clientA.query("BEGIN");
    const outcomeA = await deliverOne(clientA, rowForWorkerA, { allowInsecure: true });
    await clientA.query("COMMIT");
    clientA.release();
    assert.equal(outcomeA, "RETRY");

    const afterA = await pool.query(`SELECT status, attempts, next_attempt_at FROM public.webhook_deliveries WHERE id = $1`, [wd.rows[0].id]);
    assert.equal(afterA.rows[0].status, "PENDING");
    assert.equal(afterA.rows[0].attempts, 1);
    const backoffSeconds = (new Date(afterA.rows[0].next_attempt_at) - Date.now()) / 1000;
    assert.ok(backoffSeconds > 20, "worker A debe haber fijado el backoff de 30s");

    // Paso 3: worker B llega DESPUÉS de que A ya comprometió el backoff,
    // pero re-adquiere la fila con la query REAL de deliverPendingWebhooks
    // (status='PENDING' + FOR UPDATE SKIP LOCKED) -- sin re-chequear
    // next_attempt_at. row.attempts que trae worker B es el valor VIEJO
    // (0, de su propia lectura del paso 1) porque un worker real construye
    // el UPDATE con su copia en memoria, no con un reread.
    const relock = await pool.query(
      `SELECT wd.id, wd.attempts, wd.event_id, wd.subscription_id, s.url, s.secret, s.active, e.payload
         FROM public.webhook_deliveries wd JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
         JOIN public.webhook_events e ON e.id = wd.event_id
        WHERE wd.id = $1 AND wd.status = 'PENDING'`,
      [wd.rows[0].id]
    );
    assert.equal(relock.rows.length, 1, "HALLAZGO: la re-adquisición por id+status NO filtra por next_attempt_at -- la fila sigue siendo candidata aunque A ya fijó un backoff futuro");

    const clientB = await pool.connect();
    await clientB.query("BEGIN");
    const outcomeB = await deliverOne(clientB, rowForWorkerB, { allowInsecure: true });
    await clientB.query("COMMIT");
    clientB.release();

    assert.equal(outcomeB, "RETRY");
    assert.equal(hits, 2, "HALLAZGO CONFIRMADO: el receptor recibió un segundo intento inmediato, ignorando el backoff de 30s que worker A ya había fijado");
    const final = await pool.query(`SELECT attempts FROM public.webhook_deliveries WHERE id = $1`, [wd.rows[0].id]);
    assert.equal(final.rows[0].attempts, 1, "además, attempts quedó en 1 (no 2): worker B pisó el attempts=1 de A con su propia copia vieja (attempts+1 sobre su lectura de attempts=0) -- el conteo de intentos tampoco es confiable bajo esta carrera");
  } finally {
    await stopServer(srv);
    await limpiarWebhooks(deliveryId);
  }
});

// =========================================================================
// Timeout -- el job no debe bloquearse para siempre
// =========================================================================

test("deliverOne vía deliveryTick: el receptor nunca responde -> aborta por timeout (no cuelga el job) y queda como RETRY", { timeout: 15000 }, async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const srv = await startTestServer((req) => { req.resume(); /* nunca responde */ });
  const accountId = await crearAccount();
  const deliveryId = await crearDelivery({ accountId });
  const sub = await crearSuscripcion(accountId, { url: serverUrl(srv) });
  try {
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2)`, [evt.rows[0].id, sub]);

    const start = Date.now();
    await deliveryTick(pool, { allowInsecure: true });
    const elapsedMs = Date.now() - start;
    assert.ok(elapsedMs < 10000, `el job debe abortar por el timeout de 5s configurado, no colgarse (tardó ${elapsedMs}ms)`);

    const row = await pool.query(`SELECT status, attempts, last_error FROM public.webhook_deliveries WHERE event_id = $1`, [evt.rows[0].id]);
    assert.equal(row.rows[0].status, "PENDING");
    assert.equal(row.rows[0].attempts, 1);
    assert.ok(row.rows[0].last_error, "debe quedar registrado algún error (abort) para auditoría");
  } finally {
    await stopServer(srv);
    await limpiarWebhooks(deliveryId);
  }
});

// =========================================================================
// Deshabilitación a mitad de vuelo: no se entrega, pero la cronología
// (webhook_events, base del tracking público) queda intacta igual.
// =========================================================================

test("suscripción deshabilitada DESPUÉS de encolarse la entrega -> DEAD sin HTTP, y el evento sigue en webhook_events para el tracking", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  let hits = 0;
  const srv = await startTestServer((req, res) => { hits++; req.resume(); res.writeHead(200).end("ok"); });
  const accountId = await crearAccount();
  const deliveryId = await crearDelivery({ accountId });
  const sub = await crearSuscripcion(accountId, { url: serverUrl(srv) });
  try {
    const evt = await pool.query(
      `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload) VALUES ($1,$2,'delivery.created','READY_TO_PRINT','{}') RETURNING id`,
      [deliveryId, accountId]
    );
    await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2)`, [evt.rows[0].id, sub]);

    // Se deshabilita la suscripción DESPUÉS de que la entrega ya quedó
    // PENDING -- escenario real: el admin la apaga mientras hay cola.
    await pool.query(`UPDATE public.store_webhook_subscriptions SET active = false WHERE id = $1`, [sub]);

    await deliveryTick(pool, { allowInsecure: true });

    assert.equal(hits, 0, "nunca debe intentarse el HTTP contra una suscripción ya desactivada");
    const wd = await pool.query(`SELECT status, last_error FROM public.webhook_deliveries WHERE event_id = $1`, [evt.rows[0].id]);
    assert.equal(wd.rows[0].status, "DEAD");
    assert.match(wd.rows[0].last_error, /desactivada/);

    // La cronología pública (lo que el tracking lee) no depende de si se
    // pudo entregar por HTTP -- el registro en webhook_events ya existía
    // desde antes de deshabilitar, y sigue intacto.
    const chronology = await pool.query(`SELECT event_type FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [deliveryId]);
    assert.equal(chronology.rows.length, 1);
    assert.equal(chronology.rows[0].event_type, "delivery.created");
  } finally {
    await stopServer(srv);
    await limpiarWebhooks(deliveryId);
  }
});

// =========================================================================
// SSRF en el endpoint ADMIN real (no solo en la función subyacente)
// =========================================================================

test("POST /v2/webhook-subscriptions (admin real, con JWT y permiso db_access): URL apuntando a localhost se rechaza con 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminToken) => {
    const accountId = await crearAccount();
    const res = await fetch(`${baseUrl}/v2/webhook-subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ account_id: accountId, url: "https://127.0.0.1:9999/hook", events: ["delivery.created"] }),
    });
    const json = await res.json();
    assert.equal(res.status, 400, JSON.stringify(json));
    assert.match(json.error, /privada|interna/i);

    const count = await pool.query(`SELECT COUNT(*)::int AS c FROM public.store_webhook_subscriptions WHERE account_id = $1`, [accountId]);
    assert.equal(count.rows[0].c, 0, "no debe haber creado ninguna fila");
  });
});

test("POST /v2/webhook-subscriptions (admin real): URL http:// (no https) se rechaza con 400 fuera de modo inseguro", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminToken) => {
    const accountId = await crearAccount();
    const res = await fetch(`${baseUrl}/v2/webhook-subscriptions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ account_id: accountId, url: "http://example.com/hook", events: ["delivery.created"] }),
    });
    const json = await res.json();
    assert.equal(res.status, 400, JSON.stringify(json));
  });
});
