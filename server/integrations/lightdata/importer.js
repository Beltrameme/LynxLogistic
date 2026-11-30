// Alta al escanear: el picker escanea un bulto que Current no conoce (una
// etiqueta de LightData, o un QR de Mercado Libre de una tienda sin OAuth) y
// el envío se trae desde Legacy en ese momento, colgado de la cuenta
// «LightData» de su tienda. Después la recepción sigue como siempre.
//
// Lo que no se puede resolver solo (no está en Legacy, tienda sin mapear)
// queda en integration_exceptions y el picker recibe un mensaje claro.

const rules = require("./rules");
const repo = require("./repository");
const statusSync = require("./statusSync");
const { importExternalDelivery, ImportConflictError } = require("../../current/integrations/importExternalDelivery");
const exceptions = require("../../current/integrations/integrationExceptions");
const collection = require("../../current/delivery/collectionService");

const PROVIDER = "lightdata";

class LightdataScanError extends Error {
  constructor(message, { statusCode = 422, code } = {}) {
    super(message);
    this.name = "LightdataScanError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

// Cierra los avisos abiertos de esta fila: los anotados por su did y los
// anotados por su número de ML (un QR de ML escaneado antes de que LightData
// lo informara queda como LEGACY_NOT_FOUND de 'mercadolibre').
async function resolveRowExceptions(db, row, by) {
  await exceptions.resolveExceptions(db, { provider: PROVIDER, externalId: String(row.lightdata_id), by });
  const ml = rules.mlTrackingOf(row);
  if (ml) await exceptions.resolveExceptions(db, { provider: "mercadolibre", externalId: ml, by });
}

// El escritor recortó datos que no entraban en su columna: el envío entró
// igual y queda el aviso con el campo y su largo (no el texto: el completo
// sigue en LightData).
async function recordTruncated(db, row, r, via) {
  if (!r.created || !r.truncated?.length) return;
  await exceptions.recordException(db, {
    provider: PROVIDER, externalId: String(row.lightdata_id), reason: exceptions.REASONS.FIELD_TRUNCATED,
    detail: { delivery_id: r.deliveryId, campos: r.truncated, via },
  });
}

// La colecta que informa LightData, igual para todos los caminos de ingreso
// (sincronizador y alta al escanear). legacy.envios con lightdata_id lo llena
// LightData desde su listado de colectados (GET /externa/envios-colectados):
// toda fila es evidencia de colecta. Se registra con la puerta única
// (collectionService.recordCollection), tanto si el envío se CREÓ como si se
// VINCULÓ a uno existente (típicamente de OAuth, que conserva su fecha de
// alta): fecha efectiva de colecta y, si seguía ENTERED, pasa a COLLECTED.
// Nunca retrocede un estado posterior ni toca status_ml.
// Sin fecha o con una ilegible: la colecta se registra SIN fecha (nunca se
// inventa, tampoco con la fecha sistema) y queda la excepción en el Monitor
// de LightData (no se cierra sola: la cierra completeCollectionDates cuando
// LightData informa la fecha).
async function recordLegacyCollection(db, row, deliveryId) {
  const raw = String(row.fecha_colecta ?? "").trim();
  const collectedAt = raw ? collection.parseLegacyCollectedAt(raw) : null;
  if (!collectedAt) {
    await exceptions.recordException(db, {
      provider: PROVIDER, externalId: String(row.lightdata_id), reason: exceptions.REASONS.COLLECTION_DATE_UNREADABLE,
      detail: { delivery_id: deliveryId, valor: raw.slice(0, 80), motivo: raw ? "ilegible" : "sin fecha" },
    });
  }
  return collection.recordCollection(db, deliveryId, {
    at: collectedAt, dateUnknown: !collectedAt, source: collection.SOURCES.LIGHTDATA, actor: "lightdata", notes: "colectado según LightData",
  });
}

// Trae (o reconoce) el envío de una fila de Legacy dentro de la transacción
// `db`. Devuelve { deliveryId, created } o lanza LightdataScanError; en ese
// caso deja anotada la excepción en `db` (el caller hace COMMIT igual).
async function importLegacyRow(db, row) {
  const did = String(row.lightdata_id);
  const store = await repo.storeForLegacyName(db, row.nombre_fantasia);
  if (!store.storeId) {
    await exceptions.recordException(db, {
      provider: PROVIDER, externalId: did, reason: exceptions.REASONS.STORE_UNMAPPED,
      detail: { cliente: row.nombre_fantasia ?? null, candidates: store.candidates },
    });
    const who = row.nombre_fantasia ? `«${row.nombre_fantasia}»` : "sin nombre";
    throw new LightdataScanError(
      `El cliente de LightData ${who} no está asociado a ninguna tienda de Lynx. Hay que asociarlo en Liquidaciones (mapeo de tiendas) y volver a escanear.`,
      { statusCode: 422, code: exceptions.REASONS.STORE_UNMAPPED }
    );
  }

  // Savepoint: si la importación falla a mitad de camino, se deshace solo lo
  // suyo y la excepción anotada se puede guardar igual con el COMMIT.
  await db.query("SAVEPOINT lightdata_import");
  try {
    const r = await importExternalDelivery(db, {
      refs: rules.refsOf(row),
      mlTracking: rules.mlTrackingOf(row),
      build: async () => {
        const accountId = await repo.lightdataAccountFor(db, store.storeId);
        return rules.toDeliveryInput(row, { storeId: store.storeId, accountId });
      },
    });
    await resolveRowExceptions(db, row, "lightdata-import");
    await recordTruncated(db, row, r, "scan");
    // Mismo hecho operativo que en el sincronizador: lo que se trae de
    // LightData ya fue colectado.
    await recordLegacyCollection(db, row, r.deliveryId);
    await db.query("RELEASE SAVEPOINT lightdata_import");
    return { deliveryId: r.deliveryId, created: r.created };
  } catch (err) {
    await db.query("ROLLBACK TO SAVEPOINT lightdata_import");
    if (err instanceof ImportConflictError) {
      await exceptions.recordException(db, {
        provider: PROVIDER, externalId: did, reason: exceptions.REASONS.REF_CONFLICT, detail: { conflicts: err.conflicts },
      });
      throw new LightdataScanError("Este envío ya está asociado a otro envío de Lynx. Quedó anotado para revisión.", { statusCode: 409, code: exceptions.REASONS.REF_CONFLICT });
    }
    throw err;
  }
}

// Punto de entrada de la recepción. Abre su propia transacción (corre antes
// de la de recepción, igual que el alta por Mercado Libre).
//   did: de la etiqueta de LightData · mlTracking: del QR de Mercado Libre.
async function resolveForScan(pool, { did = null, mlTracking = null } = {}) {
  const client = await pool.connect();
  let pending = null;
  try {
    await client.query("BEGIN");
    const row = did ? await repo.findEnvioByDid(client, did) : await repo.findEnvioByMlTracking(client, mlTracking);
    if (!row) {
      const externalId = did ?? mlTracking;
      await exceptions.recordException(client, {
        provider: did ? PROVIDER : "mercadolibre", externalId, reason: exceptions.REASONS.LEGACY_NOT_FOUND,
        detail: did ? { did } : { tracking: mlTracking },
      });
      pending = new LightdataScanError(
        did
          ? `El envío ${did} de LightData todavía no llegó a Lynx. Si se colectó hace poco, esperá unos minutos y volvé a escanear.`
          : `El envío ${mlTracking} no está en Lynx: su tienda no tiene Mercado Libre vinculado y LightData todavía no lo informó.`,
        { statusCode: 404, code: exceptions.REASONS.LEGACY_NOT_FOUND }
      );
    } else {
      try {
        const r = await importLegacyRow(client, row);
        // El estado de LightData se aplica ya, así el aviso Flex de la
        // recepción usa el dato fresco y no el de hace cinco minutos.
        if (await repo.isLightdataGoverned(client, r.deliveryId)) await statusSync.applyLegacyStatus(client, r.deliveryId, row);
        await client.query("COMMIT");
        return { ...r, did: String(row.lightdata_id) };
      } catch (err) {
        if (!(err instanceof LightdataScanError)) throw err;
        pending = err;
      }
    }
    await client.query("COMMIT"); // guarda la excepción anotada
    throw pending;
  } catch (err) {
    if (err !== pending) { try { await client.query("ROLLBACK"); } catch (_) { /* conexión rota */ } }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { importLegacyRow, resolveForScan, resolveRowExceptions, recordTruncated, recordLegacyCollection, LightdataScanError, PROVIDER };
