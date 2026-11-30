// Acceso a datos para Liquidaciones > Clientes. Sin reglas de negocio acá
// (eso vive en pricing.service.js / liquidaciones.service.js).
const { pool } = require("../../config/database");
const zoneSettings = require("../../current/zones/settingsService");
const tariffPolygons = require("../../current/zones/tariffPolygons");

// Compartido por Liquidaciones -> Clientes y Liquidaciones -> Choferes (ver
// enviosWindow.service.js): cadete se agregó acá para que el módulo Driver
// no necesite una segunda query de ventana — el lado Store simplemente no
// usa ese campo. fecha_estado/estado_ml se agregaron para Driver Daily
// Performance / Premio Elite (ver driverDailyPerformance.service.js) — el
// día/semana de un envío sigue siendo EXCLUSIVAMENTE fecha_colecta (ver
// comentario de abajo), fecha_estado ahí solo se usa para el corte horario
// 21:00/23:00 dentro de ese mismo día, nunca para decidir la ventana.
// localidad/metodo_envio (ver auditoría Fase 1.5 — "Excel de Liquidaciones"):
// agregadas para exportación — localidad es un dato real del poller actual
// (~99% poblado), metodo_envio dejó de estar vacío (~60% poblado hoy, a
// diferencia del Excel histórico de referencia). provincia NO se agrega:
// el poller real nunca la envía (0% poblado, confirmado contra datos).
// latitud/longitud: para liquidar por polígono cuando la configuración de
// zonas lo pide (ver fetchTariffPolygons); si no, nadie las lee.
const ENVIOS_SELECT_FIELDS = `
  lightdata_id,
  numero_tracking,
  nombre_fantasia,
  nombre_destinatario,
  direccion,
  cp,
  latitud,
  longitud,
  localidad,
  metodo_envio,
  fecha_colecta,
  fecha_estado,
  zonas_costos,
  origen,
  estado,
  estado_ml,
  cadete,
  turbo,
  total_cobranza
`;

// Misma técnica de normalización de fecha-como-texto que
// performance.repository.js (ver ese archivo para el detalle completo del
// porqué), pero acá SOLO sobre fecha_colecta — la VENTANA/período de
// Liquidaciones es exclusivamente fecha_colecta, nunca fecha_estado (Premio
// Elite es la única excepción que lee fecha_estado, y solo para el corte
// horario dentro del día que ya definió fecha_colecta).
const DMY_CAPTURE_RE = String.raw`^(\d{1,2})[/-](\d{1,2})[/-](\d{4})`;
const ISO_CAPTURE_RE = String.raw`^(\d{4}-\d{2}-\d{2})`;

async function fetchEnviosForWindow(fromKeyInclusive, toKeyExclusive) {
  const { rows } = await pool.query(
    `WITH raw AS (
       SELECT ${ENVIOS_SELECT_FIELDS},
              substring(fecha_colecta from '${ISO_CAPTURE_RE}') AS iso_colecta,
              regexp_match(fecha_colecta, '${DMY_CAPTURE_RE}') AS dmy_colecta
         FROM legacy.envios
        WHERE fecha_colecta IS NOT NULL
     ),
     normalized AS (
       SELECT ${ENVIOS_SELECT_FIELDS},
              COALESCE(
                iso_colecta,
                dmy_colecta[3] || '-' || lpad(dmy_colecta[2], 2, '0') || '-' || lpad(dmy_colecta[1], 2, '0')
              ) AS fecha_colecta_key
         FROM raw
     )
     SELECT ${ENVIOS_SELECT_FIELDS}
       FROM normalized
      WHERE fecha_colecta_key IS NOT NULL
        AND fecha_colecta_key >= $1 AND fecha_colecta_key < $2
      LIMIT 50000`,
    [fromKeyInclusive, toKeyExclusive]
  );
  return rows;
}

async function fetchStoreMap() {
  const { rows } = await pool.query(
    `SELECT legacy_nombre_fantasia, store_id FROM public.legacy_store_map`
  );
  return rows;
}

async function fetchStores() {
  const { rows } = await pool.query(
    `SELECT id, nombre_fantasia, tarifa_id FROM public.store_data`
  );
  return rows;
}

async function fetchStoreById(storeId) {
  const { rows } = await pool.query(
    `SELECT id, nombre_fantasia, tarifa_id FROM public.store_data WHERE id = $1`,
    [storeId]
  );
  return rows[0] || null;
}

// nombre_fantasia sirve para validar overrides de Store (setDeliveryOverride),
// cadete para validar overrides de Driver (driverLiquidaciones.service.js) —
// mismo envío, se trae una sola vez para ambos casos.
// fecha_colecta: necesaria para el guard de ciclo de vida de la
// liquidación (ver settlementPeriod.service.js/isDateWritable — un envío
// de una semana ya cerrada nunca acepta un override nuevo, ver informe
// "Sprint Final — Cierre semanal", Parte 4).
async function fetchEnvioById(lightdataId) {
  const { rows } = await pool.query(
    `SELECT lightdata_id, nombre_fantasia, cadete, fecha_colecta FROM legacy.envios WHERE lightdata_id = $1`,
    [lightdataId]
  );
  return rows[0] || null;
}

async function fetchStoreTariffs() {
  const { rows } = await pool.query(
    `SELECT id, name, type, price_caba, price_gba1, price_gba2, price_gba3, price_turbo
       FROM public.tariffs WHERE type = 'STORE'`
  );
  return rows;
}

async function fetchTariffPostalCodes() {
  const { rows } = await pool.query(
    `SELECT tariff_id, postal_code, tier FROM public.tariff_postal_codes`
  );
  return rows;
}

// Polígonos de las tarifas del tipo pedido ('STORE' | 'DRIVER'), SOLO si la
// configuración de zonas dice que la liquidación de ese tipo va por polígono
// (Sistema → Zonas → Configuración). Si no, [] y el pricing queda igual que
// siempre (CP -> tier).
async function fetchTariffPolygons(tariffType) {
  const settings = await zoneSettings.getSettings(pool);
  if (!zoneSettings.settlementUsesPolygons(settings, tariffType)) return [];
  return tariffPolygons.loadTariffPolygons(pool, { tariffType });
}

async function fetchFinancialConfig() {
  const { rows } = await pool.query(
    `SELECT store_id, descuento FROM public.legacy_store_financial_config`
  );
  return rows;
}

// Tabla chica (solo envíos con override activo) — se trae completa, igual
// que store_map/tariffs/postal_codes, para que el pricing pass no dependa
// de una query por envío.
//
// legacy_delivery_financial_overrides es polimórfica Store/Driver (ver
// server/sql): un mismo envío puede tener, a la vez, un override de Store
// y uno de Driver, cada uno independiente. Acá SIEMPRE se filtra
// store_id IS NOT NULL — nunca se trae ni se toca una fila de Driver desde
// el lado Store (y viceversa, ver driverLiquidaciones.repository.js). Desde
// la Corrección Operativa del Delivery (ver informe "LYNX — Corrección
// Operativa del Delivery + Auditoría Premio Elite", Parte 1), esto quedó
// reducido a lo que SÍ es legítimamente distinto entre Store y Driver:
// manual_price/cobranza_override — force_turbo/double_price/
// postal_code_override viven en delivery_operational_correction
// (deliveryOperationalCorrection.repository.js), compartidos.
async function fetchOverrides() {
  const { rows } = await pool.query(
    `SELECT lightdata_id, store_id, manual_price, cobranza_override, observation,
            created_by, created_at, updated_by, updated_at
       FROM public.legacy_delivery_financial_overrides
      WHERE store_id IS NOT NULL`
  );
  return rows;
}

async function fetchOverrideByLightdataId(lightdataId) {
  const { rows } = await pool.query(
    `SELECT lightdata_id, store_id, manual_price, cobranza_override, observation,
            created_by, created_at, updated_by, updated_at
       FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id IS NOT NULL`,
    [lightdataId]
  );
  return rows[0] || null;
}

// Upsert-o-borra en una sola operación: sin manual_price y sin
// cobranza_override no tiene sentido que exista la fila (ver comentario en
// server/sql) — así un JOIN/lookup por lightdata_id alcanza para saber
// "tiene override financiero" sin mirar los valores. El DELETE y el ON
// CONFLICT están acotados a store_id IS NOT NULL: nunca tocan el override
// de Driver del mismo envío, si existe.
async function upsertOverride({ lightdataId, storeId, manualPrice, cobranzaOverride, observation, actorId }) {
  const resolvedCobranzaOverride = cobranzaOverride !== undefined && cobranzaOverride !== null ? Number(cobranzaOverride) : null;
  if (manualPrice === null && resolvedCobranzaOverride === null) {
    await pool.query(`DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1 AND store_id IS NOT NULL`, [lightdataId]);
    return null;
  }
  const { rows } = await pool.query(
    `INSERT INTO public.legacy_delivery_financial_overrides
       (lightdata_id, store_id, manual_price, cobranza_override, observation, created_by, updated_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6, NOW(), NOW())
     ON CONFLICT (lightdata_id) WHERE store_id IS NOT NULL DO UPDATE SET
       store_id = EXCLUDED.store_id,
       manual_price = EXCLUDED.manual_price,
       cobranza_override = EXCLUDED.cobranza_override,
       observation = EXCLUDED.observation,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()
     RETURNING lightdata_id, store_id, manual_price, cobranza_override, observation, created_by, created_at, updated_by, updated_at`,
    [lightdataId, storeId, manualPrice, resolvedCobranzaOverride, observation ?? null, actorId ?? null]
  );
  return rows[0];
}

module.exports = {
  fetchEnviosForWindow,
  fetchStoreMap,
  fetchStores,
  fetchStoreById,
  fetchEnvioById,
  fetchStoreTariffs,
  fetchTariffPostalCodes,
  fetchTariffPolygons,
  fetchFinancialConfig,
  fetchOverrides,
  fetchOverrideByLightdataId,
  upsertOverride,
};
