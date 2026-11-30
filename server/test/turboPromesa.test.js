// Promesa de entrega de Mercado Libre en Turbo, sin base: leer la promesa,
// decidir si es para otro día (programado), cuándo sale a ofrecerse y el
// motivo que llega al aviso del poller. Los casos son de la copia de prod
// (2-nov y 3-nov de 2026).
const test = require("node:test");
const assert = require("node:assert/strict");
const rules = require("../current/turbo/turboRules");
const { paraElAviso } = require("../current/turbo/dispatchWithPool");

const TZ = "America/Argentina/Buenos_Aires";
const at = (s) => new Date(s);
const franja = (inicio, fin = null) => ({ estimated_delivery_date: inicio, estimated_delivery_end: fin });

test("promesa: inicio de la columna y fin del crudo; sin fin (o un fin imposible), inicio + 2 h; sin inicio, ninguna", () => {
  const p = rules.promiseOf(franja("2026-11-03T10:00:00-03:00", "2026-11-03T12:00:00-03:00"));
  assert.equal(p.start.toISOString(), "2026-11-03T13:00:00.000Z");
  assert.equal(p.end.toISOString(), "2026-11-03T15:00:00.000Z");
  assert.equal(p.endEstimated, false);
  assert.equal(rules.promiseOf(franja("2026-11-03T12:00:00-03:00")).end.toISOString(), "2026-11-03T17:00:00.000Z");
  assert.equal(rules.promiseOf(franja("2026-11-03T12:00:00-03:00", "2026-11-03T11:00:00-03:00")).endEstimated, true);
  assert.equal(rules.promiseOf(franja(null)), null);
  assert.equal(rules.promiseOf(undefined), null);
});

test("vencimiento de hoy: el fin de la promesa de ML si es de hoy y trae el fin; si no, la franja de Lynx (COMIC CENTER, 10-nov)", () => {
  const now = at("2026-11-10T09:47:00-03:00");
  const compra = at("2026-11-10T09:46:56-03:00");
  const W = { weekday: 2, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" };
  // La tienda no tiene en ML el rango de 9 a 10: ML la promete de 11 a 13.
  let r = rules.todayDeadline(rules.promiseOf(franja("2026-11-10T11:00:00-03:00", "2026-11-10T13:00:00-03:00")), W, compra, now, TZ);
  assert.deepEqual([r.deadline.toISOString(), r.start.toISOString(), r.from], ["2026-11-10T16:00:00.000Z", "2026-11-10T14:00:00.000Z", "ML"]);
  // Sin el fin en el crudo: la franja de Lynx, sin inicio (no se mezcla el inicio de ML con el fin de Lynx).
  r = rules.todayDeadline(rules.promiseOf(franja("2026-11-10T11:00:00-03:00")), W, compra, now, TZ);
  assert.deepEqual([r.deadline.toISOString(), r.start, r.from], ["2026-11-10T15:00:00.000Z", null, "LYNX"]);
  // Prometido para otro día (un forzado o una asignación a mano para ahora): la franja de hoy.
  const manana = rules.promiseOf(franja("2026-11-11T11:00:00-03:00", "2026-11-11T13:00:00-03:00"));
  assert.equal(rules.todayDeadline(manana, W, compra, now, TZ).from, "LYNX");
  // Sin promesa (los de LightData): la franja; sin franja ni promesa, nada.
  assert.equal(rules.todayDeadline(null, W, compra, now, TZ).deadline.toISOString(), "2026-11-10T15:00:00.000Z");
  assert.equal(rules.todayDeadline(null, null, compra, now, TZ), null);
  // Con la promesa de hoy no hace falta la franja.
  assert.equal(rules.todayDeadline(rules.promiseOf(franja("2026-11-10T11:00:00-03:00", "2026-11-10T13:00:00-03:00")), null, compra, now, TZ).from, "ML");
});

test("programado: decide el día que promete ML, no la hora de la compra", () => {
  const manana = rules.promiseOf(franja("2026-11-03T10:00:00-03:00", "2026-11-03T12:00:00-03:00"));
  const hoy = rules.promiseOf(franja("2026-11-02T12:00:00-03:00", "2026-11-02T14:00:00-03:00"));
  // PC REGISTRADA, 2-nov 10:10: ML ya prometía el martes.
  assert.equal(rules.scheduledDay(manana, at("2026-11-02T10:10:00-03:00"), TZ), "2026-11-03");
  // FIX SALUD, 2-nov 11:55: para el mismo día, sigue con las franjas de Lynx.
  assert.equal(rules.scheduledDay(hoy, at("2026-11-02T11:55:00-03:00"), TZ), null);
  // Domingo 21:38 → lunes.
  const lunes = rules.promiseOf(franja("2026-11-02T10:00:00-03:00", "2026-11-02T12:00:00-03:00"));
  assert.equal(rules.scheduledDay(lunes, at("2026-11-01T21:38:00-03:00"), TZ), "2026-11-02");
  // 07:41 con promesa de hoy: no se programa (los de hoy no cambian).
  assert.equal(rules.scheduledDay(hoy, at("2026-11-02T07:41:00-03:00"), TZ), null);
  // Una promesa de un día que ya pasó tampoco: no hay a qué día moverla.
  assert.equal(rules.scheduledDay(hoy, at("2026-11-04T09:00:00-03:00"), TZ), null);
  assert.equal(rules.scheduledDay(null, at("2026-11-02T10:00:00-03:00"), TZ), null);
  // A las 23:30 de Buenos Aires (ya es otro día en UTC) mañana sigue siendo mañana.
  assert.equal(rules.scheduledDay(manana, at("2026-11-02T23:30:00-03:00"), TZ), "2026-11-03");
});

test("hora de salida: el día prometido a la hora configurada, en hora de Buenos Aires", () => {
  assert.equal(rules.activationAt("2026-11-03", "08:30", TZ).toISOString(), "2026-11-03T11:30:00.000Z");
  assert.equal(rules.activationAt("2026-11-03", "09:15:00", TZ).toISOString(), "2026-11-03T12:15:00.000Z");
  assert.equal(rules.activationAt("2026-11-03", "mal", TZ).toISOString(), "2026-11-03T11:30:00.000Z", "sin hora válida, 08:30");
});

test("aviso del poller: un programado sale como no despachado ahora, con el día, la franja y la hora de salida", () => {
  const out = {
    dispatched: true, scheduled: true, scheduled_for: "2026-11-03", offer_at: at("2026-11-03T08:30:00-03:00"),
    dispatch: { window_start_at: "2026-11-03T10:00:00-03:00", deadline_at: "2026-11-03T12:00:00-03:00" }, offers: [], route: { id: 7 },
  };
  const aviso = paraElAviso(out, { tz: TZ });
  assert.equal(aviso.dispatched, false);
  assert.equal(aviso.skipped, "programado para el 03/11 de 10:00 a 12:00, sale a ofrecerse a las 08:30");
  assert.equal(aviso.route.id, 7, "el resto viaja igual");
  const deHoy = { dispatched: true, route: { id: 8 }, offers: [{}, {}] };
  assert.equal(paraElAviso(deHoy, { tz: TZ }), deHoy, "uno de hoy no se toca");
});

test("horario sin avisos: de las 21:00 a las 08:30, cruzando la medianoche", () => {
  const q = (hora) => rules.isQuiet(at(`2026-11-03T${hora}:00-03:00`), "21:00", "08:30", TZ);
  assert.equal(q("20:59"), false);
  assert.equal(q("21:00"), true);
  assert.equal(q("23:59"), true);
  assert.equal(q("00:30"), true);
  assert.equal(q("08:29"), true);
  assert.equal(q("08:30"), false);
  assert.equal(q("12:00"), false);
  // Sin una hora válida (o el mismo inicio y fin), nunca.
  assert.equal(rules.isQuiet(at("2026-11-03T22:00:00-03:00"), "mal", "08:30", TZ), false);
  assert.equal(rules.isQuiet(at("2026-11-03T22:00:00-03:00"), "08:30", "08:30", TZ), false);
  // Un rango del mismo día también se entiende.
  assert.equal(rules.isQuiet(at("2026-11-03T13:30:00-03:00"), "13:00", "14:00", TZ), true);
});
