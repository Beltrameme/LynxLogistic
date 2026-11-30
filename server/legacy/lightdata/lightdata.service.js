// Orquestación + reglas de negocio de la sincronización Lightdata.
// HTTP vive en el controller, SQL vive en el repository; acá solo
// validación, la transacción del batch, y el log de auditoría.
const { pool } = require("../../config/database");
const repo = require("./lightdata.repository");
const mapper = require("./lightdata.mapper");

// Origen encapsulado: hoy Lightdata es la única fuente de este endpoint,
// pero el día que Lynx consuma ML directo, este identificador es lo que
// distingue el origen del dato sin acoplar el resto del dominio a
// "Lightdata" como concepto. Por ahora solo se usa para logging/futuro uso.
const SOURCE = "LIGHTDATA";

const MAX_BATCH_SIZE = 5000;

// Umbral para considerar "stale" el estado de sincronización en /status.
// El collector corre cada ~5 min; 15 min (3 corridas perdidas) es un
// margen razonable antes de alertar sin ser demasiado sensible a un
// tick lento aislado.
const STALE_THRESHOLD_MINUTES = 15;

class ValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ValidationError";
    this.statusCode = 400;
    this.details = details;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Valida el batch completo ANTES de tocar la base, y CONTRA EL CONTRATO
// EXTERNO (nombres camelCase de lightdata.mapper.js) — no contra las
// columnas internas de legacy.envios, que el collector no debería
// conocer. Si algo es inválido se rechaza el batch entero (ningún
// side-effect, ni siquiera el log de sync run): así el collector recibe
// un error claro y puede corregir y reintentar el batch completo, sin
// dejar estados intermedios.
//
// Un campo desconocido (typo, o un nombre de columna interna colado por
// error) también rechaza el batch: preferimos que un desalineamiento de
// contrato falle ruidosamente acá antes que pasar desapercibido.
function validateBatch(body) {
  if (!isPlainObject(body)) {
    throw new ValidationError("Body inválido: se espera un objeto JSON");
  }

  const { deliveries } = body;

  if (!Array.isArray(deliveries)) {
    throw new ValidationError("El campo 'deliveries' debe ser un array");
  }

  if (deliveries.length === 0) {
    throw new ValidationError("El batch está vacío (deliveries.length === 0)");
  }

  if (deliveries.length > MAX_BATCH_SIZE) {
    throw new ValidationError(
      `El batch excede el tamaño máximo permitido (${MAX_BATCH_SIZE} filas). Dividí el envío en batches más chicos.`
    );
  }

  const errors = [];
  const seenIds = new Set();

  deliveries.forEach((item, index) => {
    if (!isPlainObject(item)) {
      errors.push({ index, error: "El elemento debe ser un objeto" });
      return;
    }

    const unknownFields = mapper.findUnknownFields(item);
    if (unknownFields.length > 0) {
      errors.push({
        index,
        error: `Campo(s) desconocido(s) para el contrato Lightdata: ${unknownFields.join(", ")}`,
      });
      return;
    }

    // Contrato de snapshot, no de PATCH: un campo requerido ausente es un
    // payload incompleto y se rechaza. `null`/"" sí cuentan como presentes
    // (ver lightdata.mapper.js) — eso es Lightdata diciendo "no hay dato".
    const missingFields = mapper.findMissingRequiredFields(item);
    if (missingFields.length > 0) {
      errors.push({
        index,
        error: `Faltan campo(s) requeridos del snapshot: ${missingFields.join(", ")}`,
      });
      return;
    }

    const rawId = item[mapper.IDENTIFIER_FIELD];
    if (rawId === undefined || rawId === null || rawId === "") {
      errors.push({ index, error: `Falta '${mapper.IDENTIFIER_FIELD}'` });
      return;
    }

    const id = Number(rawId);
    if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) {
      errors.push({ index, error: `'${mapper.IDENTIFIER_FIELD}' inválido: ${rawId}` });
      return;
    }

    if (seenIds.has(id)) {
      errors.push({ index, error: `'${mapper.IDENTIFIER_FIELD}' duplicado dentro del batch: ${id}` });
      return;
    }
    seenIds.add(id);

    for (const [key, value] of Object.entries(item)) {
      if (key === mapper.IDENTIFIER_FIELD) continue;
      if (value !== undefined && value !== null && typeof value === "object") {
        errors.push({ index, error: `Campo '${key}' tiene un tipo inválido (objeto/array)` });
      }
    }
  });

  if (errors.length > 0) {
    throw new ValidationError("Batch rechazado: hay filas inválidas", errors.slice(0, 50));
  }

  return deliveries;
}

// Sincroniza un batch de forma idempotente y transaccional.
// - Validación de negocio (validateBatch) corre ANTES de abrir transacción
//   ni de crear el registro de auditoría: un batch inválido no genera ruido.
// - Una vez validado, se abre un `lightdata_sync_runs` en estado 'running'
//   y recién ahí se intenta el upsert dentro de una transacción propia.
// - Si el upsert falla (error SQL real), se hace ROLLBACK y el run queda
//   'failed' con el mensaje de error — nunca queda a medias.
async function syncBatch(body) {
  const startedAt = Date.now();
  const rawDeliveries = validateBatch(body);
  // Recién acá se traduce del contrato externo al modelo interno de
  // columnas de legacy.envios — el repository de acá en adelante no ve
  // ni un solo nombre de campo del contrato Lightdata.
  const deliveries = rawDeliveries.map(mapper.toInternalModel);

  const runId = await repo.startSyncRun(deliveries.length);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { inserted, updated } = await repo.upsertBatch(client, deliveries);
    await client.query("COMMIT");

    const unchanged = deliveries.length - inserted - updated;
    const durationMs = Date.now() - startedAt;

    await repo.finishSyncRunSuccess(runId, { inserted, updated, unchanged });

    return {
      source: SOURCE,
      received: deliveries.length,
      inserted,
      updated,
      unchanged,
      durationMs,
      runId,
    };
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      console.error("❌ Error haciendo ROLLBACK del batch Lightdata:", rollbackErr.message);
    }

    try {
      await repo.finishSyncRunFailure(runId, err.message);
    } catch (logErr) {
      console.error("❌ No se pudo registrar el fallo del sync run:", logErr.message);
    }

    console.error("❌ Error persistiendo batch Lightdata:", err);
    const wrapped = new Error("Error persistiendo el batch de Lightdata");
    wrapped.statusCode = 500;
    wrapped.cause = err;
    throw wrapped;
  } finally {
    client.release();
  }
}

async function getSyncStatus() {
  const lastSuccess = await repo.getLastRunByStatus("success");
  const lastRun = await repo.getLastRun();

  const minutesSinceLastSync = lastSuccess?.finished_at
    ? Math.round((Date.now() - new Date(lastSuccess.finished_at).getTime()) / 60000)
    : null;

  let status = "never_synced";
  if (lastSuccess) {
    status = minutesSinceLastSync <= STALE_THRESHOLD_MINUTES ? "ok" : "stale";
  }

  return {
    lastSuccessfulSync: lastSuccess?.finished_at ?? null,
    minutesSinceLastSync,
    status,
    lastRun: lastRun
      ? {
          id: lastRun.id,
          startedAt: lastRun.started_at,
          finishedAt: lastRun.finished_at,
          status: lastRun.status,
          rowsReceived: lastRun.rows_received,
          rowsInserted: lastRun.rows_inserted,
          rowsUpdated: lastRun.rows_updated,
          rowsUnchanged: lastRun.rows_unchanged,
          // Filas individuales saltadas por el poller automático (idEnvio
          // ausente/inválido); siempre 0 para runs del POST /sync viejo,
          // que no tiene este concepto (batch "todo o nada").
          rowsSkipped: lastRun.rows_skipped ?? 0,
          error: lastRun.error,
        }
      : null,
  };
}

module.exports = {
  syncBatch,
  getSyncStatus,
  validateBatch,
  ValidationError,
  MAX_BATCH_SIZE,
  SOURCE,
};
