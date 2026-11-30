// Acceso a datos para Liquidaciones > Choferes. Sin reglas de negocio acá
// (eso vive en pricing.service.js / driverLiquidaciones.service.js).
//
// Reutiliza de liquidaciones.repository.js lo que es genérico (no depende
// de Store): fetchEnviosForWindow (vía enviosWindow.service.js),
// fetchTariffPostalCodes, fetchEnvioById. Acá solo lo que es propio de
// Driver: tarifas type='DRIVER', driver_data+users, y el lado driver_id de
// la tabla de overrides polimórfica.
const { pool } = require("../../config/database");

async function fetchDriverTariffs() {
  const { rows } = await pool.query(
    `SELECT id, name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo, premio_elite
       FROM public.tariffs WHERE type = 'DRIVER'`
  );
  return rows;
}

// active IS DISTINCT FROM false: mismo criterio que resolveDriver() en
// current/driver/locationService.js — un Driver de baja no debería seguir
// apareciendo en el listado de Liquidaciones.
const DRIVER_SELECT_FIELDS = `
  dd.id,
  dd.user_id,
  dd.lightdata_username,
  dd.tarifa_id,
  dd.vehiculo,
  u.first_name,
  u.last_name
`;

async function fetchDrivers() {
  const { rows } = await pool.query(
    `SELECT ${DRIVER_SELECT_FIELDS}
       FROM public.driver_data dd
       JOIN public.users u ON u.id = dd.user_id
      WHERE dd.active IS DISTINCT FROM false`
  );
  return rows;
}

// A diferencia de fetchDrivers() (usado por el listado, que deriva la
// tarifa del pricing pass porque todo driver ahí ya tiene >=1 envío esta
// semana), acá se necesita el nombre de tarifa aunque el Driver no tenga
// NINGÚN envío priceado todavía — por eso el JOIN directo a tariffs.
async function fetchDriverById(driverId) {
  const { rows } = await pool.query(
    `SELECT ${DRIVER_SELECT_FIELDS}, t.id AS tariff_id, t.name AS tariff_name
       FROM public.driver_data dd
       JOIN public.users u ON u.id = dd.user_id
       LEFT JOIN public.tariffs t ON t.id = dd.tarifa_id
      WHERE dd.id = $1`,
    [driverId]
  );
  return rows[0] || null;
}

// Mismo patrón polimórfico que liquidaciones.repository.js (fetchOverrides
// / upsertOverride) pero del lado driver_id — ver server/sql para el CHECK
// (store_id IS NOT NULL) <> (driver_id IS NOT NULL) y los dos índices
// únicos parciales que reemplazan al viejo UNIQUE(lightdata_id).
// Alias Legacy ADICIONALES (ver server/current/driver/drivers.js) — el
// motor de pricing los trata como equivalentes al lightdata_username
// principal de su driver_id. Se traen TODOS de una vez, sin filtrar por
// driver activo/inactivo: un alias de un driver inactivo simplemente no
// va a matchear ningún envío nuevo (el driver ya no factura), pero no hay
// necesidad de una consulta aparte para eso.
async function fetchDriverAliases() {
  const { rows } = await pool.query(
    `SELECT driver_id, lightdata_username FROM public.driver_legacy_alias`
  );
  return rows;
}

// Desde la Corrección Operativa del Delivery (ver informe "LYNX —
// Corrección Operativa del Delivery + Auditoría Premio Elite", Parte 1),
// esto quedó reducido a manual_price — force_turbo/double_price/
// postal_code_override viven en delivery_operational_correction
// (../liquidaciones/deliveryOperationalCorrection.repository.js),
// compartidos con Store. No hay cobranza del lado Driver.
async function fetchDriverOverrides() {
  const { rows } = await pool.query(
    `SELECT lightdata_id, driver_id, manual_price, observation,
            created_by, created_at, updated_by, updated_at
       FROM public.legacy_delivery_financial_overrides
      WHERE driver_id IS NOT NULL`
  );
  return rows;
}

async function fetchDriverOverrideByLightdataId(lightdataId) {
  const { rows } = await pool.query(
    `SELECT lightdata_id, driver_id, manual_price, observation,
            created_by, created_at, updated_by, updated_at
       FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND driver_id IS NOT NULL`,
    [lightdataId]
  );
  return rows[0] || null;
}

async function upsertDriverOverride({ lightdataId, driverId, manualPrice, observation, actorId }) {
  if (manualPrice === null) {
    await pool.query(`DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND driver_id IS NOT NULL`, [lightdataId]);
    return null;
  }
  const { rows } = await pool.query(
    `INSERT INTO public.legacy_delivery_financial_overrides
       (lightdata_id, driver_id, manual_price, observation, created_by, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5, NOW(), NOW())
     ON CONFLICT (lightdata_id) WHERE driver_id IS NOT NULL DO UPDATE SET
       driver_id = EXCLUDED.driver_id,
       manual_price = EXCLUDED.manual_price,
       observation = EXCLUDED.observation,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING lightdata_id, driver_id, manual_price, observation, created_by, created_at, updated_by, updated_at`,
    [lightdataId, driverId, manualPrice, observation ?? null, actorId ?? null]
  );
  return rows[0];
}

module.exports = {
  fetchDriverTariffs,
  fetchDrivers,
  fetchDriverById,
  fetchDriverAliases,
  fetchDriverOverrides,
  fetchDriverOverrideByLightdataId,
  upsertDriverOverride,
};
