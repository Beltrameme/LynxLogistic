// Lecturas de Legacy para el adaptador LightData -> Current. Solo lee:
// legacy.envios y legacy_store_map no se modifican nunca desde acá (los
// mantienen el poller de LightData y la operación de Liquidaciones).
//
// La única escritura es la cuenta «LightData» de cada tienda, en el modelo
// de Current (account_data + store_has_accounts).

const ENVIO_COLUMNS = `
  lightdata_id, numero_tracking, id_venta_ml, origen, metodo_envio, turbo,
  nombre_fantasia, nombre_destinatario, tel_destinatario, comentario_destino, observaciones,
  direccion, cp, localidad, ciudad, provincia, latitud, longitud, bultos,
  estado, estado_ml, fecha_estado, fecha_colecta`;

async function findEnvioByDid(db, did) {
  const { rows } = await db.query(
    `SELECT ${ENVIO_COLUMNS} FROM legacy.envios WHERE lightdata_id = $1::bigint`,
    [String(did)]
  );
  return rows[0] ?? null;
}

// numero_tracking no es único en Legacy (filas viejas del Excel). Solo
// cuentan las que vinieron de LightData (con lightdata_id).
async function findEnvioByMlTracking(db, tracking) {
  const { rows } = await db.query(
    `SELECT ${ENVIO_COLUMNS} FROM legacy.envios
      WHERE numero_tracking = $1 AND lightdata_id IS NOT NULL
      ORDER BY last_synced_at DESC NULLS LAST, lightdata_id DESC
      LIMIT 1`,
    [String(tracking)]
  );
  return rows[0] ?? null;
}

// Tienda de Lynx para el nombre de cliente de LightData, SOLO por
// legacy_store_map (coincidencia exacta, sin parecidos). Es el mismo mapa
// que usa Liquidaciones: un nombre sin mapear se arregla en un solo lugar.
// Devuelve { storeId } | { storeId: null, candidates: [] }.
async function storeForLegacyName(db, name) {
  const n = String(name ?? "").trim();
  if (!n) return { storeId: null, candidates: [] };
  const { rows } = await db.query(
    `SELECT DISTINCT store_id::int AS store_id FROM public.legacy_store_map
      WHERE btrim(legacy_nombre_fantasia) = $1`,
    [n]
  );
  if (rows.length === 1) return { storeId: rows[0].store_id, candidates: [] };
  return { storeId: null, candidates: rows.map((r) => r.store_id) };
}

// Cuenta «LightData» de la tienda: se crea la primera vez que hace falta.
// El lock evita que dos importaciones simultáneas de la misma tienda creen
// dos cuentas.
async function lightdataAccountFor(db, storeId) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`lightdata-account:${storeId}`]);
  const found = await db.query(
    `SELECT a.id::int AS id FROM public.account_data a
       JOIN public.store_has_accounts sha ON sha.account_id = a.id
      WHERE sha.store_id = $1 AND a.provider = 'lightdata'
      ORDER BY a.id LIMIT 1`,
    [storeId]
  );
  if (found.rows.length) return found.rows[0].id;
  const created = await db.query(
    `INSERT INTO public.account_data (provider, display_name, auto_entry, active)
     VALUES ('lightdata', 'LightData', FALSE, TRUE) RETURNING id::int AS id`
  );
  const accountId = created.rows[0].id;
  await db.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [storeId, accountId]);
  return accountId;
}

// ¿Este usuario de Mercado Libre tiene token en Lynx? (el QR de ML trae el
// sender_id). Si lo tiene, el envío entra por el camino de siempre (OAuth).
async function hasMlToken(db, mlUserId) {
  if (!mlUserId || !/^\d+$/.test(String(mlUserId))) return false;
  const { rows } = await db.query(`SELECT 1 FROM public.mercado_token WHERE user_id = $1::bigint`, [String(mlUserId)]);
  return rows.length > 0;
}

// Usuarios de Mercado Libre con token de las cuentas con ingreso automático
// de la tienda (el rescate de OAUTH_PENDING prueba con cada uno: un envío
// pertenece a un solo vendedor, y ML rechaza el token de otro).
async function mlUserIdsForStore(db, storeId) {
  const { rows } = await db.query(
    `SELECT DISTINCT mt.user_id::text AS user_id, mt.id FROM public.store_has_accounts sha
       JOIN public.account_data a ON a.id = sha.account_id AND a.auto_entry = TRUE AND a.active = TRUE
       JOIN public.mercado_token mt ON mt.account_id = a.id
      WHERE sha.store_id = $1
      ORDER BY mt.id`,
    [storeId]
  );
  return rows.map((r) => r.user_id);
}

// Envíos importados desde LightData que siguen abiertos, con su fila de
// Legacy. Solo los que gobierna LightData (cuenta 'lightdata', sin cuenta de
// ML): un Delivery que entró por OAuth y solo se VINCULÓ a LightData no se
// toca nunca desde acá. Se lee por tandas (`afterId`): la pasada recorre
// todos, no solo los primeros. Solo los que entraron en los últimos
// `maxAgeDays` días: uno que LightData deja para siempre en «Nadie» o
// «Retirado» no se relee eternamente.
async function openImportedWithLegacy(db, { afterId = 0, limit = 500, maxAgeDays = 30 } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS delivery_id, ${ENVIO_COLUMNS.split(",").map((c) => `e.${c.trim()}`).join(", ")}
       FROM public.delivery_external_refs r
       JOIN public.deliveries d       ON d.id = r.delivery_id
       JOIN public.account_data a     ON a.id = d.account_id AND a.provider = 'lightdata'
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       JOIN legacy.envios e           ON e.lightdata_id = r.external_id::bigint
      WHERE r.provider = 'lightdata'
        AND d.usuario_ml_id IS NULL
        AND ds.ops_status NOT IN ('DELIVERED', 'CANCELLED')
        AND ds.fecha_wynflex >= NOW() - ($3::int * INTERVAL '1 day')
        AND d.id > $2
      ORDER BY d.id
      LIMIT $1`,
    [Math.min(Number(limit) || 500, 5000), Number(afterId) || 0, Number(maxAgeDays) || 30]
  );
  return rows;
}

// Importados desde LightData a los que les falta un dato de destino que la
// fila de Legacy SÍ tiene (abiertos y cerrados, sin límite de antigüedad).
// Pasa cuando el sincronizador trajo el envío antes de que LightData lo
// completara: la alta usa la fila tal como está en ese momento y la pasada de
// estados no relee el resto. Las condiciones son las mismas que aplica
// statusSync.fillFromLegacy, así un envío que no tiene nada para completar no
// vuelve a aparecer en cada pasada. Por tandas de `limit`, en orden de id.
const GAP_TEXT = [
  ["nombre_destinatario", "e.nombre_destinatario"],
  ["telefono_destinatario", "e.tel_destinatario"],
  ["direccion", "e.direccion"],
  ["codigo_postal", "e.cp"],
  ["localidad", "e.localidad"],
  ["provincia", "COALESCE(NULLIF(btrim(e.ciudad), ''), e.provincia)"],
];
const { AR_BOUNDS } = require("./rules");
const COORD_RE = "'^-?[0-9]+([.,][0-9]+)?$'";
// CASE y no AND: Postgres no garantiza el orden de un AND, y el cast de una
// coordenada con basura cortaría la consulta entera. Solo dentro de Argentina:
// LightData tiene miles en 0,0 y algunas geocodificadas en otro país.
const validCoord = (col, [min, max]) =>
  `(CASE WHEN btrim(${col}) ~ ${COORD_RE} THEN replace(btrim(${col}), ',', '.')::numeric BETWEEN ${min} AND ${max} ELSE false END)`;

async function importedWithGaps(db, { afterId = 0, limit = 500 } = {}) {
  const gaps = GAP_TEXT.map(([d, e]) => `(NULLIF(btrim(d.${d}), '') IS NULL AND NULLIF(btrim(${e}), '') IS NOT NULL)`);
  gaps.push(`(d.delivery_latitude IS NULL AND d.delivery_longitude IS NULL AND ${validCoord("e.latitud", AR_BOUNDS.lat)} AND ${validCoord("e.longitud", AR_BOUNDS.lng)})`);
  const { rows } = await db.query(
    `SELECT d.id::int AS delivery_id, ${ENVIO_COLUMNS.split(",").map((c) => `e.${c.trim()}`).join(", ")}
       FROM public.delivery_external_refs r
       JOIN public.deliveries d ON d.id = r.delivery_id
       JOIN legacy.envios e     ON e.lightdata_id = r.external_id::bigint
      WHERE r.provider = 'lightdata'
        AND d.origen = 'LightData'
        AND d.id > $2
        AND (${gaps.join("\n         OR ")})
      ORDER BY d.id
      LIMIT $1`,
    [Math.min(Number(limit) || 500, 5000), Number(afterId) || 0]
  );
  return rows;
}

// ¿Lo gobierna LightData? (cuenta 'lightdata' y sin cuenta de ML)
async function isLightdataGoverned(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.deliveries d
       JOIN public.account_data a ON a.id = d.account_id
      WHERE d.id = $1 AND a.provider = 'lightdata' AND d.usuario_ml_id IS NULL`,
    [deliveryId]
  );
  return rows.length > 0;
}

async function didOf(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT external_id FROM public.delivery_external_refs WHERE delivery_id = $1 AND provider = 'lightdata' ORDER BY id LIMIT 1`,
    [deliveryId]
  );
  return rows[0]?.external_id ?? null;
}

/* ---------- sincronizador (etapa 2) ---------- */

// Envíos de LightData que Lynx vio por PRIMERA VEZ desde `since` (primera
// fila de legacy.envios_estado_historial: el trigger la escribe al
// insertarse el envío en legacy.envios) y que este modo todavía no decidió
// de forma final. Primero los que nunca se miraron, después los pendientes
// que hace más que no se reintentan: un cliente sin mapear no tapa al resto.
// Lo nuevo se busca en el historial solo dentro de `lookbackDays` (o desde
// `since`, si es más reciente). Lo que ya se miró y no se resolvió se sigue
// reintentando aunque haya salido de esa ventana: todo envío que entra a
// Legacy tiene que terminar en Current (Nico, 20-oct). Un ERROR que ya
// falló 5 veces descansa una hora entre intentos: si es un dato que la base
// rechaza, reintentarlo cada 5 minutos solo llena el log.
const SYNC_LOOKBACK_DAYS = 3;

async function syncCandidates(db, { since, mode, finals, limit = 300, lookbackDays = SYNC_LOOKBACK_DAYS, now = new Date() }) {
  const floor = new Date(now.getTime() - lookbackDays * 24 * 60 * 60 * 1000);
  const windowStart = new Date(Math.max(new Date(since).getTime(), floor.getTime()));
  const { rows } = await db.query(
    `WITH recientes AS (
       SELECT h.lightdata_id, min(h.observed_at) AS first_seen_at
         FROM legacy.envios_estado_historial h
        WHERE h.observed_at >= $1
        GROUP BY h.lightdata_id
     ),
     pendientes AS (
       SELECT p.lightdata_id,
              COALESCE(p.first_seen_at, (SELECT min(h1.observed_at) FROM legacy.envios_estado_historial h1
                                          WHERE h1.lightdata_id = p.lightdata_id)) AS first_seen_at
         FROM public.lightdata_current_sync p
        WHERE p.mode = $2 AND NOT (p.decision = ANY($3::text[]))
     ),
     candidatos AS (
       SELECT lightdata_id, min(first_seen_at) AS first_seen_at
         FROM (SELECT * FROM recientes UNION ALL SELECT * FROM pendientes) u
        GROUP BY lightdata_id
     )
     SELECT ${ENVIO_COLUMNS.split(",").map((c) => `e.${c.trim()}`).join(", ")}, r.first_seen_at
       FROM candidatos r
       JOIN legacy.envios e ON e.lightdata_id = r.lightdata_id
       LEFT JOIN public.lightdata_current_sync s ON s.lightdata_id = r.lightdata_id AND s.mode = $2
      WHERE NOT EXISTS (SELECT 1 FROM legacy.envios_estado_historial h0
                         WHERE h0.lightdata_id = r.lightdata_id AND h0.observed_at < $5)
        AND (s.decision IS NULL OR NOT (s.decision = ANY($3::text[])))
        AND NOT (s.decision IS NOT DISTINCT FROM 'ERROR' AND s.attempts >= 5
                 AND s.decided_at > $6::timestamptz - interval '1 hour')
      ORDER BY s.decided_at NULLS FIRST, r.first_seen_at
      LIMIT $4`,
    [windowStart, mode, finals, Math.min(Number(limit) || 300, 2000), since, now]
  );
  return rows;
}

// Colectas registradas SIN fecha (fila de LightData sin fecha_colecta o
// ilegible: quedó la excepción COLLECTION_DATE_UNREADABLE abierta) cuya fila
// de Legacy ahora trae un valor distinto del que no se pudo leer. Solo esas:
// no es un barrido del histórico (la excepción la abre únicamente el registro
// de colecta). Ordenadas por la última vez que se miraron: una que sigue
// ilegible se vuelve a anotar y pasa al final de la cola.
async function collectionsMissingDate(db, { limit = 200 } = {}) {
  const { rows } = await db.query(
    `SELECT x.external_id AS lightdata_id, r.delivery_id::int AS delivery_id, e.fecha_colecta
       FROM public.integration_exceptions x
       JOIN public.delivery_external_refs r ON r.provider = 'lightdata' AND r.external_id = x.external_id
       JOIN public.delivery_status ds       ON ds.delivery_id = r.delivery_id
       JOIN legacy.envios e                 ON e.lightdata_id = CASE WHEN x.external_id ~ '^[0-9]{1,18}$' THEN x.external_id::bigint END
      WHERE x.provider = 'lightdata' AND x.reason = 'COLLECTION_DATE_UNREADABLE' AND x.status = 'OPEN'
        AND ds.collected_at IS NULL
        AND NULLIF(btrim(e.fecha_colecta), '') IS NOT NULL
        AND left(btrim(e.fecha_colecta), 80) IS DISTINCT FROM COALESCE(x.detail->>'valor', '')
      ORDER BY x.last_seen_at, x.id
      LIMIT $1`,
    [Math.min(Number(limit) || 200, 2000)]
  );
  return rows;
}

// ¿La tienda tiene una cuenta de Mercado Libre con ingreso automático y token?
async function storeHasMlOAuth(db, storeId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.store_has_accounts sha
       JOIN public.account_data a ON a.id = sha.account_id AND a.auto_entry = TRUE AND a.active = TRUE
       JOIN public.mercado_token mt ON mt.account_id = a.id
      WHERE sha.store_id = $1 LIMIT 1`,
    [storeId]
  );
  return rows.length > 0;
}

// Delivery que ya existe para esta fila: por referencia (did o número de ML)
// o por el tracking que puso OAuth en deliveries.tracking.
async function existingDeliveryFor(db, row, ml) {
  const params = [String(row.lightdata_id)];
  let sql = `SELECT delivery_id::int AS id FROM public.delivery_external_refs WHERE provider = 'lightdata' AND external_id = $1`;
  if (ml) {
    params.push(ml);
    sql += ` UNION ALL SELECT delivery_id::int FROM public.delivery_external_refs WHERE provider = 'mercadolibre' AND external_id = $2
             UNION ALL SELECT id::int FROM public.deliveries WHERE tracking = $2::bigint`;
  }
  const { rows } = await db.query(`${sql} LIMIT 1`, params);
  return rows[0]?.id ?? null;
}

// Devuelve el número de intento que quedó registrado.
async function recordSyncDecision(db, { lightdataId, mode, decision, deliveryId = null, firstSeenAt = null, error = null }) {
  const res = await db.query(
    `INSERT INTO public.lightdata_current_sync (lightdata_id, mode, decision, delivery_id, first_seen_at, last_error)
     VALUES ($1::bigint, $2, $3, $4, $5, $6)
     ON CONFLICT (lightdata_id) DO UPDATE
        SET attempts = CASE WHEN public.lightdata_current_sync.mode = EXCLUDED.mode
                            THEN public.lightdata_current_sync.attempts + 1 ELSE 1 END,
            mode = EXCLUDED.mode, decision = EXCLUDED.decision, delivery_id = EXCLUDED.delivery_id,
            first_seen_at = COALESCE(EXCLUDED.first_seen_at, public.lightdata_current_sync.first_seen_at),
            last_error = EXCLUDED.last_error, decided_at = NOW()
     RETURNING attempts`,
    [String(lightdataId), mode, decision, deliveryId, firstSeenAt, error]
  );
  return res?.rows?.[0]?.attempts ?? null;
}

// Estado del sincronizador. Si el modo cambió (o no había fila), `since`
// vuelve a NOW(): al pasar de shadow a on no se trae lo que llegó durante la
// prueba (eso lo cubre el alta al escanear).
async function syncState(db, name, mode) {
  const { rows } = await db.query(
    `INSERT INTO public.integration_sync_state (name, mode, since) VALUES ($1, $2, NOW())
     ON CONFLICT (name) DO UPDATE
        SET since = CASE WHEN public.integration_sync_state.mode = EXCLUDED.mode
                         THEN public.integration_sync_state.since ELSE NOW() END,
            mode = EXCLUDED.mode
     RETURNING name, mode, since, last_run_at, last_result`,
    [name, mode]
  );
  return rows[0];
}

async function saveSyncResult(db, name, result) {
  await db.query(
    `UPDATE public.integration_sync_state SET last_run_at = NOW(), last_result = $2 WHERE name = $1`,
    [name, JSON.stringify(result)]
  );
}

// Monitoreo. Todo cuenta SOLO la activación actual (envíos vistos por
// primera vez desde `since`, que es lo único que el sincronizador mira): un
// on -> off -> on o un shadow -> on empieza de cero, como el propio job.
//   totals            decisiones de esta activación.
//   oldest_pending_at el pendiente más viejo que el job TODAVÍA reintenta
//                     (decidido dentro de la ventana): mide el desfase.
//   stale_pending     pendientes decididos por última vez antes de la
//                     ventana. Como lo no resuelto ahora se reintenta en cada
//                     pasada (y eso renueva decided_at), con el sincronizador
//                     andando queda en 0: si no, la pasada está trabada.
//   recent_errors     errores de las últimas 24 h.
async function syncReport(db, name, { finals, lookbackDays = SYNC_LOOKBACK_DAYS } = {}) {
  const st = (await db.query(
    `SELECT name, mode, since, last_run_at, last_result FROM public.integration_sync_state WHERE name = $1`, [name])).rows[0] ?? null;
  if (!st) return { state: null, totals: {}, oldest_pending_at: null, stale_pending: 0, recent_errors: 0 };
  const mode = st.mode === "off" ? "on" : st.mode;
  const totals = await db.query(
    `SELECT decision, count(*)::int AS n FROM public.lightdata_current_sync
      WHERE mode = $1 AND first_seen_at >= $2
      GROUP BY decision ORDER BY decision`,
    [mode, st.since]
  );
  const pend = await db.query(
    `SELECT min(first_seen_at) FILTER (WHERE decided_at >= NOW() - ($4::int * INTERVAL '1 day')) AS oldest,
            count(*) FILTER (WHERE decided_at < NOW() - ($4::int * INTERVAL '1 day'))::int AS stale,
            count(*) FILTER (WHERE decision = 'ERROR' AND decided_at >= NOW() - INTERVAL '24 hours')::int AS errors
       FROM public.lightdata_current_sync
      WHERE mode = $1 AND first_seen_at >= $2 AND NOT (decision = ANY($3::text[]))`,
    [mode, st.since, finals, lookbackDays]
  );
  return {
    state: st,
    totals: Object.fromEntries(totals.rows.map((r) => [r.decision, r.n])),
    oldest_pending_at: pend.rows[0]?.oldest ?? null,
    stale_pending: pend.rows[0]?.stale ?? 0,
    recent_errors: pend.rows[0]?.errors ?? 0,
  };
}

// «Cliente sin tienda» agrupado por cliente, con el mapeo VIGENTE (no el
// del momento de la excepción): si ya se asoció, la pantalla lo dice en vez
// de ofrecer asociar de nuevo. Cuenta todas, sin tope.
async function unmappedClients(db) {
  const { rows } = await db.query(
    `WITH g AS (
       SELECT btrim(COALESCE(detail->>'cliente', '')) AS cliente, count(*)::int AS n,
              min(first_seen_at) AS first_seen_at, max(last_seen_at) AS last_seen_at
         FROM public.integration_exceptions
        WHERE status = 'OPEN' AND reason = 'STORE_UNMAPPED' AND provider = 'lightdata'
        GROUP BY 1
     )
     SELECT g.cliente, g.n, g.first_seen_at, g.last_seen_at,
            COALESCE((SELECT array_agg(DISTINCT m.store_id::int) FROM public.legacy_store_map m
                       WHERE g.cliente <> '' AND btrim(m.legacy_nombre_fantasia) = g.cliente), '{}') AS mapped_store_ids
       FROM g
      ORDER BY g.n DESC, g.cliente`
  );
  return rows;
}

// Cierra (RESOLVED o IGNORED) todas las «cliente sin tienda» abiertas de un
// cliente. Devuelve cuántas cerró.
async function closeUnmappedClient(db, { cliente, status, by }) {
  const { rowCount } = await db.query(
    `UPDATE public.integration_exceptions
        SET status = $2, resolved_at = NOW(), resolved_by = $3
      WHERE status = 'OPEN' AND reason = 'STORE_UNMAPPED' AND provider = 'lightdata'
        AND btrim(COALESCE(detail->>'cliente', '')) = $1`,
    [String(cliente ?? "").trim(), status, by]
  );
  return rowCount;
}

// Cierra las excepciones que dejaron de ser ciertas sin que nadie las toque:
//   OAUTH_PENDING    el envío terminó entrando (por Mercado Libre u otro).
//   LEGACY_NOT_FOUND el envío ya está en Current (se volvió a escanear, o
//                    lo trajo el sincronizador).
// La conversión a bigint va dentro de un CASE: Postgres no garantiza el orden
// de evaluación de un AND, y un texto no numérico rompería toda la consulta.
async function resolveSettled(db, by = "lightdata-status") {
  const { rowCount } = await db.query(
    `UPDATE public.integration_exceptions x
        SET status = 'RESOLVED', resolved_at = NOW(), resolved_by = $1
      WHERE x.status = 'OPEN' AND x.provider IN ('lightdata', 'mercadolibre') AND (
            (x.reason = 'OAUTH_PENDING' AND EXISTS (
               SELECT 1 FROM public.deliveries d
                WHERE d.tracking = CASE WHEN x.detail->>'tracking' ~ '^[0-9]{1,18}$'
                                        THEN (x.detail->>'tracking')::bigint END))
         OR (x.reason = 'LEGACY_NOT_FOUND' AND EXISTS (
               SELECT 1 FROM public.delivery_external_refs r
                WHERE r.provider = x.provider AND r.external_id = x.external_id))
         OR (x.reason = 'LEGACY_NOT_FOUND' AND x.provider = 'mercadolibre' AND EXISTS (
               SELECT 1 FROM public.deliveries d
                WHERE d.tracking = CASE WHEN x.external_id ~ '^[0-9]{1,18}$' THEN x.external_id::bigint END)))`,
    [by]
  );
  return rowCount;
}

module.exports = {
  findEnvioByDid, findEnvioByMlTracking, storeForLegacyName, lightdataAccountFor, hasMlToken, mlUserIdsForStore,
  openImportedWithLegacy, importedWithGaps, isLightdataGoverned, didOf,
  syncCandidates, collectionsMissingDate, storeHasMlOAuth, existingDeliveryFor, recordSyncDecision, syncState, saveSyncResult, syncReport,
  unmappedClients, closeUnmappedClient, resolveSettled, SYNC_LOOKBACK_DAYS,
};
