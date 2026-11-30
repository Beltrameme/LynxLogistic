// Acceso a datos de Settlement Adjustments (ver informe "LYNX — Ajustes
// manuales sobre semanas cerradas"). Genérico (entity_type DRIVER/STORE),
// sin reglas de negocio acá — eso vive en settlementAdjustments.service.js.
// Append-only: nunca UPDATE ni DELETE, ver comentario de la tabla en
// server/sql.
const { pool } = require("../../config/database");

const FIELDS = `id, entity_type, entity_id, period_key, field, scope_date, previous_value, new_value, reason,
                created_by, created_at`;

// Historial completo, más reciente primero — Caso 3 del informe (usuario,
// fecha, campo, valor anterior, valor nuevo, motivo).
async function fetchAdjustmentHistory(entityType, entityId, periodKey) {
  const { rows } = await pool.query(
    `SELECT a.*, u.username AS created_by_username, u.first_name AS created_by_first_name, u.last_name AS created_by_last_name
       FROM public.settlement_adjustments a
       LEFT JOIN public.users u ON u.id = a.created_by
      WHERE a.entity_type = $1 AND a.entity_id = $2 AND a.period_key = $3
      ORDER BY a.created_at DESC`,
    [entityType, entityId, periodKey]
  );
  return rows;
}

// TODOS los ajustes VIGENTES (fila más reciente por entity_id/field/scope_date)
// de un período de una sola pasada — evita N+1 cuando se arma el Dashboard o
// el ZIP masivo con muchos Drivers a la vez. DISTINCT ON trata scope_date
// NULL como un valor más (agrupa NULL con NULL), así que el ajuste de
// VEHICULO (scope_date NULL, alcance semana completa) nunca se confunde con
// un ELITE_OVERRIDE de un día puntual.
async function fetchActiveAdjustmentsForPeriod(entityType, periodKey) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (entity_id, field, scope_date) ${FIELDS}
       FROM public.settlement_adjustments
      WHERE entity_type = $1 AND period_key = $2
      ORDER BY entity_id, field, scope_date, created_at DESC`,
    [entityType, periodKey]
  );
  return rows;
}

// Mismo criterio "vigente" que fetchActiveAdjustmentsForPeriod, acotado a
// UNA entidad — usado al validar/calcular previousValue en setDriverAdjustment.
async function fetchActiveAdjustments(entityType, entityId, periodKey) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (field, scope_date) ${FIELDS}
       FROM public.settlement_adjustments
      WHERE entity_type = $1 AND entity_id = $2 AND period_key = $3
      ORDER BY field, scope_date, created_at DESC`,
    [entityType, entityId, periodKey]
  );
  return rows;
}

// INSERT puro — nunca UPDATE ni DELETE (ver comentario de la tabla).
async function insertAdjustment({ entityType, entityId, periodKey, field, scopeDate, previousValue, newValue, reason, actorId }) {
  const { rows } = await pool.query(
    `INSERT INTO public.settlement_adjustments
       (entity_type, entity_id, period_key, field, scope_date, previous_value, new_value, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${FIELDS}`,
    [entityType, entityId, periodKey, field, scopeDate ?? null, previousValue ?? null, newValue, reason, actorId]
  );
  return rows[0];
}

module.exports = {
  fetchAdjustmentHistory,
  fetchActiveAdjustmentsForPeriod,
  fetchActiveAdjustments,
  insertAdjustment,
};
