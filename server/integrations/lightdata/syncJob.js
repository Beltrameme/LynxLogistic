// Sincronizador Legacy -> Current (etapa 2): trae a Current los envíos que
// LightData informa como colectados, ANTES de que lleguen al depósito, para
// poder planificar. Lee legacy.envios (lo llena el poller de LightData, que
// no se toca) y usa el mismo caso de uso que el alta al escanear: nunca
// duplica y nunca pisa lo que entró por OAuth.
//
// LIGHTDATA_CURRENT_SYNC:
//   off    (default) no corre.
//   shadow decide y registra qué haría (lightdata_current_sync, modo shadow)
//          y anota las excepciones, sin crear ni vincular nada.
//   on     crea y vincula.
// Solo considera envíos que Lynx vio por primera vez después de activarse el
// modo (integration_sync_state.since): no migra histórico.

const collection = require("../../current/delivery/collectionService");
const { importExternalDelivery, ImportConflictError } = require("../../current/integrations/importExternalDelivery");
const exceptions = require("../../current/integrations/integrationExceptions");
const rules = require("./rules");
const repo = require("./repository");
const { resolveRowExceptions, recordTruncated, recordLegacyCollection } = require("./importer");
const { applyLegacyStatus } = require("./statusSync");

const NAME = "lightdata";
const LOCK_KEY = "lightdata_current_sync";
const DEFAULT_INTERVAL_MS = 300_000;
const PROVIDER = "lightdata";
// Decisiones que dejan el envío en Current: cierran sus excepciones abiertas.
const RESOLVED_BY = [rules.SYNC.LINK, rules.SYNC.IMPORT, rules.SYNC.OAUTH_RECOVERED, rules.SYNC.OAUTH_FALLBACK];

// Trae (o reconoce) el envío de la fila a Current dentro de la transacción
// `db`: lo crea si no existe, o le agrega las referencias que falten si ya
// estaba (por OAuth, por tracking o por referencia). Nunca duplica.
async function bringIn(db, row, { storeId, ml }) {
  const r = await importExternalDelivery(db, {
    refs: rules.refsOf(row),
    mlTracking: ml,
    build: async () => {
      const accountId = await repo.lightdataAccountFor(db, storeId);
      return rules.toDeliveryInput(row, { storeId, accountId });
    },
  });
  await recordTruncated(db, row, r, "sync");
  // Lo que trae el sincronizador ya fue colectado (sale del listado de
  // colectados de LightData): misma regla que el alta al escanear
  // (importer.recordLegacyCollection). Creado o vinculado, queda COLLECTED
  // (o conserva su estado posterior) con la fecha efectiva de LightData.
  await recordLegacyCollection(db, row, r.deliveryId);
  // Si LightData ya lo da por entregado o cancelado, entra cerrado: misma
  // regla que la pasada de estados (statusSync), en la misma transacción.
  if (r.created && rules.statusDecision(row).close) {
    await applyLegacyStatus(db, r.deliveryId, row);
  }
  return r;
}

// Alta por el camino de OAuth, a pedido del sincronizador: es el mismo
// saveDelivery del poller, con el token de la tienda. Se carga recién cuando
// hace falta (arrastra Express, el pool y las notificaciones).
async function recoverViaMercadoLibre(mlUserId, tracking) {
  const { saveDelivery } = require("../../utils/mercadolibre");
  return saveDelivery(mlUserId, tracking, "recovery");
}

// Rescate de un envío ML de tienda con OAuth que el poller no trajo en el
// plazo (OAUTH_PENDING). Corre dentro de la transacción `db` del envío.
//   1. Se lo pide a Mercado Libre con el token de la tienda (todas las
//      cuentas con token que tenga: un vendedor por envío, ML rechaza el
//      resto). Si queda en Current, se vincula con LightData: OAUTH_RECOVERED.
//   2. Si no, y el modo lo permite, se importa desde LightData:
//      OAUTH_FALLBACK. Si el poller lo encuentra después, ve la referencia y
//      lo descarta (saveDelivery); si ya estaba, la importación lo vincula.
// El paso 1 usa sus propias conexiones y confirma solo: si esta transacción
// se deshace después, en el próximo intento el envío ya está y se vincula.
async function rescueOauthPending(db, row, { storeId, ml, oauth, recoverViaMl = recoverViaMercadoLibre, log = console }) {
  if (oauth.recover && ml) {
    const userIds = await repo.mlUserIdsForStore(db, storeId);
    for (const userId of userIds) {
      try {
        await recoverViaMl(userId, ml);
      } catch (err) {
        // «ya estaba» no es una falla; lo demás se anota y se mira igual si
        // el envío quedó en Current.
        if (err?.message !== "order already in system") {
          log.error(`[lightdata→current] rescate por ML del envío ${row.lightdata_id} (ML ${ml}, usuario ${userId}): ${err.message}`);
        }
      }
      if (await repo.existingDeliveryFor(db, row, ml)) {
        const r = await bringIn(db, row, { storeId, ml });
        return { decision: rules.SYNC.OAUTH_RECOVERED, deliveryId: r.deliveryId };
      }
    }
  }
  if (!oauth.fallback) return { decision: rules.SYNC.OAUTH_PENDING, deliveryId: null };
  const r = await bringIn(db, row, { storeId, ml });
  return { decision: rules.SYNC.OAUTH_FALLBACK, deliveryId: r.deliveryId };
}

// Decide y, en modo on, ejecuta. Corre dentro de la transacción `db`.
async function processRow(db, row, { mode, now = new Date(), waitMs = rules.DEFAULT_OAUTH_WAIT_MS, oauth = rules.oauthRecoveryPlan(), recoverViaMl = recoverViaMercadoLibre, log = console }) {
  const did = String(row.lightdata_id);
  const ml = rules.mlTrackingOf(row);
  const existing = await repo.existingDeliveryFor(db, row, ml);
  const store = existing ? { storeId: null, candidates: [] } : await repo.storeForLegacyName(db, row.nombre_fantasia);
  const storeHasOAuth = store.storeId ? await repo.storeHasMlOAuth(db, store.storeId) : false;
  let decision = rules.decideSync({
    row, storeId: store.storeId, storeHasOAuth, existingDeliveryId: existing, firstSeenAt: row.first_seen_at, now, waitMs,
  });

  let deliveryId = existing;
  if (mode === "on" && decision === rules.SYNC.OAUTH_PENDING && (oauth.recover || oauth.fallback)) {
    const out = await rescueOauthPending(db, row, { storeId: store.storeId, ml, oauth, recoverViaMl, log });
    decision = out.decision;
    deliveryId = out.deliveryId ?? deliveryId;
  } else if (mode === "on" && (decision === rules.SYNC.LINK || decision === rules.SYNC.IMPORT)) {
    const r = await bringIn(db, row, { storeId: store.storeId, ml });
    deliveryId = r.deliveryId;
    // Otro camino (un escaneo en paralelo) lo creó entre la búsqueda y la
    // importación: para el sincronizador fue un vínculo, no un alta.
    if (decision === rules.SYNC.IMPORT && !r.created) decision = rules.SYNC.LINK;
  }

  // El envío está en LightData: un «no está en LightData» anotado al
  // escanearlo antes de que el poller lo trajera ya no es cierto.
  await exceptions.resolveExceptions(db, { provider: PROVIDER, externalId: did, reason: exceptions.REASONS.LEGACY_NOT_FOUND, by: "lightdata-sync" });
  if (ml) await exceptions.resolveExceptions(db, { provider: "mercadolibre", externalId: ml, reason: exceptions.REASONS.LEGACY_NOT_FOUND, by: "lightdata-sync" });

  if (decision === rules.SYNC.STORE_UNMAPPED) {
    await exceptions.recordException(db, {
      provider: PROVIDER, externalId: did, reason: exceptions.REASONS.STORE_UNMAPPED,
      detail: { cliente: row.nombre_fantasia ?? null, candidates: store.candidates, via: "sync" },
    });
  } else if (decision === rules.SYNC.OAUTH_PENDING) {
    await exceptions.recordException(db, {
      provider: PROVIDER, externalId: did, reason: exceptions.REASONS.OAUTH_PENDING,
      detail: { tracking: ml, store_id: store.storeId, first_seen_at: row.first_seen_at },
    });
  } else if (mode === "on" && RESOLVED_BY.includes(decision)) {
    await resolveRowExceptions(db, row, "lightdata-sync");
  }

  await repo.recordSyncDecision(db, {
    lightdataId: did, mode, decision, deliveryId: mode === "on" ? deliveryId : null, firstSeenAt: row.first_seen_at,
  });
  return { decision, deliveryId };
}

// Un dato que la base rechaza (clase 22: largo, rango, formato; NOT NULL;
// CHECK) no se arregla reintentando: hay que corregirlo en LightData.
function isDataError(err) {
  const code = String(err?.code ?? "");
  return code.startsWith("22") || code === "23502" || code === "23514";
}

// Envíos ya traídos (creados o vinculados) cuya colecta quedó registrada sin
// fecha y para los que LightData informó después la fecha_colecta: se
// completa la fecha con la misma puerta (recordCollection: solo llena
// collected_at, el estado ya avanzó y no se mueve) y se cierra la excepción.
// No duplica (no importa nada) ni retrocede. Cada envío en su transacción.
async function completeCollectionDates(pool, { limit = 200, log = console } = {}) {
  const rows = await repo.collectionsMissingDate(pool, { limit });
  let completed = 0;
  for (const row of rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const at = collection.parseLegacyCollectedAt(row.fecha_colecta);
      if (at) {
        await collection.recordCollection(client, row.delivery_id, {
          at, source: collection.SOURCES.LIGHTDATA, actor: "lightdata", notes: "fecha de colecta informada después por LightData",
        });
        await exceptions.resolveExceptions(client, {
          provider: PROVIDER, externalId: row.lightdata_id, reason: exceptions.REASONS.COLLECTION_DATE_UNREADABLE, by: "lightdata-sync",
        });
        completed += 1;
      } else {
        // Sigue ilegible (otro valor): se actualiza el aviso con el valor nuevo.
        await exceptions.recordException(client, {
          provider: PROVIDER, externalId: row.lightdata_id, reason: exceptions.REASONS.COLLECTION_DATE_UNREADABLE,
          detail: { delivery_id: row.delivery_id, valor: String(row.fecha_colecta).trim().slice(0, 80), motivo: "ilegible" },
        });
      }
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch (_) { /* conexión rota */ }
      log.error(`[lightdata→current] no se pudo completar la fecha de colecta de ${row.lightdata_id}: ${err.message}`);
    } finally {
      client.release();
    }
  }
  return completed;
}

// Una pasada. Cada envío en su propia transacción: uno que falla queda como
// ERROR (se reintenta) y no frena a los demás. Después de 5 intentos se
// reintenta una vez por hora (ver syncCandidates), y el log sale en el
// primero, en el quinto y después en cada uno de esos: uno por hora.
// processRowImpl: para las pruebas.
async function runOnce(pool, { mode = rules.syncMode(), now = new Date(), limit = 300, waitMs = rules.oauthWaitMs(), log = console, oauth = rules.oauthRecoveryPlan(), lookbackDays = rules.lookbackDays(), recoverViaMl, processRowImpl = processRow } = {}) {
  const state = await repo.syncState(pool, NAME, mode);
  if (mode === "off") return { mode, ran: false };
  const rows = await repo.syncCandidates(pool, { since: state.since, mode, finals: rules.SYNC_FINAL, limit, now, lookbackDays });
  const counts = {};
  for (const row of rows) {
    const client = await pool.connect();
    let decision;
    try {
      await client.query("BEGIN");
      decision = (await processRowImpl(client, row, { mode, now, waitMs, oauth, log, ...(recoverViaMl ? { recoverViaMl } : {}) })).decision;
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch (_) { /* conexión rota */ }
      decision = rules.SYNC.ERROR;
      let attempts = null;
      try {
        if (err instanceof ImportConflictError) {
          await exceptions.recordException(pool, {
            provider: PROVIDER, externalId: String(row.lightdata_id), reason: exceptions.REASONS.REF_CONFLICT, detail: { conflicts: err.conflicts },
          });
        } else if (isDataError(err)) {
          // Sin el valor: el mensaje de Postgres a veces lo trae (22P02).
          await exceptions.recordException(pool, {
            provider: PROVIDER, externalId: String(row.lightdata_id), reason: exceptions.REASONS.DATA_INVALID,
            detail: { code: err.code, column: err.column ?? null, constraint: err.constraint ?? null, table: err.table ?? null },
          });
        }
        attempts = await repo.recordSyncDecision(pool, {
          lightdataId: row.lightdata_id, mode, decision, firstSeenAt: row.first_seen_at, error: String(err.message).slice(0, 500),
        });
      } catch (e2) {
        log.error(`[lightdata→current] no se pudo registrar el error de ${row.lightdata_id}: ${e2.message}`);
      }
      if (attempts == null || attempts === 1 || attempts >= 5) {
        log.error(`[lightdata→current] envío ${row.lightdata_id} (intento ${attempts ?? "?"}): ${err.message}`);
      }
    } finally {
      client.release();
    }
    counts[decision] = (counts[decision] ?? 0) + 1;
  }
  if (mode === "on") {
    const completed = await completeCollectionDates(pool, { log });
    if (completed) counts.COLLECTION_DATE_COMPLETED = completed;
  }
  const result = { mode, since: state.since, seen: rows.length, counts, at: now.toISOString() };
  await repo.saveSyncResult(pool, NAME, result);
  return { ...result, ran: true };
}

async function withAdvisoryLock(pool, key, fn) {
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [key]);
    if (!rows[0].locked) return { locked: false };
    try {
      return { locked: true, result: await fn() };
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    }
  } finally {
    lockClient.release();
  }
}

// Cada ~5 minutos, como el poller de LightData que llena Legacy. Un solo
// proceso a la vez aunque haya varias instancias de la API.
function startSyncJob({ pool, intervalMs = DEFAULT_INTERVAL_MS, log = console, env = process.env } = {}) {
  const mode = rules.syncMode(env);
  const oauthMode = rules.oauthFallbackMode(env);
  const oauth = rules.oauthRecoveryPlan(oauthMode);
  let running = false;
  async function run() {
    if (running) return null;
    running = true;
    try {
      const { locked, result } = await withAdvisoryLock(pool, LOCK_KEY, () => runOnce(pool, { mode, waitMs: rules.oauthWaitMs(env), log, oauth, lookbackDays: rules.lookbackDays(env) }));
      if (locked && result?.ran && result.seen) {
        log.log(`[lightdata→current] sync (${mode}): vistos=${result.seen} ${JSON.stringify(result.counts)}`);
      }
      return result ?? null;
    } catch (err) {
      log.error(`[lightdata→current] la pasada del sincronizador falló: ${err.message}`);
      return null;
    } finally {
      running = false;
    }
  }
  log.log(`[lightdata→current] sincronizador en modo ${mode} (rescate OAuth: ${oauthMode})`);
  const timer = setInterval(run, intervalMs);
  return { run, stop: () => clearInterval(timer) };
}

module.exports = { processRow, rescueOauthPending, runOnce, completeCollectionDates, startSyncJob, NAME };