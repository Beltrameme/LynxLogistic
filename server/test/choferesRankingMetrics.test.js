// Liquidaciones > Choferes — ranking operativo (ver "LYNX — Bloque final:
// limpieza fixtures + filtro fechas Legacy + ranking Choferes"). Puro, sin
// DB: computeChoferesRankingMetrics/tallyEliteDaysByDriver son
// agregaciones sobre deliveries YA calculadas (mismo shape que produce
// toDriverDeliveryDetailRow) — nunca un motor nuevo, nunca se re-evalúa
// ninguna regla de Elite/pricing.
const test = require("node:test");
const assert = require("node:assert/strict");

const { computeChoferesRankingMetrics, tallyEliteDaysByDriver, INCIDENT_OPERATIONAL_STATUSES } = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");
const { REASON } = require("../legacy/driverLiquidaciones/eliteDecision.service");
const { PRICING_STATUS } = require("../legacy/liquidaciones/pricing.service");

function delivery(overrides = {}) {
  return {
    elite_status: "AWARDED",
    elite_reason: REASON.DELIVERED_PRE_21,
    elite_is_causante: false,
    operational_status: "DELIVERED",
    origen: "MercadoLibre",
    pricing_status: PRICING_STATUS.PRICED,
    ...overrides,
  };
}

test("INCIDENT_OPERATIONAL_STATUSES - exactamente las 4 categorías del pedido, nada más", () => {
  assert.deepEqual([...INCIDENT_OPERATIONAL_STATUSES].sort(), ["ABSENT", "DELAYED", "IN_PROGRESS", "RESCHEDULED"].sort());
});

// Composición real auditada de Aura Flex 02/10 (ver auraFlexEliteRegression.test.js
// + auditoría "LYNX — Auditoría integral pre-liquidación", sección 2/3):
// 63 DELIVERED<21, 41 DELIVERED 21-22:59, 1 RESCHEDULED>=23 (el único
// causante real, MercadoLibre), 10 IN_PROGRESS (6 Directo + 4 TN — NUNCA
// causantes, confirmado contra la API real), 1 UNKNOWN.
test("computeChoferesRankingMetrics - caso Aura Flex real: 13 incidencias totales = 1 Flex (causante) + 10 Directo/TN (nunca causantes), eliteEligibleCount excluye Directo/TN", () => {
  const deliveries = [
    ...Array.from({ length: 63 }, () => delivery({ elite_status: "LOST", elite_reason: REASON.DELIVERED_PRE_21, operational_status: "DELIVERED", elite_is_causante: false })),
    ...Array.from({ length: 41 }, () => delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.DELIVERED_21_23, operational_status: "DELIVERED", elite_is_causante: false })),
    delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.RESCHEDULED_POST_23, operational_status: "RESCHEDULED", elite_is_causante: true }),
    ...Array.from({ length: 6 }, () => delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.IN_PROGRESS, operational_status: "IN_PROGRESS", elite_is_causante: false, origen: "Directo" })),
    ...Array.from({ length: 4 }, () => delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.IN_PROGRESS, operational_status: "IN_PROGRESS", elite_is_causante: false, origen: "TN" })),
    delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.UNKNOWN, operational_status: "UNKNOWN", elite_is_causante: false }),
  ];
  assert.equal(deliveries.length, 116, "116 envíos reales auditados");

  const metrics = computeChoferesRankingMetrics(deliveries);

  // NO deben contar como incidencia los 63 DELIVERED<21 que perdieron el
  // Elite del día por otro envío (ver auditoría "Aura Flex") — es
  // exactamente el caso que el pedido pide verificar explícitamente.
  assert.equal(metrics.incidentCount, 11, "1 Reprogramado>=23 + 10 En camino = 11 — NUNCA los 63 DELIVERED<21 ni el UNKNOWN");
  // Separación Flex/Otras (ver auditoría, sección 5/6: la columna única
  // mezclaba universos) — solo el Reprogramado MercadoLibre es Flex;
  // los 10 Directo/TN van aparte, nunca mezclados.
  assert.equal(metrics.incidentCountFlex, 1, "únicamente el Reprogramado MercadoLibre es Incidencia Flex");
  assert.equal(metrics.incidentCountOther, 10, "los 6 Directo + 4 TN son 'Otras incidencias', nunca Flex");

  // Denominador: universo elite-elegible (no TURBO, no UNPRICED, no
  // orígenes excluidos) = 116 - 10 (Directo/TN) = 106.
  assert.equal(metrics.eliteEligibleCount, 106, "los 10 Directo/TN quedan fuera del universo Elite");
  assert.equal(metrics.eliteDeliveredPre21Count, 63, "los 63 DELIVERED<21 SÍ cuentan positivamente — perder el premio global no los convierte en mala performance individual");
  assert.equal(metrics.elitePercentage, 59.43, "63/106 × 100, redondeado a 2 decimales — NUNCA elite_bonus>0 ni elite_status===AWARDED");
});

test("computeChoferesRankingMetrics - % Entrega Elite excluye Turbo y orígenes excluidos de Elite (Directo/TN) del denominador", () => {
  const deliveries = [
    delivery({ elite_status: "AWARDED", elite_reason: REASON.DELIVERED_PRE_21 }),
    delivery({ elite_status: "TURBO", elite_reason: null, operational_status: "DELIVERED" }),
    delivery({ elite_status: "UNPRICED", elite_reason: null, operational_status: "DELIVERED", pricing_status: PRICING_STATUS.NO_TIER }),
    delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.DELIVERED_21_23, origen: "Directo" }),
    delivery({ elite_status: "NOT_ELIGIBLE", elite_reason: REASON.DELIVERED_21_23, origen: "TN" }),
  ];
  const metrics = computeChoferesRankingMetrics(deliveries);
  assert.equal(metrics.eliteEligibleCount, 1, "Turbo, UNPRICED, Directo y TN quedan afuera del denominador");
  assert.equal(metrics.eliteDeliveredPre21Count, 1);
  assert.equal(metrics.elitePercentage, 100);
});

test("computeChoferesRankingMetrics - denominador 0 -> elitePercentage null (nunca 0%)", () => {
  const deliveries = [delivery({ elite_status: "TURBO", elite_reason: null })];
  const metrics = computeChoferesRankingMetrics(deliveries);
  assert.equal(metrics.eliteEligibleCount, 0);
  assert.equal(metrics.elitePercentage, null);
});

test("computeChoferesRankingMetrics - DELAYED y ABSENT (Nadie) cuentan como incidencia; CANCELLED/REJECTED no", () => {
  const deliveries = [
    delivery({ operational_status: "DELAYED", elite_status: "NOT_ELIGIBLE", elite_reason: REASON.DELAYED }),
    delivery({ operational_status: "ABSENT", elite_status: "NOT_ELIGIBLE", elite_reason: REASON.ABSENT_21_23 }),
    delivery({ operational_status: "CANCELLED", elite_status: "NOT_ELIGIBLE", elite_reason: REASON.CANCELLED }),
    delivery({ operational_status: "REJECTED", elite_status: "NOT_ELIGIBLE", elite_reason: REASON.REJECTED }),
  ];
  const metrics = computeChoferesRankingMetrics(deliveries);
  assert.equal(metrics.incidentCount, 2, "solo DELAYED y ABSENT — CANCELLED/REJECTED no son responsabilidad del chofer");
});

test("computeChoferesRankingMetrics - same_day=false (fila económica de un envío reasignado) se excluye de incidencias Flex/Otras y del universo Elite", () => {
  const deliveries = [
    // Fila evidencia del driver histórico: participa normalmente.
    delivery({ same_day: true, operational_status: "RESCHEDULED", elite_status: "NOT_ELIGIBLE", elite_reason: REASON.RESCHEDULED_POST_23, elite_is_causante: true, is_elite_evidence_only: true }),
    // Fila económica del driver actual (reasignado): same_day=false, elite_status=null.
    delivery({ same_day: false, operational_status: "RESCHEDULED", elite_status: null, elite_reason: null, elite_is_causante: false }),
    // Un envío propio y normal del driver actual, para no quedar en 0 deliveries.
    delivery({ same_day: true, elite_status: "AWARDED", elite_reason: REASON.DELIVERED_PRE_21 }),
  ];
  const metrics = computeChoferesRankingMetrics(deliveries);
  assert.equal(metrics.incidentCountFlex, 1, "solo la fila evidencia (same_day=true) cuenta — la económica queda afuera aunque también sea RESCHEDULED");
  assert.equal(metrics.incidentCountOther, 0);
  assert.equal(metrics.eliteEligibleCount, 2, "la evidencia (NOT_ELIGIBLE) y el envío propio cuentan; la fila económica (same_day=false) nunca entra al universo Elite propio de este driver");
  assert.equal(metrics.eliteDeliveredPre21Count, 1);
});

function rawRow(driverId, overrides = {}) {
  return {
    driver_id: driverId,
    lightdata_id: Math.floor(Math.random() * 1e9),
    numero_tracking: "TEST",
    store_name: "TEST STORE",
    pricing_status: PRICING_STATUS.PRICED,
    elite_status: "AWARDED",
    elite_reason: REASON.DELIVERED_PRE_21,
    elite_is_causante: false,
    elite_day_status: null,
    elite_day_reason: null,
    operational_status: "DELIVERED",
    origen: "MercadoLibre",
    base_price: 1000,
    final_price: 1000,
    elite_bonus: 200,
    ...overrides,
  };
}

test("tallyEliteDaysByDriver - cuenta días GANADO/PERDIDO por driver a través de varios días, reusando deriveDayEliteVerdict", () => {
  const days = [
    {
      dateKey: "2026-09-18",
      closed: true,
      rows: [
        rawRow("1", { elite_status: "AWARDED" }), // driver 1 gana el viernes
        rawRow("2", { elite_status: "NOT_ELIGIBLE", elite_reason: REASON.IN_PROGRESS, elite_is_causante: true, elite_day_status: "PERDIDO", elite_day_reason: REASON.IN_PROGRESS }), // driver 2 pierde el viernes
      ],
    },
    {
      dateKey: "2026-09-19",
      closed: true,
      rows: [
        rawRow("1", { elite_status: "NOT_ELIGIBLE", elite_reason: REASON.RESCHEDULED_POST_23, elite_is_causante: true, elite_day_status: "PERDIDO", elite_day_reason: REASON.RESCHEDULED_POST_23 }), // driver 1 pierde el sábado
      ],
    },
  ];
  const { wonByDriver, lostByDriver } = tallyEliteDaysByDriver(days);
  assert.equal(wonByDriver.get("1"), 1, "driver 1: 1 día ganado (viernes)");
  assert.equal(lostByDriver.get("1"), 1, "driver 1: 1 día perdido (sábado)");
  assert.equal(wonByDriver.get("2") || 0, 0, "driver 2: nunca ganó");
  assert.equal(lostByDriver.get("2"), 1, "driver 2: 1 día perdido (viernes)");
});
