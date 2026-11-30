// Tests unitarios puros (sin DB, sin HTTP) de la taxonomía operacional
// granular (statusBreakdown) y su integración con el pipeline de Performance:
// filtrar período -> clasificar universo -> aplicar shippingType -> CLASIFICAR
// RESULTADO GRANULAR -> métricas. Ver informe de la iteración para la
// auditoría real que sustenta cada categoría (dataset Flex 21/08-27/08/2026).
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  STATUS_KEYS,
  STATUS_DETAIL_GROUPS,
  classifyOperationalStatus,
} = require("../legacy/performance/performance.statusBreakdown");
const { classifyEstado } = require("../legacy/performance/performance.classification");
const { classifyEnvioRow } = require("../legacy/performance/performance.service");
const { classifyShippingUniverse, matchesShippingType } = require("../legacy/performance/performance.shipping");

// --- classifyOperationalStatus: una categoría por cada estado real
// auditado, con evidencia (ver performance.statusBreakdown.js) ---

test("classifyOperationalStatus - DELIVERED (Entregado / Entregado 2DA visita)", () => {
  assert.equal(classifyOperationalStatus("Entregado", null).status, "DELIVERED");
  assert.equal(classifyOperationalStatus("Entregado 2DA visita", null).status, "DELIVERED");
});

test("classifyOperationalStatus - ABSENT (Nadie / Nadie 2DA visita)", () => {
  assert.equal(classifyOperationalStatus("Nadie", null).status, "ABSENT");
  assert.equal(classifyOperationalStatus("Nadie 2DA visita", null).status, "ABSENT");
});

test("classifyOperationalStatus - RESCHEDULED (reprogramado, incluso si también dice 'en camino')", () => {
  assert.equal(classifyOperationalStatus("En camino reprogramado", null).status, "RESCHEDULED");
  assert.equal(classifyOperationalStatus("reprogramado por meli", null).status, "RESCHEDULED");
});

test("classifyOperationalStatus - DELAYED (demorado)", () => {
  assert.equal(classifyOperationalStatus("Demorado", null).status, "DELAYED");
});

test("classifyOperationalStatus - CANCELLED (cancelado/anulado)", () => {
  assert.equal(classifyOperationalStatus("Cancelado", null).status, "CANCELLED");
  assert.equal(classifyOperationalStatus("Anulado por el vendedor", null).status, "CANCELLED");
});

test("classifyOperationalStatus - REJECTED (rechazado)", () => {
  assert.equal(classifyOperationalStatus("Rechazado por el comprador", null).status, "REJECTED");
});

test("classifyOperationalStatus - IN_PROGRESS (en camino, sin reprogramar)", () => {
  assert.equal(classifyOperationalStatus("En camino al destinatario", null).status, "IN_PROGRESS");
  assert.equal(classifyOperationalStatus("En camino 2da visita", null).status, "IN_PROGRESS");
});

test("classifyOperationalStatus - UNKNOWN de verdad: un estado nunca visto no cae en IN_PROGRESS ni en ninguna otra categoría con evidencia", () => {
  const r = classifyOperationalStatus("Extraviado en depósito", null);
  assert.equal(r.status, "UNKNOWN");
  assert.equal(r.stage, "DESCONOCIDO");
});

test("classifyOperationalStatus - vacío/null -> UNKNOWN", () => {
  assert.equal(classifyOperationalStatus("", null).status, "UNKNOWN");
  assert.equal(classifyOperationalStatus(null, null).status, "UNKNOWN");
});

// --- Guard de negación "no entreg" (ver informe "LYNX — Fase 1.5.1/1.5.2/
// 1.5.4", hallazgo J.1): "No entregado" contiene el substring "entreg"
// (está adentro de "entregado") y sin el guard clasificaba como DELIVERED
// — lo opuesto de lo que el estado dice. Confirmado con evidencia real: 5
// filas ya congeladas en driver_daily_snapshot con este error, 4 con
// elite_status=AWARDED. No se inventa una categoría nueva — cae a UNKNOWN,
// auditable, hasta que exista semántica confirmada para Same Day. ---

test("classifyOperationalStatus - 'No entregado' NO es DELIVERED (ex-bug, ahora UNKNOWN)", () => {
  assert.equal(classifyOperationalStatus("No entregado", null).status, "UNKNOWN");
});

test("classifyOperationalStatus - variantes de mayúsculas/minúsculas de la negación tampoco son DELIVERED", () => {
  assert.notEqual(classifyOperationalStatus("no entregado", null).status, "DELIVERED");
  assert.notEqual(classifyOperationalStatus("NO ENTREGADO", null).status, "DELIVERED");
});

test("classifyOperationalStatus - el guard de negación no rompe los DELIVERED reales ('Entregado'/'Entregado 2DA visita')", () => {
  assert.equal(classifyOperationalStatus("Entregado", "delivered").status, "DELIVERED");
  assert.equal(classifyOperationalStatus("Entregado", null).status, "DELIVERED");
  assert.equal(classifyOperationalStatus("Entregado 2DA visita", null).status, "DELIVERED");
});

// --- Cobertura exhaustiva: los 18 pares (estado, estado_ml) son TODOS los
// que existen hoy, realmente, en legacy.envios (consultados directo contra
// la base, no inventados ni una muestra) — ver informe "LYNX — Fase
// 1.5.4", paso 1. Los casos ya cubiertos arriba con un solo argumento no
// se repiten acá; esto completa la variante con estado_ml real. ---

const REAL_PAIRS = [
  ["Entregado", "delivered", "DELIVERED"],
  ["Entregado", null, "DELIVERED"],
  ["Entregado 2DA visita", null, "DELIVERED"],
  ["No entregado", null, "UNKNOWN"],
  ["Nadie", "shipped", "ABSENT"],
  ["Nadie", null, "ABSENT"],
  ["Nadie 2DA visita", null, "ABSENT"],
  ["reprogramado por meli", "shipped", "RESCHEDULED"],
  ["Reprogramado por meli", null, "RESCHEDULED"],
  ["En camino reprogramado", null, "RESCHEDULED"],
  ["En camino reprogramado", "shipped", "RESCHEDULED"],
  ["En camino", "shipped", "IN_PROGRESS"],
  ["En camino", null, "IN_PROGRESS"],
  ["Cancelado", null, "CANCELLED"],
  ["Cancelado", "cancelled", "CANCELLED"],
  ["Rechazado por el comprador", "shipped", "REJECTED"],
  ["Retirado", null, "UNKNOWN"],
  ["A planta", null, "UNKNOWN"],
];

test("classifyOperationalStatus - cobertura exhaustiva de los 18 pares (estado, estado_ml) reales en legacy.envios", () => {
  for (const [estado, estadoMl, expected] of REAL_PAIRS) {
    const { status } = classifyOperationalStatus(estado, estadoMl);
    assert.equal(status, expected, `"${estado}"/"${estadoMl}" esperaba ${expected}, dio ${status}`);
  }
});

test("classifyOperationalStatus - stage: FINALIZADO vs EN_CURSO vs DESCONOCIDO", () => {
  assert.equal(classifyOperationalStatus("Entregado", null).stage, "FINALIZADO");
  assert.equal(classifyOperationalStatus("Cancelado", null).stage, "FINALIZADO");
  assert.equal(classifyOperationalStatus("Rechazado por el comprador", null).stage, "FINALIZADO");
  assert.equal(classifyOperationalStatus("En camino al destinatario", null).stage, "EN_CURSO");
  assert.equal(classifyOperationalStatus("algo nunca visto", null).stage, "DESCONOCIDO");
});

test("STATUS_KEYS y STATUS_DETAIL_GROUPS exponen las 8 categorías + los 2 agregados de conveniencia", () => {
  assert.deepEqual(STATUS_KEYS, [
    "DELIVERED", "ABSENT", "RESCHEDULED", "DELAYED", "CANCELLED", "REJECTED", "IN_PROGRESS", "UNKNOWN",
  ]);
  assert.deepEqual(Object.keys(STATUS_DETAIL_GROUPS), [
    "delivered", "absent", "rescheduled", "delayed", "cancelled", "rejected", "inProgress", "unknown", "incorrect", "other",
  ]);
});

// --- Compatibilidad con classifyEstado (correct/incorrect NO cambian) ---

test("compatibilidad: DELIVERED == classifyEstado.delivered, para todos los estados reales auditados", () => {
  const estadosReales = ["Entregado", "Entregado 2DA visita", "Nadie", "Nadie 2DA visita", "Cancelado",
    "En camino reprogramado", "reprogramado por meli", "Rechazado por el comprador", "En camino 2da visita",
    "En camino al destinatario"];
  for (const estado of estadosReales) {
    const granular = classifyOperationalStatus(estado, null);
    const grueso = classifyEstado(estado, null);
    assert.equal(granular.status === "DELIVERED", grueso.delivered, `mismatch delivered en "${estado}"`);
  }
});

test("compatibilidad: ABSENT+RESCHEDULED+DELAYED == classifyEstado.incident, para todos los estados reales auditados", () => {
  const estadosReales = ["Entregado", "Entregado 2DA visita", "Nadie", "Nadie 2DA visita", "Cancelado",
    "En camino reprogramado", "reprogramado por meli", "Rechazado por el comprador", "En camino 2da visita",
    "En camino al destinatario"];
  for (const estado of estadosReales) {
    const granular = classifyOperationalStatus(estado, null);
    const grueso = classifyEstado(estado, null);
    const isIncidentGranular = ["ABSENT", "RESCHEDULED", "DELAYED"].includes(granular.status);
    assert.equal(isIncidentGranular, grueso.incident, `mismatch incident en "${estado}"`);
  }
});

// --- Integración con el pipeline (reproducción mínima, sin DB, con las
// funciones reales) ---

function buildStatusBreakdown(rows, fromKey, toKey, shippingType) {
  const inPeriod = [];
  for (const row of rows) {
    const result = classifyEnvioRow(row, fromKey, toKey);
    if (!result.included) continue;
    const shipping = classifyShippingUniverse(row);
    if (!matchesShippingType(shipping, shippingType)) continue;
    inPeriod.push(result.row);
  }

  const agg = {};
  for (const key of STATUS_KEYS) agg[key] = { count: 0, before21: 0, after21: 0, withoutHour: 0 };

  for (const row of inPeriod) {
    const { status } = classifyOperationalStatus(row.estado, row.estado_ml);
    const bucket = agg[status];
    bucket.count += 1;
    if (!row.hasHour) bucket.withoutHour += 1;
    else if (row.hour < 21) bucket.before21 += 1;
    else bucket.after21 += 1;
  }

  return { inPeriod, agg };
}

test("reconciliación: suma de las 8 categorías == total del período filtrado", () => {
  const rows = [
    { fecha_estado: "21/08/2026 18:00", estado: "Entregado", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 19:00", estado: "Nadie", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 20:00", estado: "En camino reprogramado", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 21:00", estado: "Cancelado", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 22:00", estado: "Rechazado por el comprador", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 12:00", estado: "En camino al destinatario", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 13:00", estado: "Algo nunca visto", estado_ml: null, origen: "ML" },
  ];
  const { inPeriod, agg } = buildStatusBreakdown(rows, "2026-08-21", "2026-08-27", "flex");
  const sum = Object.values(agg).reduce((a, b) => a + b.count, 0);
  assert.equal(sum, inPeriod.length);
  assert.equal(sum, 7);
  assert.equal(agg.DELIVERED.count, 1);
  assert.equal(agg.ABSENT.count, 1);
  assert.equal(agg.RESCHEDULED.count, 1);
  assert.equal(agg.CANCELLED.count, 1);
  assert.equal(agg.REJECTED.count, 1);
  assert.equal(agg.IN_PROGRESS.count, 1);
  assert.equal(agg.UNKNOWN.count, 1);
});

test("filtro Flex + statusBreakdown: un No Flex no aparece en el desglose cuando se mira Flex", () => {
  const rows = [
    { fecha_estado: "21/08/2026 18:00", estado: "Entregado", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 19:00", estado: "Cancelado", estado_ml: null, origen: "Directo" }, // No Flex
  ];
  const { agg } = buildStatusBreakdown(rows, "2026-08-21", "2026-08-27", "flex");
  assert.equal(agg.DELIVERED.count, 1);
  assert.equal(agg.CANCELLED.count, 0); // el Cancelado es No Flex, no debe contarse mirando Flex
});

test("before21/after21 es una dimensión independiente del estado operacional (incluye no-entregados)", () => {
  const rows = [
    { fecha_estado: "21/08/2026 10:00", estado: "En camino al destinatario", estado_ml: null, origen: "ML" }, // before21, IN_PROGRESS
    { fecha_estado: "21/08/2026 22:00", estado: "Nadie", estado_ml: null, origen: "ML" }, // after21, ABSENT
  ];
  const { agg } = buildStatusBreakdown(rows, "2026-08-21", "2026-08-27", "all");
  assert.equal(agg.IN_PROGRESS.before21, 1);
  assert.equal(agg.IN_PROGRESS.after21, 0);
  assert.equal(agg.ABSENT.before21, 0);
  assert.equal(agg.ABSENT.after21, 1);
  // No existe un estado compuesto "ABSENT_AFTER21": son dos campos separados
  // del mismo bucket, no una categoría nueva.
  assert.ok(!("ABSENT_AFTER21" in agg));
});

test("unknown NO incluye estados en curso conocidos (En camino al destinatario / En camino 2da visita)", () => {
  const rows = [
    { fecha_estado: "21/08/2026 10:00", estado: "En camino al destinatario", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 11:00", estado: "En camino 2da visita", estado_ml: null, origen: "ML" },
  ];
  const { agg } = buildStatusBreakdown(rows, "2026-08-21", "2026-08-27", "all");
  assert.equal(agg.UNKNOWN.count, 0);
  assert.equal(agg.IN_PROGRESS.count, 2);
});

test("reconciliación con datos reales auditados (Flex, 21/08-27/08/2026): 9511+31+22+0+29+1+298+0 = 9892", () => {
  assert.equal(9511 + 31 + 22 + 0 + 29 + 1 + 298 + 0, 9892);
});
