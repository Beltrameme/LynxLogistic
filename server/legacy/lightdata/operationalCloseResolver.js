// OperationalCloseResolver (ver "LYNX — Historial Operativo / Snapshot
// Operativo / Mercado Libre"): dado el historial de transiciones YA
// OBSERVADAS por el poller (ver enviosEstadoHistorial.repository.js —
// nunca incluye filas source='historical_reconciliation', ver nota
// abajo) de UN lightdata_id, determina cuál fue el ÚLTIMO cierre
// operativo NO administrativo.
//
// Puro: no toca la DB, no conoce Express, no conoce Driver/Elite. Mismo
// espíritu que eliteDecision.service.js — una función de dominio aislada
// que se puede testear con fixtures sueltos. NUNCA decide consecuencias
// Elite (eso sigue siendo 100% calculateEliteForDay, sin cambios en sus
// reglas).
//
// Semántica exacta (ver auditoría, no es "primero gana" ni "último gana"
// a ciegas): el ÚLTIMO hecho NO administrativo observado dentro de la
// serie. Una transición administrativa nunca se convierte en "el cierre",
// sin importar en qué posición de la serie aparezca — pero tampoco se
// inventa un hecho que nunca se observó: si TODO lo observado fue
// administrativo, se devuelve la última transición real que exista (no
// hay nada mejor).
//
// IMPORTANTE (separación explícita poller vs historical_reconciliation,
// ver punto 2.2 de la aprobación): este módulo asume que quien le pasa
// `historyRows` ya filtró a source='poller' — ver
// enviosEstadoHistorial.repository.js, que hace ese filtro en el WHERE
// de la consulta, no acá. historical_reconciliation existe para otros
// usos (auditoría futura/Baúl) pero NUNCA debe llegar a esta función
// como si fuera evidencia de cómo cerró un Same Day.
const { parseFechaEstado } = require("../performance/performance.periods");
const { classifyOperationalStatus } = require("../performance/performance.statusBreakdown");

// Única señal confirmada hoy (ver auditoría "LYNX — Opción C"): el texto
// crudo "por meli" aparece, sin una sola excepción en 35 casos reales de 7
// choferes distintos, siempre dentro de una ventana de ~8 minutos cada
// noche (23:04–23:11 AR) — firma de un barrido automático de Mercado
// Libre/Lightdata, no de una acción del chofer. Es deliberadamente una
// heurística de TEXTO, aislada en esta única función — nunca una regla de
// horario (ver nota explícita de la auditoría: "NO hacer que 23:00–23:15
// sea la regla de negocio"). Si el día de mañana Lightdata cambia la
// redacción, solo esta función necesita revisarse.
function isAdministrativeTransition(row) {
  const text = `${row.estado || ""} ${row.estado_ml || ""}`.toLowerCase();
  return text.includes("por meli");
}

// Clave de orden cronológico: fecha_estado (el reloj de Lightdata, el
// mismo que ya usa calculateEliteForDay para sus reglas de hora) primero;
// observed_at (cuándo Lynx lo vio) solo como desempate si fecha_estado no
// parsea — nunca se descarta una fila por esto, se ordena al final de
// forma determinística.
function sortKey(row) {
  const parsed = parseFechaEstado(row.fecha_estado);
  if (parsed && parsed.hour !== null && parsed.hour !== undefined) {
    const h = String(parsed.hour).padStart(2, "0");
    const m = String(parsed.minute).padStart(2, "0");
    return `${parsed.dateKey} ${h}:${m}`;
  }
  const observed = row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at || "");
  return `9999-99-99 ${observed}`;
}

function resolveOperationalClose(historyRows) {
  if (!historyRows || historyRows.length === 0) return null;

  const ordered = [...historyRows].sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  let lastNonAdministrative = null;
  for (const row of ordered) {
    if (isAdministrativeTransition(row)) continue;
    lastNonAdministrative = row; // el ÚLTIMO no-administrativo gana, nunca el primero
  }

  // Caso conservador (ver auditoría, punto "sin cierre previo"): si TODO
  // lo observado fue administrativo, no hay un hecho "real" mejor para
  // devolver que la última transición que efectivamente existe — nunca se
  // inventa un Nadie/Reprogramado/Entregado que no se vio.
  return lastNonAdministrative || ordered[ordered.length - 1];
}

// resolveStateAtCutoff (ver "LYNX — Cierre definitivo Elite/Snapshot
// 06/10", punto 1): último hecho VIGENTE antes (estrictamente) del
// cutoff operativo de las 23:00 de `operationalDay` — lo que el chofer
// "tenía" en ese instante, sin importar qué pasó después. null si no hay
// ningún hecho pre-cutoff observado (evidencia insuficiente — ver
// resolveEliteOperationalFact, nunca se inventa un hecho pre-cutoff).
// No filtra administrativas a propósito: nada administrativo ocurre
// antes del cutoff en la práctica (el barrido de Mercado Libre es
// siempre ~23:04-23:11), y si algún día ocurriera, sigue siendo historia
// real anterior al corte — el filtro administrativo solo importa para
// decidir si algo POSTERIOR al corte puede reemplazarlo (ver
// resolveEliteOperationalFact).
function resolveStateAtCutoff(historyRows, { operationalDay, cutoffHour = 23 } = {}) {
  if (!historyRows || historyRows.length === 0) return null;

  const preCutoff = historyRows.filter((row) => {
    const parsed = parseFechaEstado(row.fecha_estado);
    if (!parsed || parsed.hour === null || parsed.hour === undefined) return false;
    if (operationalDay && parsed.dateKey !== operationalDay) return parsed.dateKey < operationalDay;
    return parsed.hour < cutoffHour;
  });
  if (preCutoff.length === 0) return null;

  const ordered = [...preCutoff].sort((a, b) => {
    const ka = sortKey(a);
    const kb = sortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return ordered[ordered.length - 1];
}

// resolveEliteOperationalFact (ver "LYNX — Cierre definitivo Elite/
// Snapshot 06/10", punto 1-2): el ÚNICO hecho que se usa para construir
// el OperationalFact que entra a calculateEliteForDay — nunca dos,
// nunca duplica la consecuencia. Regla (confirmada con el usuario,
// casos A-D de la auditoría):
//
//   - Entregado el MISMO operational_day (dateKey de su propio
//     fecha_estado, no la hora), aunque ocurra DESPUÉS del cutoff, es la
//     única transición que puede reemplazar lo que ya se sabía al corte
//     — es su propia categoría de producto ("Demorado — Entregado
//     después de las 23:00", causante igual). "Gana" acá significa
//     precedencia para elegir el HECHO representativo, nunca que gane
//     Elite — calculateEliteForDay sigue clasificando DELIVERED>=23 como
//     descalificador duro, sin cambios.
//     BUG CORREGIDO (ver "LYNX — Validación integral pre-deploy",
//     2026-10-07): antes de este fix, el código no comprobaba la fecha
//     del Entregado eventual — un Entregado del día SIGUIENTE (ej. una
//     segunda visita 15hs después) pisaba el hecho real vigente al
//     cutoff (En camino/Nadie/Reprogramado) como si hubiera sido
//     entregado a tiempo ese mismo día. Confirmado con datos reales
//     locales: 286 de 7055 envíos con evidencia real al cutoff tenían
//     este patrón. Demostrado y corregido únicamente acá —
//     calculateEliteForDay/Snapshot/reglas Elite sin cambios.
//   - Cualquier OTRA transición posterior al cutoff (Nadie, Reprogramado,
//     administrativa, o simplemente ninguna) NUNCA pisa el hecho vigente
//     al corte — no agrega resolución real, es ruido tardío. El cierre
//     posterior sigue existiendo como historial real, pero no cambia
//     retroactivamente la causa.
//   - Sin ningún hecho pre-cutoff (evidencia insuficiente — ver
//     cutoffEvidenceSufficient): se usa la última transición real
//     disponible (resolveOperationalClose), como fallback conservador.
//     Nunca se inventa un hecho pre-cutoff que no se observó. Este
//     fallback es deliberadamente simple y NO debe condicionar el modelo
//     correcto de evidencia suficiente — es solo lo mejor disponible
//     cuando el historial arrancó tarde (ej. un deploy a mitad de
//     jornada).
function resolveEliteOperationalFact(historyRows, { operationalDay, cutoffHour = 23 } = {}) {
  if (!historyRows || historyRows.length === 0) {
    return { fact: null, cutoffEvidenceSufficient: false };
  }

  const eventual = resolveOperationalClose(historyRows);
  const atCutoff = resolveStateAtCutoff(historyRows, { operationalDay, cutoffHour });

  if (!atCutoff) {
    return { fact: eventual, cutoffEvidenceSufficient: false };
  }

  const { status: eventualStatus } = classifyOperationalStatus(eventual.estado, eventual.estado_ml);
  // Mismo criterio defensivo que resolveStateAtCutoff: si no nos pasaron
  // operationalDay, no hay con qué comparar -- no se bloquea la precedencia
  // (comportamiento previo, nunca se tocó este caso). Cuando SÍ tenemos
  // operationalDay, un Entregado de OTRO día nunca es "vigente al corte" de
  // ESTE día -- sigue siendo historial real (resolveOperationalClose lo
  // sigue devolviendo tal cual), pero no reemplaza el hecho del cutoff.
  const eventualDay = parseFechaEstado(eventual.fecha_estado)?.dateKey;
  if (eventualStatus === "DELIVERED" && (!operationalDay || eventualDay === operationalDay)) {
    return { fact: eventual, cutoffEvidenceSufficient: true };
  }

  return { fact: atCutoff, cutoffEvidenceSufficient: true };
}

module.exports = {
  resolveOperationalClose,
  isAdministrativeTransition,
  resolveStateAtCutoff,
  resolveEliteOperationalFact,
};
