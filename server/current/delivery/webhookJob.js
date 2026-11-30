// Fase 5 (Webhooks salientes) -- dos fases asíncronas, con dos jobs
// SEPARADOS a partir de Fase 7.1:
// 1) recompute (drena delivery_webhook_pending, recorre delivery_ops_events
//    y deja los hechos en webhook_events + los reparte en
//    webhook_deliveries) -- pura lectura/escritura en la propia DB, SIN
//    ningún llamado externo. Corre SIEMPRE por defecto: el tracking
//    público (Fase 6) lee webhook_events para su cronología y no tiene
//    por qué depender de que Perfectto tenga webhooks habilitados (ver
//    brief de Fase 7.1, sección 4 -- "independencia entre tracking y
//    webhooks").
// 2) delivery (drena webhook_deliveries PENDING vencidas -- entrega HTTP
//    real, firma, backoff). ESTA es la que de verdad habla con un
//    integrador real -- sigue APAGADA por defecto
//    (WEBHOOKS_JOB_ENABLED=true la prende), sin cambios respecto a Fase 5:
//    "no activar webhooks reales" durante este desarrollo.
//
// Mismo patrón que turboJob.js/labelQrJob.js: setInterval en el mismo
// proceso, con pg_try_advisory_lock para que varias instancias del backend
// no se pisen -- cada fase con su propia clave de lock, independientes
// entre sí.
const { processPendingRecomputes } = require("./webhookEvents");
const { deliverPendingWebhooks } = require("./webhookDispatch");

const RECOMPUTE_LOCK_KEY = "webhooks_recompute_job";
const DELIVERY_LOCK_KEY = "webhooks_delivery_job";

async function withAdvisoryLock(pool, key, fn) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [key]);
    if (!rows[0].locked) return { locked: false };
    try {
      return { locked: true, result: await fn() };
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    }
  } finally {
    client.release();
  }
}

async function recomputeTick(pool, { log = console } = {}) {
  return withAdvisoryLock(pool, RECOMPUTE_LOCK_KEY, async () => {
    const recomputed = await processPendingRecomputes(pool, { log });
    if (recomputed.emitted) {
      log.log(`[webhooks:recompute] recalculados=${recomputed.processed} emitidos=${recomputed.emitted}`);
    }
    return recomputed;
  });
}

async function deliveryTick(pool, { log = console, allowInsecure = false } = {}) {
  return withAdvisoryLock(pool, DELIVERY_LOCK_KEY, async () => {
    const delivered = await deliverPendingWebhooks(pool, { log, allowInsecure });
    if (delivered.delivered || delivered.dead) {
      log.log(`[webhooks:delivery] entregados=${delivered.delivered} reintentan=${delivered.retry} muertos=${delivered.dead}`);
    }
    return delivered;
  });
}

// Compatibilidad: una sola vuelta de ambas fases (usado por los tests
// existentes de Fase 5, que no necesitan distinguirlas).
async function tick(pool, { log = console, allowInsecure = false } = {}) {
  const recomputed = await recomputeTick(pool, { log });
  const delivered = await deliveryTick(pool, { log, allowInsecure });
  return { recomputed, delivered };
}

function startJob(fn, { pool, intervalMs, log = console, label }) {
  let running = false;
  async function run() {
    if (running) return null; // este proceso ya tiene una vuelta en curso
    running = true;
    try {
      return await fn(pool, { log });
    } catch (err) {
      log.error(`[${label}] el job falló: ${err.message}`);
      return null;
    } finally {
      running = false;
    }
  }
  const timer = setInterval(run, intervalMs);
  return { run, stop: () => clearInterval(timer) };
}

// Siempre encendido por defecto -- pura DB, sin ningún llamado externo (ver
// cabecera del archivo). El tracking público (Fase 6) depende de esto para
// tener cronología real sin que Perfectto necesite webhooks habilitados.
function startRecomputeJob({ pool, intervalMs = 10_000, log = console } = {}) {
  return startJob((p, opts) => recomputeTick(p, opts), { pool, intervalMs, log, label: "webhooks:recompute" });
}

// Apagado por defecto (WEBHOOKS_JOB_ENABLED=true la prende) -- esta es la
// que de verdad hace HTTP a un integrador real.
function startDeliveryJob({ pool, intervalMs = 10_000, log = console, allowInsecure = false } = {}) {
  return startJob((p, opts) => deliveryTick(p, { ...opts, allowInsecure }), { pool, intervalMs, log, label: "webhooks:delivery" });
}

// Mantenido por compatibilidad -- arranca ambas fases juntas bajo UN mismo
// intervalo. index.js ya no lo usa (arranca cada fase por separado, ver
// Fase 7.1), pero se deja por si algún test o script externo lo importa.
function startWebhookJob({ pool, intervalMs = 10_000, log = console, allowInsecure = false } = {}) {
  const recompute = startRecomputeJob({ pool, intervalMs, log });
  const delivery = startDeliveryJob({ pool, intervalMs, log, allowInsecure });
  return {
    run: async () => ({ recomputed: await recompute.run(), delivered: await delivery.run() }),
    stop: () => { recompute.stop(); delivery.stop(); },
  };
}

module.exports = { startWebhookJob, startRecomputeJob, startDeliveryJob, tick, recomputeTick, deliveryTick };
