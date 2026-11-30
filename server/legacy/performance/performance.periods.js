// Resolución de períodos y parseo de `fecha_estado` para el módulo de
// Performance operativa (ver server/legacy/performance/performance.service.js).
//
// Todo lo de acá abajo trabaja con "claves de día" (`YYYY-MM-DD`) en vez de
// objetos Date de zona horaria ambigua.
//
// Contrato de `fecha_estado` (vigente desde la integración automática de
// Lightdata — `legacy.envios` se repobló desde cero, sin arrastrar datos
// históricos de la carga manual vieja, ver informe de la iteración):
//   - Si el string trae timezone explícito (sufijo "Z" o un offset numérico
//     "+HH:MM"/"-HH:MM"): es un INSTANTE real, se interpreta con
//     `new Date()` (parseo ISO 8601 estándar) y se convierte a la hora
//     operativa de America/Argentina/Buenos_Aires vía Intl.DateTimeFormat
//     — timezone-aware, nunca `hour - 3` fijo, nunca depende del TZ del
//     proceso/host. Esto puede correr el `dateKey` a otro día calendario
//     (ver toOperationalParts / caso de cambio de día en los tests).
//   - Si el string NO trae timezone (naive: "2026-09-15 21:03:00",
//     "2026-09-15T21:03:00", o el DMY histórico "15/09/2026 21:03"): los
//     dígitos YA representan hora de pared de Argentina — se leen literal,
//     sin ninguna conversión.
//
// Nota histórica: antes de esta integración, la carga manual de Excel
// (`src/pages/ManualLoad.tsx`, vía SheetJS) podía producir un sufijo "Z"
// que en realidad era un artefacto de serialización (no UTC real) — por
// eso este módulo alguna vez ignoraba cualquier sufijo. Esa ambigüedad
// quedó cerrada: `legacy.envios` se vació por completo y de acá en más la
// única fuente que puebla `fecha_estado` es el poller de Lightdata
// (`server/legacy/lightdata/lightdataPollerService.js`), que persiste el
// valor crudo tal cual llega — la `Z` que manda Lightdata es UTC real.
// `ManualLoad.tsx` es legacy y no se tocó en este cambio.

const ARGENTINA_UTC_OFFSET_HOURS = -3; // Argentina no observa horario de verano desde 2009.

function pad2(n) {
  return String(n).padStart(2, "0");
}

function makeUtcDate(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day));
}

function formatDateKey(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function addDaysToDate(date, days) {
  const copy = new Date(date.getTime());
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

function addDaysToKey(dateKey, days) {
  const [y, m, d] = dateKey.split("-").map(Number);
  return formatDateKey(addDaysToDate(makeUtcDate(y, m, d), days));
}

// "Hoy" en Argentina, sin depender del huso horario del proceso Node: se
// calcula desplazando el instante UTC actual -3hs y leyendo los campos UTC
// del resultado (que en ese punto representan el calendario argentino).
function argentinaTodayDate() {
  const shifted = new Date(Date.now() + ARGENTINA_UTC_OFFSET_HOURS * 3600 * 1000);
  return makeUtcDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

// Semana operativa WYN: viernes a jueves. Portado 1:1 de la definición ya
// vigente en el repo (`getCurrentSettlementRange` /
// `getPreviousSettlementRange` en src/utils/driverDeliveries.ts), que ya se
// usa en DriverDeliveries/HomeDriver — no se inventa una definición nueva.
function currentWeekRange(referenceDate) {
  const dow = referenceDate.getUTCDay(); // 0=domingo ... 5=viernes ... 6=sábado
  const daysSinceFriday = (dow - 5 + 7) % 7;
  const from = addDaysToDate(referenceDate, -daysSinceFriday);
  const to = addDaysToDate(from, 6);
  return { from: formatDateKey(from), to: formatDateKey(to) };
}

function previousWeekRange(referenceDate) {
  const current = currentWeekRange(referenceDate);
  return { from: addDaysToKey(current.from, -7), to: addDaysToKey(current.to, -7) };
}

const VALID_PERIOD_KEYS = ["previous_day", "current_week", "previous_week", "custom"];

function formatDisplayDate(dateKey) {
  const [y, m, d] = dateKey.split("-");
  return `${d}/${m}/${y}`;
}

const WEEKDAY_LABELS_ES = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];

// "Viernes 18/09" — usado por Driver Daily Performance para las pestañas de
// día (ver driverDailyPerformance.service.js). getUTCDay() es correcto acá
// porque dateKey ya es una clave de calendario pura (YYYY-MM-DD), sin hora
// ni TZ que resolver — makeUtcDate la interpreta tal cual.
function weekdayLabelEs(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const weekday = WEEKDAY_LABELS_ES[makeUtcDate(y, m, d).getUTCDay()];
  return `${weekday} ${formatDisplayDate(dateKey)}`;
}

// Rango personalizado (`period=custom&from=...&to=...`). Tope arbitrario
// pero explícito para no dejar que un rango gigante arrastre de más en el
// prefiltro SQL (ver performance.repository.js) — ajustable si hace falta.
const MAX_CUSTOM_RANGE_DAYS = 120;

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Válida = formato YYYY-MM-DD Y fecha de calendario real (rechaza
// "2026-02-30", "2026-13-01", etc. en vez de dejar que se cuelen silenciosas
// hacia el filtro SQL/JS).
function isValidDateKey(value) {
  if (typeof value !== "string") return false;
  const m = DATE_KEY_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return false;
  const roundTrip = makeUtcDate(year, month, day);
  return (
    roundTrip.getUTCFullYear() === year &&
    roundTrip.getUTCMonth() + 1 === month &&
    roundTrip.getUTCDate() === day
  );
}

function daysBetweenKeys(fromKey, toKey) {
  const [fy, fm, fd] = fromKey.split("-").map(Number);
  const [ty, tm, td] = toKey.split("-").map(Number);
  const fromDate = makeUtcDate(fy, fm, fd);
  const toDate = makeUtcDate(ty, tm, td);
  return Math.round((toDate.getTime() - fromDate.getTime()) / 86400000);
}

function resolvePeriod(periodKey, customRange) {
  const today = argentinaTodayDate();

  if (periodKey === "custom" && customRange) {
    // `from`/`to` ya vienen validados por el controller (isValidDateKey +
    // from<=to + tope de rango): acá solo se arma el DTO del período, sin
    // reinterpretar nada. `to` es inclusive — la comparación por dateKey en
    // el service ya incluye el día completo, no hace falta un
    // "endExclusive" en tiempo real.
    return {
      key: "custom",
      from: customRange.from,
      to: customRange.to,
      label: `Rango personalizado (${formatDisplayDate(customRange.from)} a ${formatDisplayDate(customRange.to)})`,
    };
  }

  if (periodKey === "previous_day") {
    const dateKey = formatDateKey(addDaysToDate(today, -1));
    return {
      key: "previous_day",
      from: dateKey,
      to: dateKey,
      label: `Día anterior (${formatDisplayDate(dateKey)})`,
    };
  }

  if (periodKey === "previous_week") {
    const { from, to } = previousWeekRange(today);
    return {
      key: "previous_week",
      from,
      to,
      label: `Semana anterior (${formatDisplayDate(from)} a ${formatDisplayDate(to)})`,
    };
  }

  const { from, to } = currentWeekRange(today);
  return {
    key: "current_week",
    from,
    to,
    label: `Semana actual (${formatDisplayDate(from)} a ${formatDisplayDate(to)})`,
  };
}

// Formatos que `fecha_estado` puede traer hoy:
//  - "YYYY-MM-DD HH:MM:SS" o "YYYY-MM-DDTHH:MM:SS", SIN timezone (naive) —
//    hora de pared de Argentina, se lee literal.
//  - Igual que arriba pero CON timezone explícito: sufijo "Z" (UTC real,
//    tal cual lo manda Lightdata) o un offset numérico ("+00:00", "-03:00",
//    "-0300"). Es un INSTANTE real: se interpreta y se convierte a hora
//    operativa de Argentina (ver toOperationalParts).
//  - "DD/MM/YYYY" o "DD-MM-YYYY", con o sin hora — histórico, sin
//    timezone, se lee literal (ver DMY_RE).
// Cualquier otro formato se considera no parseable (se cuenta aparte, no se
// inventa una hora).
//
// El grupo de timezone es OPCIONAL y es lo único que decide si hay
// conversión o lectura literal — no hay heurística de origen/procedencia,
// es puramente el formato del string.
const ISO_LIKE_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/;
const DMY_RE = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/;

const OPERATIONAL_TZ = "America/Argentina/Buenos_Aires";

// Instancia única, reutilizada por toOperationalParts() en cada llamada —
// ver informe "LYNX — Ajustes finales de Liquidaciones + Auditoría de
// Performance": Intl.DateTimeFormat es inmutable (mismo locale/timeZone
// siempre acá) pero se reconstruía de cero en CADA conversión de fecha,
// dentro del hot loop que recorre toda la ventana de envíos y clasifica
// Premio Elite envío por envío. Microbenchmark real: 992ms vs 78ms para
// 12.000 llamadas (12.7x) — este solo cambio explica la enorme mayoría del
// tiempo de fetchEnviosForPeriod (~1200ms medidos, ~100ms son la consulta
// SQL en sí). Mismo resultado exacto para el mismo input — cero cambio de
// comportamiento, ver test de regresión dedicado.
const OPERATIONAL_TZ_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: OPERATIONAL_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// Convierte un INSTANTE real (Date válido, ya resuelto a partir de un
// string con timezone explícito) a los componentes de calendario de
// America/Argentina/Buenos_Aires — timezone-aware vía Intl.DateTimeFormat,
// nunca `hour - 3` fijo ni dependiente del TZ del proceso/host. Puede correr
// el dateKey a otro día calendario (ver test de cambio de día).
function toOperationalParts(date) {
  const parts = OPERATIONAL_TZ_FORMATTER.formatToParts(date);
  const g = (type) => parts.find((p) => p.type === type).value;
  return {
    dateKey: `${g("year")}-${g("month")}-${g("day")}`,
    hour: Number(g("hour")),
    minute: Number(g("minute")),
  };
}

// "Ahora" en Argentina como {dateKey, hour, minute} — mismo mecanismo
// timezone-aware que toOperationalParts (nunca `hour - 3` fijo). Usado por
// Driver Daily Performance para el corte de cierre operativo a las 23:30
// (ver driverDailyPerformance.service.js) — un corte de HORA, no solo de
// fecha, a diferencia de argentinaTodayDate() (que solo da la fecha).
function argentinaNowParts(now = new Date()) {
  return toOperationalParts(now);
}

function parseFechaEstado(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;

  let m = ISO_LIKE_RE.exec(s);
  if (m) {
    const [, y, mo, d, h, mi, , tz] = m;
    if (tz) {
      // Timezone explícito ("Z" o un offset): instante real. new Date()
      // parsea ISO 8601 estándar de forma nativa (incluido el offset) sin
      // ambigüedad — no hace falta parsear el offset a mano.
      const instant = new Date(s);
      if (!Number.isNaN(instant.getTime())) {
        return toOperationalParts(instant);
      }
      // No debería pasar (el regex ya validó la forma), pero si new Date()
      // no pudo resolverlo, se prefiere la lectura literal de abajo antes
      // que descartar el dato.
    }
    // Sin timezone (naive): los dígitos YA son hora de pared de Argentina.
    return { dateKey: `${y}-${mo}-${d}`, hour: Number(h), minute: Number(mi) };
  }

  m = DMY_RE.exec(s);
  if (m) {
    const [, d, mo, y, h, mi] = m;
    const dateKey = `${y}-${pad2(Number(mo))}-${pad2(Number(d))}`;
    if (h === undefined) return { dateKey, hour: null, minute: null };
    return { dateKey, hour: Number(h), minute: Number(mi) };
  }

  return null;
}

module.exports = {
  VALID_PERIOD_KEYS,
  resolvePeriod,
  parseFechaEstado,
  addDaysToKey,
  formatDateKey,
  argentinaTodayDate,
  argentinaNowParts,
  isValidDateKey,
  daysBetweenKeys,
  weekdayLabelEs,
  currentWeekRange,
  MAX_CUSTOM_RANGE_DAYS,
};
