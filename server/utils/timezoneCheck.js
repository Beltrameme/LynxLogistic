// Aviso al arrancar si el proceso o la base no están en hora de Buenos Aires.
//
// Las fechas «de hoy» del código nuevo ya se calculan con la zona explícita
// (current/utils/argentina.js), pero queda código que usa la hora del proceso
// (new Date().getHours(), toLocale…) y columnas TIMESTAMP sin zona donde
// NOW() escribe la hora de la sesión de Postgres. En producción las dos están
// en Argentina; un ambiente nuevo sin TZ (Docker, RDS) arranca en UTC y las
// fechas se corren 3 horas sin ningún error. Esto solo avisa: no cambia nada.
//
// Se compara la hora que da cada zona, no el nombre: America/Buenos_Aires o
// Etc/GMT+3 también valen. Dos instantes, verano e invierno, por si la zona
// tiene un horario de verano que Buenos Aires no tiene.

const { AR_TZ } = require("../current/utils/argentina");

const SAMPLES = ["2026-01-15T15:00:00Z", "2026-07-15T15:00:00Z"];

const wallClock = (iso, timeZone) => new Intl.DateTimeFormat("en-CA", {
  timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
}).format(new Date(iso));

function sameAsArgentina(zone) {
  try {
    return SAMPLES.every((iso) => wallClock(iso, zone) === wallClock(iso, AR_TZ));
  } catch {
    return false; // una zona que Intl no conoce
  }
}

// La zona en la que corre este proceso (TZ, o la del sistema).
const processZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// La de la sesión de Postgres, comparada en la propia base: ::timestamp
// convierte con la zona de la sesión.
const DB_ZONE_SQL = `
  SELECT current_setting('TimeZone') AS zone,
         bool_and(s::timestamp = (s AT TIME ZONE '${AR_TZ}')) AS argentina
    FROM unnest(ARRAY['${SAMPLES.join("','")}']::timestamptz[]) AS s`;

async function checkTimezone({ db = null, zone = processZone(), log = console } = {}) {
  const result = { process: { zone, ok: sameAsArgentina(zone) }, database: null };
  if (!result.process.ok) {
    log.warn(`⚠️ [zona horaria] El proceso corre en ${zone}, no en hora de ${AR_TZ}: lo que use la hora del proceso se corre. Definir TZ=${AR_TZ}.`);
  }
  if (db) {
    try {
      const { rows: [r] } = await db.query(DB_ZONE_SQL);
      result.database = { zone: r.zone, ok: r.argentina === true };
      if (!result.database.ok) {
        log.warn(`⚠️ [zona horaria] La sesión de Postgres tiene TimeZone=${r.zone}, no la hora de ${AR_TZ}: NOW() en columnas sin zona y los ::date se corren. Fijarla en la base (ALTER DATABASE … SET timezone TO '${AR_TZ}') o en el rol.`);
      }
    } catch (err) {
      log.warn("⚠️ [zona horaria] No se pudo leer la zona de la base:", err?.message ?? err);
    }
  }
  return result;
}

module.exports = { checkTimezone, sameAsArgentina, processZone };
