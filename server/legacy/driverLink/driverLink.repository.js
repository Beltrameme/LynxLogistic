// Vínculo Driver Lynx <-> LightData: acceso a datos. Recibe un `db` con
// `.query()` (pool o cliente de transacción) para que las pruebas inyecten
// un Postgres falso, mismo patrón que liquidaciones.repository.js y
// locationService.js.
//
// legacy.envios NUNCA se copia ni se migra acá — solo se lee.

const ENVIOS_SELECT_FIELDS = `
  numero_tracking,
  fecha_colecta,
  fecha_estado,
  nombre_fantasia,
  direccion,
  cp,
  localidad,
  provincia,
  estado,
  cadete,
  total,
  zona,
  precio_chofer,
  porcentaje_chofer,
  lightdata_id
`;

async function fetchDriverDataByUserId(db, userId) {
  const { rows } = await db.query(
    `SELECT id, user_id, lightdata_username, vehiculo, tarifa_id, active
       FROM public.driver_data
      WHERE user_id = $1 AND active IS DISTINCT FROM false
      LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

async function fetchDriverDataById(db, driverId) {
  const { rows } = await db.query(
    `SELECT id, user_id, lightdata_username, vehiculo, tarifa_id, active
       FROM public.driver_data
      WHERE id = $1
      LIMIT 1`,
    [driverId]
  );
  return rows[0] || null;
}

// Matching determinístico: TRIM + case-insensitive, nunca fuzzy. La
// normalización vive en la consulta (lower(btrim(...)) en ambos lados) para
// que el índice funcional idx_legacy_envios_cadete_norm la resuelva sin
// full scan.
async function fetchLegacyEnviosByCadete(db, lightdataUsername) {
  const { rows } = await db.query(
    `SELECT ${ENVIOS_SELECT_FIELDS}
       FROM legacy.envios
      WHERE lower(btrim(cadete)) = lower(btrim($1))
      ORDER BY fecha_colecta DESC NULLS LAST`,
    [lightdataUsername]
  );
  return rows;
}

module.exports = {
  fetchDriverDataByUserId,
  fetchDriverDataById,
  fetchLegacyEnviosByCadete,
};
