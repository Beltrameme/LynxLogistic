// Orquestación + reglas de negocio de Performance operativa admin.
// Fuente de datos: EXCLUSIVAMENTE legacy.envios (no se combina con
// public.deliveries — hay solapamiento entre ambos universos y mezclarlos
// produciría doble conteo, ver auditoría de Delivery/Tariffs/Financials).
const repository = require("./performance.repository");
const { resolvePeriod, parseFechaEstado, addDaysToKey, argentinaTodayDate, formatDateKey } = require("./performance.periods");
const { classifyEstado } = require("./performance.classification");
const { classifyShippingUniverse, matchesShippingType } = require("./performance.shipping");
const {
  STATUS_KEYS,
  STATUS_DETAIL_GROUPS,
  classifyOperationalStatus,
} = require("./performance.statusBreakdown");
const { classifySla, SLA_DETAIL_GROUPS } = require("./performance.sla");
// Mismo set que ya excluye Directo/TN del Premio Elite (ver auditoría "LYNX
// — Auditoría integral pre-liquidación", sección 3): Performance por Driver
// usa SU PROPIA clasificación de incidencia preexistente (classifyEstado,
// más simple que calculateEliteForDay) — no se unifican los dos motores acá,
// solo se separa el MISMO conteo de incidencias que ya calculaba este
// archivo, por origen, reusando el único set de exclusión que ya existe en
// el repo. Ningún motor nuevo, ninguna clasificación nueva.
const { ELITE_DISQUALIFY_EXCLUDED_ORIGINS } = require("../driverLiquidaciones/driverDailyPerformance.service");

const MAX_UNKNOWN_SHIPPING_EXAMPLES = 20;
const MAX_UNKNOWN_STATUS_EXAMPLES = 20;
const DEFAULT_STATUS_DETAIL_LIMIT = 50;

// STATUS_KEYS ("DELIVERED", ...) -> nombre de campo del DTO (camelCase).
const STATUS_BREAKDOWN_FIELD = {
  DELIVERED: "delivered",
  ABSENT: "absent",
  RESCHEDULED: "rescheduled",
  DELAYED: "delayed",
  CANCELLED: "cancelled",
  REJECTED: "rejected",
  IN_PROGRESS: "inProgress",
  UNKNOWN: "unknown",
};

// Fila de detalle SIN financials — solo lo operativo que pidió la sección 7.
function toDetailRow(row) {
  return {
    numero_tracking: row.numero_tracking || null,
    cliente: row.nombre_fantasia || row.razon_social || null,
    cadete: row.cadete || null,
    estado: row.estado || null,
    fecha_estado: row.fecha_estado || null,
    zona: row.zonas || row.zona || null,
    origen: row.origen || null,
  };
}

const SUGGESTED_QUERIES = [
  "SELECT estado, estado_ml, COUNT(*) AS cantidad FROM legacy.envios GROUP BY estado, estado_ml ORDER BY cantidad DESC;",
  "SELECT DISTINCT estado, estado_ml FROM legacy.envios WHERE estado ILIKE '%anul%' OR estado_ml ILIKE '%anul%' OR estado ILIKE '%cancel%' OR estado_ml ILIKE '%cancel%';",
  "SELECT fecha_estado, COUNT(*) FROM legacy.envios WHERE fecha_estado IS NOT NULL AND fecha_estado !~ '^\\d{4}-\\d{2}-\\d{2}' AND fecha_estado !~ '^\\d{1,2}[/-]\\d{1,2}[/-]\\d{4}' GROUP BY fecha_estado ORDER BY 2 DESC LIMIT 50;",
];

function safeRate(numerator, denominator) {
  if (!denominator) return 0;
  return Math.round((numerator / denominator) * 10000) / 10000; // 4 decimales -> el front lo formatea a %
}

// Única función que decide, para UNA fila de `legacy.envios`, si entra en
// un período dado y cómo se clasifica (delivered/incident/antes-después de
// 21). Repository, controller y service comparten esta misma semántica de
// fecha: el prefiltro SQL (performance.repository.js) solo AMPLÍA de más
// (nunca decide de menos), y esta función es la que siempre tiene la
// última palabra sobre inclusión exacta — para "día anterior", "semana
// actual", "semana anterior" Y "rango personalizado" por igual, sin una
// segunda implementación paralela para custom.
function classifyEnvioRow(row, fromKey, toKey) {
  const parsed = parseFechaEstado(row.fecha_estado);
  if (!parsed) {
    return { included: false, unparseable: true, row: null };
  }
  if (parsed.dateKey < fromKey || parsed.dateKey > toKey) {
    return { included: false, unparseable: false, row: null };
  }

  const classification = classifyEstado(row.estado, row.estado_ml);
  const hasHour = parsed.hour !== null;
  // Regla única en todo el módulo: "antes de 21" es fecha_estado < 21:00:00
  // exacto. 21:00 en punto NO cuenta como antes, y tampoco se cuenta dos veces.
  const before21 = classification.delivered && hasHour && parsed.hour < 21;
  const after21 = classification.delivered && hasHour && parsed.hour >= 21;

  return {
    included: true,
    unparseable: false,
    row: {
      ...row,
      dateKey: parsed.dateKey,
      hour: parsed.hour,
      minute: hasHour ? parsed.minute : null,
      hasHour,
      ...classification,
      before21,
      after21,
    },
  };
}

async function getAdminPerformance(
  periodKey,
  customRange,
  shippingType = "all",
  statusDetailRequest = null,
  slaDetailRequest = null
) {
  const period = resolvePeriod(periodKey, customRange);
  const { from: fromKey, to: toKey } = period;
  // "Hoy" en Argentina: cualquier fila de este día se considera un día NO
  // cerrado (ver performance.sla.js) — Performance es una vista histórica,
  // no Torre de Control.
  const todayKey = formatDateKey(argentinaTodayDate());

  // Margen de 2/3 días para el prefiltro SQL (ver repository) — el recorte
  // exacto pasa acá abajo, por fila, con el parser tolerante a formato.
  const bufferFrom = addDaysToKey(fromKey, -2);
  const bufferToExclusive = addDaysToKey(toKey, 3);

  // legacy.envios es la fuente de datos real de este módulo: si falla acá,
  // el error debe propagarse (no hay Performance sin eso).
  const envioRows = await repository.fetchEnviosForWindow(bufferFrom, bufferToExclusive);

  // Pipeline: filtrar período -> clasificar universo -> aplicar shippingType
  // -> clasificar resultado (ya viene de classifyEnvioRow) -> métricas.
  // `inPeriodAll` son TODAS las filas del período, sin importar shippingType
  // (universo Flex/Turbo/No Flex/Unknown ya resuelto por fila) — de ahí sale
  // `shippingDistribution`, que reconcilia siempre contra el total del
  // período, sea cual sea el filtro pedido. `inPeriod` es el subconjunto que
  // realmente entra a agregaciones/incidencias: filtrar ACÁ, antes de esas
  // agregaciones, es lo que garantiza que un DEMORADO de un universo no
  // contamine las métricas de otro.
  const inPeriodAll = [];
  let unparseableDatesInWindow = 0;
  const shippingCounts = { flexNormal: 0, flexTurbo: 0, nonFlex: 0, unknown: 0 };
  const unknownShippingExamples = [];

  for (const row of envioRows) {
    const result = classifyEnvioRow(row, fromKey, toKey);
    if (result.unparseable) {
      unparseableDatesInWindow += 1; // sin fecha_estado confiable no se puede ubicar en el período
      continue;
    }
    if (!result.included) continue;

    const shipping = classifyShippingUniverse(row);
    if (shipping.universe === "FLEX" && shipping.mode === "FLEX_TURBO") {
      shippingCounts.flexTurbo += 1;
    } else if (shipping.universe === "FLEX") {
      shippingCounts.flexNormal += 1;
    } else if (shipping.universe === "NON_FLEX") {
      shippingCounts.nonFlex += 1;
    } else {
      shippingCounts.unknown += 1;
      if (unknownShippingExamples.length < MAX_UNKNOWN_SHIPPING_EXAMPLES) {
        unknownShippingExamples.push({
          numero_tracking: row.numero_tracking || null,
          origen: row.origen || null,
          metodo_envio: row.metodo_envio || null,
        });
      }
    }

    inPeriodAll.push({ ...result.row, shippingUniverse: shipping.universe, shippingMode: shipping.mode });
  }

  const inPeriod = inPeriodAll.filter((row) =>
    matchesShippingType({ universe: row.shippingUniverse, mode: row.shippingMode }, shippingType)
  );

  // --- Desglose operacional granular (statusBreakdown) ---
  // Dimensión SEPARADA de antes/después de 21 (esa sigue siendo pura hora,
  // ver `before21`/`after21` de classifyEnvioRow, sin tocar). Se calcula
  // sobre `inPeriod` (ya filtrado por shippingType), así que "328 no
  // clasificados" al mirar Flex se desglosa exactamente en lo que ese
  // filtro está mostrando, no en el total general.
  const statusAgg = {};
  for (const key of STATUS_KEYS) {
    statusAgg[key] = { count: 0, before21: 0, after21: 0, withoutHour: 0 };
  }
  const unknownStatusExamples = [];

  // --- SLA (dimensión separada, ver performance.sla.js) ---
  let eliteCount = 0;
  let onTimeCount = 0;
  let deliveredLateCount = 0;
  let confirmedDelayedCount = 0;
  let absentBefore21 = 0;
  let absentAfter21 = 0;
  let rescheduledBefore21 = 0;
  let rescheduledAfter21 = 0;
  let cancelledCount = 0;
  let rejectedCount = 0;
  let pendingInProgress = 0;
  let pendingUnknown = 0;
  let pendingCurrentDayCount = 0;
  let pendingOther = 0; // DELIVERED sin hora confiable (NO_HOUR) — 0 en el dataset auditado, se mantiene por completitud

  for (const row of inPeriod) {
    const { status } = classifyOperationalStatus(row.estado, row.estado_ml);
    row.operationalStatus = status; // usado también por el drill-down (statusDetail/slaDetail) más abajo
    const bucket = statusAgg[status];
    bucket.count += 1;
    if (!row.hasHour) bucket.withoutHour += 1;
    else if (row.hour < 21) bucket.before21 += 1;
    else bucket.after21 += 1;

    if (status === "UNKNOWN" && unknownStatusExamples.length < MAX_UNKNOWN_STATUS_EXAMPLES) {
      unknownStatusExamples.push({
        numero_tracking: row.numero_tracking || null,
        estado: row.estado || null,
        estado_ml: row.estado_ml || null,
      });
    }

    const slaResult = classifySla(row, todayKey);
    row.sla = slaResult.sla;
    row.timingBucket = slaResult.timingBucket;
    row.pendingReason = slaResult.pendingReason;

    if (slaResult.pendingReason === "CURRENT_DAY_NOT_CLOSED") {
      pendingCurrentDayCount += 1;
    } else if (row.sla === "ELITE") {
      eliteCount += 1;
    } else if (row.sla === "ON_TIME") {
      onTimeCount += 1;
    } else if (row.sla === "LATE") {
      if (status === "DELAYED") confirmedDelayedCount += 1;
      else deliveredLateCount += 1;
    } else if (row.sla === "EXCLUDED") {
      if (status === "ABSENT") {
        if (row.timingBucket === "BEFORE_21") absentBefore21 += 1;
        else absentAfter21 += 1;
      } else if (status === "RESCHEDULED") {
        if (row.timingBucket === "BEFORE_21") rescheduledBefore21 += 1;
        else rescheduledAfter21 += 1;
      } else if (status === "CANCELLED") {
        cancelledCount += 1;
      } else if (status === "REJECTED") {
        rejectedCount += 1;
      }
    } else if (row.sla === "PENDING") {
      if (status === "IN_PROGRESS") pendingInProgress += 1;
      else if (status === "UNKNOWN") pendingUnknown += 1;
      else pendingOther += 1;
    }
  }

  const slaEligible = eliteCount + onTimeCount + deliveredLateCount + confirmedDelayedCount;
  const slaOk = eliteCount + onTimeCount;
  const slaFailed = deliveredLateCount + confirmedDelayedCount;
  const pendingTotal = pendingInProgress + pendingUnknown + pendingCurrentDayCount + pendingOther;

  // Drill-down opcional (statusDetail = operationalStatus, slaDetail = SLA
  // exacto): mismas filas de `inPeriod`, sin query extra a la DB (ya están
  // en memoria). Nunca incluyen columnas financieras (ver toDetailRow).
  let statusDetail = null;
  if (statusDetailRequest) {
    const targetStatuses = STATUS_DETAIL_GROUPS[statusDetailRequest.group];
    const matchingRows = inPeriod.filter((row) => targetStatuses.includes(row.operationalStatus));
    const limit = statusDetailRequest.limit ?? DEFAULT_STATUS_DETAIL_LIMIT;
    const offset = statusDetailRequest.offset ?? 0;
    statusDetail = {
      group: statusDetailRequest.group,
      total: matchingRows.length,
      limit,
      offset,
      rows: matchingRows.slice(offset, offset + limit).map(toDetailRow),
    };
  }

  let slaDetail = null;
  if (slaDetailRequest) {
    const predicate = SLA_DETAIL_GROUPS[slaDetailRequest.group];
    const matchingRows = inPeriod.filter(predicate);
    const limit = slaDetailRequest.limit ?? DEFAULT_STATUS_DETAIL_LIMIT;
    const offset = slaDetailRequest.offset ?? 0;
    slaDetail = {
      group: slaDetailRequest.group,
      total: matchingRows.length,
      limit,
      offset,
      rows: matchingRows.slice(offset, offset + limit).map(toDetailRow),
    };
  }

  const total = inPeriod.length;
  const deliveredCount = inPeriod.filter((r) => r.delivered).length;
  const before21Count = inPeriod.filter((r) => r.before21).length;
  const after21Count = inPeriod.filter((r) => r.after21).length;
  const deliveredWithoutReliableHour = inPeriod.filter((r) => r.delivered && !r.hasHour).length;

  // --- Agregación por driver (cadete) — exclusivamente operacional.
  // Performance no calcula ni depende de bonus/tarifas/liquidaciones (ver
  // informe de la iteración de boundary): eso es dominio de
  // Financials/Liquidaciones, no de este módulo.
  const driverAgg = new Map();
  function getDriverBucket(cadete) {
    if (!driverAgg.has(cadete)) {
      driverAgg.set(cadete, {
        cadete,
        deliveries: 0,
        delivered: 0,
        before21: 0,
        after21: 0,
        incidents: 0,
        incidentsFlex: 0,
        incidentsOther: 0,
        delayed: 0,
      });
    }
    return driverAgg.get(cadete);
  }

  for (const row of inPeriod) {
    const cadete = String(row.cadete || "").trim();
    if (!cadete) continue;
    const bucket = getDriverBucket(cadete);
    bucket.deliveries += 1;
    if (row.delivered) bucket.delivered += 1;
    if (row.before21) bucket.before21 += 1;
    if (row.after21) bucket.after21 += 1;
    if (row.incident) {
      bucket.incidents += 1;
      // Flex vs Otras (ver auditoría, sección 2/3): Directo/TN nunca
      // participan de Elite — se separan acá con el mismo criterio, para
      // que Performance no mezcle universos igual que Liquidaciones >
      // Choferes. No es una reclasificación nueva: es el mismo `incident`
      // de siempre, partido por `origen`.
      if (ELITE_DISQUALIFY_EXCLUDED_ORIGINS.has(row.origen)) bucket.incidentsOther += 1;
      else bucket.incidentsFlex += 1;
    }
    if (row.delayed) bucket.delayed += 1;
  }

  const driverRows = [...driverAgg.values()].map((bucket) => ({
    cadete: bucket.cadete,
    deliveries: bucket.deliveries,
    delivered: bucket.delivered,
    before21: bucket.before21,
    after21: bucket.after21,
    before21Rate: safeRate(bucket.before21, bucket.delivered),
    incidents: bucket.incidents,
    incidentsFlex: bucket.incidentsFlex,
    incidentsOther: bucket.incidentsOther,
    delayed: bucket.delayed,
  }));

  // Orden inicial: peor performance primero, por tasa objetiva de "antes de
  // 21" sobre entregados (no se inventa un score compuesto). El frontend
  // puede reordenar por columna sobre este mismo array.
  driverRows.sort((a, b) => a.before21Rate - b.before21Rate);

  // --- Cliente / Store (agrupado por nombre_fantasia legacy) ---
  const clientAgg = new Map();
  for (const row of inPeriod) {
    const client = String(row.nombre_fantasia || row.razon_social || "").trim() || "Sin cliente";
    if (!clientAgg.has(client)) {
      clientAgg.set(client, { client, deliveries: 0, delivered: 0, before21: 0, incidents: 0 });
    }
    const bucket = clientAgg.get(client);
    bucket.deliveries += 1;
    if (row.delivered) bucket.delivered += 1;
    if (row.before21) bucket.before21 += 1;
    if (row.incident) bucket.incidents += 1;
  }
  const clientRows = [...clientAgg.values()]
    .map((b) => ({
      ...b,
      deliveredRate: safeRate(b.delivered, b.deliveries),
      before21Rate: safeRate(b.before21, b.delivered),
    }))
    .sort((a, b) => a.deliveredRate - b.deliveredRate);

  // --- Zona: texto crudo, sin forzar CABA/GBA1/GBA2/GBA3 (esa
  // clasificación vive en tariff_postal_codes del esquema "current" y esta
  // tarea prohíbe combinar legacy+current). Prioriza `zonas` (el campo que
  // sí llena la sincronización de Lightdata) y cae a `zona` (singular,
  // solo poblado en filas cargadas manualmente antes de Lightdata) cuando
  // el primero viene vacío.
  const zoneAgg = new Map();
  for (const row of inPeriod) {
    const zone = String(row.zonas || row.zona || "").trim() || "Sin zona";
    if (!zoneAgg.has(zone)) {
      zoneAgg.set(zone, { zone, deliveries: 0, delivered: 0, before21: 0, incidents: 0 });
    }
    const bucket = zoneAgg.get(zone);
    bucket.deliveries += 1;
    if (row.delivered) bucket.delivered += 1;
    if (row.before21) bucket.before21 += 1;
    if (row.incident) bucket.incidents += 1;
  }
  const zoneRows = [...zoneAgg.values()]
    .map((b) => ({
      ...b,
      deliveredRate: safeRate(b.delivered, b.deliveries),
      before21Rate: safeRate(b.before21, b.delivered),
    }))
    .sort((a, b) => b.deliveries - a.deliveries);

  return {
    period,
    shippingType,
    shippingDistribution: {
      flexNormal: shippingCounts.flexNormal,
      flexTurbo: shippingCounts.flexTurbo,
      nonFlex: shippingCounts.nonFlex,
      unknown: shippingCounts.unknown,
      total: inPeriodAll.length,
    },
    summary: {
      total,
      before21: before21Count,
      before21Rate: safeRate(before21Count, deliveredCount),
      after21: after21Count,
      after21Rate: safeRate(after21Count, deliveredCount),
      deliveredWithoutReliableHour,
      driversBelowTarget: {
        count: null,
        thresholdDefined: false,
        reason: "No existe un objetivo operativo por driver confirmado por el negocio todavía.",
      },
      clientsBelowTarget: {
        count: null,
        thresholdDefined: false,
        reason: "No existe un objetivo operativo por cliente confirmado por el negocio todavía.",
      },
    },
    // --- SLA general del día cerrado (reemplaza la vieja semántica
    // correct/incorrect: ver informe de la iteración). Denominador de
    // `rate` y de `elite.rate`: SOLO el universo evaluable (`eligible` =
    // ELITE+ON_TIME+LATE), nunca el total bruto — Nadie/Reprogramado/
    // Cancelado/Rechazado/En curso/Unknown/día-no-cerrado quedan afuera de
    // numerador y denominador por diseño (secciones 4-10 del pedido).
    sla: {
      eligible: slaEligible,
      ok: slaOk,
      failed: slaFailed,
      rate: safeRate(slaOk, slaEligible),
      excludedCurrentDay: {
        date: pendingCurrentDayCount > 0 ? todayKey : null,
        count: pendingCurrentDayCount,
      },
    },
    // Elite: mismo denominador que `sla.rate` (ver sección 15 del pedido) —
    // así "Elite %" y "SLA %" son comparables/consistentes entre sí.
    elite: {
      count: eliteCount,
      rate: safeRate(eliteCount, slaEligible),
    },
    timing: {
      deliveredElite: eliteCount,
      deliveredOnTime: onTimeCount,
      deliveredLate: deliveredLateCount,
      confirmedDelayed: confirmedDelayedCount,
    },
    absent: {
      before21: absentBefore21,
      after21: absentAfter21,
      total: absentBefore21 + absentAfter21,
    },
    rescheduled: {
      before21: rescheduledBefore21,
      after21: rescheduledAfter21,
      total: rescheduledBefore21 + rescheduledAfter21,
    },
    excluded: {
      cancelled: cancelledCount,
      rejected: rejectedCount,
    },
    // "Sin resultado final disponible" — nunca se convierten en LATE. Ver
    // auditoría de cierre legacy en performance.sla.js: sin lightdata_id/
    // last_synced_at y sin fila posterior para el mismo tracking, no hay
    // evidencia de qué pasó después del snapshot.
    pending: {
      inProgress: pendingInProgress,
      unknown: pendingUnknown,
      currentDayNotClosed: pendingCurrentDayCount,
      total: pendingTotal,
    },
    // Desglose operacional granular del universo/período/shippingType
    // actual. Reconcilia exacto contra `summary.total` (suma de las 8
    // categorías == total) — ver performance.statusBreakdown.js.
    statusBreakdown: Object.fromEntries(
      STATUS_KEYS.map((key) => {
        const bucket = statusAgg[key];
        return [
          STATUS_BREAKDOWN_FIELD[key],
          { ...bucket, rate: safeRate(bucket.count, total) },
        ];
      })
    ),
    ...(statusDetail ? { statusDetail } : {}),
    ...(slaDetail ? { slaDetail } : {}),
    drivers: driverRows,
    clients: clientRows,
    zones: zoneRows,
    dataQuality: {
      rowsFetchedInWindow: envioRows.length,
      rowsInPeriod: total,
      unparseableDatesInWindow,
      unknownStatusCount: statusAgg.UNKNOWN.count,
      unknownStatusExamples,
      unknownShippingUniverse: shippingCounts.unknown,
      unknownShippingUniverseExamples: unknownShippingExamples,
      suggestedQueries: SUGGESTED_QUERIES,
    },
  };
}

module.exports = { getAdminPerformance, classifyEnvioRow };
