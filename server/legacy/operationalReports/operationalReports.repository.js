// Acceso a datos para Reportes Operativos. Sin reglas de negocio acá (eso
// vive en operationalReports.service.js).
const { pool } = require("../../config/database");

const REPORT_FIELDS = `
  id, lightdata_id, store_id, driver_id, manual_price, force_turbo, double_price,
  report_type, observation, status, requested_by, requested_at,
  reviewed_by, reviewed_at, rejection_reason
`;

// Para el lookup por tracking (Coordinador buscando qué envío reportar):
// trae el envío CRUDO tal cual, sin resolver Store/Driver todavía — eso lo
// hace el service reutilizando legacy_store_map / driver_data (mismas
// fuentes que ya usa el pricing, nunca una segunda versión del matching).
async function fetchEnvioByTracking(tracking) {
  const { rows } = await pool.query(
    `SELECT lightdata_id, numero_tracking, nombre_fantasia, cadete, direccion, estado
       FROM legacy.envios WHERE numero_tracking = $1
       ORDER BY lightdata_id DESC LIMIT 1`,
    [tracking]
  );
  return rows[0] || null;
}

// Único PENDIENTE por envío+entidad, garantizado por los índices únicos
// parciales (operational_reports_pending_store_key/_driver_key) — acá
// solo se traduce la violación (23505) a un resultado explícito, nunca un
// 500 genérico.
async function createReport({ lightdataId, storeId, driverId, manualPrice, forceTurbo, doublePrice, reportType, observation, requestedBy }) {
  try {
    const { rows } = await pool.query(
      `INSERT INTO public.operational_reports
         (lightdata_id, store_id, driver_id, manual_price, force_turbo, double_price, report_type, observation, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING ${REPORT_FIELDS}`,
      [lightdataId, storeId ?? null, driverId ?? null, manualPrice ?? null, forceTurbo === true, doublePrice === true, reportType, observation ?? null, requestedBy]
    );
    return { ok: true, report: rows[0] };
  } catch (err) {
    if (err.code === "23505") return { ok: false, error: "ALREADY_PENDING" };
    throw err;
  }
}

async function fetchReportById(id) {
  const { rows } = await pool.query(`SELECT ${REPORT_FIELDS} FROM public.operational_reports WHERE id = $1`, [id]);
  return rows[0] || null;
}

// requestedBy: si viene, acota a "mis reportes" (Coordinador). Sin filtro,
// trae todos (Liquidaciones/Admin Total) — la decisión de CUÁL aplicar es
// del service, acá solo se arma la query.
async function fetchReports({ requestedBy = null, status = null } = {}) {
  const conditions = [];
  const params = [];
  if (requestedBy !== null) {
    params.push(requestedBy);
    conditions.push(`requested_by = $${params.length}`);
  }
  if (status !== null) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT ${REPORT_FIELDS} FROM public.operational_reports ${where} ORDER BY requested_at DESC`,
    params
  );
  return rows;
}

// overrides (opcional): Liquidaciones puede ajustar Turbo/Doble/Manual
// ANTES de aprobar ("Editar" en el detalle del reporte, ver informe) — se
// persisten en la MISMA fila para que el reporte quede como constancia de
// lo que efectivamente se aplicó, no de lo que se pidió originalmente.
async function markApproved({ id, reviewedBy, overrides }) {
  const sets = ["status = 'APROBADO'", "reviewed_by = $2", "reviewed_at = NOW()"];
  const params = [id, reviewedBy];
  if (overrides) {
    if (overrides.manualPrice !== undefined) {
      params.push(overrides.manualPrice);
      sets.push(`manual_price = $${params.length}`);
    }
    if (overrides.forceTurbo !== undefined) {
      params.push(overrides.forceTurbo);
      sets.push(`force_turbo = $${params.length}`);
    }
    if (overrides.doublePrice !== undefined) {
      params.push(overrides.doublePrice);
      sets.push(`double_price = $${params.length}`);
    }
  }
  const { rows } = await pool.query(
    `UPDATE public.operational_reports
        SET ${sets.join(", ")}
      WHERE id = $1 AND status = 'PENDIENTE'
      RETURNING ${REPORT_FIELDS}`,
    params
  );
  return rows[0] || null;
}

async function markRejected({ id, reviewedBy, rejectionReason }) {
  const { rows } = await pool.query(
    `UPDATE public.operational_reports
        SET status = 'RECHAZADO', reviewed_by = $2, reviewed_at = NOW(), rejection_reason = $3
      WHERE id = $1 AND status = 'PENDIENTE'
      RETURNING ${REPORT_FIELDS}`,
    [id, reviewedBy, rejectionReason ?? null]
  );
  return rows[0] || null;
}

// --- Enriquecimiento para la cola (batched, nunca N+1) --------------------
// El listado necesita mostrar Tracking/Store/Chofer/Coordinador con nombre,
// no solo los ids crudos guardados en operational_reports. Se resuelve acá
// con 4 queries batched (ANY($1)) sin importar cuántos reportes haya.

async function fetchEnviosByLightdataIds(ids) {
  if (!ids.length) return [];
  const { rows } = await pool.query(
    `SELECT lightdata_id, numero_tracking, nombre_fantasia FROM legacy.envios WHERE lightdata_id = ANY($1)`,
    [ids]
  );
  return rows;
}

async function fetchStoreNames(ids) {
  if (!ids.length) return [];
  const { rows } = await pool.query(`SELECT id, nombre_fantasia FROM public.store_data WHERE id = ANY($1)`, [ids]);
  return rows;
}

async function fetchDriverNames(ids) {
  if (!ids.length) return [];
  const { rows } = await pool.query(
    `SELECT dd.id, u.first_name, u.last_name FROM public.driver_data dd JOIN public.users u ON u.id = dd.user_id WHERE dd.id = ANY($1)`,
    [ids]
  );
  return rows;
}

async function fetchUserNames(ids) {
  if (!ids.length) return [];
  const { rows } = await pool.query(
    `SELECT id, first_name, last_name, username FROM public.users WHERE id = ANY($1)`,
    [ids]
  );
  return rows;
}

module.exports = {
  createReport,
  fetchReportById,
  fetchReports,
  markApproved,
  markRejected,
  fetchEnviosByLightdataIds,
  fetchStoreNames,
  fetchDriverNames,
  fetchUserNames,
  fetchEnvioByTracking,
};
