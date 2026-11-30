// Conciliación Legacy -> Current (solo lectura). TRANSITORIO, como el resto
// de este directorio.
//
// Toma los envíos que ENTRARON a Legacy en el rango (su primera fila en
// legacy.envios_estado_historial, que el trigger escribe al insertarse en
// legacy.envios; no se usa fecha_colecta, que viene en dos formatos) y dice,
// envío por envío, si están en Current y, si no, por qué. Lo pidió Nico
// (18-oct): «identificar los faltantes reales por ID, tienda y origen, sin
// depender únicamente de diferencias entre totales».
//
// Reglas de Nico para leer el resultado:
//   - integridad de la activación en adelante (por defecto el rango arranca
//     en integration_sync_state('lightdata').since);
//   - ninguna tienda ni canal excluido por defecto: solo cuenta como
//     excluido lo que está en reconciliation_exclusions;
//   - los cerrados también se representan en Current: un envío ya entregado
//     o cancelado al verlo es un FALTANTE, no un caso resuelto.
//
// Nico (20-oct): todo envío nuevo de Legacy tiene que existir EXACTAMENTE
// una vez en Current. Por eso también se marca el que está dos veces.
//
// No escribe nada. La corrida diaria la guarda reconciliationJob.js.

const { isFlexDelivery } = require("../../legacy/driverLiquidaciones/driverDailyPerformance.service");

// Categoría -> si es faltante y cómo se cierra. El orden de la lista es el de
// la pantalla y el CSV.
const CATEGORIES = Object.freeze({
  IN_CURRENT:         { missing: false, label: "Está en Current",                         fix: "Nada" },
  DUPLICATED:         { missing: true,  label: "Está dos veces en Current",               fix: "Unificar los dos Delivery (revisión manual)" },
  UNLINKED:           { missing: false, label: "Está en Current sin la referencia de LightData", fix: "Agregar la referencia" },
  EXCLUDED:           { missing: false, label: "Excluido explícitamente",                 fix: "Nada (exclusión vigente)" },
  CLOSED_AT_SIGHT:    { missing: true,  label: "Ya estaba cerrado en LightData al verlo", fix: "Importarlo cerrado" },
  STORE_UNMAPPED:     { missing: true,  label: "Cliente de LightData sin tienda",         fix: "Asociar el cliente y reprocesar" },
  STORE_AMBIGUOUS:    { missing: true,  label: "Cliente asociado a más de una tienda",   fix: "Dejar una sola tienda y reprocesar" },
  OAUTH_PENDING:      { missing: true,  label: "ML de tienda con OAuth que OAuth no trajo", fix: "Lo rescata el sincronizador en la próxima pasada; si sigue, revisar la cuenta de ML" },
  WAITING_OAUTH:      { missing: false, label: "Esperando que entre por OAuth",           fix: "Esperar el plazo" },
  ERROR:              { missing: true,  label: "Error al importar",                       fix: "Revisión manual" },
  STORE_LOADED:       { missing: true,  label: "Posible carga de la tienda en Current (candidato)", fix: "Vincular tras revisar, nunca crear a ciegas" },
  BEFORE_ACTIVATION:  { missing: false, label: "Visto antes de prender el sincronizador", fix: "Nada: fuera del alcance (la integridad se mide desde la activación)" },
  NOT_EVALUATED:      { missing: true,  label: "El sincronizador nunca lo evaluó",        fix: "Revisar que el sincronizador esté corriendo" },
  INCONSISTENT:       { missing: true,  label: "Decidido como importado pero sin Delivery", fix: "Revisión manual" },
});

const text = (v) => (v === undefined || v === null ? "" : String(v).trim());

// Regla pura: la categoría de una fila ya cruzada con Current.
function categorize(r, { since = null } = {}) {
  const otro = (id) => id && Number(id) !== Number(r.ld_delivery_id);
  if (r.ld_delivery_id && (otro(r.mlref_delivery_id) || otro(r.tracking_delivery_id))) return "DUPLICATED";
  if (r.ld_delivery_id) return "IN_CURRENT";
  if (r.ml_delivery_id) return "UNLINKED";
  if (r.excluded) return "EXCLUDED";
  if (r.decision === "SKIPPED_TERMINAL") return "CLOSED_AT_SIGHT";
  const stores = Array.isArray(r.store_ids) ? r.store_ids : [];
  if (stores.length === 0) return "STORE_UNMAPPED";
  if (stores.length > 1) return "STORE_AMBIGUOUS";
  if (r.decision === "OAUTH_PENDING") return "OAUTH_PENDING";
  if (r.decision === "WAITING_OAUTH") return "WAITING_OAUTH";
  if (r.decision === "ERROR" || r.ref_conflict) return "ERROR";
  if (r.candidate_delivery_id && !isFlexDelivery(text(r.origen))) return "STORE_LOADED";
  if (["IMPORTED", "LINKED", "OAUTH_RECOVERED", "OAUTH_FALLBACK"].includes(r.decision)) return "INCONSISTENT";
  if (since && r.first_seen_at && new Date(r.first_seen_at) < new Date(since)) return "BEFORE_ACTIVATION";
  return "NOT_EVALUATED";
}

async function tableExists(db, name) {
  const { rows } = await db.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [name]);
  return rows[0].ok;
}

async function activationSince(db) {
  if (!(await tableExists(db, "public.integration_sync_state"))) return null;
  const { rows } = await db.query(`SELECT since FROM public.integration_sync_state WHERE name = 'lightdata'`);
  return rows[0]?.since ?? null;
}

// Filas del rango, cruzadas con Current. `from`/`to` son instantes (to exclusivo).
async function crossRows(db, { from, to }) {
  const hasExclusions = await tableExists(db, "public.reconciliation_exclusions");
  const exclusion = hasExclusions
    ? `EXISTS (SELECT 1 FROM public.reconciliation_exclusions x
                WHERE x.active AND (x.valid_until IS NULL OR x.valid_until > NOW())
                  AND ((x.scope = 'ENVIO'   AND x.value = b.lightdata_id::text)
                    OR (x.scope = 'CLIENTE' AND x.value = btrim(b.nombre_fantasia))
                    OR (x.scope = 'CANAL'   AND x.value = btrim(b.origen))
                    OR (x.scope = 'TIENDA'  AND x.value::bigint = ANY(st.store_ids))))`
    : "false";
  const { rows } = await db.query(
    `WITH first_seen AS (
       SELECT h.lightdata_id, min(h.observed_at) AS first_seen_at
         FROM legacy.envios_estado_historial h
        WHERE h.observed_at >= $1 AND h.observed_at < $2
        GROUP BY h.lightdata_id
     ), b AS (
       SELECT e.lightdata_id, btrim(e.numero_tracking) AS numero_tracking, e.origen, e.nombre_fantasia, e.estado, e.estado_ml,
              e.nombre_destinatario, e.cp, e.fecha_colecta, f.first_seen_at,
              CASE WHEN btrim(e.numero_tracking) ~ '^[0-9]{8,18}$' THEN btrim(e.numero_tracking)::bigint END AS ml_tracking
         FROM first_seen f
         JOIN legacy.envios e ON e.lightdata_id = f.lightdata_id
        WHERE NOT EXISTS (SELECT 1 FROM legacy.envios_estado_historial h0
                           WHERE h0.lightdata_id = f.lightdata_id AND h0.observed_at < $1)
     )
     SELECT b.lightdata_id::text AS did, b.numero_tracking, b.origen, b.nombre_fantasia AS cliente, b.estado, b.estado_ml,
            b.fecha_colecta, b.first_seen_at,
            rl.delivery_id::int AS ld_delivery_id,
            COALESCE(rm.delivery_id, dt.id)::int AS ml_delivery_id,
            rm.delivery_id::int AS mlref_delivery_id, dt.id::int AS tracking_delivery_id,
            s.decision, s.last_error, s.decided_at, s.mode AS sync_mode,
            st.store_ids, sd.nombre_fantasia AS tienda,
            ${exclusion} AS excluded,
            EXISTS (SELECT 1 FROM public.integration_exceptions x
                     WHERE x.status = 'OPEN' AND x.provider = 'lightdata' AND x.external_id = b.lightdata_id::text
                       AND x.reason = 'REF_CONFLICT') AS ref_conflict,
            cand.id::int AS candidate_delivery_id
       FROM b
       LEFT JOIN public.delivery_external_refs rl ON rl.provider = 'lightdata' AND rl.external_id = b.lightdata_id::text
       LEFT JOIN public.delivery_external_refs rm ON rm.provider = 'mercadolibre' AND rm.external_id = b.numero_tracking
       LEFT JOIN public.deliveries dt ON dt.tracking = b.ml_tracking
       LEFT JOIN public.lightdata_current_sync s ON s.lightdata_id = b.lightdata_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(array_agg(DISTINCT m.store_id::int), '{}') AS store_ids
           FROM public.legacy_store_map m WHERE btrim(m.legacy_nombre_fantasia) = btrim(b.nombre_fantasia)) st ON true
       LEFT JOIN public.store_data sd ON array_length(st.store_ids, 1) = 1 AND sd.id = st.store_ids[1]
       LEFT JOIN LATERAL (
         -- Un no-ML que la tienda cargó en Current por Excel o API: misma
         -- tienda, mismo destinatario y CP, sin referencia de LightData.
         SELECT d.id FROM public.deliveries d
          WHERE rl.delivery_id IS NULL AND dt.id IS NULL AND rm.delivery_id IS NULL
            AND array_length(st.store_ids, 1) = 1 AND d.store_id = st.store_ids[1]
            AND lower(btrim(d.nombre_destinatario)) = lower(btrim(b.nombre_destinatario))
            AND regexp_replace(COALESCE(d.codigo_postal, ''), '[^0-9]', '', 'g') = regexp_replace(COALESCE(b.cp, ''), '[^0-9]', '', 'g')
            AND NOT EXISTS (SELECT 1 FROM public.delivery_external_refs r2 WHERE r2.delivery_id = d.id AND r2.provider = 'lightdata')
          ORDER BY d.id DESC LIMIT 1) cand ON true
      ORDER BY b.first_seen_at, b.lightdata_id`,
    [from, to]
  );
  return rows;
}

// El informe: totales por categoría, faltantes por canal y por tienda, y el
// detalle (por defecto solo los que no están bien; `all` trae todos).
async function reconcile(db, { from = null, to = null, all = false, now = new Date() } = {}) {
  const since = await activationSince(db);
  const fromTs = from ? new Date(from) : since ? new Date(since) : new Date(now.getTime() - 7 * 86400_000);
  const toTs = to ? new Date(to) : now;
  if (Number.isNaN(fromTs.getTime()) || Number.isNaN(toTs.getTime()) || fromTs >= toTs) {
    const err = new Error("Rango inválido: from tiene que ser anterior a to");
    err.statusCode = 400;
    throw err;
  }
  const rows = (await crossRows(db, { from: fromTs, to: toTs })).map((r) => {
    const category = categorize(r, { since });
    return { ...r, category, missing: CATEGORIES[category].missing };
  });

  const byCategory = Object.fromEntries(Object.keys(CATEGORIES).map((k) => [k, 0]));
  const byChannel = {};
  const byStore = {};
  for (const r of rows) {
    byCategory[r.category]++;
    const ch = text(r.origen) || "(sin origen)";
    byChannel[ch] ??= { total: 0, missing: 0 };
    byChannel[ch].total++;
    if (r.missing) {
      byChannel[ch].missing++;
      const st = r.tienda ? `${r.tienda}` : `${text(r.cliente) || "(sin nombre)"} · sin tienda`;
      byStore[st] ??= { missing: 0, channels: {} };
      byStore[st].missing++;
      byStore[st].channels[ch] = (byStore[st].channels[ch] ?? 0) + 1;
    }
  }
  const missing = rows.filter((r) => r.missing).length;
  return {
    range: { from: fromTs, to: toTs, activation_since: since },
    total: rows.length,
    missing,
    categories: Object.entries(CATEGORIES).map(([code, c]) => ({ code, ...c, count: byCategory[code] })),
    by_channel: Object.entries(byChannel).map(([channel, v]) => ({ channel, ...v })).sort((a, b) => b.missing - a.missing || b.total - a.total),
    by_store: Object.entries(byStore).map(([store, v]) => ({ store, ...v })).sort((a, b) => b.missing - a.missing),
    rows: all ? rows : rows.filter((r) => r.category !== "IN_CURRENT"),
  };
}

const CSV_COLUMNS = ["did", "numero_tracking", "origen", "cliente", "tienda", "estado", "first_seen_at", "category", "missing", "decision", "ld_delivery_id", "ml_delivery_id", "candidate_delivery_id", "last_error"];

// Un texto que empieza con = + - @, TAB o CR Excel lo toma como fórmula, y
// cliente, tienda, estado y last_error traen texto de terceros: se le
// antepone un apóstrofo. Los números, booleanos y fechas pasan igual.
function toCsv(rows, columns = CSV_COLUMNS) {
  const cell = (v) => {
    if (v === null || v === undefined) return "";
    let s = v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.join(" ") : String(v);
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.join(",")];
  for (const r of rows) lines.push(columns.map((c) => cell(r[c])).join(","));
  return lines.join("\n") + "\n";
}

module.exports = { CATEGORIES, categorize, crossRows, reconcile, toCsv, CSV_COLUMNS };
