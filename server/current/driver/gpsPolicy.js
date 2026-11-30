// Franja horaria del GPS de los choferes. La app mandaba posiciones las 24
// horas (en prod, un chofer subió 41 mil en un día, de noche y quieto): fuera
// de la franja el servidor descarta lo que llega y le dice a la app que pare
// hasta la hora de inicio; la app vuelve a preguntar al abrirse, al volver a
// primer plano y al recibir un push.
//
// Una sola configuración, global, en hora de Buenos Aires y todos los días:
// la fila única de driver_tracking_config. Si `desde` es mayor que `hasta`, la
// franja cruza la medianoche (22:00 a 06:00). `desde` entra, `hasta` no.
//
// Excepción: el chofer con un recorrido cargado o en curso (LOADED,
// IN_PROGRESS), o con un Turbo asignado, sigue con el GPS hasta terminarlo.
// Solo cuentan los de hoy o de ayer: un recorrido que nadie completó dejaba
// el GPS prendido las 24 horas, todos los días.
//
// gpsPolicy es pura (el instante, la configuración y si hay recorrido): la
// usan el POST de posiciones y la consulta de la app (locations.js). Como
// locationService, este módulo recibe un `db` con `.query()`.

const { hhmmssAr, todayAr } = require("../utils/argentina");
const { isSchemaMissing } = require("../integrations/schemaMissing");

// Sin la tabla o sin la fila (código desplegado antes de correr
// server/migration) rige lo de siempre: GPS sin franja. La migración crea la
// fila con la franja prendida, de 07:00 a 22:00.
const SIN_FRANJA = Object.freeze({ activo: false, desde: "07:00", hasta: "22:00" });

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMinutes = (hhmm) => {
  const m = HHMM.exec(String(hhmm ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/* =========================
   Política (puro)
   ========================= */

// ¿`at` cae dentro de la franja? Con la franja apagada (o una que no se puede
// leer), siempre.
function insideWindow(at, config) {
  if (!config?.activo) return true;
  const desde = toMinutes(config.desde);
  const hasta = toMinutes(config.hasta);
  if (desde === null || hasta === null || desde === hasta) return true;
  const m = toMinutes(hhmmssAr(at).slice(0, 5));
  return desde < hasta ? m >= desde && m < hasta : m >= desde || m < hasta;
}

// { activo, motivo, hasta } o { activo:false, motivo, reanuda_a }.
//   sin_franja          la franja está apagada: GPS como siempre
//   en_franja           dentro del horario; `hasta` es el fin
//   recorrido_en_curso  fuera del horario, pero con un recorrido o un Turbo
//   fuera_de_franja     GPS apagado; `reanuda_a` es la hora de inicio
function gpsPolicy(now, config, tieneRecorridoActivo) {
  if (!config?.activo) return { activo: true, motivo: "sin_franja", hasta: null };
  if (insideWindow(now, config)) return { activo: true, motivo: "en_franja", hasta: config.hasta };
  if (tieneRecorridoActivo) return { activo: true, motivo: "recorrido_en_curso", hasta: null };
  return { activo: false, motivo: "fuera_de_franja", reanuda_a: config.desde };
}

// Lo que manda el panel: { activo, desde: "HH:MM", hasta: "HH:MM" }, los tres.
// Devuelve { config } o { error }.
function validateConfig(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Falta la configuración" };
  if (typeof body.activo !== "boolean") return { error: "activo debe ser true o false" };
  for (const k of ["desde", "hasta"]) {
    if (toMinutes(body[k]) === null) return { error: `${k} debe tener el formato HH:MM (00:00 a 23:59)` };
  }
  if (body.desde === body.hasta) return { error: "desde y hasta no pueden ser iguales: para no cortar el GPS, apagá la franja" };
  return { config: { activo: body.activo, desde: body.desde, hasta: body.hasta } };
}

/* =========================
   Base de datos
   ========================= */

async function getConfig(db) {
  try {
    const { rows } = await db.query(
      `SELECT active, to_char(starts_at, 'HH24:MI') AS desde, to_char(ends_at, 'HH24:MI') AS hasta, updated_by, updated_at
         FROM public.driver_tracking_config WHERE id = 1`
    );
    if (!rows.length) return { ...SIN_FRANJA, updated_by: null, updated_at: null };
    const r = rows[0];
    return { activo: r.active === true, desde: r.desde, hasta: r.hasta, updated_by: r.updated_by ?? null, updated_at: r.updated_at ?? null };
  } catch (err) {
    if (isSchemaMissing(err)) return { ...SIN_FRANJA, updated_by: null, updated_at: null };
    throw err;
  }
}

// `config` ya validada (validateConfig).
async function saveConfig(db, config, { actor = null } = {}) {
  await db.query(
    `INSERT INTO public.driver_tracking_config (id, active, starts_at, ends_at, updated_by, updated_at)
     VALUES (1, $1, $2::time, $3::time, $4, NOW())
     ON CONFLICT (id) DO UPDATE SET
       active = EXCLUDED.active, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [config.activo, config.desde, config.hasta, actor == null ? null : String(actor).slice(0, 255)]
  );
  return getConfig(db);
}

// La excepción: un recorrido cargado o en curso, o un Turbo asignado, de hoy
// o de ayer (uno de la noche cruza la medianoche). Usa el índice
// (driver_id, scheduled_date).
//
// `activo`: hay uno ahora. `fin`: con `since` (el POST, el instante más viejo
// grabado fuera de la franja), el último completed_at de los recorridos que
// terminaron después. Lo grabado fuera de la franja hasta ese momento se grabó
// con el recorrido en curso y se guarda aunque el lote llegue tarde.
async function routeFlags(db, driverId, { now = new Date(), since = null } = {}) {
  const { rows } = await db.query(
    `SELECT COALESCE(bool_or(status IN ('LOADED','IN_PROGRESS') OR (type = 'TURBO' AND status = 'ASSIGNED')), false) AS activo,
            (max(completed_at) FILTER (WHERE status = 'COMPLETED' AND completed_at >= $3::timestamptz))::timestamptz AS fin
       FROM public.routes
      WHERE driver_id = $1 AND scheduled_date >= $2::date - 1`,
    [driverId, todayAr(now), since]
  );
  return { activo: rows[0]?.activo === true, fin: rows[0]?.fin ?? null };
}

async function hasActiveRoute(db, driverId, now = new Date()) {
  return (await routeFlags(db, driverId, { now })).activo;
}

// La política de un chofer ahora. Los recorridos se consultan solo fuera de la
// franja.
async function policyFor(db, driverId, now = new Date()) {
  const config = await getConfig(db);
  const recorrido = insideWindow(now, config) ? false : await hasActiveRoute(db, driverId, now);
  return gpsPolicy(now, config, recorrido);
}

module.exports = {
  SIN_FRANJA,
  insideWindow,
  gpsPolicy,
  validateConfig,
  getConfig,
  saveConfig,
  routeFlags,
  hasActiveRoute,
  policyFor,
};
