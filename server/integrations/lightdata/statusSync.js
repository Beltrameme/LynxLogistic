// Estado de los envíos que gobierna LightData (los importados sin cuenta de
// Mercado Libre). Copia el estado comercial que informa LightData y, si es
// terminal, cierra el ciclo operativo con la misma regla que el poller de
// ML (opsService.reconcileFromProvider).
//
// Nunca toca custodia, estantería ni estados intermedios: eso es del depósito.
// Con status_ml al día, el aviso «Flex colectado que ML no muestra En camino»
// de la recepción y su bandeja funcionan igual que con un envío de OAuth.
//
// En la misma pasada se completan los datos que LightData informó después
// del alta (dirección, destinatario, coordenadas…): solo lo vacío, ver
// fillMissing.js.

const ops = require("../../current/delivery/opsService");
const geo = require("../../current/delivery/geoService");
const { fitText, TEXT_LIMITS } = require("../../current/delivery/deliveryWriter");
const rules = require("./rules");
const repo = require("./repository");
const { fillMissing } = require("./fillMissing");
const nativeTwin = require("./nativeTwin");
const exceptions = require("../../current/integrations/integrationExceptions");
const { isSchemaMissing } = require("../../current/integrations/schemaMissing");
// Fase 5 (Webhooks salientes): mismo motivo que utils/mercadolibre.js --
// status_ml puede cambiar attempted()/public_status sin que d.close sea
// terminal (reconcileFromProvider no haría nada en ese caso). Se encola
// acá, en la misma transacción, apenas el UPDATE de abajo cambió algo real.
const { enqueueWebhookRecompute } = require("../../current/delivery/webhookQueue");

const LOCK_KEY = "lightdata_current_status";
// Fila de integration_sync_state donde queda la última pasada (monitoreo).
const STATE_NAME = "lightdata_status";
const DEFAULT_INTERVAL_MS = 300_000;

// Aplica lo que dice la fila de Legacy a un Delivery. Devuelve
// { changed, closed } (closed = { from, to } si lo cerró).
async function applyLegacyStatus(db, deliveryId, row) {
  const d = rules.statusDecision(row);
  const upd = await db.query(
    `UPDATE public.delivery_status
        SET status = $2, status_ml = $3, updated_by = 'LightData', updated_at = NOW()
      WHERE delivery_id = $1
        AND (status IS DISTINCT FROM $2 OR status_ml IS DISTINCT FROM $3)`,
    [deliveryId, d.status, d.status_ml]
  );
  if (upd.rowCount > 0) await enqueueWebhookRecompute(db, deliveryId);
  let closed = null;
  if (d.close) {
    closed = await ops.reconcileFromProvider(db, deliveryId, d.close, {
      actor: "lightdata", providerLabel: "LightData", outcomeBy: "lightdata",
    });
  }
  return { changed: upd.rowCount > 0, closed };
}

// Estado y datos faltantes de un envío, en la transacción `db` (lo usan la
// pasada de estados y la recepción). Un dato recortado al completarlo queda
// anotado como en el alta (el texto completo sigue en LightData). Devuelve
// { changed, closed, filled }. Se había perdido al fusionar
// fix/lightdata-completar con lo de Nico (12-nov-2026): refreshOne y syncAll
// la llamaban sin que existiera y la pasada de estados fallaba en cada envío.
async function applyLegacyRow(db, deliveryId, row) {
  const r = await applyLegacyStatus(db, deliveryId, row);
  const f = await fillMissing(db, deliveryId, row);
  if (f.truncated.length) {
    await exceptions.recordException(db, {
      provider: "lightdata", externalId: String(row.lightdata_id), reason: exceptions.REASONS.FIELD_TRUNCATED,
      detail: { delivery_id: deliveryId, campos: f.truncated, via: "completar" },
    });
  }
  return { ...r, filled: f.filled };
}

// Datos de destino que se completan desde Legacy. Solo los VACÍOS: lo que ya
// tiene Lynx no se pisa nunca (pudo corregirlo alguien a mano, o venir de
// Mercado Libre). Las coordenadas van de a par: solo si faltan las dos y caen
// en Argentina. El comentario NO: después de la entrega, LightData pone en
// «observaciones» la nota del chofer («Recibió Fulano, DNI …»), que no es una
// indicación para entregar y no tiene que verla otro chofer.
const FILL_TEXT = [
  "nombre_destinatario", "telefono_destinatario",
  "direccion", "codigo_postal", "localidad", "provincia",
];
const inArgentina = (lat, lng) =>
  lat >= rules.AR_BOUNDS.lat[0] && lat <= rules.AR_BOUNDS.lat[1]
  && lng >= rules.AR_BOUNDS.lng[0] && lng <= rules.AR_BOUNDS.lng[1];
const blank = (v) => v === null || v === undefined || String(v).trim() === "";

// Completa un envío importado con lo que LightData agregó después de la alta
// (el sincronizador lo trae apenas aparece entre los colectados, a veces antes
// de que LightData tenga destinatario y dirección). Si completó la dirección,
// el CP o las coordenadas, vuelve a evaluar la ubicación. `db` = transacción.
// Devuelve { filled: [columnas completadas] }.
async function fillFromLegacy(db, deliveryId, row) {
  const input = rules.toDeliveryInput(row, { storeId: null, accountId: null });
  const want = input.delivery;
  const cur = (await db.query(
    `SELECT ${FILL_TEXT.join(", ")}, delivery_latitude, delivery_longitude
       FROM public.deliveries WHERE id = $1 FOR UPDATE`,
    [deliveryId]
  )).rows[0];
  if (!cur) return { filled: [] };

  const set = {};
  for (const c of FILL_TEXT) {
    if (blank(cur[c]) && !blank(want[c])) set[c] = fitText(String(want[c]).trim(), TEXT_LIMITS[c], c, []);
  }
  if (cur.delivery_latitude === null && cur.delivery_longitude === null
      && want.delivery_latitude !== null && want.delivery_longitude !== null
      && inArgentina(want.delivery_latitude, want.delivery_longitude)) {
    set.delivery_latitude = want.delivery_latitude;
    set.delivery_longitude = want.delivery_longitude;
  }
  const cols = Object.keys(set);
  if (!cols.length) return { filled: [] };

  await db.query(
    `UPDATE public.deliveries SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1`,
    [deliveryId, ...cols.map((c) => set[c])]
  );
  if (cols.some((c) => ["direccion", "codigo_postal", "delivery_latitude"].includes(c))) {
    await geo.recompute(db, deliveryId, { source: input.geoSource, actor: "lightdata" });
  }
  return { filled: cols };
}

// Una pasada de completado sobre todos los importados con huecos, por tandas.
// Cada envío en su propia transacción, como syncAll.
async function fillAll(pool, { pageSize = 500, log = console } = {}) {
  const out = { candidates: 0, filled: 0, errors: 0 };
  let afterId = 0;
  for (;;) {
    const rows = await repo.importedWithGaps(pool, { afterId, limit: pageSize });
    if (!rows.length) break;
    out.candidates += rows.length;
    for (const row of rows) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const r = await fillFromLegacy(client, row.delivery_id, row);
        await client.query("COMMIT");
        if (r.filled.length) out.filled++;
      } catch (err) {
        try { await client.query("ROLLBACK"); } catch (_) { /* conexión rota */ }
        out.errors++;
        log.error(`[lightdata→current] datos del envío ${row.delivery_id}: ${err.message}`);
      } finally {
        client.release();
      }
    }
    afterId = rows[rows.length - 1].delivery_id;
    if (rows.length < pageSize) break;
  }
  return out;
}

// Relee Legacy para UN envío (lo usa la recepción antes de mostrar el aviso
// Flex). Si no lo gobierna LightData o no hay fila, no hace nada. El escaneo
// la llama con el pool: lo que escribe va en su propia transacción.
async function refreshOne(db, deliveryId) {
  if (!(await repo.isLightdataGoverned(db, deliveryId))) return null;
  const did = await repo.didOf(db, deliveryId);
  if (!did) return null;
  const row = await repo.findEnvioByDid(db, did);
  if (!row) return null;
  return ops.withTx(db, (tx) => applyLegacyRow(tx, deliveryId, row));
}

// Una pasada sobre todos los abiertos, por tandas de `pageSize`. Cada envío
// en su propia transacción: uno que falla no frena a los demás.
async function syncAll(pool, { pageSize = 500, maxAgeDays = 30, log = console } = {}) {
  const out = { seen: 0, changed: 0, closed: 0, filled: 0, errors: 0 };
  let afterId = 0;
  for (;;) {
    const rows = await repo.openImportedWithLegacy(pool, { afterId, limit: pageSize, maxAgeDays });
    if (!rows.length) break;
    out.seen += rows.length;
    for (const row of rows) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const r = await applyLegacyRow(client, row.delivery_id, row);
        await client.query("COMMIT");
        if (r.changed) out.changed++;
        if (r.closed) out.closed++;
        if (r.filled.length) out.filled++;
      } catch (err) {
        try { await client.query("ROLLBACK"); } catch (_) { /* conexión rota */ }
        out.errors++;
        log.error(`[lightdata→current] estado del envío ${row.delivery_id}: ${err.message}`);
      } finally {
        client.release();
      }
    }
    afterId = rows[rows.length - 1].delivery_id;
    if (rows.length < pageSize) break;
  }
  return out;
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

// Deja la pasada (o su error) en integration_sync_state para la pantalla de
// monitoreo. Nunca corta el job: si no se puede guardar, solo se loguea. Sin
// las tablas (falta server/migration) calla: la pasada ya avisó en el log.
async function recordRun(pool, result, log = console) {
  try {
    await repo.syncState(pool, STATE_NAME, "on");
    await repo.saveSyncResult(pool, STATE_NAME, result);
  } catch (err) {
    if (!isSchemaMissing(err)) log.error(`[lightdata→current] no se pudo guardar la pasada de estados: ${err.message}`);
  }
}

// Una pasada completa, dentro del lock: copia de estados, cierre de las
// excepciones que dejaron de ser ciertas y registro para el monitoreo. Se
// graba adentro del lock para que otra instancia no la pise con una vieja.
async function statusPass(pool, { log = console } = {}) {
  let result;
  try {
    result = await syncAll(pool, { log });
  } catch (err) {
    await recordRun(pool, { error: String(err.message).slice(0, 300) }, log);
    throw err;
  }
  try {
    result.settled = await repo.resolveSettled(pool);
  } catch (err) {
    log.error(`[lightdata→current] no se pudieron cerrar las excepciones resueltas: ${err.message}`);
  }
  // Completar datos que LightData agregó después de la alta. Si falla, la
  // copia de estados ya quedó hecha: se registra y sigue.
  try {
    result.completed = await fillAll(pool, { log });
  } catch (err) {
    result.completed = { error: String(err.message).slice(0, 300) };
    log.error(`[lightdata→current] no se pudieron completar los datos: ${err.message}`);
  }
  // Envíos nativos (External API / panel) que se operan por LightData:
  // vincular con su gemelo y copiarles el estado (nativeTwin.js). Va después
  // de completar los datos: el emparejamiento usa los del destinatario.
  try {
    result.natives = await nativeTwin.twinsPass(pool, { log });
  } catch (err) {
    result.natives = { error: String(err.message).slice(0, 300) };
    log.error(`[lightdata→current] no se pudieron conciliar los envíos nativos: ${err.message}`);
  }
  await recordRun(pool, result, log);
  return result;
}

// Cada ~5 minutos, como el poller de LightData que alimenta Legacy. Un solo
// proceso a la vez (lock advisory) aunque haya varias instancias de la API.
function startStatusJob({ pool, intervalMs = DEFAULT_INTERVAL_MS, log = console } = {}) {
  let running = false;
  async function run() {
    if (running) return null;
    running = true;
    try {
      const { locked, result } = await withAdvisoryLock(pool, LOCK_KEY, () => statusPass(pool, { log }));
      if (locked && result && (result.changed || result.closed || result.filled || result.errors)) {
        log.log(`[lightdata→current] estados: vistos=${result.seen} cambiados=${result.changed} cerrados=${result.closed} completados=${result.filled} errores=${result.errors}`);
      }
      const nat = result?.natives;
      if (locked && nat && (nat.link?.linked || nat.link?.errors || nat.mirror?.moved || nat.mirror?.errors)) {
        log.log(`[lightdata→current] nativos: vinculados=${nat.link.linked} ambiguos=${nat.link.ambiguous} movidos=${nat.mirror.moved} errores=${nat.link.errors + nat.mirror.errors}`);
      }
      if (locked && result?.completed && (result.completed.filled || result.completed.errors)) {
        log.log(`[lightdata→current] datos completados: ${result.completed.filled} envíos, errores=${result.completed.errors}`);
      }
      return result ?? null;
    } catch (err) {
      log.error(`[lightdata→current] la pasada de estados falló: ${err.message}`);
      return null;
    } finally {
      running = false;
    }
  }
  const timer = setInterval(run, intervalMs);
  return { run, stop: () => clearInterval(timer) };
}

module.exports = { applyLegacyStatus, applyLegacyRow, fillFromLegacy, fillAll, refreshOne, syncAll, statusPass, startStatusJob, recordRun, LOCK_KEY, STATE_NAME };
