// Clasificación SLA — dimensión SEPARADA de `operationalStatus`
// (performance.statusBreakdown.js). Nunca se cruzan en un string compuesto
// ("ENTREGADO_TARDE"): un envío tiene operationalStatus + slaClassification
// (+ timingBucket cuando aplica) como ejes independientes.
//
// Corte operacional: 23:00:00. La hora de SINCRONIZACIÓN/carga NO determina
// el SLA — lo determina `fecha_estado` (el evento operativo real). Un envío
// con fecha_estado 22:59 es válido aunque Lynx lo reciba recién a las 23:10.
//
// === Auditoría de "cierre legacy" (ver informe de la iteración) ===
// Se comprobó, contra la DB real, que el dataset histórico Flex
// (21/08-27/08/2026, cargado vía ManualLoad/Excel) tiene:
//   - `lightdata_id` y `last_synced_at` SIEMPRE NULL (ese endpoint nunca
//     los completa) -> estas filas NUNCA pasaron por el upsert de
//     Lightdata (que sí actualiza en el lugar por `lightdata_id`).
//   - CERO filas con `numero_tracking` duplicado dentro de origen='ML'
//     (Flex): ni una sola de las 297 filas "En camino al destinatario"
//     tiene otra fila en la tabla para el mismo tracking.
// Conclusión: un Excel manual-load es una FOTO fija, sin ningún mecanismo
// que la actualice después. No existe en esta base ninguna evidencia de
// qué pasó con esos envíos tras el momento de la descarga. Por eso
// IN_PROGRESS/UNKNOWN JAMÁS se convierten en LATE — quedan PENDING (sin
// resultado final disponible), nunca se inventa un demorado.
//
// === "Día cerrado" vs. "corte SLA": dos conceptos distintos ===
// 23:00:00 es el CORTE SLA (define Elite/OnTime/Late). 00:00 del día
// siguiente es el CIERRE del día (define si ese día ya se puede evaluar
// como histórico). NO son la misma regla y no se debe conflar una con
// otra: entre las 23:00 y las 23:59 de HOY todavía pueden llegar
// actualizaciones legítimas del día de hoy (una carga a las 23:40 con
// fecha_estado=22:59 sigue siendo ON_TIME; con fecha_estado=23:04 es LATE
// — la hora en que Lynx recibe el dato nunca importa, solo fecha_estado).
//
// La implementación de "día cerrado" NO usa ninguna hora de corte propia
// (nada de "23:10" ni similar): compara directamente `row.dateKey` contra
// `todayKey` (la fecha de calendario de HOY en Argentina, recalculada en
// cada request vía argentinaTodayDate()). Como el calendario cambia solo a
// las 00:00, esta comparación YA implementa "cierre a las 00:00 del día
// siguiente" sin ninguna regla horaria adicional: en cuanto el reloj cruza
// la medianoche, `todayKey` pasa a ser el día nuevo, el día de ayer deja de
// matchear `row.dateKey === todayKey`, y sus filas se evalúan con el corte
// SLA normal (21:00/23:00) como cualquier otro día histórico — sin importar
// cuándo llegaron esas filas a la base.
//
// CUALQUIER fila cuyo día calendario sea HOY se considera no cerrada — sin
// importar su operationalStatus ni su hora — y queda PENDING con
// pendingReason=CURRENT_DAY_NOT_CLOSED. Es deliberadamente conservador:
// legacy no tiene metadata de "sync final completada" para un día, así que
// no se puede afirmar que un envío entregado hoy a las 14:00 no se vaya a
// corregir más tarde el mismo día.
const ELITE_CUTOFF_MINUTES = 21 * 60; // 21:00:00
const LATE_CUTOFF_MINUTES = 23 * 60; // 23:00:00

function totalMinutes(hour, minute) {
  return hour * 60 + minute;
}

function timingBucketFor(hasHour, hour, minute) {
  if (!hasHour) return null;
  return totalMinutes(hour, minute) < ELITE_CUTOFF_MINUTES ? "BEFORE_21" : "AFTER_21";
}

// `row`: { operationalStatus, hasHour, hour, minute, dateKey }.
// `todayKey`: "YYYY-MM-DD" (hoy en Argentina, ver performance.periods.js).
function classifySla(row, todayKey) {
  if (row.dateKey === todayKey) {
    return {
      sla: "PENDING",
      timingBucket: timingBucketFor(row.hasHour, row.hour, row.minute),
      pendingReason: "CURRENT_DAY_NOT_CLOSED",
    };
  }

  const { operationalStatus, hasHour, hour, minute } = row;

  if (operationalStatus === "DELIVERED") {
    if (!hasHour) {
      return { sla: "PENDING", timingBucket: null, pendingReason: "NO_HOUR" };
    }
    const minutes = totalMinutes(hour, minute);
    if (minutes < ELITE_CUTOFF_MINUTES) return { sla: "ELITE", timingBucket: "BEFORE_21", pendingReason: null };
    if (minutes < LATE_CUTOFF_MINUTES) return { sla: "ON_TIME", timingBucket: "AFTER_21", pendingReason: null };
    return { sla: "LATE", timingBucket: "AFTER_21", pendingReason: null };
  }

  if (operationalStatus === "DELAYED") {
    // "Demorado" confirmado por el propio texto de estado -> SLA_FAIL
    // siempre, independientemente de la hora (evidencia explícita de la
    // fuente, no inferida por corte horario).
    return { sla: "LATE", timingBucket: timingBucketFor(hasHour, hour, minute), pendingReason: null };
  }

  if (operationalStatus === "ABSENT" || operationalStatus === "RESCHEDULED") {
    // No afectan el SLA general en esta iteración (se reservan para SLA
    // por zona más adelante, fuera de este alcance).
    return { sla: "EXCLUDED", timingBucket: timingBucketFor(hasHour, hour, minute), pendingReason: null };
  }

  if (operationalStatus === "CANCELLED" || operationalStatus === "REJECTED") {
    return { sla: "EXCLUDED", timingBucket: null, pendingReason: null };
  }

  // IN_PROGRESS / UNKNOWN: sin resultado final disponible en el modelo
  // legacy actual (ver auditoría arriba). Nunca se convierten en LATE.
  return { sla: "PENDING", timingBucket: timingBucketFor(hasHour, hour, minute), pendingReason: "NO_FINAL_RESULT" };
}

// Grupos consultables vía `slaDetail` (drill-down EXACTO, no aproximado):
// cada predicado opera sobre una fila ya anotada con
// {operationalStatus, sla, timingBucket}.
const SLA_DETAIL_GROUPS = {
  elite: (row) => row.sla === "ELITE",
  onTime: (row) => row.sla === "ON_TIME",
  ok: (row) => row.sla === "ELITE" || row.sla === "ON_TIME",
  late: (row) => row.sla === "LATE",
  absentBefore21: (row) => row.operationalStatus === "ABSENT" && row.timingBucket === "BEFORE_21",
  absentAfter21: (row) => row.operationalStatus === "ABSENT" && row.timingBucket === "AFTER_21",
  rescheduledBefore21: (row) => row.operationalStatus === "RESCHEDULED" && row.timingBucket === "BEFORE_21",
  rescheduledAfter21: (row) => row.operationalStatus === "RESCHEDULED" && row.timingBucket === "AFTER_21",
  cancelled: (row) => row.operationalStatus === "CANCELLED",
  rejected: (row) => row.operationalStatus === "REJECTED",
  pending: (row) => row.sla === "PENDING",
};

module.exports = {
  ELITE_CUTOFF_MINUTES,
  LATE_CUTOFF_MINUTES,
  classifySla,
  SLA_DETAIL_GROUPS,
};
