// calculateEliteForDay — tests de dominio puro (ver informe "LYNX — Fase
// 1.5.1/1.5.2/1.5.3/1.5.4"). Sin DB, sin HTTP, sin Express. Cubre:
// B: decisión individual; C: agregación driver/día (Casos A-J de la
// especificación 1.5.2); D: límites horarios exactos; E: orígenes
// excluidos; F: Turbo; G: UNKNOWN/datos inválidos; H: aislamiento entre
// drivers/días.
//
// TODAVÍA NO está integrado a buildDayRowsFromRaw — estos tests validan
// la capa OperationalFact -> EliteDecision aislada, antes de la
// integración (paso 4 de la secuencia del informe).
const test = require("node:test");
const assert = require("node:assert/strict");
const { calculateEliteForDay, ELITE_STATUS, REASON } = require("../legacy/driverLiquidaciones/eliteDecision.service");

const EXCLUDED_ORIGINS = new Set(["Directo", "TN"]);

let nextId = 1;
function fact(overrides = {}) {
  return {
    lightdata_id: String(nextId++),
    driver_id: "1",
    operational_day: "2026-09-18",
    operational_status: "DELIVERED",
    status_hour: 10,
    origen: "MercadoLibre",
    is_turbo: false,
    ...overrides,
  };
}

function run(facts, opts) {
  return calculateEliteForDay(facts, { excludedOrigins: EXCLUDED_ORIGINS, ...opts }).decisions;
}
function runFull(facts, opts) {
  return calculateEliteForDay(facts, { excludedOrigins: EXCLUDED_ORIGINS, ...opts });
}

// ===================== B — Decisión individual =====================

test("B: DELIVERED <21 -> candidato (eligible=true)", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const d = run([f]).get(f.lightdata_id);
  assert.equal(d.eligible, true);
  assert.equal(d.status, ELITE_STATUS.AWARDED); // único envío del día, sin descalificadores -> gana
});

test("B: DELIVERED 21-23 -> no genera, sin efecto global", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 21 });
  const d = run([f]).get(f.lightdata_id);
  assert.equal(d.eligible, false);
  assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(d.reason, REASON.DELIVERED_21_23);
});

test("B: DELIVERED >=23 -> no genera, descalificador global (R3, el gap confirmado contra el código actual)", () => {
  const f1 = fact({ operational_status: "DELIVERED", status_hour: 10 }); // candidato limpio
  const f2 = fact({ operational_status: "DELIVERED", status_hour: 23 }); // dispara R3
  const decisions = run([f1, f2]);
  assert.equal(decisions.get(f2.lightdata_id).status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(decisions.get(f1.lightdata_id).status, ELITE_STATUS.LOST, "R3 debe arrastrar a los demás candidatos del día");
  assert.equal(decisions.get(f1.lightdata_id).reason, REASON.DELIVERED_PRE_21, "f1 conserva su propio motivo, nunca el de f2");
  assert.equal(decisions.get(f2.lightdata_id).isCausante, true);
});

// Desambiguación EXPLÍCITA pedida (ver "LYNX — Cierre definitivo Elite/
// Snapshot 06/10"): "Entregado gana la representación del hecho" (elegido
// por resolveEliteOperationalFact como el OperationalFact representativo,
// ver operationalCloseResolver.js) NUNCA significa "gana Elite". Acá, a
// nivel motor puro, el propio DELIVERED_POST_23 siempre sigue perdiendo
// Elite y siendo causante — este test existe solo para que no quede
// ninguna ambigüedad entre ambos sentidos de "ganar".
test("DESAMBIGUACIÓN: DELIVERED>=23 'gana' como HECHO representativo del día, pero SIEMPRE pierde Elite (nunca es AWARDED/eligible=false-para-ganar)", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 23 });
  const d = run([f]).get(f.lightdata_id);
  assert.notEqual(d.status, ELITE_STATUS.AWARDED, "Entregado>=23 jamás puede terminar AWARDED");
  assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE, "ni siquiera es candidato — 'ganar representación' != 'ganar Elite'");
  assert.equal(d.isCausante, true, "y además es causante de pérdida global para el resto del día");
});

test("B: ABSENT/RESCHEDULED <21 -> no genera, sin efecto", () => {
  const a = fact({ operational_status: "ABSENT", status_hour: 15 });
  const r = fact({ operational_status: "RESCHEDULED", status_hour: 15 });
  const clean = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const decisions = run([a, r, clean]);
  assert.equal(decisions.get(clean.lightdata_id).status, ELITE_STATUS.AWARDED, "ABSENT/RESCHEDULED antes de 21 no debe afectar a otros candidatos");
});

test("B: UNKNOWN -> no genera, NO descalifica automáticamente", () => {
  const u = fact({ operational_status: "UNKNOWN", status_hour: null });
  const clean = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const decisions = run([u, clean]);
  assert.equal(decisions.get(u.lightdata_id).status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(decisions.get(clean.lightdata_id).status, ELITE_STATUS.AWARDED, "UNKNOWN nunca debe descalificar globalmente");
});

test("B: CANCELLED/REJECTED -> no generan, no penalizan (antes caían en un else sin decisión)", () => {
  const c = fact({ operational_status: "CANCELLED", status_hour: 12 });
  const rj = fact({ operational_status: "REJECTED", status_hour: 12 });
  const clean = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const decisions = run([c, rj, clean]);
  assert.equal(decisions.get(c.lightdata_id).status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(decisions.get(c.lightdata_id).reason, REASON.CANCELLED);
  assert.equal(decisions.get(rj.lightdata_id).status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(decisions.get(rj.lightdata_id).reason, REASON.REJECTED);
  assert.equal(decisions.get(clean.lightdata_id).status, ELITE_STATUS.AWARDED);
});

// ===================== C — Agregación driver/día (Casos A-J) =====================

test("Caso A: 10 DELIVERED <21, 0 excepciones -> 10 AWARDED", () => {
  const facts = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const decisions = run(facts);
  for (const f of facts) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("Caso B: 10 DELIVERED <21 + 1 ABSENT 21:30 -> 10 AWARDED (1 excepción tolerada)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const absent = fact({ operational_status: "ABSENT", status_hour: 21 });
  const decisions = run([...delivered, absent]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
  assert.equal(decisions.get(absent.lightdata_id).status, ELITE_STATUS.NOT_ELIGIBLE);
});

test("Caso C: 10 DELIVERED <21 + 2 excepciones 21-23 -> 10 AWARDED (tolerancia exacta)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const exc = [
    fact({ operational_status: "ABSENT", status_hour: 21 }),
    fact({ operational_status: "RESCHEDULED", status_hour: 22 }),
  ];
  const decisions = run([...delivered, ...exc]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("Caso D: 10 DELIVERED <21 + 3 excepciones 21-23 -> 0 AWARDED, 10 LOST (pero conservan su propio motivo individual)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const exc = [
    fact({ operational_status: "ABSENT", status_hour: 21 }),
    fact({ operational_status: "RESCHEDULED", status_hour: 22 }),
    fact({ operational_status: "ABSENT", status_hour: 21 }),
  ];
  const decisions = run([...delivered, ...exc]);
  for (const f of delivered) {
    assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
    // Ver auditoría "LYNX — Aura Flex / Elite individual vs pérdida
    // global": reason es SIEMPRE la verdad individual, nunca el motivo del
    // día — este candidato entregó bien, nunca estuvo "reprogramado".
    assert.equal(decisions.get(f.lightdata_id).reason, REASON.DELIVERED_PRE_21);
  }
});

test("Caso E: 10 DELIVERED <21 + 1 DELIVERED 23:01 -> 0 AWARDED, 10 LOST (motivo individual intacto)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const late = fact({ operational_status: "DELIVERED", status_hour: 23 });
  const decisions = run([...delivered, late]);
  for (const f of delivered) {
    assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
    assert.equal(decisions.get(f.lightdata_id).reason, REASON.DELIVERED_PRE_21, "nunca debe decir DELIVERED_POST_23 — ese no es SU hecho");
  }
  assert.equal(decisions.get(late.lightdata_id).reason, REASON.DELIVERED_POST_23, "el causante sí conserva su propio motivo real");
  assert.equal(decisions.get(late.lightdata_id).isCausante, true);
});

// Caso F/G (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto 2 —
// decisión explícita del producto, confirmada): un ABSENT/RESCHEDULED NUNCA
// descalifica solo por caer a las 23:00 o después — es SIEMPRE una
// excepción tardía más, igual que a las 21:05. La hora de ESTE hecho ya no
// escala a hardDisqualifier (antes de este cambio sí lo hacía) — "sin
// resolución al cierre" lo decide el hecho vigente al cutoff (resuelto
// aguas arriba por resolveEliteOperationalFact, ver operationalCloseResolver.js),
// nunca la hora de un ABSENT/RESCHEDULED que SÍ llegó a resolverse.
test("Caso F: 10 DELIVERED <21 + 1 ABSENT 23:01 -> 10 AWARDED (1 sola excepción, tolerada igual que a las 21hs)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const late = fact({ operational_status: "ABSENT", status_hour: 23 });
  const decisions = run([...delivered, late]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "un ABSENT>=23 ya NO descalifica solo — ver punto 2 de la decisión de producto");
  assert.equal(decisions.get(late.lightdata_id).isCausante, false);
});

test("Caso G: 10 DELIVERED <21 + 1 RESCHEDULED 23:01 -> 10 AWARDED (1 sola excepción, tolerada igual que a las 21hs)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const late = fact({ operational_status: "RESCHEDULED", status_hour: 23 });
  const decisions = run([...delivered, late]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "un RESCHEDULED>=23 ya NO descalifica solo — ver punto 2 de la decisión de producto");
  assert.equal(decisions.get(late.lightdata_id).isCausante, false);
});

test("Caso F/G combinado: 3 excepciones ABSENT/RESCHEDULED con horas MEZCLADAS (21/22/23) -> 0 AWARDED, 10 LOST por CANTIDAD, no por hora", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const exc = [
    fact({ operational_status: "ABSENT", status_hour: 21 }),
    fact({ operational_status: "RESCHEDULED", status_hour: 22 }),
    fact({ operational_status: "ABSENT", status_hour: 23 }), // la 3ra, y encima tardía — sigue contando igual
  ];
  const decisions = run([...delivered, ...exc]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST, "se pierde por la 3ra excepción (cantidad), nunca por la hora de una sola");
  for (const e of exc) assert.equal(decisions.get(e.lightdata_id).isCausante, false, "ninguna excepción Nadie/Reprogramado es individualmente 'causante' — lo es el conjunto");
});

test("Caso H: 10 DELIVERED <21 + 1 IN_PROGRESS al cierre -> 0 AWARDED, 10 LOST (motivo individual intacto, el IN_PROGRESS es el causante)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const inProgress = fact({ operational_status: "IN_PROGRESS", status_hour: null });
  const decisions = run([...delivered, inProgress]);
  for (const f of delivered) {
    assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
    assert.equal(decisions.get(f.lightdata_id).reason, REASON.DELIVERED_PRE_21);
    assert.equal(decisions.get(f.lightdata_id).isCausante, false);
  }
  assert.equal(decisions.get(inProgress.lightdata_id).reason, REASON.IN_PROGRESS);
  assert.equal(decisions.get(inProgress.lightdata_id).isCausante, true);
});

test("Caso I: 10 DELIVERED <21 + 2 excepciones normales + 1 excepción de origen excluido -> 10 AWARDED (el excluido no cuenta)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const exc = [
    fact({ operational_status: "ABSENT", status_hour: 21 }),
    fact({ operational_status: "RESCHEDULED", status_hour: 22 }),
    fact({ operational_status: "ABSENT", status_hour: 21, origen: "Directo" }), // excluido, sería la 3ra si contara
  ];
  const decisions = run([...delivered, ...exc]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("Caso J: Driver A se descalifica, Driver B (jornada limpia, evaluado aparte) conserva — aislamiento manual", () => {
  const aDelivered = Array.from({ length: 5 }, () => fact({ driver_id: "A", operational_status: "DELIVERED", status_hour: 10 }));
  const aBad = fact({ driver_id: "A", operational_status: "IN_PROGRESS", status_hour: null });
  const bDelivered = Array.from({ length: 5 }, () => fact({ driver_id: "B", operational_status: "DELIVERED", status_hour: 10 }));

  const decisionsA = run([...aDelivered, aBad]);
  const decisionsB = run(bDelivered);

  for (const f of aDelivered) assert.equal(decisionsA.get(f.lightdata_id).status, ELITE_STATUS.LOST);
  for (const f of bDelivered) assert.equal(decisionsB.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

// ===================== D — Límites horarios exactos =====================

test("D: DELIVERED 20:59 -> candidato", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 20 });
  assert.equal(run([f]).get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("D: DELIVERED 21:00 -> no Elite, sin penalización", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 21 });
  const d = run([f]).get(f.lightdata_id);
  assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(d.reason, REASON.DELIVERED_21_23);
});

test("D: DELIVERED 22:59 (representado como hour=22) -> no Elite, sin penalización", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 22 });
  const d = run([f]).get(f.lightdata_id);
  assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE);
  assert.equal(d.reason, REASON.DELIVERED_21_23);
});

test("D: DELIVERED 23:00 -> penalización global", () => {
  const clean = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const f = fact({ operational_status: "DELIVERED", status_hour: 23 });
  const decisions = run([clean, f]);
  assert.equal(decisions.get(clean.lightdata_id).status, ELITE_STATUS.LOST);
});

test("D: ABSENT 20:59 -> no Elite, no contador", () => {
  const clean = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const f = fact({ operational_status: "ABSENT", status_hour: 20 });
  const decisions = run([clean, f]);
  assert.equal(decisions.get(clean.lightdata_id).status, ELITE_STATUS.AWARDED, "antes de 21 no debe contar como excepción tardía");
});

test("D: ABSENT 21:00 -> late exception", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const threeExceptions = Array.from({ length: 3 }, () => fact({ operational_status: "ABSENT", status_hour: 21 }));
  const decisions = run([...delivered, ...threeExceptions]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST, "3 excepciones a las 21:00 en punto deben descalificar");
});

test("D: ABSENT 22:59 (hour=22) -> late exception", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const threeExceptions = Array.from({ length: 3 }, () => fact({ operational_status: "ABSENT", status_hour: 22 }));
  const decisions = run([...delivered, ...threeExceptions]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
});

test("D: ABSENT 23:00 -> NO penaliza solo (ver decisión de producto, punto 2: ya no escala por hora, es una excepción más)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const single = fact({ operational_status: "ABSENT", status_hour: 23 });
  const decisions = run([...delivered, single]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "1 sola excepción, aunque sea a las 23:00, sigue tolerada");
  assert.equal(decisions.get(single.lightdata_id).isLateException, true);
  assert.equal(decisions.get(single.lightdata_id).isCausante, false);
});

test("D: 3 ABSENT, uno de ellos a las 23:00 en punto -> descalifican por CANTIDAD (no por la hora del último)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const threeExceptions = [
    fact({ operational_status: "ABSENT", status_hour: 21 }),
    fact({ operational_status: "ABSENT", status_hour: 22 }),
    fact({ operational_status: "ABSENT", status_hour: 23 }),
  ];
  const decisions = run([...delivered, ...threeExceptions]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST, "3 excepciones deben descalificar, sin importar que una sea a las 23hs");
  for (const e of threeExceptions) assert.equal(decisions.get(e.lightdata_id).isCausante, false, "ninguna es individualmente causante — el conjunto sí");
});

test("D: RESCHEDULED <21 -> no cuenta como excepción tardía", () => {
  const clean = fact({ operational_status: "DELIVERED", status_hour: 10 });
  const early = fact({ operational_status: "RESCHEDULED", status_hour: 20 });
  const decisions = run([clean, early]);
  assert.equal(decisions.get(clean.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("D: 3 RESCHEDULED a las 21:00 en punto -> descalifican (tolerancia superada)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const exceptions = Array.from({ length: 3 }, () => fact({ operational_status: "RESCHEDULED", status_hour: 21 }));
  const decisions = run([...delivered, ...exceptions]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
});

test("D: 1 RESCHEDULED a las 23:00 en punto -> NO descalifica solo (ver decisión de producto, punto 2)", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const single = fact({ operational_status: "RESCHEDULED", status_hour: 23 });
  const decisions = run([...delivered, single]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
  assert.equal(decisions.get(single.lightdata_id).isLateException, true);
});

// ===================== E — Orígenes excluidos =====================

// Ya no hay escalación por hora para ABSENT/RESCHEDULED (ver punto 2 de
// la decisión de producto) — este test verifica que, aun así, un origen
// excluido sigue sin aportar ni siquiera una excepción tardía (su propio
// resultado individual nunca cambia, pero no puede sumar al contador
// ≤2 de nadie).
test("E: ABSENT de origen excluido NO suma ni siquiera como excepción tardía (cualquier hora)", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const excludedLate = fact({ operational_status: "ABSENT", status_hour: 23, origen: "TN" });
  const decisions = run([...delivered, excludedLate]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "origen excluido no debe contagiar, ni siquiera como excepción tardía");
  assert.equal(decisions.get(excludedLate.lightdata_id).isLateException, false, "origen excluido: ni cuenta como excepción");
});

test("E: el propio envío de origen excluido conserva su resultado individual normal (no cambia por ser excluido)", () => {
  const f = fact({ operational_status: "ABSENT", status_hour: 21, origen: "Directo" });
  const d = run([f]).get(f.lightdata_id);
  assert.equal(d.status, ELITE_STATUS.NOT_ELIGIBLE, "ABSENT nunca es candidato, sea cual sea el origen");
});

// Regresión real (ver informe "LYNX — Fase 1.5.4, paso 4", comparativa
// legacy vs nueva sobre 2026-09-23): un IN_PROGRESS de origen "Directo"
// (lightdata_id real 1560711, driver 188) SÍ estaba descalificando a los
// demás envíos Same Day del mismo driver con la primera versión de este
// archivo — la exclusión de origen solo estaba aplicada a ABSENT/
// RESCHEDULED, nunca a DELIVERED>=23/DELAYED/IN_PROGRESS. La decisión 10
// ("no pueden disparar post23_global_disqualification") se aplica a TODO
// descalificador duro, no solo a los horarios de ABSENT/RESCHEDULED.
test("E (regresión real): IN_PROGRESS de origen excluido NO descalifica a los demás envíos del driver", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const inProgressExcluded = fact({ operational_status: "IN_PROGRESS", status_hour: null, origen: "Directo" });
  const decisions = run([...delivered, inProgressExcluded]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("E: DELIVERED >=23 de origen excluido NO descalifica a los demás envíos del driver", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const lateExcluded = fact({ operational_status: "DELIVERED", status_hour: 23, origen: "TN" });
  const decisions = run([...delivered, lateExcluded]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

test("E: DELAYED de origen excluido NO descalifica a los demás envíos del driver", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const delayedExcluded = fact({ operational_status: "DELAYED", status_hour: 20, origen: "Directo" });
  const decisions = run([...delivered, delayedExcluded]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
});

// ===================== F — Turbo =====================

test("F: Turbo nunca genera, nunca cuenta, nunca descalifica — en cualquier horario/estado", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const turboLate = fact({ operational_status: "IN_PROGRESS", status_hour: null, is_turbo: true }); // sería hard disqualifier si no fuera Turbo
  const decisions = run([...delivered, turboLate]);
  assert.equal(decisions.get(turboLate.lightdata_id).status, ELITE_STATUS.TURBO);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "Turbo IN_PROGRESS no debe descalificar a los demás");
});

test("F: Turbo DELIVERED <21 tampoco es candidato Elite (Turbo es un esquema económico aparte)", () => {
  const f = fact({ operational_status: "DELIVERED", status_hour: 10, is_turbo: true });
  assert.equal(run([f]).get(f.lightdata_id).status, ELITE_STATUS.TURBO);
});

// ===================== G — UNKNOWN / datos inválidos =====================

test("G: UNKNOWN no descalifica ni solo ni junto a otros candidatos limpios", () => {
  const delivered = Array.from({ length: 10 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const unknowns = Array.from({ length: 5 }, () => fact({ operational_status: "UNKNOWN", status_hour: null }));
  const decisions = run([...delivered, ...unknowns]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "ningún volumen de UNKNOWN debe descalificar automáticamente");
});

test("G: timestamp inválido en DELIVERED/ABSENT/RESCHEDULED no descalifica", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const noHourAbsent = fact({ operational_status: "ABSENT", status_hour: null });
  const noHourRescheduled = fact({ operational_status: "RESCHEDULED", status_hour: undefined });
  const noHourDelivered = fact({ operational_status: "DELIVERED", status_hour: null });
  const decisions = run([...delivered, noHourAbsent, noHourRescheduled, noHourDelivered]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
  assert.equal(decisions.get(noHourAbsent.lightdata_id).reason, REASON.NO_TIMESTAMP);
  assert.equal(decisions.get(noHourDelivered.lightdata_id).reason, REASON.NO_TIMESTAMP);
});

test("G: DELAYED sin timestamp válido no descalifica automáticamente (decisión cerrada en el informe)", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const delayedNoHour = fact({ operational_status: "DELAYED", status_hour: null });
  const decisions = run([...delivered, delayedNoHour]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
  assert.equal(decisions.get(delayedNoHour.lightdata_id).reason, REASON.DELAYED_NO_TIMESTAMP);
});

test("G: DELAYED CON timestamp válido sí es descalificador duro", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const delayed = fact({ operational_status: "DELAYED", status_hour: 20 });
  const decisions = run([...delivered, delayed]);
  for (const f of delivered) assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
  assert.equal(decisions.get(delayed.lightdata_id).reason, REASON.DELAYED);
});

// ===================== H — Aislamiento =====================

test("H: dos operational_day distintos del mismo driver son independientes (llamadas separadas)", () => {
  const day1Bad = [fact({ operational_day: "2026-09-18", operational_status: "IN_PROGRESS", status_hour: null })];
  const day2Clean = Array.from({ length: 3 }, () => fact({ operational_day: "2026-09-19", operational_status: "DELIVERED", status_hour: 10 }));

  const decisionsDay1 = run(day1Bad);
  const decisionsDay2 = run(day2Clean);

  assert.equal(decisionsDay1.get(day1Bad[0].lightdata_id).status, ELITE_STATUS.NOT_ELIGIBLE);
  for (const f of day2Clean) assert.equal(decisionsDay2.get(f.lightdata_id).status, ELITE_STATUS.AWARDED, "un día descalificado no debe afectar a otro día del mismo driver");
});

// ===================== Día vs individual — separación (ver auditoría
// "LYNX — Aura Flex / Elite individual vs pérdida global") =====================

test("día con múltiples descalificadores duros: los candidatos conservan SU motivo individual (nunca el del día), y day.causanteIds lista a TODOS, no solo al primero", () => {
  const delivered = Array.from({ length: 3 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const dq1 = fact({ operational_status: "IN_PROGRESS", status_hour: null });
  const dq2 = fact({ operational_status: "DELIVERED", status_hour: 23 });
  const { decisions, day } = runFull([...delivered, dq1, dq2]);

  // Los 3 candidatos exitosos NUNCA heredan el motivo de dq1/dq2 — todos
  // muestran su propia verdad, "Entregado antes de las 21:00".
  for (const f of delivered) {
    assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.LOST);
    assert.equal(decisions.get(f.lightdata_id).reason, REASON.DELIVERED_PRE_21);
    assert.equal(decisions.get(f.lightdata_id).isCausante, false);
  }

  // day.reason es estable (el PRIMERO encontrado, mismo criterio de
  // siempre) — pero day.causanteIds junta a los DOS, no solo al primero.
  assert.equal(day.disqualified, true);
  assert.ok([REASON.IN_PROGRESS, REASON.DELIVERED_POST_23].includes(day.reason));
  assert.deepEqual(new Set(day.causanteIds), new Set([dq1.lightdata_id, dq2.lightdata_id]));
  assert.equal(decisions.get(dq1.lightdata_id).isCausante, true);
  assert.equal(decisions.get(dq2.lightdata_id).isCausante, true);
});

test("día GANADO: day.disqualified=false, day.reason=null, day.causanteIds=[], y cada candidato conserva su motivo individual positivo", () => {
  const delivered = Array.from({ length: 5 }, () => fact({ operational_status: "DELIVERED", status_hour: 10 }));
  const { decisions, day } = runFull(delivered);
  assert.equal(day.disqualified, false);
  assert.equal(day.reason, null);
  assert.deepEqual(day.causanteIds, []);
  for (const f of delivered) {
    assert.equal(decisions.get(f.lightdata_id).status, ELITE_STATUS.AWARDED);
    assert.equal(decisions.get(f.lightdata_id).reason, REASON.DELIVERED_PRE_21);
  }
});
