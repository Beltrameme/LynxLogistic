// Listado paginado/filtrable de legacy.envios para la pantalla "Envíos >
// Lista legacy" — lectura simple, sin agregaciones (eso ya lo hace
// performance.repository.js). Sin lógica HTTP acá, solo SQL.
const { pool } = require("../config/database");
const { parseFechaEstado, isValidDateKey } = require("./performance/performance.periods");
const { STATUS_KEYS } = require("./performance/performance.statusBreakdown");
const QRCode = require("qrcode-svg");

// Mismo timezone operativo que usa toda la app (ver
// performance.periods.js) — nunca un offset fijo en el host. legacy.envios
// guarda fecha_colecta como TEXT pero siempre en formato ISO con "Z"
// (confirmado: 0 filas no-ISO en la tabla, mismo chequeo que ya se hizo
// para fecha_estado), así que el cast a timestamptz es seguro acá.
const OPERATIONAL_TZ = "America/Argentina/Buenos_Aires";

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

// Columnas por las que se puede ordenar, mapeadas a la expresión SQL real.
// "zona_entrega" es la misma prioridad que ya usa Performance para "Zona"
// (zonas, el campo que llenaba el sync viejo; si no hay, zona, el campo de
// carga manual histórica) — el poller actual todavía no llena ninguna de
// las dos, ver lightdataPollerMapper.js, así que hoy sale vacío para los
// envíos más nuevos.
const SORTABLE_COLUMNS = {
  numero_tracking: "numero_tracking",
  nombre_fantasia: "nombre_fantasia",
  id_venta_ml: "id_venta_ml",
  origen: "origen",
  fecha_venta: "fecha_venta",
  fecha_estado: "fecha_estado",
  nombre_destinatario: "nombre_destinatario",
  cp: "cp",
  zona_entrega: "COALESCE(NULLIF(zonas, ''), NULLIF(zona, ''))",
  zonas_costos: "zonas_costos",
  cadete: "cadete",
  estado: "estado",
};
const DEFAULT_SORT_COLUMN = "last_synced_at";
const DEFAULT_SORT_DIR = "desc";

// Replica EXACTA en SQL de classifyOperationalStatus (ver
// performance.statusBreakdown.js) — mismo orden (primer match gana) y
// mismo guard de negación "no entreg" que evita que "No entregado" caiga
// en DELIVERED (ese era el bug real: el viejo filtro `estado ILIKE
// '%entregado%'` matcheaba también "No entregado"). Nunca se diverge a
// mano de la función JS: ver server/test/enviosListEstadoAndOrder.test.js,
// que cruza esta expresión SQL contra classifyOperationalStatus() para
// cada estado real conocido de legacy.envios. Si algún día
// classifyOperationalStatus cambia, esta expresión se tiene que actualizar
// a mano junto con ella (no hay forma de generarla automáticamente desde
// JS sin un transpilador, y no vale la complejidad para 8 reglas).
const OPERATIONAL_STATUS_COMBINED_SQL = `(COALESCE(estado, '') || ' ' || COALESCE(estado_ml, ''))`;
const OPERATIONAL_STATUS_CASE_SQL = `
  CASE
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%no entreg%' THEN 'UNKNOWN'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%entreg%' THEN 'DELIVERED'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%nadie%' THEN 'ABSENT'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%reprogramado%' THEN 'RESCHEDULED'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%demorado%' THEN 'DELAYED'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%cancelado%' OR ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%anulado%' THEN 'CANCELLED'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%rechazado%' THEN 'REJECTED'
    WHEN ${OPERATIONAL_STATUS_COMBINED_SQL} ILIKE '%en camino%' THEN 'IN_PROGRESS'
    ELSE 'UNKNOWN'
  END
`;

// Acepta un string único (CSV) o un array de categorías (ver
// enviosList.routes.js, que ya valida contra STATUS_KEYS antes de llegar
// acá) y devuelve solo las categorías válidas, sin duplicados, en
// mayúsculas. Defensivo: este repository no confía ciegamente en que el
// controller validó (mismo criterio que ya aplica acá para from/to).
function normalizeEstadoCategories(estado) {
  if (estado === undefined || estado === null) return [];
  const raw = Array.isArray(estado) ? estado : String(estado).split(",");
  const seen = new Set();
  for (const item of raw) {
    const key = String(item).trim().toUpperCase();
    if (key && STATUS_KEYS.includes(key)) seen.add(key);
  }
  return [...seen];
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// "DD/MM/YYYY HH:MM" en hora Argentina, a partir del mismo parser tolerante
// que ya usa Performance — nunca se reimplementa la lógica de timezone acá.
function formatFechaEstadoAr(raw) {
  const parsed = parseFechaEstado(raw);
  if (!parsed) return null;
  const [y, m, d] = parsed.dateKey.split("-");
  if (parsed.hour === null) return `${d}/${m}/${y}`;
  return `${d}/${m}/${y} ${pad2(parsed.hour)}:${pad2(parsed.minute)}`;
}

// QR chico que codifica el número de tracking — mismo paquete y patrón que
// ya usa el depósito para las etiquetas de estantería (shelfService.js
// labelSvg). No es un dato nuevo: es una representación visual de
// numero_tracking, que ya existe. ecl bajo + tamaño chico porque acá es
// solo para identificar de un vistazo en una lista compacta, no para
// imprimir una etiqueta.
function trackingQrSvg(numeroTracking) {
  if (!numeroTracking) return null;
  return new QRCode({ content: String(numeroTracking), padding: 0, width: 56, height: 56, ecl: "L", join: true, container: "none" }).svg();
}

async function listEnvios({
  page = 1,
  pageSize = DEFAULT_PAGE_SIZE,
  search,
  estado,
  cliente,
  chofer,
  origen,
  from,
  to,
  sortBy,
  sortDir,
} = {}) {
  const safePage = Math.max(1, Math.trunc(Number(page)) || 1);
  const safePageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(pageSize)) || DEFAULT_PAGE_SIZE));
  const offset = (safePage - 1) * safePageSize;

  const sortColumn = SORTABLE_COLUMNS[sortBy] || DEFAULT_SORT_COLUMN;
  const sortDirection = String(sortDir).toLowerCase() === "asc" ? "ASC" : "DESC";

  const conditions = [];
  const params = [];

  if (search && String(search).trim()) {
    params.push(`%${String(search).trim()}%`);
    const p = `$${params.length}`;
    conditions.push(
      `(numero_tracking ILIKE ${p} OR nombre_fantasia ILIKE ${p} OR nombre_destinatario ILIKE ${p} OR cadete ILIKE ${p})`
    );
  }
  // Multiselect por categoría operacional canónica (ítem 8b), nunca un
  // ILIKE de texto crudo: la vieja implementación (`estado ILIKE
  // '%entregado%'`) tenía un bug real confirmado — matcheaba también "No
  // entregado" por ser substring, exactamente el caso que
  // classifyOperationalStatus() ya resuelve bien con su guard de negación.
  // Se filtra con la MISMA expresión (OPERATIONAL_STATUS_CASE_SQL) que
  // replica esa función, así que backend nunca puede divergir de la
  // clasificación canónica que ya usa el resto de la app (Performance,
  // Elite, etc.).
  const estadoCategories = normalizeEstadoCategories(estado);
  if (estadoCategories.length) {
    params.push(estadoCategories);
    conditions.push(`(${OPERATIONAL_STATUS_CASE_SQL}) = ANY($${params.length}::text[])`);
  }
  if (cliente && String(cliente).trim()) {
    params.push(`%${String(cliente).trim()}%`);
    conditions.push(`nombre_fantasia ILIKE $${params.length}`);
  }
  if (chofer && String(chofer).trim()) {
    params.push(`%${String(chofer).trim()}%`);
    conditions.push(`cadete ILIKE $${params.length}`);
  }
  if (origen && String(origen).trim()) {
    params.push(`%${String(origen).trim()}%`);
    conditions.push(`origen ILIKE $${params.length}`);
  }

  // Rango de fechas inclusivo sobre fecha_colecta (ver auditoría "LYNX —
  // LightData vs Lista Legacy, 05/10"): Desde/Hasta/Hoy/Ayer/Esta semana/
  // Semana anterior deben representar el MISMO universo que LightData
  // devuelve al consultar por "Fecha Colecta" para ese mismo rango — el
  // endpoint que consumimos (GET /externa/envios-colectados) ya filtra
  // por fecha de colecta, nunca por fecha_estado.
  //
  // ANTES filtraba por fecha_estado — confirmado como la causa raíz real
  // de la discrepancia encontrada: fecha_estado es cuándo cambió el ÚLTIMO
  // estado del envío (dato que recibimos DE Lightdata, no el criterio con
  // el que LO CONSULTAMOS), así que un envío Directo/TN colectado días
  // antes y resuelto hoy aparecía en "Hoy" de Lista Legacy sin que
  // LightData lo cuente bajo Fecha Colecta de hoy (confirmado con muestras
  // reales de producción — 100% de esos casos eran origen Directo/TN,
  // nunca MercadoLibre). legacy.envios sigue actualizándose con total
  // normalidad — este cambio es puramente de qué fecha se usa para el
  // FILTRO, nunca de qué se persiste.
  //
  // fecha_colecta, igual que fecha_estado, ya timezone-aware vía
  // parseFechaEstado/toOperationalParts en el resto de la app. Silenciosamente
  // ignorado si no es un dateKey válido (el controller ya valida antes de
  // llamar, pero el repository no confía ciegamente).
  if (from && isValidDateKey(String(from))) {
    params.push(String(from));
    conditions.push(`(fecha_colecta::timestamptz AT TIME ZONE '${OPERATIONAL_TZ}')::date >= $${params.length}::date`);
  }
  if (to && isValidDateKey(String(to))) {
    params.push(String(to));
    conditions.push(`(fecha_colecta::timestamptz AT TIME ZONE '${OPERATIONAL_TZ}')::date <= $${params.length}::date`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const countResult = await pool.query(`SELECT COUNT(*)::int AS total FROM legacy.envios ${whereClause}`, params);
  const total = countResult.rows[0]?.total ?? 0;

  const dataParams = [...params, safePageSize, offset];
  const { rows } = await pool.query(
    `SELECT lightdata_id, numero_tracking, nombre_fantasia, id_venta_ml, origen,
            fecha_venta, fecha_estado, nombre_destinatario, cp,
            COALESCE(NULLIF(zonas, ''), NULLIF(zona, '')) AS zona_entrega,
            zonas_costos, cadete, estado, last_synced_at
       FROM legacy.envios
       ${whereClause}
      ORDER BY ${sortColumn} ${sortDirection} NULLS LAST, numero_tracking
      LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    dataParams
  );

  const items = rows.map((row) => ({
    ...row,
    fecha_estado_ar: formatFechaEstadoAr(row.fecha_estado),
    qr_svg: trackingQrSvg(row.numero_tracking),
  }));

  return {
    items,
    page: safePage,
    pageSize: safePageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / safePageSize)),
  };
}

// Detalle completo de un envío, identificado por lightdata_id. Aparte del
// listado a propósito: el listado no debería cargar teléfono/email/
// dirección/observaciones de cada fila solo para poder abrir el detalle
// (ver auditoría previa a esta implementación). NUNCA infiere
// nombre_destinatario desde nombre_fantasia (Store) — si no hay dato real,
// se devuelve null tal cual está en la columna (LightData no trae ningún
// campo de nombre de destinatario, confirmado contra la respuesta cruda).
async function getEnvioById(lightdataId) {
  const id = Number(lightdataId);
  if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) return null;

  const { rows } = await pool.query(
    `SELECT lightdata_id, numero_tracking, id_venta_ml, origen, metodo_envio, bultos,
            estado, fecha_estado, estado_ml, subestado_ml,
            nombre_fantasia, cadete,
            nombre_destinatario, direccion, cp, localidad, ciudad,
            tel_destinatario, email_destinatario, latitud, longitud,
            fecha_venta, fecha_colecta, fecha_envio, zonas_costos, costo_envio, observaciones,
            last_synced_at
       FROM legacy.envios
      WHERE lightdata_id = $1`,
    [id]
  );
  const row = rows[0];
  if (!row) return null;

  return { ...row, fecha_estado_ar: formatFechaEstadoAr(row.fecha_estado) };
}

module.exports = { listEnvios, getEnvioById, SORTABLE_COLUMNS, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE };
