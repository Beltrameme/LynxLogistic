// OperationalCloseResolver — tests puros, sin DB (ver "LYNX — Historial
// Operativo"). Cubre los 5 casos obligatorios de la aprobación + el caso
// "sin cierre previo" + la heurística administrativa ("por meli").
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveOperationalClose,
  isAdministrativeTransition,
  resolveStateAtCutoff,
  resolveEliteOperationalFact,
} = require("../legacy/lightdata/operationalCloseResolver");

function fact({ estado, estadoMl = null, fechaEstado, observedAt }) {
  return { estado, estado_ml: estadoMl, fecha_estado: fechaEstado, observed_at: observedAt || new Date() };
}

test("resolveOperationalClose - sin historial devuelve null (fallback: el caller usa el comportamiento actual)", () => {
  assert.equal(resolveOperationalClose([]), null);
  assert.equal(resolveOperationalClose(null), null);
});

test("resolveOperationalClose - Nadie 10:00 -> Entregado 17:00 = Entregado 17:00", () => {
  const rows = [
    fact({ estado: "Nadie", fechaEstado: "2026-10-02 10:00:00" }),
    fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: "2026-10-02 17:00:00" }),
  ];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "Entregado");
  assert.equal(resolved.fecha_estado, "2026-10-02 17:00:00");
});

test("resolveOperationalClose - Nadie 16:50 -> reprogramado por meli 23:09 = Nadie 16:50 (caso Brian Gonzalez real)", () => {
  const rows = [
    fact({ estado: "Nadie", fechaEstado: "2026-10-02 16:50:00" }),
    fact({ estado: "reprogramado por meli", fechaEstado: "2026-10-02 23:09:00" }),
  ];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "Nadie");
  assert.equal(resolved.fecha_estado, "2026-10-02 16:50:00");
});

test("resolveOperationalClose - Reprogramado real 20:30 -> reprogramado por meli 23:09 = Reprogramado real 20:30", () => {
  const rows = [
    fact({ estado: "Reprogramado", fechaEstado: "2026-10-02 20:30:00" }),
    fact({ estado: "reprogramado por meli", fechaEstado: "2026-10-02 23:09:00" }),
  ];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "Reprogramado");
  assert.equal(resolved.fecha_estado, "2026-10-02 20:30:00");
});

test("resolveOperationalClose - En camino a las 23:30 (único hecho) = En camino", () => {
  const rows = [fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: "2026-10-02 23:30:00" })];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "En camino");
});

test("resolveOperationalClose - Entregado 23:14 (único hecho) = Entregado 23:14", () => {
  const rows = [fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: "2026-10-02 23:14:00" })];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "Entregado");
  assert.equal(resolved.fecha_estado, "2026-10-02 23:14:00");
});

// Caso "sin cierre previo" (ver punto 2.5 de la aprobación): En camino ->
// reprogramado por meli, SIN Nadie/Reprogramado/Entregado real antes. El
// resolver debe ser conservador: la transición administrativa se
// descarta igual, pero como no hay ningún hecho no-administrativo
// alternativo, se cae al último hecho real observado ("En camino") en
// vez de inventar un Nadie/Reprogramado/Entregado que nunca existió.
test("resolveOperationalClose - En camino -> reprogramado por meli, SIN cierre previo = En camino (conservador, no inventa un hecho)", () => {
  const rows = [
    fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: "2026-10-02 18:00:00" }),
    fact({ estado: "reprogramado por meli", fechaEstado: "2026-10-02 23:09:00" }),
  ];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "En camino", "debe quedar en el último hecho REAL (En camino), nunca inventar Nadie/Reprogramado/Entregado");
  assert.equal(resolved.fecha_estado, "2026-10-02 18:00:00");
});

// Caso extremo: TODO lo observado es administrativo (no debería pasar en
// la práctica — "por meli" siempre es una transición desde ALGO real —
// pero el resolver debe seguir siendo conservador y no devolver null
// cuando sí hay datos).
test("resolveOperationalClose - si TODO lo observado es administrativo, devuelve la última transición real que existe (nunca null, nunca inventado)", () => {
  const rows = [fact({ estado: "reprogramado por meli", fechaEstado: "2026-10-02 23:09:00" })];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "reprogramado por meli");
});

test("resolveOperationalClose - el orden de entrada no importa, se reordena por fecha_estado", () => {
  const rows = [
    fact({ estado: "reprogramado por meli", fechaEstado: "2026-10-02 23:09:00" }),
    fact({ estado: "Nadie", fechaEstado: "2026-10-02 16:50:00" }),
  ];
  const resolved = resolveOperationalClose(rows);
  assert.equal(resolved.estado, "Nadie");
});

test("isAdministrativeTransition - detecta 'por meli' en estado o estado_ml, case-insensitive", () => {
  assert.equal(isAdministrativeTransition({ estado: "reprogramado por meli", estado_ml: null }), true);
  assert.equal(isAdministrativeTransition({ estado: "REPROGRAMADO POR MELI", estado_ml: null }), true);
  assert.equal(isAdministrativeTransition({ estado: "Nadie", estado_ml: null }), false);
  assert.equal(isAdministrativeTransition({ estado: "En camino reprogramado", estado_ml: null }), false);
});

// NO regla de horario (ver punto 2.4 de la aprobación: "NO usar
// 23:00-23:15 como regla, el patrón horario es evidencia, no requisito")
// — una "reprogramado por meli" a CUALQUIER hora se trata igual de
// administrativa, nunca se evalúa su hora.
test("isAdministrativeTransition - no depende de la hora (es un patrón de texto, nunca una ventana horaria)", () => {
  assert.equal(isAdministrativeTransition({ estado: "reprogramado por meli", estado_ml: null, fecha_estado: "2026-10-02 09:00:00" }), true);
});

// =====================================================================
// resolveStateAtCutoff / resolveEliteOperationalFact (ver "LYNX — Cierre
// definitivo Elite/Snapshot 06/10"): el punto crítico de esta auditoría.
// Casos A-D obligatorios, confirmados con el usuario.
// =====================================================================
const DAY = "2026-10-06";

test("resolveStateAtCutoff - sin ningún hecho pre-cutoff devuelve null (evidencia insuficiente)", () => {
  const rows = [fact({ estado: "reprogramado por meli", fechaEstado: `${DAY} 23:09:00` })];
  assert.equal(resolveStateAtCutoff(rows, { operationalDay: DAY }), null);
});

test("resolveStateAtCutoff - toma el ÚLTIMO hecho con hora < 23, ignora todo lo posterior", () => {
  const rows = [
    fact({ estado: "Nadie", fechaEstado: `${DAY} 20:30:00` }),
    fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${DAY} 22:00:00` }),
    fact({ estado: "reprogramado por meli", fechaEstado: `${DAY} 23:09:00` }),
  ];
  const r = resolveStateAtCutoff(rows, { operationalDay: DAY });
  assert.equal(r.estado, "Entregado");
  assert.equal(r.fecha_estado, `${DAY} 22:00:00`);
});

test("Caso A: En camino 17:00 -> Nadie 23:20 => al cutoff = En camino (sufficient=true)", () => {
  const rows = [fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: `${DAY} 17:00:00` }), fact({ estado: "Nadie", fechaEstado: `${DAY} 23:20:00` })];
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "En camino");
  assert.equal(cutoffEvidenceSufficient, true);
});

test("Caso B: Nadie 21:30 -> reprogramado por meli 23:10 => al cutoff = Nadie 21:30", () => {
  const rows = [fact({ estado: "Nadie", fechaEstado: `${DAY} 21:30:00` }), fact({ estado: "reprogramado por meli", fechaEstado: `${DAY} 23:10:00` })];
  const { fact: f } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "Nadie");
  assert.equal(f.fecha_estado, `${DAY} 21:30:00`);
});

test("Caso C: Nadie 20:30 -> Entregado 22:00 => Entregado 22:00 (último hecho pre-cutoff, no el primero)", () => {
  const rows = [fact({ estado: "Nadie", fechaEstado: `${DAY} 20:30:00` }), fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${DAY} 22:00:00` })];
  const { fact: f } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "Entregado");
});

// Caso D (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto 2):
// Entregado, aunque llegue DESPUÉS del cutoff, es la única transición que
// reemplaza lo que ya se sabía al corte — "gana" la REPRESENTACIÓN del
// hecho, nunca implica "gana Elite" (eso lo sigue decidiendo
// calculateEliteForDay sin cambios, ver eliteDecision.test.js).
test("Caso D: En camino 17:00 -> Entregado 23:03 => el FACT representativo es Entregado 23:03 (no En camino)", () => {
  const rows = [fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: `${DAY} 17:00:00` }), fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${DAY} 23:03:00` })];
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "Entregado");
  assert.equal(f.fecha_estado, `${DAY} 23:03:00`);
  assert.equal(cutoffEvidenceSufficient, true);
});

// Bug cross-day corregido (ver "LYNX — Validación integral pre-deploy",
// 2026-10-07): un Entregado eventual solo puede reemplazar el hecho
// vigente al cutoff cuando pertenece al MISMO operational_day (dateKey de
// su propio fecha_estado) — nunca si llega en un día calendario distinto,
// sin importar cuántas horas después. Antes de este fix, un Entregado del
// día siguiente pisaba silenciosamente En camino/Reprogramado/Nadie real
// del día del cutoff. Confirmado con datos reales locales: 286/7055
// envíos con evidencia real al cutoff tenían este patrón.
const NEXT_DAY = "2026-10-07";

test("cross-day: En camino 22:00 (día D) -> Entregado 14:06 (día D+1) => conserva En camino al cutoff, NO el Entregado del día siguiente", () => {
  const rows = [
    fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: `${DAY} 22:00:00` }),
    fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${NEXT_DAY} 14:06:00` }),
  ];
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "En camino", "un Entregado de OTRO día nunca debe pisar el hecho real vigente al cutoff");
  assert.equal(f.fecha_estado, `${DAY} 22:00:00`);
  assert.equal(cutoffEvidenceSufficient, true);
});

test("cross-day: Reprogramado 22:30 (día D) -> Entregado 14:06 (día D+1) => conserva Reprogramado al cutoff", () => {
  const rows = [
    fact({ estado: "Reprogramado", estadoMl: "shipped", fechaEstado: `${DAY} 22:30:00` }),
    fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${NEXT_DAY} 14:06:00` }),
  ];
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "Reprogramado");
  assert.equal(f.fecha_estado, `${DAY} 22:30:00`);
  assert.equal(cutoffEvidenceSufficient, true);
});

test("cross-day: Nadie 22:30 (día D) -> Entregado (día D+1) => conserva Nadie al cutoff", () => {
  const rows = [
    fact({ estado: "Nadie", fechaEstado: `${DAY} 22:30:00` }),
    fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${NEXT_DAY} 10:00:00` }),
  ];
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "Nadie");
  assert.equal(f.fecha_estado, `${DAY} 22:30:00`);
  assert.equal(cutoffEvidenceSufficient, true);
});

test("cross-day: sin operationalDay (no provisto), resolveStateAtCutoff tampoco filtra por día -- no se bloquea la precedencia por falta de fecha para comparar", () => {
  const rows = [
    fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: `${DAY} 22:00:00` }),
    fact({ estado: "Entregado", estadoMl: "delivered", fechaEstado: `${NEXT_DAY} 14:06:00` }),
  ];
  const { fact: f } = resolveEliteOperationalFact(rows, {});
  assert.equal(f.estado, "Entregado", "sin operationalDay, resolveStateAtCutoff (aguas arriba) ya no filtra por día -- mismo comportamiento de siempre, el chequeo nuevo nunca se vuelve más estricto que antes");
});

// Caso real 48159577056 (ver auditoría forense 05/10): secuencia completa
// de 4 transiciones, incluida la administrativa en el medio — la causa
// debe seguir siendo "En camino a las 23:00", NUNCA "Nadie post23".
test("48159577056 real: En camino 17:08 -> reprogramado por meli 23:08 -> Nadie 23:20 => En camino 17:08 (NO Nadie 23:20)", () => {
  const rows = [
    fact({ estado: "En camino", estadoMl: "shipped", fechaEstado: `${DAY} 17:08:00` }),
    fact({ estado: "reprogramado por meli", estadoMl: "shipped", fechaEstado: `${DAY} 23:08:00` }),
    fact({ estado: "Nadie", fechaEstado: `${DAY} 23:20:00` }),
  ];
  const { fact: f } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "En camino", "la causa es el estado vigente al cutoff, nunca el Nadie tardío post-cutoff");
  assert.equal(f.fecha_estado, `${DAY} 17:08:00`);
});

test("evidencia insuficiente: solo reprogramado por meli 23:09 (sin nada pre-cutoff) => usa eventual como fallback, cutoffEvidenceSufficient=false", () => {
  const rows = [fact({ estado: "reprogramado por meli", fechaEstado: `${DAY} 23:09:00` })];
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact(rows, { operationalDay: DAY });
  assert.equal(f.estado, "reprogramado por meli", "fallback conservador — no hay nada mejor, nunca se inventa un hecho pre-cutoff");
  assert.equal(cutoffEvidenceSufficient, false);
});

test("resolveEliteOperationalFact - sin historial devuelve fact=null, cutoffEvidenceSufficient=false", () => {
  const { fact: f, cutoffEvidenceSufficient } = resolveEliteOperationalFact([], { operationalDay: DAY });
  assert.equal(f, null);
  assert.equal(cutoffEvidenceSufficient, false);
});
