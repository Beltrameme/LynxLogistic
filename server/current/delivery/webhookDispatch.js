// Fase 5 (Webhooks salientes) -- fase 3 del diseño: entrega HTTP real de
// cada fila PENDING de webhook_deliveries, con firma, protección SSRF,
// timeout, límite de tamaño de respuesta y backoff exponencial. Semántica
// at-least-once (nunca exactly-once): el receptor dedupe por event_id (ver
// ejemplo de verificación en el informe). No sigue redirects (redirect:
// "manual") -- seguir uno a ciegas sería la misma superficie SSRF que ya se
// bloquea al crear la suscripción.
const http = require("http");
const https = require("https");
const { assertSafeWebhookUrl, signPayload, safeLookup } = require("./webhookSecurity");

const MAX_ATTEMPTS = 8;
// Índice = intentos ya hechos (0-based) -> segundos hasta el próximo.
// 30s, 2min, 10min, 1h, 6h, 24h, 24h, (MAX_ATTEMPTS alcanzado -> DEAD).
const BACKOFF_SCHEDULE_SECONDS = [30, 120, 600, 3600, 21600, 86400, 86400];
const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 64 * 1024;

function backoffSecondsFor(attemptsAlreadyDone) {
  const idx = Math.min(attemptsAlreadyDone, BACKOFF_SCHEDULE_SECONDS.length - 1);
  return BACKOFF_SCHEDULE_SECONDS[idx];
}

// POST con http(s).request (no fetch) para poder fijar la IP: el `lookup`
// valida la dirección en la misma conexión (safeLookup). No sigue redirects
// (http no los sigue). El timeout cubre DNS, conexión, envío y lectura.
function postWithLimits(url, { headers, body, timeoutMs = REQUEST_TIMEOUT_MS, allowInsecure = false }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    let finished = false;
    const finish = (fn, v) => { if (finished) return; finished = true; clearTimeout(timer); fn(v); };
    const req = mod.request(u, {
      method: "POST",
      headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
      lookup: safeLookup({ allowInsecure }),
    }, (res) => {
      const chunks = [];
      let total = 0;
      const done = () => finish(resolve, { status: res.statusCode, body: Buffer.concat(chunks).toString("utf8").slice(0, MAX_RESPONSE_BYTES) });
      res.on("data", (c) => {
        total += c.length;
        if (total <= MAX_RESPONSE_BYTES) chunks.push(c);
        else { chunks.push(c.subarray(0, Math.max(0, c.length - (total - MAX_RESPONSE_BYTES)))); res.destroy(); done(); }
      });
      res.on("end", done);
      res.on("close", done);
      res.on("error", done);
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`timeout de ${timeoutMs} ms`));
    }, timeoutMs);
    req.on("error", (err) => finish(reject, err));
    req.end(body);
  });
}

// Una fila: la manda y anota el resultado. `db` puede ser el pool (el drenado
// la trae reclamada con su alquiler) o un cliente en transacción (pruebas).
async function deliverOne(client, row, { allowInsecure = false } = {}) {
  const rawBody = JSON.stringify({ event_id: `evt_${row.event_id}`, ...row.payload });
  const { header } = signPayload(row.secret, rawBody);
  let result;
  try {
    await assertSafeWebhookUrl(row.url, { allowInsecure });
    result = await postWithLimits(row.url, {
      allowInsecure,
      headers: {
        "Content-Type": "application/json",
        "X-Lynx-Signature": header,
        "X-Lynx-Event-Id": `evt_${row.event_id}`,
        "X-Lynx-Webhook-Version": "1",
      },
      body: rawBody,
    });
  } catch (err) {
    result = { status: null, error: err.message };
  }
  const ok = result.status != null && result.status >= 200 && result.status < 300;
  const attempts = row.attempts + 1;
  if (ok) {
    await client.query(
      `UPDATE public.webhook_deliveries SET status='DELIVERED', attempts=$2, last_attempt_at=NOW(), last_status_code=$3, last_error=NULL, updated_at=NOW() WHERE id=$1`,
      [row.id, attempts, result.status]
    );
    return "DELIVERED";
  }
  const errorText = result.error ?? `HTTP ${result.status}`;
  if (attempts >= MAX_ATTEMPTS) {
    await client.query(
      `UPDATE public.webhook_deliveries SET status='DEAD', attempts=$2, last_attempt_at=NOW(), last_status_code=$3, last_error=$4, updated_at=NOW() WHERE id=$1`,
      [row.id, attempts, result.status, errorText]
    );
    return "DEAD";
  }
  const delaySeconds = backoffSecondsFor(attempts - 1);
  await client.query(
    `UPDATE public.webhook_deliveries
        SET attempts=$2, last_attempt_at=NOW(), next_attempt_at = NOW() + ($3 || ' seconds')::interval,
            last_status_code=$4, last_error=$5, updated_at=NOW()
      WHERE id=$1`,
    [row.id, attempts, delaySeconds, result.status, errorText]
  );
  return "RETRY";
}

// Drena webhook_deliveries PENDING vencidas (auditoría 28-nov: B6 y B8).
//
// 1. Reclamo corto y atómico: se toman las filas vencidas (FOR UPDATE SKIP
//    LOCKED) y se les corre next_attempt_at un «alquiler» de LEASE_SECONDS,
//    así ningún otro proceso las vuelve a tomar mientras se envían. Si el
//    proceso muere, vuelven solas al vencer el alquiler (sin gastar intento).
// 2. ORDEN por envío: no se toma el evento N+1 de un envío para una
//    suscripción mientras el N siga PENDING (aunque esté en backoff). El
//    integrador recibe «en camino» antes que «entregado», siempre.
// 3. El HTTP va FUERA de toda transacción, en paralelo por suscripción
//    (hasta SUBSCRIPTION_CONCURRENCY a la vez) y en orden dentro de cada una:
//    un receptor caído solo se demora a sí mismo.
// at-least-once: el receptor deduplica por event_id.
const LEASE_SECONDS = 120;
const SUBSCRIPTION_CONCURRENCY = 8;

async function claimDue(pool, batchSize) {
  const { rows } = await pool.query(
    `WITH due AS (
       SELECT wd.id
         FROM public.webhook_deliveries wd
         JOIN public.webhook_events e ON e.id = wd.event_id
        WHERE wd.status = 'PENDING' AND wd.next_attempt_at <= NOW()
          AND NOT EXISTS (
            SELECT 1 FROM public.webhook_deliveries w2
              JOIN public.webhook_events e2 ON e2.id = w2.event_id
             WHERE w2.subscription_id = wd.subscription_id
               AND e2.delivery_id = e.delivery_id
               AND w2.event_id < wd.event_id
               AND w2.status = 'PENDING')
        ORDER BY wd.next_attempt_at, wd.id
        LIMIT $1
        FOR UPDATE OF wd SKIP LOCKED
     )
     UPDATE public.webhook_deliveries w
        SET next_attempt_at = NOW() + ($2 || ' seconds')::interval, updated_at = NOW()
       FROM due
      WHERE w.id = due.id
     RETURNING w.id::int AS id`,
    [batchSize, LEASE_SECONDS]
  );
  if (!rows.length) return [];
  const { rows: full } = await pool.query(
    `SELECT wd.id::int AS id, wd.attempts, wd.event_id::int AS event_id, wd.subscription_id::int AS subscription_id,
            s.url, s.secret, s.active, e.payload
       FROM public.webhook_deliveries wd
       JOIN public.store_webhook_subscriptions s ON s.id = wd.subscription_id
       JOIN public.webhook_events e ON e.id = wd.event_id
      WHERE wd.id = ANY($1::bigint[]) AND wd.status = 'PENDING'
      ORDER BY wd.event_id, wd.id`,
    [rows.map((r) => r.id)]
  );
  return full;
}

async function deliverPendingWebhooks(pool, { batchSize = 100, log = console, allowInsecure = false } = {}) {
  const out = { delivered: 0, retry: 0, dead: 0 };
  const rows = await claimDue(pool, batchSize);
  const bySubscription = new Map();
  for (const row of rows) {
    if (!bySubscription.has(row.subscription_id)) bySubscription.set(row.subscription_id, []);
    bySubscription.get(row.subscription_id).push(row);
  }
  const queues = [...bySubscription.values()];
  const worker = async () => {
    for (let q = queues.shift(); q; q = queues.shift()) {
      for (const row of q) {
        try {
          if (!row.active) {
            // Desactivada mientras estaba pendiente: se cierra, no es un
            // fallo del integrador ni cuenta para su backoff.
            await pool.query(
              `UPDATE public.webhook_deliveries SET status='DEAD', last_error='suscripción desactivada', updated_at=NOW() WHERE id=$1 AND status='PENDING'`,
              [row.id]
            );
            out.dead++;
            continue;
          }
          const outcome = await deliverOne(pool, row, { allowInsecure });
          if (outcome === "DELIVERED") out.delivered++;
          else if (outcome === "DEAD") out.dead++;
          else out.retry++;
        } catch (err) {
          log.error(`[webhooks] error entregando delivery ${row.id}: ${err.message}`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SUBSCRIPTION_CONCURRENCY, queues.length) }, worker));
  return out;
}

// Reenvío administrativo controlado (sección 7 del diseño): reabre una
// entrega DEAD (o FAILED) para que el drenado la vuelva a intentar ahora
// mismo. Nunca borra el historial de intentos previos (attempts no se
// resetea) -- queda auditado que fue un reenvío manual, no el primero.
async function requeueWebhookDelivery(pool, webhookDeliveryId) {
  const { rows } = await pool.query(
    `UPDATE public.webhook_deliveries
        SET status = 'PENDING', next_attempt_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND status IN ('DEAD','FAILED')
      RETURNING id`,
    [webhookDeliveryId]
  );
  return rows.length > 0;
}

module.exports = { deliverOne, deliverPendingWebhooks, requeueWebhookDelivery, MAX_ATTEMPTS, BACKOFF_SCHEDULE_SECONDS };
