// Ventana de envíos Legacy para Liquidaciones (Clientes y Choferes):
// dado un período YA resuelto (actual o histórico, ver
// settlementPeriod.service.js), trae los envíos crudos de esa ventana, SIN
// pricing — cada módulo (Store o Driver) corre su propia pasada de
// pricing.service.js sobre las mismas filas. Separado de
// liquidaciones.service.js específicamente para que Choferes lo reutilice
// sin duplicar la lógica de período/buffer/parseo de fecha (ver informe de
// la iteración "Liquidaciones -> Choferes").
//
// Genérico desde "Sprint Final — Cierre semanal" (Parte 10): antes solo
// sabía resolver "la semana WYN actual"; ahora recibe el período (from/to)
// como parámetro — el caller decide si es el abierto o uno histórico
// cerrado. La regla de negocio de CUÁL es el período (viernes a jueves)
// sigue viviendo exclusivamente en performance.periods.js/resolvePeriod.
const repository = require("./liquidaciones.repository");
const { resolvePeriod, parseFechaEstado, addDaysToKey } = require("../performance/performance.periods");

function pad2(n) {
  return String(n).padStart(2, "0");
}

// El período de Liquidaciones siempre es viernes->jueves por definición
// (currentWeekRange en performance.periods.js) — se nombra el día acá
// porque resolvePeriod() da un label genérico ("Semana actual") y el
// frontend pidió explícitamente "Viernes DD/MM -> Jueves DD/MM".
function displayWithDay(dateKey, dayLabel) {
  const [, m, d] = dateKey.split("-");
  return `${dayLabel} ${pad2(Number(d))}/${pad2(Number(m))}`;
}

// Metadata pura del período (from/to/label/display), sin tocar la DB —
// separado de fetchEnviosForPeriod para que quien ya sabe que va a leer un
// snapshot congelado (ver settlementSnapshot.service.js) pueda armar el
// mismo objeto `period` que espera el resto del sistema sin pagar el fetch
// de legacy.envios que no va a usar.
function periodMeta(fromKey, toKey, label, key) {
  return {
    key,
    from: fromKey,
    to: toKey,
    label: label || `${fromKey} a ${toKey}`,
    fromDisplay: displayWithDay(fromKey, "Viernes"),
    toDisplay: displayWithDay(toKey, "Jueves"),
  };
}

// Trae TODOS los envíos crudos de la ventana [fromKey, toKey] (inclusive),
// sin pricear todavía. `fromKey`/`toKey` son "YYYY-MM-DD" — el caller ya
// resolvió si es el período actual o uno histórico (settlement_periods).
async function fetchEnviosForPeriod({ fromKey, toKey, label = null, key = "period" }) {
  // Mismo margen que Performance para el prefiltro SQL (TZ/formato) — el
  // recorte exacto de día es el parser tolerante de abajo.
  const bufferFrom = addDaysToKey(fromKey, -2);
  const bufferToExclusive = addDaysToKey(toKey, 3);

  const rawRows = await repository.fetchEnviosForWindow(bufferFrom, bufferToExclusive);

  const rows = [];
  for (const row of rawRows) {
    const parsed = parseFechaEstado(row.fecha_colecta);
    if (!parsed) continue;
    if (parsed.dateKey < fromKey || parsed.dateKey > toKey) continue;
    rows.push(row);
  }

  return { period: periodMeta(fromKey, toKey, label, key), rows };
}

// Atajo para "la semana WYN de hoy" tal cual la calcula resolvePeriod —
// usado por lo que todavía no necesita distinguir período abierto/cerrado
// (p.ej. scripts de reconstrucción puntual).
async function fetchEnviosForCurrentWeek() {
  const period = resolvePeriod("current_week");
  return fetchEnviosForPeriod({ fromKey: period.from, toKey: period.to, label: period.label, key: period.key });
}

module.exports = { fetchEnviosForPeriod, fetchEnviosForCurrentWeek, periodMeta, displayWithDay, pad2 };
