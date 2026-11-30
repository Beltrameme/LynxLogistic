// Plan de un chofer con Turbos (turboPlan), sin base: hora de llegada a cada
// parada, holgura contra el fin de la franja e inserción de un Turbo nuevo sin
// reordenar lo que ya tenía. También el turno y el tope (turboRules).
const test = require("node:test");
const assert = require("node:assert/strict");
const plan = require("../current/turbo/turboPlan");
const rules = require("../current/turbo/turboRules");

const TZ = "America/Argentina/Buenos_Aires";
const at = (hhmm) => new Date(`2026-11-04T${hhmm}:00-03:00`);
const CFG = { pickupMinutes: 10, dropoffMinutes: 5, marginMinutes: 10 };
// Matriz de minutos entre puntos (0 = partida): de a 10 min entre cualquier par.
const flat = (min = 10) => (i, j) => (i === j ? 0 : min * 60);
const start = { at: at("10:00") };

const P = (store, p, group = `g${store}`, route_ids = []) => ({ kind: "PICKUP", key: `P:${store}`, store_id: store, p, group, route_ids });
const D = (route, p, deadline, group, store = null) => ({ kind: "DROPOFF", key: `D:${route}`, route_id: route, p, deadline: at(deadline), group, store_id: store });

test("llegada a cada parada: viaje más los minutos fijos del retiro y de la entrega", () => {
  const stops = [P(1, 1, "g1", [11]), D(11, 2, "12:00", "g1"), D(12, 3, "12:00", "g1")];
  const ev = plan.evaluate(start, stops, flat(), CFG);
  assert.deepEqual(ev.stops.map((s) => s.eta.toISOString()), [at("10:10"), at("10:30"), at("10:45")].map((d) => d.toISOString()));
  // 12:00 - 10 de margen = 11:50: a las 10:30 sobran 80 min.
  assert.equal(ev.stops[1].slack_minutes, 80);
  assert.equal(ev.stops[0].slack_minutes, undefined, "un retiro no tiene franja");
  assert.equal(ev.end.toISOString(), at("10:50").toISOString());
  assert.equal(plan.worstSlack(ev), 65);
});

test("misma tienda con el retiro abierto: la entrega se suma después del retiro, sin otro retiro", () => {
  const base = [P(1, 1, "g1", [11, 12]), D(11, 2, "12:00", "g1")];
  const best = plan.bestInsertion(start, base, flat(), { pickup: null, dropoff: D(12, 3, "13:00", "g1"), reuseIndex: 0 }, CFG);
  assert.ok(best);
  assert.equal(best.stops.filter((s) => s.kind === "PICKUP").length, 1);
  assert.ok(best.stops.findIndex((s) => s.key === "D:12") > 0, "después del retiro");
});

test("elige la inserción que menos agrega: la entrega cercana va donde menos desvía", () => {
  // Puntos: 1 tienda, 2 y 3 entregas lejanas entre sí; la nueva (4) está pegada a la 2.
  const m = [
    [0, 600, 900, 1500, 900],
    [600, 0, 600, 1200, 700],
    [900, 600, 0, 1200, 60],
    [1500, 1200, 1200, 0, 1200],
    [900, 700, 60, 1200, 0],
  ];
  const sec = (i, j) => m[i][j];
  const base = [P(1, 1, "g1", [11, 12, 13]), D(11, 2, "13:00", "g1"), D(12, 3, "13:00", "g1")];
  const best = plan.bestInsertion(start, base, sec, { pickup: null, dropoff: D(13, 4, "13:00", "g1"), reuseIndex: 0 }, CFG);
  assert.deepEqual(best.stops.map((s) => s.key), ["P:1", "D:11", "D:13", "D:12"]);
  assert.ok(best.added_seconds < 20 * 60);
});

test("no entra si con él una entrega ya aceptada llega después del fin de su franja menos el margen", () => {
  // De a 20 min: una entrega que vence 11:10 (11:00 con margen) llega 10:50: sobran 10.
  const base = [P(1, 1, "g1", [11]), D(11, 2, "11:10", "g1")];
  // Un Turbo de otra tienda a 20 min: en cualquier lugar atrasa al de las 10:50 o llega tarde él.
  const best = plan.bestInsertion(start, base, flat(20), { pickup: P(2, 3, "new", [21]), dropoff: D(21, 4, "11:20", "new") }, CFG);
  assert.equal(best, null);
  // Con más plazo, entra al final (en «store» un grupo nuevo va entero, sin partir el otro).
  const ok = plan.bestInsertion(start, base, flat(20), { pickup: P(2, 3, "new", [21]), dropoff: D(21, 4, "13:00", "new") }, CFG);
  assert.deepEqual(ok.stops.map((s) => s.key), ["P:1", "D:11", "P:2", "D:21"]);
});

test("una entrega que ya venía tarde puede seguir tarde, pero no más", () => {
  const base = [P(1, 1, "g1", [11]), D(11, 2, "10:20", "g1")]; // llega 10:30 con límite 10:10: −20
  const ev = plan.evaluate(start, base, flat(), CFG);
  assert.equal(ev.stops[1].slack_minutes, -20);
  // Antes de ella la atrasaría 15 min más: no. Después, sin tocarla, sí.
  const after = plan.bestInsertion(start, base, flat(), { pickup: null, dropoff: D(12, 3, "13:00", "g1"), reuseIndex: 0 }, CFG);
  assert.deepEqual(after.stops.map((s) => s.key), ["P:1", "D:11", "D:12"]);
});

test("«store»: un grupo nuevo no parte el bloque de otro; «free» sí puede intercalar", () => {
  const base = [P(1, 1, "g1", [11, 12]), D(11, 2, "13:00", "g1"), D(12, 3, "13:00", "g1")];
  assert.deepEqual(plan.pickupPositions(base, { mode: "store" }), [0, 3]);
  assert.deepEqual(plan.pickupPositions(base, { mode: "free" }), [0, 1, 2, 3]);
  // Nunca antes de lo que el chofer ya está haciendo.
  assert.deepEqual(plan.pickupPositions(base, { mode: "free", fixed: 1 }), [1, 2, 3]);
  assert.deepEqual(plan.pickupPositions(base, { mode: "store", fixed: 1 }), [3]);
});

test("«free»: varias tiendas, el retiro siempre antes de su entrega", () => {
  const base = [P(1, 1, "g1", [11]), D(11, 2, "13:00", "g1")];
  const best = plan.bestInsertion(start, base, flat(), { pickup: P(2, 3, "new", [21]), dropoff: D(21, 4, "13:00", "new") }, { ...CFG, mode: "free" });
  const keys = best.stops.map((s) => s.key);
  assert.ok(keys.indexOf("P:2") < keys.indexOf("D:21"));
  assert.ok(keys.indexOf("P:1") < keys.indexOf("D:11"));
});

test("línea recta: distancia × 1,4 a la velocidad configurada", () => {
  // Obelisco → Plaza de Mayo, ~1 km: a 20 km/h y × 1,4, unos 4 min.
  const s = plan.straightSeconds([{ lat: -34.6037, lng: -58.3816 }, { lat: -34.6083, lng: -58.3712 }], 20);
  assert.equal(s[0][0], 0);
  assert.ok(s[0][1] > 200 && s[0][1] < 300, String(s[0][1]));
  assert.equal(s[0][1], s[1][0]);
});

test("turno y tope: mañana si la franja termina hasta las 13:00; el tope propio del chofer pisa el general", () => {
  assert.equal(rules.shiftOf(at("13:00"), "13:00", TZ), "morning");
  assert.equal(rules.shiftOf(at("13:01"), "13:00", TZ), "other");
  assert.equal(rules.shiftOf(at("12:00"), "mal", TZ), "morning", "sin hora válida, 13:00");
  const cfg = { max_turbos_morning: 10, max_turbos_other: 5 };
  assert.equal(rules.capFor({}, cfg, "morning"), 10);
  assert.equal(rules.capFor({ turbo_max_morning: null }, cfg, "other"), 5);
  assert.equal(rules.capFor({ turbo_max_morning: 3, turbo_max_other: 2 }, cfg, "morning"), 3);
  assert.equal(rules.capFor({ turbo_max_morning: 3, turbo_max_other: 2 }, cfg, "other"), 2);
});

test("lotes: por vencimiento mientras entren y hasta el tope; el que no entra empieza otro", () => {
  const pk = { kind: "PICKUP", key: "P:1", store_id: 1, p: 1, group: "lote", route_ids: [] };
  const ds = [D(11, 2, "11:00", "lote"), D(12, 3, "11:10", "lote"), D(13, 4, "11:20", "lote"), D(14, 5, "13:00", "lote")];
  // De a 10 min: 10:10 retiro, entregas 10:30, 10:45, 11:00, 11:15. El de
  // las 11:20 (11:10 con margen) llega 11:00: entra justo.
  const uno = plan.buildLotes(start, pk, ds, flat(), CFG, 10);
  assert.equal(uno.length, 1);
  assert.equal(uno[0].stops[0].kind, "PICKUP");
  assert.deepEqual(uno[0].stops[0].route_ids.sort(), [11, 12, 13, 14]);
  assert.ok(uno[0].stops.every((s) => s.slack_minutes == null || s.slack_minutes >= 0));
  // Con tope 2, dos lotes.
  const dos = plan.buildLotes(start, pk, ds, flat(), CFG, 2);
  assert.deepEqual(dos.map((l) => l.stops.length - 1), [2, 2]);
  // De a 40 min, el segundo ya no llega con el primero: va solo.
  const lento = plan.buildLotes(start, pk, [D(11, 2, "11:40", "lote"), D(12, 3, "11:50", "lote")], flat(40), CFG, 10);
  assert.equal(lento.length, 2);
});

test("2-opt: da vuelta un tramo si termina antes y sigue a tiempo", () => {
  // Tienda en 1; entregas 2 y 3 en línea: ir a 3 y volver a 2 es peor.
  const m = [[0, 300, 600, 900], [300, 0, 300, 600], [600, 300, 0, 300], [900, 600, 300, 0]];
  const sec = (i, j) => m[i][j];
  const stops = [P(1, 1, "g", [11, 12]), D(12, 3, "13:00", "g"), D(11, 2, "13:00", "g")];
  const ev = plan.improve(start, stops, sec, { ...CFG, fixed: 1 });
  assert.deepEqual(ev.stops.map((s) => s.key), ["P:1", "D:11", "D:12"]);
});
