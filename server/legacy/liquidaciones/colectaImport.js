// Importa tarifa + descuento comercial desde el Excel de Colecta (fuente:
// columnas Cliente / TARIFA / DESCUENTO — "Envíos semana" y todo lo de
// chofer/colecta/equipo se ignora, no es pricing) hacia los Stores ya
// existentes de Liquidaciones (ver seedPilot.js / scaleStoreMapping.js).
//
// Reglas duras (pedidas explícitamente):
//   - Matching EXACTO en primer lugar (legacy_store_map, después nombre de
//     Store); TRIM+UPPERCASE solo como último recurso, y solo si resuelve a
//     un único Store candidato (si hay más de uno, no se resuelve).
//   - Los únicos valores de TARIFA que se asignan automáticamente son
//     BA/BF/BC/ST exactos (tras trim+upper). Cualquier otro valor (TARIFA
//     CERO, DRESS, TARIFA STANDARD, vacío, numérico como el 0 de
//     PARTICULAR) NUNCA se mapea a una tarifa estándar — queda afuera de
//     "clean" y no se toca.
//   - El descuento solo se aplica si es un NÚMERO. "EN REVISION" y
//     vacío/NULL nunca se interpretan como 0.
//   - Un Store sin match inequívoco no se toca. Nunca se fusionan Stores ni
//     se crean Stores nuevos acá (eso es scaleStoreMapping.js).
//   - Nunca se escribe nada en legacy.envios.
const ExcelJS = require("exceljs");

const STANDARD_TARIFFS = ["BA", "BF", "BC", "ST"];

function normName(s) {
  return String(s || "").trim().toUpperCase();
}

function normalizeTarifa(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { kind: "EMPTY" };
  if (typeof raw === "number") return { kind: "NUMERIC_ZERO_OR_OTHER", value: raw };
  const norm = String(raw).trim().toUpperCase();
  if (STANDARD_TARIFFS.includes(norm)) return { kind: "STANDARD", value: norm };
  if (norm === "TARIFA CERO") return { kind: "TARIFA_CERO" };
  if (norm === "DRESS") return { kind: "DRESS" };
  if (norm === "TARIFA STANDARD") return { kind: "TARIFA_STANDARD" };
  return { kind: "OTHER_UNKNOWN", raw: String(raw).trim() };
}

function normalizeDescuento(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return { kind: "EMPTY" };
  if (typeof raw === "number") return { kind: "NUMERIC", value: raw };
  const norm = String(raw).trim().toUpperCase();
  if (norm === "EN REVISION" || norm === "EN REVISIÓN") return { kind: "EN_REVISION" };
  return { kind: "UNKNOWN", raw: String(raw).trim() };
}

// Columnas fijas del Excel de Colecta: C=Cliente, L=TARIFA, M=DESCUENTO
// (índices 1-based de ExcelJS: 3, 12, 13). Si el layout del archivo cambia,
// esto es lo único que hay que tocar.
async function parseColectaWorkbook(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const sheet = wb.worksheets[0];
  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const v = row.values;
    const cliente = v[3];
    if (cliente === undefined || String(cliente).trim() === "") return;
    rows.push({ excelRow: rowNumber, cliente: String(cliente).trim(), tarifaRaw: v[12], descuentoRaw: v[13] });
  });
  return rows;
}

function buildMatchIndex(legacyMapRows, storeRows) {
  const exactLegacyMap = new Map();
  for (const r of legacyMapRows) exactLegacyMap.set(r.legacy_nombre_fantasia.trim(), String(r.store_id));

  const exactStoreName = new Map();
  for (const s of storeRows) if (s.nombre_fantasia) exactStoreName.set(s.nombre_fantasia.trim(), String(s.id));

  const normalizedIndex = new Map();
  const addNorm = (key, storeId) => {
    const n = normName(key);
    if (!normalizedIndex.has(n)) normalizedIndex.set(n, new Set());
    normalizedIndex.get(n).add(String(storeId));
  };
  for (const [k, storeId] of exactLegacyMap) addNorm(k, storeId);
  for (const [k, storeId] of exactStoreName) addNorm(k, storeId);

  return { exactLegacyMap, exactStoreName, normalizedIndex };
}

function matchClienteToStore(cliente, index) {
  const trimmed = String(cliente || "").trim();
  if (index.exactLegacyMap.has(trimmed)) {
    return { storeId: index.exactLegacyMap.get(trimmed), method: "legacy_store_map_exact" };
  }
  if (index.exactStoreName.has(trimmed)) {
    return { storeId: index.exactStoreName.get(trimmed), method: "store_name_exact" };
  }
  const n = normName(trimmed);
  const candidates = index.normalizedIndex.get(n);
  if (candidates && candidates.size === 1) {
    return { storeId: [...candidates][0], method: "normalized_unambiguous" };
  }
  if (candidates && candidates.size > 1) {
    return { storeId: null, method: "normalized_ambiguous", candidates: [...candidates] };
  }
  return { storeId: null, method: "no_match" };
}

// Clasifica cada fila del Excel contra el estado actual de Stores/tarifas.
// No toca la DB — mismo cálculo que usa tanto el dry-run como el apply, así
// que "lo que se reportó" y "lo que se aplica" nunca pueden divergir.
function classifyRows(colectaRows, { legacyMapRows, storeRows }) {
  const index = buildMatchIndex(legacyMapRows, storeRows);
  return colectaRows.map((row) => {
    const match = matchClienteToStore(row.cliente, index);
    const tarifa = normalizeTarifa(row.tarifaRaw);
    const descuento = normalizeDescuento(row.descuentoRaw);
    const clean = Boolean(match.storeId) && tarifa.kind === "STANDARD" && descuento.kind === "NUMERIC";
    return { ...row, match, tarifa, descuento, clean };
  });
}

// Aplica SOLO las filas "clean" (match inequívoco + tarifa BA/BF/BC/ST +
// descuento numérico). Todo lo demás (excepciones, sin match, grupos
// ambiguos) queda sin tocar. Transaccional; se puede correr de nuevo sin
// duplicar nada (UPDATE + UPSERT, no INSERT ciego).
async function applyCleanConfig(pool, classifiedRows, { tariffIdByName, actor = null } = {}) {
  const client = await pool.connect();
  const applied = [];
  const skipped = [];
  try {
    await client.query("BEGIN");
    for (const row of classifiedRows) {
      if (!row.clean) {
        skipped.push({ cliente: row.cliente, motivo: !row.match.storeId ? "SIN_STORE" : row.tarifa.kind !== "STANDARD" ? "TARIFA_NO_ESTANDAR" : "DESCUENTO_NO_NUMERICO" });
        continue;
      }
      const tariffId = tariffIdByName.get(row.tarifa.value);
      if (!tariffId) {
        skipped.push({ cliente: row.cliente, motivo: `TARIFA_${row.tarifa.value}_NO_EXISTE_EN_DB` });
        continue;
      }

      await client.query(`UPDATE public.store_data SET tarifa_id = $2, updated_at = NOW() WHERE id = $1`, [row.match.storeId, tariffId]);
      await client.query(
        `INSERT INTO public.legacy_store_financial_config (store_id, descuento, updated_by, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (store_id) DO UPDATE SET descuento = EXCLUDED.descuento, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [row.match.storeId, row.descuento.value, actor]
      );

      applied.push({ cliente: row.cliente, storeId: row.match.storeId, tariff: row.tarifa.value, descuento: row.descuento.value });
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
  return { applied, skipped };
}

module.exports = {
  STANDARD_TARIFFS,
  normName,
  normalizeTarifa,
  normalizeDescuento,
  parseColectaWorkbook,
  buildMatchIndex,
  matchClienteToStore,
  classifyRows,
  applyCleanConfig,
};
