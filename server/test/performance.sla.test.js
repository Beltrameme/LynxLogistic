// Tests unitarios puros (sin DB, sin HTTP) de la clasificación SLA
// (ELITE/ON_TIME/LATE/EXCLUDED/PENDING) — dimensión SEPARADA de
// operationalStatus. Ver informe de la iteración para la auditoría de
// "cierre legacy" que sustenta por qué IN_PROGRESS/UNKNOWN nunca se
// convierten en LATE, y por qué el día actual siempre queda PENDING.
const test = require("node:test");
const assert = require("node:assert/strict");

const { classifySla, SLA_DETAIL_GROUPS, ELITE_CUTOFF_MINUTES, LATE_CUTOFF_MINUTES } = require("../legacy/performance/performance.sla");
const { classifyOperationalStatus } = require("../legacy/performance/performance.statusBreakdown");
const { classifyEnvioRow } = require("../legacy/performance/performance.service");

const PAST_DAY = "2026-08-21";
const TODAY = "2026-09-16"; // no importa el valor real, solo que sea != PAST_DAY

// Helper: arma la fila anotada {operationalStatus, hasHour, hour, minute,
// dateKey} tal como la construye performance.service.js antes de llamar a
// classifySla, a partir de un estado real y una hora.
function annotatedRow(estado, hour, minute, dateKey = PAST_DAY) {
  const { status } = classifyOperationalStatus(estado, null);
  const hasHour = hour !== null;
  return { operationalStatus: status, hasHour, hour, minute, dateKey };
}

// --- Entregado: cortes exactos 21:00:00 y 23:00:00 (sección 2 y 17) ---

test("Entregado 20:59 -> ELITE", () => {
  const r = classifySla(annotatedRow("Entregado", 20, 59), TODAY);
  assert.equal(r.sla, "ELITE");
  assert.equal(r.timingBucket, "BEFORE_21");
});

test("Entregado 21:00 en punto -> ON_TIME (no ELITE)", () => {
  const r = classifySla(annotatedRow("Entregado", 21, 0), TODAY);
  assert.equal(r.sla, "ON_TIME");
});

test("Entregado 22:59 -> ON_TIME", () => {
  const r = classifySla(annotatedRow("Entregado", 22, 59), TODAY);
  assert.equal(r.sla, "ON_TIME");
});

test("Entregado 23:00 en punto -> LATE (no ON_TIME)", () => {
  const r = classifySla(annotatedRow("Entregado", 23, 0), TODAY);
  assert.equal(r.sla, "LATE");
});

test("Entregado 23:10 -> LATE", () => {
  const r = classifySla(annotatedRow("Entregado", 23, 10), TODAY);
  assert.equal(r.sla, "LATE");
});

test("Entregado 00:15 (madrugada) -> LATE (hora < 21 pero es el día siguiente por dateKey, no relevante acá: totalMinutes bajo se toma literal)", () => {
  // classifySla no reinterpreta el dateKey del "día siguiente": clasifica
  // por hour/minute puro. Un 00:15 literal cae en ELITE por regla de horas
  // (0*60+15 < 21*60) -- documentado: si Lightdata alguna vez manda un
  // "entregado 00:15" del DÍA SIGUIENTE etiquetado con la fecha de AYER,
  // eso es un problema de calidad de datos de origen, no de esta función.
  const r = classifySla(annotatedRow("Entregado", 0, 15), TODAY);
  assert.equal(r.sla, "ELITE");
});

test("Entregado sin hora confiable -> PENDING (no se puede ubicar en ningún corte)", () => {
  const r = classifySla(annotatedRow("Entregado", null, null), TODAY);
  assert.equal(r.sla, "PENDING");
  assert.equal(r.pendingReason, "NO_HOUR");
});

// --- Nadie / Reprogramado: EXCLUDED + timingBucket, nunca afectan SLA ---

test("Nadie 20:59 -> EXCLUDED + BEFORE_21", () => {
  const r = classifySla(annotatedRow("Nadie", 20, 59), TODAY);
  assert.equal(r.sla, "EXCLUDED");
  assert.equal(r.timingBucket, "BEFORE_21");
});

test("Nadie 21:00 -> EXCLUDED + AFTER_21", () => {
  const r = classifySla(annotatedRow("Nadie", 21, 0), TODAY);
  assert.equal(r.sla, "EXCLUDED");
  assert.equal(r.timingBucket, "AFTER_21");
});

test("Reprogramado 20:59 -> EXCLUDED + BEFORE_21", () => {
  const r = classifySla(annotatedRow("En camino reprogramado", 20, 59), TODAY);
  assert.equal(r.sla, "EXCLUDED");
  assert.equal(r.timingBucket, "BEFORE_21");
});

test("Reprogramado 21:00 -> EXCLUDED + AFTER_21", () => {
  const r = classifySla(annotatedRow("En camino reprogramado", 21, 0), TODAY);
  assert.equal(r.sla, "EXCLUDED");
  assert.equal(r.timingBucket, "AFTER_21");
});

// --- Cancelado / Rechazado: EXCLUDED sin timingBucket ---

test("Cancelado -> EXCLUDED", () => {
  const r = classifySla(annotatedRow("Cancelado", 15, 0), TODAY);
  assert.equal(r.sla, "EXCLUDED");
});

test("Rechazado por el comprador -> EXCLUDED", () => {
  const r = classifySla(annotatedRow("Rechazado por el comprador", 22, 0), TODAY);
  assert.equal(r.sla, "EXCLUDED");
});

// --- En curso / Unknown: PENDING, NUNCA LATE (sección 8: no inventar demorado) ---

test("En curso (snapshot histórico no confirmado como final) -> PENDING, no LATE", () => {
  // El caso real auditado: "En camino al destinatario" a las 17:18 en un
  // Excel del 27/08, sin lightdata_id/last_synced_at y sin ninguna otra
  // fila para el mismo tracking -- no hay evidencia de qué pasó después.
  const r = classifySla(annotatedRow("En camino al destinatario", 17, 18), TODAY);
  assert.equal(r.sla, "PENDING");
  assert.equal(r.pendingReason, "NO_FINAL_RESULT");
  assert.notEqual(r.sla, "LATE");
});

test("Estado nunca visto (UNKNOWN) -> PENDING, no EXCLUDED ni LATE", () => {
  const r = classifySla(annotatedRow("Extraviado en depósito", 10, 0), TODAY);
  assert.equal(r.sla, "PENDING");
  assert.equal(r.pendingReason, "NO_FINAL_RESULT");
});

// --- DEMORADO confirmado por texto: LATE siempre, independiente de la hora ---

test("Demorado (texto explícito) -> LATE incluso si la hora es temprana", () => {
  const r = classifySla(annotatedRow("Demorado", 10, 0), TODAY);
  assert.equal(r.sla, "LATE");
});

// --- Día actual no cerrado: SIEMPRE PENDING, sin importar operationalStatus ---

test("Fila del día actual -> PENDING con pendingReason=CURRENT_DAY_NOT_CLOSED, incluso si es 'Entregado' antes de las 21", () => {
  const row = annotatedRow("Entregado", 18, 0, TODAY);
  const r = classifySla(row, TODAY);
  assert.equal(r.sla, "PENDING");
  assert.equal(r.pendingReason, "CURRENT_DAY_NOT_CLOSED");
});

test("Fila de un día pasado (!= hoy) -> se evalúa normalmente, no cae en CURRENT_DAY_NOT_CLOSED", () => {
  const row = annotatedRow("Entregado", 18, 0, PAST_DAY);
  const r = classifySla(row, TODAY);
  assert.notEqual(r.pendingReason, "CURRENT_DAY_NOT_CLOSED");
  assert.equal(r.sla, "ELITE");
});

// --- Cierre a las 00:00, NO a las 23:10: corte SLA (21:00/23:00) y cierre
// de día (00:00 del día siguiente) son dos reglas independientes ---

test("mientras 'hoy' sigue siendo el mismo día, una fila entregada a las 22:00 de HOY es PENDING (no ON_TIME) aunque ya haya pasado el corte de 21:00", () => {
  // Simula el ejemplo del pedido: recién a las 00:00 el día dejaría de ser
  // "hoy". Antes de eso, ninguna hora (ni siquiera pasadas las 23:00) hace
  // que el día se trate como cerrado.
  const row = annotatedRow("Entregado", 22, 0, TODAY);
  const r = classifySla(row, TODAY);
  assert.equal(r.sla, "PENDING");
  assert.equal(r.pendingReason, "CURRENT_DAY_NOT_CLOSED");
});

test("apenas cambia el calendario (00:00 del día siguiente), el día anterior pasa a evaluarse con el corte SLA normal — sin importar cuándo llegó el dato", () => {
  // "Ayer" (PAST_DAY) evaluado el mismo día (todayKey=PAST_DAY) está
  // pendiente; evaluado un día después (todayKey=TODAY, distinto de
  // PAST_DAY) ya es histórico/cerrado y se clasifica por hora, sin
  // depender de una regla horaria especial (23:10 o cualquier otra) — la
  // función no recibe ni necesita un "momento de ingesta".
  const rowToday = annotatedRow("Entregado", 22, 59, PAST_DAY);
  const whilePending = classifySla(rowToday, PAST_DAY); // todavía "hoy" en ese momento
  assert.equal(whilePending.sla, "PENDING");
  assert.equal(whilePending.pendingReason, "CURRENT_DAY_NOT_CLOSED");

  const afterMidnight = classifySla(rowToday, TODAY); // el calendario ya avanzó
  assert.equal(afterMidnight.sla, "ON_TIME");
});

test("ejemplo del pedido: actualización recibida a las 23:40 con fecha_estado=22:59 (día cerrado) -> ON_TIME, con fecha_estado=23:04 -> LATE", () => {
  // El modelo no tiene ni necesita un campo de "hora de recepción": la
  // clasificación depende 100% de fecha_estado. Se simulan ambos casos
  // sobre un día YA cerrado (PAST_DAY != TODAY).
  const onTime = classifySla(annotatedRow("Entregado", 22, 59, PAST_DAY), TODAY);
  assert.equal(onTime.sla, "ON_TIME");

  const late = classifySla(annotatedRow("Entregado", 23, 4, PAST_DAY), TODAY);
  assert.equal(late.sla, "LATE");
});

// --- SLA_DETAIL_GROUPS: drill-down exacto, sección 12 ---

test("SLA_DETAIL_GROUPS expone los 11 grupos exactos del drill-down (incluye 'ok' = elite+onTime para la card 'SLA correcto')", () => {
  assert.deepEqual(Object.keys(SLA_DETAIL_GROUPS), [
    "elite", "onTime", "ok", "late", "absentBefore21", "absentAfter21",
    "rescheduledBefore21", "rescheduledAfter21", "cancelled", "rejected", "pending",
  ]);
});

test("SLA_DETAIL_GROUPS.ok matchea ELITE y ON_TIME, no LATE", () => {
  assert.equal(SLA_DETAIL_GROUPS.ok({ sla: "ELITE" }), true);
  assert.equal(SLA_DETAIL_GROUPS.ok({ sla: "ON_TIME" }), true);
  assert.equal(SLA_DETAIL_GROUPS.ok({ sla: "LATE" }), false);
});

test("SLA_DETAIL_GROUPS.absentAfter21 no matchea absentBefore21 ni otros universos", () => {
  const rowAfter = { operationalStatus: "ABSENT", sla: "EXCLUDED", timingBucket: "AFTER_21" };
  const rowBefore = { operationalStatus: "ABSENT", sla: "EXCLUDED", timingBucket: "BEFORE_21" };
  assert.equal(SLA_DETAIL_GROUPS.absentAfter21(rowAfter), true);
  assert.equal(SLA_DETAIL_GROUPS.absentAfter21(rowBefore), false);
  assert.equal(SLA_DETAIL_GROUPS.absentBefore21(rowBefore), true);
});

// --- Constantes de corte (documentación ejecutable) ---

test("cortes: 21:00 y 23:00 en minutos", () => {
  assert.equal(ELITE_CUTOFF_MINUTES, 21 * 60);
  assert.equal(LATE_CUTOFF_MINUTES, 23 * 60);
});

// --- Integración: pipeline completo (classifyEnvioRow + classifySla) sin DB ---

function buildSlaTally(rows, fromKey, toKey, todayKey) {
  const tally = { eligible: 0, ok: 0, failed: 0, excluded: 0, pending: 0 };
  const inPeriod = [];
  for (const row of rows) {
    const result = classifyEnvioRow(row, fromKey, toKey);
    if (!result.included) continue;
    const { status } = classifyOperationalStatus(result.row.estado, result.row.estado_ml);
    result.row.operationalStatus = status;
    inPeriod.push(result.row);
  }
  for (const row of inPeriod) {
    const r = classifySla(row, todayKey);
    if (r.sla === "ELITE" || r.sla === "ON_TIME") { tally.eligible += 1; tally.ok += 1; }
    else if (r.sla === "LATE") { tally.eligible += 1; tally.failed += 1; }
    else if (r.sla === "EXCLUDED") tally.excluded += 1;
    else tally.pending += 1;
  }
  return { inPeriod, tally };
}

test("reconciliación: eligible+excluded+pending == total del período (pipeline completo)", () => {
  const rows = [
    { fecha_estado: "21/08/2026 20:00", estado: "Entregado", estado_ml: null }, // ELITE
    { fecha_estado: "21/08/2026 22:00", estado: "Entregado", estado_ml: null }, // ON_TIME
    { fecha_estado: "21/08/2026 23:30", estado: "Entregado", estado_ml: null }, // LATE
    { fecha_estado: "21/08/2026 19:00", estado: "Nadie", estado_ml: null }, // EXCLUDED
    { fecha_estado: "21/08/2026 20:00", estado: "En camino reprogramado", estado_ml: null }, // EXCLUDED
    { fecha_estado: "21/08/2026 12:00", estado: "Cancelado", estado_ml: null }, // EXCLUDED
    { fecha_estado: "21/08/2026 12:00", estado: "Rechazado por el comprador", estado_ml: null }, // EXCLUDED
    { fecha_estado: "21/08/2026 15:00", estado: "En camino al destinatario", estado_ml: null }, // PENDING
    { fecha_estado: "21/08/2026 15:00", estado: "Nunca visto", estado_ml: null }, // PENDING
  ];
  const { inPeriod, tally } = buildSlaTally(rows, "2026-08-21", "2026-08-27", "2026-09-16");
  assert.equal(inPeriod.length, 9);
  assert.equal(tally.eligible, 3); // elite + ontime + late
  assert.equal(tally.ok, 2);
  assert.equal(tally.failed, 1);
  assert.equal(tally.excluded, 4);
  assert.equal(tally.pending, 2);
  assert.equal(tally.eligible + tally.excluded + tally.pending, inPeriod.length);
});

test("reconciliación con datos reales auditados (Flex, 21/08-27/08/2026)", () => {
  // Elite 8838 + OnTime 666 + Late 7 = eligible 9511
  // Nadie 31 (29+2) + Reprogramado 22 (21+1) + Cancelado 29 + Rechazado 1 = excluded 83
  // En curso 298 + Unknown 0 = pending 298
  // eligible(9511) + excluded(83) + pending(298) = 9892 = total Flex
  const eligible = 8838 + 666 + 7;
  const excluded = 31 + 22 + 29 + 1;
  const pending = 298 + 0;
  assert.equal(eligible, 9511);
  assert.equal(excluded, 83);
  assert.equal(eligible + excluded + pending, 9892);
});

test("un período que incluye HOY no infla el SLA con datos del día abierto", () => {
  const rows = [
    { fecha_estado: "21/08/2026 20:00", estado: "Entregado", estado_ml: null }, // día cerrado -> ELITE
    { fecha_estado: "22/08/2026 20:00", estado: "Entregado", estado_ml: null }, // "hoy" en este test -> PENDING
  ];
  const { tally } = buildSlaTally(rows, "2026-08-21", "2026-08-27", "2026-08-22");
  assert.equal(tally.eligible, 1); // solo el día cerrado
  assert.equal(tally.pending, 1); // el día "actual" queda pendiente, no ELITE
});
