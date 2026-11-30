// Regresión del caso real "Aura Flex 02/10" (ver auditoría "LYNX — Aura
// Flex / Elite individual vs pérdida global"): reproduce exactamente la
// composición de los 116 envíos reales auditados contra producción —
// 63 DELIVERED<21, 41 DELIVERED 21-22:59, 1 RESCHEDULED>=23 (lightdata_id
// "AURA-CAUSANTE", tracking 48146970907), 10 IN_PROGRESS al cierre, 1
// UNKNOWN. Test puro, en memoria, sobre la función REAL (ningún motor
// paralelo) — mismo patrón que eliteDecision.test.js.
//
// ACTUALIZADO (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto
// 2 — decisión de producto confirmada): RESCHEDULED/ABSENT ya NO escalan
// a hardDisqualifier por su propia hora — "AURA-CAUSANTE" (RESCHEDULED a
// las 23hs) pasó a ser una excepción tardía tolerada (1, bajo el límite de
// 2), no un descalificador individual. El día de este caso real sigue
// perdiéndose igual — pero ahora por los 10 IN_PROGRESS reales (que nunca
// cambiaron de comportamiento), no por el RESCHEDULED. Esto no es un
// relajamiento del caso real: el día SIGUE PERDIDO, $0 para todos — solo
// cambia CUÁL es el motivo/causante que se expone, alineado con la nueva
// semántica temporal (ver eliteDecision.service.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateEliteForDay, ELITE_STATUS, REASON } = require("../legacy/driverLiquidaciones/eliteDecision.service");

const EXCLUDED_ORIGINS = new Set(["Directo", "TN"]);

function fact(id, overrides) {
  return {
    lightdata_id: id,
    driver_id: "86", // aura flex, mismo driverId real de producción
    operational_day: "2026-10-02",
    operational_status: "DELIVERED",
    status_hour: 10,
    origen: "MercadoLibre",
    is_turbo: false,
    ...overrides,
  };
}

test("Caso Aura Flex 02/10 — composición real exacta (116 envíos)", () => {
  const delivered63 = Array.from({ length: 63 }, (_, i) =>
    fact(`D63-${i}`, { operational_status: "DELIVERED", status_hour: 10 + (i % 11) }) // 10..20, todos <21
  );
  const delivered41 = Array.from({ length: 41 }, (_, i) =>
    fact(`D41-${i}`, { operational_status: "DELIVERED", status_hour: 21 + (i % 2) }) // 21 o 22
  );
  const causante = fact("AURA-CAUSANTE", { operational_status: "RESCHEDULED", status_hour: 23 }); // tracking real: 48146970907
  const inProgress10 = Array.from({ length: 10 }, (_, i) => fact(`IP-${i}`, { operational_status: "IN_PROGRESS", status_hour: null }));
  const unknown1 = fact("UNK-1", { operational_status: "UNKNOWN", status_hour: null }); // tracking real: "CAMBIO", estado "Retirado"

  const allFacts = [...delivered63, ...delivered41, causante, ...inProgress10, unknown1];
  assert.equal(allFacts.length, 116, "la composición debe sumar exactamente 116, igual que el caso real");

  const { decisions, day } = calculateEliteForDay(allFacts, { excludedOrigins: EXCLUDED_ORIGINS });

  // --- Día: PERDIDO, $0 — ahora por los IN_PROGRESS reales, no por el
  // RESCHEDULED (que dejó de escalar por hora, ver punto 2 de la decisión
  // de producto) ---
  assert.equal(day.disqualified, true);
  assert.equal(day.reason, REASON.IN_PROGRESS, "el motivo del día debe ser el del causante real que SÍ sigue siendo hardDisqualifier (en camino sin resolución)");

  // --- exactamente 63 individualmente GANADOS (verdad individual, aunque el día pierda) ---
  const ganadosIndividual = delivered63.filter((f) => decisions.get(f.lightdata_id).reason === REASON.DELIVERED_PRE_21);
  assert.equal(ganadosIndividual.length, 63, "los 63 deben conservar 'Entregado antes de las 21:00' como su propia verdad");
  for (const f of delivered63) {
    const d = decisions.get(f.lightdata_id);
    assert.equal(d.status, ELITE_STATUS.LOST, "económicamente pierden (el día perdió), pero su HECHO fue exitoso");
    assert.equal(d.eligible, true, "hubieran sido candidatos válidos");
    assert.equal(d.awarded, false, "sin premio — el día perdió");
    assert.equal(d.isCausante, false, "ninguno de los 63 es causante");
    // El bug reportado: NINGUNO de los 63 debe decir que fue reprogramado.
    assert.notEqual(d.reason, REASON.RESCHEDULED_POST_23);
  }

  // --- AURA-CAUSANTE (RESCHEDULED a las 23hs): ya NO es individualmente
  // causante — es una excepción tardía tolerada (1, bajo el límite de 2,
  // ver punto 2 de la decisión de producto). REASON.RESCHEDULED_POST_23
  // ya no lo produce classifyDelivery (ver eliteDecision.service.js) —
  // su reason real ahora es RESCHEDULED_21_23 (el mismo texto que ya usa
  // el balde 21-23, sin importar que la hora real sea 23).
  assert.equal(decisions.get("AURA-CAUSANTE").reason, REASON.RESCHEDULED_21_23);
  assert.equal(decisions.get("AURA-CAUSANTE").isCausante, false, "ya no escala a descalificador individual por su propia hora");
  assert.equal(decisions.get("AURA-CAUSANTE").status, ELITE_STATUS.NOT_ELIGIBLE, "nunca fue candidato (RESCHEDULED no es DELIVERED)");

  // --- los 41 DELIVERED 21-22:59 mantienen su clasificación real, sin tocar ---
  for (const f of delivered41) {
    const d = decisions.get(f.lightdata_id);
    assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE);
    assert.equal(d.reason, REASON.DELIVERED_21_23);
    assert.equal(d.isCausante, false);
  }

  // --- los 10 IN_PROGRESS mantienen su clasificación real (y son causantes también) ---
  for (const f of inProgress10) {
    const d = decisions.get(f.lightdata_id);
    assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE);
    assert.equal(d.reason, REASON.IN_PROGRESS);
    assert.equal(d.isCausante, true, "IN_PROGRESS al cierre sigue siendo el verdadero causante — sin cambios de comportamiento");
  }

  // --- el UNKNOWN nunca descalifica, no es causante ---
  const unknownDecision = decisions.get("UNK-1");
  assert.equal(unknownDecision.status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(unknownDecision.reason, REASON.UNKNOWN);
  assert.equal(unknownDecision.isCausante, false);

  // --- causantes identificados correctamente: solo los 10 IN_PROGRESS —
  // AURA-CAUSANTE (RESCHEDULED) ya no entra (ver arriba), el UNKNOWN
  // tampoco (nunca descalificó) ---
  assert.equal(day.causanteIds.length, 10);
  assert.ok(!day.causanteIds.includes("AURA-CAUSANTE"), "ya no es causante individual — ver punto 2 de la decisión de producto");
  for (const f of inProgress10) assert.ok(day.causanteIds.includes(f.lightdata_id));
  assert.ok(!day.causanteIds.includes("UNK-1"));
  // --- lateExceptionIds (nuevo, ver "LYNX — Cierre definitivo Elite/
  // Snapshot 06/10", punto 6E): AURA-CAUSANTE SÍ debe aparecer acá — es
  // evidencia de excepción tardía, aunque no sea "causante" ---
  assert.ok(day.lateExceptionIds.includes("AURA-CAUSANTE"));

  // --- premio económico del día: $0 para TODOS (nadie con awarded=true) ---
  const anyAwarded = [...decisions.values()].some((d) => d.awarded === true);
  assert.equal(anyAwarded, false, "ningún envío debe tener premio pagado — el día perdió");

  // --- "base/total no cambian": economía depende EXCLUSIVAMENTE de
  // eligible/awarded/status, nunca de `reason` — probado por construcción,
  // ver eliteDecision.service.js (la rama dayDisqualified no toca awarded,
  // solo cambió qué `reason` se guarda). No hay ningún camino en el que el
  // fix de esta auditoría pueda haber alterado base_price/elite_bonus.
});
