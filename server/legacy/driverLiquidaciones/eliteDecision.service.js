// Premio Elite — función de dominio pura (ver informe "LYNX — Fase 1.5.1/
// 1.5.2/1.5.3/1.5.4"). Separa explícitamente tres responsabilidades que
// hoy conviven en una sola función (classifyEliteRow/buildDayRowsFromRaw,
// ver driverDailyPerformance.service.js):
//
//   Operational Fact  ->  Elite Decision  ->  Economic Result
//
// Este archivo es EXCLUSIVAMENTE la capa del medio. No consulta
// PostgreSQL, no conoce legacy.envios, no conoce Delivery, no conoce
// Snapshot, no conoce Express/HTTP, no persiste nada, no calcula plata
// (elite_bonus/base_price/final_price son responsabilidad de quien
// consuma el resultado de acá, cruzándolo con la tarifa). Es pura y
// determinística: mismo input, mismo output, siempre — puede ejecutarse
// tanto sobre hechos de un día abierto (calculados en vivo) como sobre
// hechos ya congelados en un Snapshot cerrado, sin que la función note la
// diferencia (ese es justamente el objetivo: OPEN DAY == CLOSED DAY en
// términos de contrato de entrada).
//
// TODAVÍA NO está integrada a buildDayRowsFromRaw (ver informe, paso 4 de
// la secuencia) — este archivo se valida aislado primero.

// Las 8 categorías que ya expone classifyOperationalStatus
// (performance.statusBreakdown.js) — acá no se vuelve a interpretar texto
// crudo ("Entregado", "Nadie", etc.), se asume que operational_status en
// cada OperationalFact YA llegó normalizado por esa función. Ver sección
// "IMPORTANTE: normalización antes de Elite" del informe: la frontera es
// raw status -> classifyOperationalStatus -> OperationalFact -> acá.

const HOUR_WINDOW_START = 21; // >=21 dejan de ser elegibles / empiezan a contar
const HOUR_WINDOW_LATE_END = 23; // >=23 es descalificador duro
const LATE_EXCEPTION_TOLERANCE = 2; // hasta 2 excepciones tardías se toleran; la 3ra descalifica

const ELITE_STATUS = {
  AWARDED: "AWARDED",
  LOST: "LOST",
  NOT_ELIGIBLE: "NOT_ELIGIBLE",
  TURBO: "TURBO",
};

// Textos estables de reason — nunca dependen del orden en que ocurrieron
// los hechos dentro del día (ver decisión del informe: "no necesitamos
// establecer precedencia cronológica entre varios incumplimientos").
const REASON = {
  // Verdad INDIVIDUAL de un candidato exitoso (ver auditoría "LYNX —
  // Aura Flex / Elite individual vs pérdida global"): antes este caso
  // devolvía reason=null porque nunca se mostraba — calculateEliteForDay
  // pisaba el reason individual con el motivo del día cuando el día se
  // perdía (ver más abajo, Etapa C). Ahora el candidato SIEMPRE conserva
  // este texto, gane o pierda el día — lo que cambia según el resultado
  // del día es únicamente el campo económico (awarded/elite_bonus), nunca
  // este reason.
  DELIVERED_PRE_21: "Entregado antes de las 21:00",
  DELIVERED_21_23: "Entregado entre las 21:00 y las 22:59",
  DELIVERED_POST_23: "Entregado después de las 23:00",
  ABSENT_PRE_21: "Nadie en el domicilio antes de las 21:00",
  ABSENT_21_23: "Nadie en el domicilio entre las 21:00 y las 22:59",
  ABSENT_POST_23: "Nadie en el domicilio después de las 23:00",
  RESCHEDULED_PRE_21: "Reprogramado antes de las 21:00",
  RESCHEDULED_21_23: "Reprogramado entre las 21:00 y las 22:59",
  RESCHEDULED_POST_23: "Reprogramado después de las 23:00",
  DELAYED: "Demorado",
  DELAYED_NO_TIMESTAMP: "Demorado, sin hora de estado válida",
  IN_PROGRESS: "En camino (sin resolución) al cierre de la jornada",
  UNKNOWN: "Estado no clasificado (UNKNOWN) — requiere revisión, no penaliza",
  CANCELLED: "Envío cancelado",
  REJECTED: "Envío rechazado",
  NO_TIMESTAMP: "Sin hora de estado válida — no se pudo evaluar",
  // Texto actualizado (ver "LYNX — Cierre definitivo Elite/Snapshot
  // 06/10", punto 2): ya no dice "entre las 21:00 y las 22:59" — ahora
  // Nadie/Reprogramado cuentan igual sin importar la hora exacta (ver
  // ABSENT/RESCHEDULED arriba, ya no escalan por hora).
  LATE_EXCEPTION_COUNT: `Más de ${LATE_EXCEPTION_TOLERANCE} excepciones tardías (Nadie/Reprogramado después de las 21:00) ese día`,
};

// Clasificación interna de UN Delivery — transitoria, nunca se persiste
// (ver informe, sección 24 "Etapa A"). `candidate` decide si PUEDE ganar
// el premio; `lateException`/`hardDisqualifier` deciden si PARTICIPA de
// penalizar a los demás envíos del mismo driver/día; `excludedFromGlobal`
// marca que, aunque el hecho en sí calificaría como excepción/descalificador,
// el origen (Directo/TN) lo excluye de poder afectar a otros envíos — su
// propio resultado individual no cambia por esto.
function classifyDelivery(fact, excludedOrigins) {
  const isExcludedOrigin = excludedOrigins.has(fact.origen);

  if (fact.is_turbo) {
    // Turbo queda completamente fuera de Same Day Elite: ni candidato, ni
    // cuenta, ni descalifica — en ningún horario, en ningún estado.
    return { candidate: false, lateException: false, hardDisqualifier: false, reason: null, isTurbo: true };
  }

  const hour = fact.status_hour;
  const hasHour = hour !== null && hour !== undefined;

  switch (fact.operational_status) {
    case "DELIVERED": {
      if (!hasHour) return result(false, false, false, REASON.NO_TIMESTAMP);
      if (hour < HOUR_WINDOW_START) return result(true, false, false, REASON.DELIVERED_PRE_21); // candidato
      if (hour < HOUR_WINDOW_LATE_END) return result(false, false, false, REASON.DELIVERED_21_23);
      // R3: hard disqualifier salvo origen excluido (decisión 10: un
      // origen excluido "no puede disparar post23_global_disqualification"
      // — se aplica igual acá que en ABSENT/RESCHEDULED>=23).
      return isExcludedOrigin
        ? result(false, false, false, REASON.DELIVERED_POST_23)
        : result(false, false, true, REASON.DELIVERED_POST_23);
    }
    // ABSENT/RESCHEDULED nunca descalifican individualmente por su propia
    // hora (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto 2 —
    // decisión explícita del producto, confirmada): un Nadie/Reprogramado
    // es SIEMPRE una excepción tardía (cuenta hacia LATE_EXCEPTION_TOLERANCE),
    // nunca un hardDisqualifier, sin importar si ocurre a las 21:05 o a
    // las 23:55. ANTES de este cambio, hour>=23 escalaba a hardDisqualifier
    // — eso se retira a propósito: ya NO es la hora de ESTE hecho la que
    // decide "sin resolución al cierre", es el hecho VIGENTE al cutoff de
    // las 23:00 (resuelto aguas arriba por resolveEliteOperationalFact,
    // ver operationalCloseResolver.js) — si a las 23:00 el envío seguía
    // sin resolución real, el fact que llega hasta acá es IN_PROGRESS/
    // UNKNOWN (que SÍ sigue siendo hardDisqualifier, sin cambios abajo),
    // nunca un ABSENT/RESCHEDULED con hora tardía. Un ABSENT/RESCHEDULED
    // que SÍ llega hasta acá con hour>=23 solo puede ser el fallback de
    // evidencia insuficiente (ver resolveEliteOperationalFact) — y tampoco
    // ahí debe descalificar por su sola hora.
    case "ABSENT": {
      if (!hasHour) return result(false, false, false, REASON.NO_TIMESTAMP);
      if (hour < HOUR_WINDOW_START) return result(false, false, false, REASON.ABSENT_PRE_21);
      return isExcludedOrigin
        ? result(false, false, false, REASON.ABSENT_21_23)
        : result(false, true, false, REASON.ABSENT_21_23);
    }
    case "RESCHEDULED": {
      if (!hasHour) return result(false, false, false, REASON.NO_TIMESTAMP);
      if (hour < HOUR_WINDOW_START) return result(false, false, false, REASON.RESCHEDULED_PRE_21);
      return isExcludedOrigin
        ? result(false, false, false, REASON.RESCHEDULED_21_23)
        : result(false, true, false, REASON.RESCHEDULED_21_23);
    }
    case "DELAYED": {
      // Decisión cerrada en el informe: timestamp válido -> descalificador
      // duro (salvo origen excluido — mismo criterio que el resto de los
      // descalificadores duros); sin timestamp válido -> no descalifica
      // automáticamente (auditable).
      if (!hasHour) return result(false, false, false, REASON.DELAYED_NO_TIMESTAMP);
      return isExcludedOrigin
        ? result(false, false, false, REASON.DELAYED)
        : result(false, false, true, REASON.DELAYED);
    }
    case "IN_PROGRESS": {
      // Mismo criterio: un origen excluido no puede dejar a su Driver "en
      // camino sin resolución" y arrastrar a los demás envíos same-day.
      return isExcludedOrigin
        ? result(false, false, false, REASON.IN_PROGRESS)
        : result(false, false, true, REASON.IN_PROGRESS);
    }
    case "UNKNOWN": {
      // Nunca descalifica automáticamente — Lynx no pudo clasificar el
      // hecho, no es justo penalizar al conductor por eso. Auditable vía
      // el propio reason.
      return result(false, false, false, REASON.UNKNOWN);
    }
    case "CANCELLED": {
      return result(false, false, false, REASON.CANCELLED);
    }
    case "REJECTED": {
      return result(false, false, false, REASON.REJECTED);
    }
    default: {
      // Defensivo: operational_status fuera de las 8 categorías conocidas
      // no debería llegar nunca (lo garantiza classifyOperationalStatus
      // aguas arriba) — si pasara, se trata igual que UNKNOWN: nunca
      // penaliza automáticamente.
      return result(false, false, false, REASON.UNKNOWN);
    }
  }
}

function result(candidate, lateException, hardDisqualifier, reason) {
  return { candidate, lateException, hardDisqualifier, reason, isTurbo: false };
}

// calculateEliteForDay — función de dominio pura.
//
// Input: OperationalFact[] — TODOS los Deliveries de un mismo
// (driver_id, operational_day). La función no agrupa por driver/día: es
// responsabilidad de quien la llama pasarle un grupo ya homogéneo (ver
// informe, nota de precondición). excludedOrigins es el mismo concepto que
// hoy vive en ELITE_DISQUALIFY_EXCLUDED_ORIGINS
// (driverDailyPerformance.service.js) — se recibe como parámetro, no se
// hardcodea acá, para que esta función no conozca ninguna lista de
// negocio específica.
//
// Output: { decisions, day }, donde:
//   decisions = Map<lightdata_id, EliteDecision>, con
//     EliteDecision = { eligible, awarded, status, reason, isCausante }.
//     `reason` acá es SIEMPRE la verdad INDIVIDUAL de ese Delivery puntual
//     (qué le pasó A ÉL) — nunca el motivo por el que el DÍA perdió. Un
//     candidato exitoso (DELIVERED<21) conserva REASON.DELIVERED_PRE_21 e
//     `isCausante=false` incluso cuando el día se pierde por OTRO envío:
//     lo único que cambia para él es `awarded`/`status`/el bonus económico
//     que calcule quien consuma este resultado (ver auditoría "LYNX — Aura
//     Flex / Elite individual vs pérdida global" — antes esta función
//     pisaba `reason` con el motivo del día, acá está el fix).
//   day = { disqualified, reason, causanteIds, lateExceptionIds }.
//     `reason`/`causanteIds` son null/[] si el día no se perdió.
//     `causanteIds` lista TODOS los lightdata_id con hardDisqualifier=true
//     (no solo el primero — puede haber varios causantes reales el mismo
//     día) — distinto de `reason`, que sigue siendo estable/el primero
//     encontrado (ver comentario original de dayDisqualifyReason) porque
//     un día solo tiene UN texto de motivo a mostrar, pero puede tener
//     varios responsables. `lateExceptionIds` (ver "LYNX — Cierre
//     definitivo Elite/Snapshot 06/10", punto 6E): lista TODOS los
//     lightdata_id con lateException=true (Nadie/Reprogramado post21,
//     cualquier hora) — necesario para poder mostrar "cuáles fueron las
//     excepciones" cuando el día se pierde por CANTIDAD
//     (LATE_EXCEPTION_COUNT) en vez de por un hardDisqualifier real: esas
//     filas nunca entran a `causanteIds` (individualmente nunca son
//     "causante", son Regular) pero sí son la evidencia del conjunto.
function calculateEliteForDay(facts, { excludedOrigins = new Set() } = {}) {
  const classifications = facts.map((fact) => ({ fact, classification: classifyDelivery(fact, excludedOrigins) }));

  // Etapa B — agregación driver/día. El input ya se asume homogéneo en
  // driver_id/operational_day (precondición de la función); igual no hace
  // falta separar por driver acá porque quien llama ya garantiza eso.
  let hasHardDisqualifier = false;
  let dayDisqualifyReason = null; // el PRIMERO encontrado en el orden del input — estable, no es una regla de precedencia cronológica nueva, solo determinismo respecto del orden recibido.
  let lateExceptionCount = 0;
  const causanteIds = [];
  const lateExceptionIds = [];

  for (const { fact, classification } of classifications) {
    if (classification.hardDisqualifier) {
      causanteIds.push(fact.lightdata_id);
      if (!hasHardDisqualifier) {
        hasHardDisqualifier = true;
        dayDisqualifyReason = classification.reason;
      }
    }
    if (classification.lateException) {
      lateExceptionCount += 1;
      lateExceptionIds.push(fact.lightdata_id);
    }
  }

  const exceedsLateExceptionTolerance = lateExceptionCount > LATE_EXCEPTION_TOLERANCE;
  const dayDisqualified = hasHardDisqualifier || exceedsLateExceptionTolerance;
  const finalDisqualifyReason = hasHardDisqualifier ? dayDisqualifyReason : REASON.LATE_EXCEPTION_COUNT;

  // Etapa C — resolución final por Delivery. `reason` es siempre
  // classification.reason (la verdad individual) — el resultado del día
  // (dayDisqualified/finalDisqualifyReason) solo decide awarded/status acá
  // adentro, nunca el texto que describe qué le pasó a ESTE Delivery.
  const decisions = new Map();
  for (const { fact, classification } of classifications) {
    const isCausante = classification.hardDisqualifier === true;
    const isLateException = classification.lateException === true;
    if (classification.isTurbo) {
      decisions.set(fact.lightdata_id, { eligible: false, awarded: false, status: ELITE_STATUS.TURBO, reason: null, isCausante: false, isLateException: false });
      continue;
    }
    if (!classification.candidate) {
      decisions.set(fact.lightdata_id, {
        eligible: false,
        awarded: false,
        status: ELITE_STATUS.NOT_ELIGIBLE,
        reason: classification.reason,
        isCausante,
        isLateException,
      });
      continue;
    }
    if (dayDisqualified) {
      decisions.set(fact.lightdata_id, {
        eligible: true,
        awarded: false,
        status: ELITE_STATUS.LOST,
        reason: classification.reason, // verdad individual — NUNCA finalDisqualifyReason acá
        isCausante,
        isLateException,
      });
      continue;
    }
    decisions.set(fact.lightdata_id, { eligible: true, awarded: true, status: ELITE_STATUS.AWARDED, reason: classification.reason, isCausante, isLateException });
  }

  const day = {
    disqualified: dayDisqualified,
    reason: dayDisqualified ? finalDisqualifyReason : null,
    lateExceptionIds,
    causanteIds,
  };

  return { decisions, day };
}

module.exports = {
  calculateEliteForDay,
  ELITE_STATUS,
  REASON,
  HOUR_WINDOW_START,
  HOUR_WINDOW_LATE_END,
  LATE_EXCEPTION_TOLERANCE,
};
