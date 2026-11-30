// Configuración de los polígonos en tarifas y choferes (Sistema → Zonas →
// Configuración). Una sola fila en zone_polygon_settings; si falta, rige lo
// de siempre (todo por código postal, sin choferes por zona).
//
//   store_tariffs / driver_tariffs  a qué tarifas les aplican los polígonos
//   intake_pricing                  con qué se cobra al dar de alta un envío
//                                   que trae coordenadas (y al cotizar con
//                                   coordenadas): postal_code | polygon
//   settlement_pricing              con qué se liquida: postal_code | polygon
//                                   (usa las coordenadas que manda LightData)
//   driver_mode                     off | suggest | drafts
//   driver_link                     zone | shelf | zone_first | shelf_first
//
// Las estanterías no dependen de esto: ahí el polígono gana siempre (fase 2).

const OPTIONS = {
  intake_pricing: ["postal_code", "polygon"],
  settlement_pricing: ["postal_code", "polygon"],
  driver_mode: ["off", "suggest", "drafts"],
  driver_link: ["zone", "shelf", "zone_first", "shelf_first"],
};
const FLAGS = ["store_tariffs", "driver_tariffs"];

const { isSchemaMissing } = require("../integrations/schemaMissing");

const DEFAULTS = Object.freeze({
  store_tariffs: false,
  driver_tariffs: false,
  intake_pricing: "postal_code",
  settlement_pricing: "postal_code",
  driver_mode: "off",
  driver_link: "zone",
});

class SettingsError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "SettingsError";
    this.statusCode = statusCode;
  }
}

// Sin la tabla (código desplegado antes de correr server/migration) rige lo
// de siempre en vez de romper liquidaciones y altas. Ojo: dentro de una
// transacción el error igual la deja abortada; por eso la migración va
// primero (las estanterías leen zone_polygons sin pasar por acá).
async function getSettings(db) {
  try {
    const { rows } = await db.query(
      `SELECT store_tariffs, driver_tariffs, intake_pricing, settlement_pricing, driver_mode, driver_link, updated_by, updated_at
         FROM public.zone_polygon_settings WHERE id = 1`
    );
    return rows.length ? { ...DEFAULTS, ...rows[0] } : { ...DEFAULTS, updated_by: null, updated_at: null };
  } catch (err) {
    if (isSchemaMissing(err)) return { ...DEFAULTS, updated_by: null, updated_at: null };
    throw err;
  }
}

// Cambia solo lo que viene; lo demás queda como estaba. Un solo UPDATE por
// columna con COALESCE: dos admins que cambian campos distintos a la vez no
// se pisan (antes se leía la fila entera y se reescribía).
async function updateSettings(db, input = {}, { actor = null } = {}) {
  const set = {};
  for (const k of FLAGS) {
    if (input[k] === undefined) continue;
    if (typeof input[k] !== "boolean") throw new SettingsError(`${k} debe ser true o false`);
    set[k] = input[k];
  }
  for (const [k, allowed] of Object.entries(OPTIONS)) {
    if (input[k] === undefined) continue;
    if (!allowed.includes(input[k])) throw new SettingsError(`${k} inválido: ${input[k]}. Opciones: ${allowed.join(", ")}`);
    set[k] = input[k];
  }
  await db.query(`INSERT INTO public.zone_polygon_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  await db.query(
    `UPDATE public.zone_polygon_settings SET
       store_tariffs = COALESCE($1::boolean, store_tariffs), driver_tariffs = COALESCE($2::boolean, driver_tariffs),
       intake_pricing = COALESCE($3::varchar, intake_pricing), settlement_pricing = COALESCE($4::varchar, settlement_pricing),
       driver_mode = COALESCE($5::varchar, driver_mode), driver_link = COALESCE($6::varchar, driver_link),
       updated_by = $7, updated_at = NOW()
     WHERE id = 1`,
    [set.store_tariffs ?? null, set.driver_tariffs ?? null, set.intake_pricing ?? null, set.settlement_pricing ?? null,
      set.driver_mode ?? null, set.driver_link ?? null, actor == null ? null : String(actor)]
  );
  return getSettings(db);
}

// ¿El alta / la cotización de una tienda cobra por polígono?
const intakeUsesPolygons = (s) => s.store_tariffs && s.intake_pricing === "polygon";

// ¿La liquidación de este tipo de tarifa ('STORE' | 'DRIVER') usa polígonos?
const settlementUsesPolygons = (s, type) =>
  s.settlement_pricing === "polygon" && (type === "DRIVER" ? s.driver_tariffs : s.store_tariffs);

module.exports = { OPTIONS, DEFAULTS, SettingsError, getSettings, updateSettings, intakeUsesPolygons, settlementUsesPolygons };
