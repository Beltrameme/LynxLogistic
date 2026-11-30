// Acceso a datos de la Corrección Operativa del Delivery (ver informe
// "LYNX — Corrección Operativa del Delivery + Auditoría Premio Elite",
// Parte 1). ÚNICA fuente de verdad de CP/dirección/zona/Turbo/×2 Doble por
// envío — Store y Driver leen exactamente esta misma tabla (ver
// pricing.service.js/mergeOverrideMaps), nunca una copia propia. Sin
// reglas de negocio acá (eso vive en pricing.service.js /
// liquidaciones.service.js / driverLiquidaciones.service.js).
const { pool } = require("../../config/database");

const FIELDS = `lightdata_id, postal_code_override, direccion_override, tier_override, force_turbo, double_price, observation,
                created_by, created_at, updated_by, updated_at`;

// Tabla chica (solo envíos con alguna corrección activa) — se trae
// completa, igual que legacy_delivery_financial_overrides, para que el
// pricing pass no dependa de una query por envío.
async function fetchOperationalCorrections() {
  const { rows } = await pool.query(`SELECT ${FIELDS} FROM public.delivery_operational_correction`);
  return rows;
}

async function fetchOperationalCorrectionByLightdataId(lightdataId) {
  const { rows } = await pool.query(`SELECT ${FIELDS} FROM public.delivery_operational_correction WHERE lightdata_id = $1`, [lightdataId]);
  return rows[0] || null;
}

// Upsert-o-borra en una sola operación: sin CP, sin dirección, sin zona,
// sin Turbo y sin ×2 Doble no tiene sentido que exista la fila — así un
// JOIN/lookup por lightdata_id alcanza para saber "tiene corrección
// operativa" sin mirar los valores. Nunca polimórfica (a diferencia de
// legacy_delivery_financial_overrides): un CP corregido es el mismo CP
// corregido lo pida Clientes o Choferes, así que esta fila es compartida.
async function upsertOperationalCorrection({ lightdataId, postalCodeOverride, direccionOverride, tierOverride, forceTurbo, doublePrice, observation, actorId }) {
  const resolvedPostalCodeOverride = postalCodeOverride ? String(postalCodeOverride).trim() : null;
  const resolvedDireccionOverride = direccionOverride ? String(direccionOverride).trim() : null;
  const resolvedTierOverride = tierOverride ? String(tierOverride).trim() : null;
  const resolvedForceTurbo = forceTurbo === true;
  const resolvedDoublePrice = doublePrice === true;

  if (
    resolvedPostalCodeOverride === null &&
    resolvedDireccionOverride === null &&
    resolvedTierOverride === null &&
    resolvedForceTurbo === false &&
    resolvedDoublePrice === false
  ) {
    await pool.query(`DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1`, [lightdataId]);
    return null;
  }

  const { rows } = await pool.query(
    `INSERT INTO public.delivery_operational_correction
       (lightdata_id, postal_code_override, direccion_override, tier_override, force_turbo, double_price, observation, created_by, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, NOW(), NOW())
     ON CONFLICT (lightdata_id) DO UPDATE SET
       postal_code_override = EXCLUDED.postal_code_override,
       direccion_override = EXCLUDED.direccion_override,
       tier_override = EXCLUDED.tier_override,
       force_turbo = EXCLUDED.force_turbo,
       double_price = EXCLUDED.double_price,
       observation = EXCLUDED.observation,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING ${FIELDS}`,
    [lightdataId, resolvedPostalCodeOverride, resolvedDireccionOverride, resolvedTierOverride, resolvedForceTurbo, resolvedDoublePrice, observation ?? null, actorId ?? null]
  );
  return rows[0];
}

module.exports = {
  fetchOperationalCorrections,
  fetchOperationalCorrectionByLightdataId,
  upsertOperationalCorrection,
};
