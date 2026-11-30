// Calendario operativo (Fase 1.2 de "LYNX — Master Plan: External API
// 2.0"). No existía ningún concepto de feriado/día no operativo en todo el
// repo -- store_cutoffs/turbo_delivery_windows/route_template_departures
// son semana recurrente, nunca fecha calendario. Esta tabla es solo
// EXCEPCIONES (feriados): la ausencia de una fila para una fecha significa
// "día normal, sin feriado conocido" -- qué días de la semana colecta cada
// Store sigue viviendo en store_cutoffs, no acá.
//
// Implementación global en Fase 1 (scope_type='global' siempre), pero con
// scope_type/scope_id en la tabla desde el día uno para que un calendario
// distinto por Store/depósito más adelante sea una fila nueva, nunca una
// migración de esquema ni un cambio de firma de estas funciones.
//
// Reutiliza las utilidades de timezone de turboRules.js (America/Argentina/
// Buenos_Aires por default) en vez de inventar una segunda fuente de
// verdad de TZ -- turboRules.js no tiene dependencia de DB, es seguro
// requerirlo desde acá.
const { localParts, DEFAULT_TZ } = require("../turbo/turboRules");

function addLocalDays({ year, month, day }, offset) {
  const ms = Date.UTC(year, month - 1, day) + offset * 86400000;
  const d = new Date(ms);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

function toDateString({ year, month, day }) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// ¿Esta fecha (YYYY-MM-DD) es un día operativo? Sin excepción cargada para
// esa fecha+scope = día normal (fail open -- nunca bloquear por falta de
// configuración de feriados). Si se pide un scope no global y no hay fila
// para ese scope, cae al global antes de asumir "sin feriado conocido".
async function isOperatingDay(db, dateString, { scopeType = "global", scopeId = null } = {}) {
  if (scopeType !== "global") {
    const scoped = await db.query(
      `SELECT is_operating FROM public.operating_calendar_exceptions
        WHERE exception_date = $1 AND scope_type = $2 AND scope_id = $3`,
      [dateString, scopeType, scopeId]
    );
    if (scoped.rows.length) return scoped.rows[0].is_operating;
  }
  const global = await db.query(
    `SELECT is_operating FROM public.operating_calendar_exceptions
      WHERE exception_date = $1 AND scope_type = 'global' AND scope_id IS NULL`,
    [dateString]
  );
  if (global.rows.length) return global.rows[0].is_operating;
  return true; // sin excepción conocida = día normal
}

// Próximo día operativo a partir de `fromDate` (Date), inclusive, que
// además satisfaga `weekdayFilter(weekday)` si se pasa uno (p.ej. "la Store
// solo colecta martes y jueves"). `maxDays` acota la búsqueda -- si no
// encuentra nada en ese horizonte, devuelve null en vez de buscar para
// siempre (ninguna configuración real debería necesitar más de un par de
// semanas para resolver un día operativo).
async function nextOperatingDay(db, fromDate, { scopeType = "global", scopeId = null, weekdayFilter = null, maxDays = 21, tz = DEFAULT_TZ } = {}) {
  const start = localParts(fromDate, tz);
  for (let offset = 0; offset <= maxDays; offset++) {
    const candidate = addLocalDays(start, offset);
    if (weekdayFilter && !weekdayFilter(candidate.weekday)) continue;
    const dateString = toDateString(candidate);
    if (await isOperatingDay(db, dateString, { scopeType, scopeId })) {
      return { dateString, weekday: candidate.weekday, offset };
    }
  }
  return null;
}

module.exports = { isOperatingDay, nextOperatingDay, addLocalDays, toDateString };
