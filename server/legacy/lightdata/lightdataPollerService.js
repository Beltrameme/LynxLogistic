// Orquestación del sync automático: pide una ventana [fechaDesde,
// fechaHasta] a Lightdata, mapea filas tolerando errores individuales, y
// persiste con el UPSERT acotado a columnas propiedad de esta fuente
// (repo.upsertPollerBatch — nunca toca columnas financieras/ajenas, ver
// lightdata.repository.js -> POLLER_FIELDS).
//
// Distinto de lightdata.service.js (syncBatch): ese es "todo o nada" a
// propósito, porque sirve a un collector externo que controla su propio
// contrato. Esto es una fuente cruda externa sin ese control — una fila
// rota se saltea (rows_skipped) y el resto del batch se procesa igual.
//
// El `lightdata_sync_runs` se abre ANTES de llamar a Lightdata (a
// diferencia de syncBatch, que abre el run recién después de validar el
// batch completo): acá queremos que un tick fallido en la llamada HTTP
// también quede auditado en /v1/lightdata/status, no solo los que llegan a
// tocar la DB.
const client = require("./lightdataClient");
const mapper = require("./lightdataPollerMapper");
const repo = require("./lightdata.repository");

const ACTOR = "lightdata-poller";

// Sincroniza una ventana de fechas ya armada por el job (ver lightdataJob.js
// para el cálculo de fechaDesde/fechaHasta en hora Argentina). Una llamada
// == una fila en legacy.lightdata_sync_runs.
//
// `source` (ver "LYNX — Historial Operativo", punto 2.2): se fija vía
// SET LOCAL dentro de la MISMA transacción del UPSERT — el trigger de
// legacy.envios_estado_historial (ver server/migration) lo lee con
// current_setting('lynx.sync_source', true) para etiquetar cada fila de
// historial sin que este archivo necesite conocer la tabla ni el
// trigger. 'poller' (el tick normal de 5') es el default — el job de
// reconciliación histórica ([hoy-14, hoy-2], ver lightdataJob.js) es el
// único caller que pasa explícitamente 'historical_reconciliation'.
async function runSync(pool, { fechaDesde, fechaHasta, actor = ACTOR, source = "poller" } = {}) {
  const startedAt = Date.now();
  const runId = await repo.startSyncRun(0);

  let rawItems;
  try {
    rawItems = await client.fetchEnviosColectados({ fechaDesde, fechaHasta });
  } catch (err) {
    await repo.finishSyncRunFailure(runId, err.message);
    const wrapped = new Error(`Error consultando Lightdata (${fechaDesde} a ${fechaHasta}): ${err.message}`);
    wrapped.statusCode = err.statusCode || 502;
    wrapped.cause = err;
    throw wrapped;
  }

  const { items, skipped } = mapper.mapBatch(rawItems);

  const dbClient = await pool.connect();
  try {
    await dbClient.query("BEGIN");
    await dbClient.query("SELECT set_config('lynx.sync_source', $1, true)", [source]);
    const { inserted, updated } = await repo.upsertPollerBatch(dbClient, items);
    await dbClient.query("COMMIT");

    const unchanged = items.length - inserted - updated;
    const durationMs = Date.now() - startedAt;

    await repo.finishSyncRunSuccess(runId, {
      inserted,
      updated,
      unchanged,
      skipped: skipped.length,
      rowsReceived: rawItems.length,
    });

    if (skipped.length) {
      // Sin volcar el item crudo completo (puede traer teléfono/email/
      // dirección): solo lo necesario para ubicar la fila y entender por
      // qué se saltó.
      console.warn(
        `[lightdata] ${skipped.length} fila(s) salteada(s) en ${fechaDesde}..${fechaHasta}:`,
        skipped.map((s) => `#${s.index} idEnvio=${JSON.stringify(s.idEnvio)} (${s.reason})`).join(" | ")
      );
    }

    return {
      received: rawItems.length,
      inserted,
      updated,
      unchanged,
      skipped: skipped.length,
      durationMs,
      runId,
    };
  } catch (err) {
    try {
      await dbClient.query("ROLLBACK");
    } catch (rollbackErr) {
      console.error("❌ Error haciendo ROLLBACK del batch Lightdata (poller):", rollbackErr.message);
    }

    try {
      await repo.finishSyncRunFailure(runId, err.message, { rowsReceived: rawItems.length });
    } catch (logErr) {
      console.error("❌ No se pudo registrar el fallo del sync run (poller):", logErr.message);
    }

    console.error("❌ Error persistiendo batch Lightdata (poller):", err);
    const wrapped = new Error("Error persistiendo el batch de Lightdata (poller)");
    wrapped.statusCode = 500;
    wrapped.cause = err;
    throw wrapped;
  } finally {
    dbClient.release();
  }
}

module.exports = { runSync, ACTOR };
