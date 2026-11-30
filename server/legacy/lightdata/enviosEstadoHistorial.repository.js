// Capa de acceso a datos del Historial Operativo (legacy.envios_estado_historial)
// — ver operationalCloseResolver.js para la lógica de dominio. Solo SQL
// acá, sin lógica HTTP ni de negocio.
const { pool } = require("../../config/database");

// SIEMPRE filtra source='poller' en el WHERE — nunca devuelve filas
// 'historical_reconciliation' (ver "LYNX — Historial Operativo", punto
// 2.2: la separación debe ser explícita en esta capa, no depender
// solamente de que el Snapshot ya exista para ese día). Agrupa por
// lightdata_id — devuelve un Map<string, Array<fila>>, listo para que el
// caller le pase cada grupo a resolveOperationalClose.
async function fetchPollerHistoryByLightdataIds(lightdataIds) {
  const byId = new Map();
  if (!lightdataIds || lightdataIds.length === 0) return byId;

  const ids = [...new Set(lightdataIds.map((id) => Number(id)).filter((id) => Number.isFinite(id)))];
  if (ids.length === 0) return byId;

  const { rows } = await pool.query(
    `SELECT lightdata_id, estado, estado_ml, origen, fecha_estado, observed_at
       FROM legacy.envios_estado_historial
      WHERE lightdata_id = ANY($1::bigint[]) AND source = 'poller'
      ORDER BY lightdata_id, observed_at ASC`,
    [ids]
  );

  for (const row of rows) {
    const key = String(row.lightdata_id);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(row);
  }
  return byId;
}

// A diferencia de fetchPollerHistoryByLightdataIds, esta NO filtra por
// source — es para la UI de Historial (ver "LYNX — FASE 2: Delivery
// Detail + History"), que debe mostrar TODAS las fuentes reales
// existentes (poller + historical_reconciliation + cualquier otra que
// exista a futuro), nunca solo la vista autoritativa que usa el resolver
// de Elite. Un solo lightdata_id — no hace falta el Map por lote que usa
// la otra función (esa se llama con cientos de IDs del Snapshot a la vez).
async function fetchFullHistoryByLightdataId(lightdataId) {
  const id = Number(lightdataId);
  if (!Number.isFinite(id) || !Number.isInteger(id) || id <= 0) return [];

  const { rows } = await pool.query(
    `SELECT estado, estado_ml, fecha_estado, observed_at, source
       FROM legacy.envios_estado_historial
      WHERE lightdata_id = $1
      ORDER BY observed_at ASC`,
    [id]
  );
  return rows;
}

module.exports = { fetchPollerHistoryByLightdataIds, fetchFullHistoryByLightdataId };
