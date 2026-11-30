// Reglas puras del Turbo automático (sin base): franjas, vencimiento,
// distancia, ranking y validación de la configuración.

const test = require("node:test");
const assert = require("node:assert/strict");
const r = require("../current/turbo/turboRules");

const TZ = "America/Argentina/Buenos_Aires";
// 2026-09-24 es jueves (weekday 4). Las horas de abajo van en -03:00.
const at = (hhmm, day = "2026-09-24") => new Date(`${day}T${hhmm}:00-03:00`);

const WINDOWS = [
  { weekday: 4, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00", active: true },
  { weekday: 4, starts_at: "10:00", ends_at: "11:00", deliver_by: "13:00", active: true },
  { weekday: 4, starts_at: "14:00", ends_at: "15:00", deliver_by: "17:00", active: false },
  { weekday: 5, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00", active: true },
];

test("localParts: día y hora en la zona de Argentina, no en UTC", () => {
  const p = r.localParts(new Date("2026-09-24T23:30:00-03:00"), TZ);
  assert.deepEqual([p.year, p.month, p.day, p.hour, p.minute, p.weekday], [2026, 9, 24, 23, 30, 4]);
  const q = r.localParts(new Date("2026-09-25T02:59:59Z"), TZ); // todavía jueves a la noche en AR
  assert.deepEqual([q.day, q.hour, q.weekday], [24, 23, 4]);
});

test("matchWindow: inicio inclusive, fin exclusivo, respeta el día y las inactivas", () => {
  assert.equal(r.matchWindow(WINDOWS, at("09:00"), TZ).deliver_by, "12:00");
  assert.equal(r.matchWindow(WINDOWS, at("09:59"), TZ).deliver_by, "12:00");
  assert.equal(r.matchWindow(WINDOWS, at("10:00"), TZ).deliver_by, "13:00", "10:00 ya es la franja siguiente");
  assert.equal(r.matchWindow(WINDOWS, at("11:00"), TZ), null, "fuera de toda franja");
  assert.equal(r.matchWindow(WINDOWS, at("14:30"), TZ), null, "franja inactiva no cuenta");
  assert.equal(r.matchWindow(WINDOWS, at("09:30", "2026-09-26"), TZ), null, "sábado sin franjas");
  assert.equal(r.matchWindow(WINDOWS, at("09:30", "2026-09-25"), TZ).weekday, 5, "viernes tiene la suya");
  assert.equal(r.matchWindow([], at("09:30"), TZ), null);
});

test("deadlineFor: el vencimiento es fijo por franja, no depende del minuto de compra", () => {
  const w = WINDOWS[0];
  const d1 = r.deadlineFor(w, at("09:01"), TZ);
  const d2 = r.deadlineFor(w, at("09:59"), TZ);
  assert.equal(d1.toISOString(), new Date("2026-09-24T12:00:00-03:00").toISOString());
  assert.equal(d2.toISOString(), d1.toISOString());
  // una compra a las 23:30 hora AR es el día 25 en UTC: la fecha local manda
  const late = { weekday: 4, starts_at: "23:00", ends_at: "23:59", deliver_by: "23:45" };
  assert.equal(r.deadlineFor(late, at("23:30"), TZ).toISOString(), new Date("2026-09-24T23:45:00-03:00").toISOString());
});

test("localDateString y suggestDeliverBy", () => {
  assert.equal(r.localDateString(new Date("2026-09-25T02:30:00Z"), TZ), "2026-09-24");
  assert.equal(r.suggestDeliverBy("09:00", 3), "12:00");
  assert.equal(r.suggestDeliverBy("10:30", 2.5), "13:00");
  assert.equal(r.suggestDeliverBy("22:00", 3), null, "cruzaria la medianoche");
  assert.equal(r.suggestDeliverBy("9h", 3), null);
});

test("haversineKm: Obelisco → Parque Patricios ≈ 4 km", () => {
  const obelisco = { latitude: -34.6037, longitude: -58.3816 };
  const patricios = { latitude: -34.6365, longitude: -58.4017 };
  const km = r.haversineKm(obelisco, patricios);
  assert.ok(km > 3.5 && km < 4.5, `dio ${km}`);
  assert.equal(r.haversineKm(obelisco, obelisco), 0);
});

test("rankCandidates: los N más cercanos con distancia, sin los excluidos ni los que no tienen posición", () => {
  const store = { latitude: -34.60, longitude: -58.40 };
  const drivers = [
    { driver_id: 1, latitude: -34.61, longitude: -58.40 },   // ~1.1 km
    { driver_id: 2, latitude: -34.70, longitude: -58.40 },   // ~11 km
    { driver_id: 3, latitude: -34.605, longitude: -58.40 },  // ~0.6 km
    { driver_id: 4, latitude: null, longitude: null },
    { driver_id: 5, latitude: 0, longitude: 0 },             // coordenadas vacías de ML
    { driver_id: 6, latitude: -34.62, longitude: -58.40 },   // ~2.2 km
  ];
  const top = r.rankCandidates(drivers, store, { ringSize: 3, exclude: new Set([1]) });
  assert.deepEqual(top.map((d) => d.driver_id), [3, 6, 2]);
  assert.ok(top[0].distance_km < 1 && top[2].distance_km > 10);
  assert.deepEqual(r.rankCandidates(drivers, { latitude: null, longitude: null }), [], "sin tienda ubicada no hay ranking");
  assert.deepEqual(r.rankCandidates(drivers, store, { ringSize: 3, exclude: new Set([1]), maxKm: 5 }).map((d) => d.driver_id), [3, 6], "el de 11 km queda afuera del radio");
});

test("pickStoreDriver: el primero en el orden de la tienda que está dentro del radio, aunque haya otros más cerca", () => {
  const store = { latitude: -34.60, longitude: -58.40 };
  const candidates = [
    { driver_id: 1, latitude: -34.605, longitude: -58.40 },  // ~0.6 km, no asignado
    { driver_id: 2, latitude: -34.70, longitude: -58.40 },   // ~11 km
    { driver_id: 3, latitude: -34.65, longitude: -58.40 },   // ~5.6 km
    { driver_id: 4, latitude: -34.64, longitude: -58.40 },   // ~4.4 km
  ];
  const assigned = [{ driver_id: 9 }, { driver_id: 2 }, { driver_id: 3 }, { driver_id: 4 }];
  const pick = r.pickStoreDriver(assigned, candidates, store, { radiusKm: 8 });
  assert.equal(pick.driver_id, 3, "9 no tiene posición/no es apto, 2 está fuera del radio; 3 va antes que 4 aunque 4 esté más cerca");
  assert.ok(pick.distance_km > 5 && pick.distance_km < 6);
  assert.equal(r.pickStoreDriver(assigned, candidates, store, { radiusKm: 8, exclude: new Set([3]) }).driver_id, 4);
  assert.equal(r.pickStoreDriver(assigned, candidates, store, { radiusKm: 8, exclude: new Set([3, 4]) }), null, "ya se les ofreció a todos los que estaban en radio");
  assert.equal(r.pickStoreDriver(assigned, candidates, store, { radiusKm: 4 }), null, "con 4 km ninguno asignado entra");
  assert.equal(r.pickStoreDriver([], candidates, store, { radiusKm: 8 }), null, "tienda sin asignados");
  assert.equal(r.pickStoreDriver(assigned, candidates, { latitude: null, longitude: null }, { radiusKm: 8 }), null);
});

test("validateWindows: formato, orden y solapamiento por día", () => {
  assert.deepEqual(r.validateWindows(WINDOWS), []);
  const bad = r.validateWindows([
    { weekday: 7, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" },
    { weekday: 1, starts_at: "9am", ends_at: "10:00", deliver_by: "12:00" },
    { weekday: 1, starts_at: "10:00", ends_at: "10:00", deliver_by: "09:00" },
  ]);
  assert.ok(bad.some((e) => /weekday/.test(e)));
  assert.ok(bad.some((e) => /starts_at inválido/.test(e)));
  assert.ok(bad.some((e) => /ends_at debe ser posterior/.test(e)));
  assert.ok(bad.some((e) => /no puede cruzar la medianoche/.test(e)));
  const overlap = r.validateWindows([
    { weekday: 2, starts_at: "09:00", ends_at: "10:30", deliver_by: "12:00" },
    { weekday: 2, starts_at: "10:00", ends_at: "11:00", deliver_by: "13:00" },
    { weekday: 3, starts_at: "10:00", ends_at: "11:00", deliver_by: "13:00" },
  ]);
  assert.equal(overlap.length, 1);
  assert.match(overlap[0], /se solapan/);
  assert.deepEqual(r.validateWindows([
    { weekday: 2, starts_at: "09:00", ends_at: "10:30", deliver_by: "12:00", active: false },
    { weekday: 2, starts_at: "10:00", ends_at: "11:00", deliver_by: "13:00" },
  ]), [], "una inactiva no solapa");
  assert.deepEqual(r.validateWindows("x"), ["windows debe ser una lista"]);
});

test("la sugerencia de vencimiento no cruza la medianoche", () => {
  assert.equal(r.suggestDeliverBy("16:00", 3), "19:00");
  assert.equal(r.suggestDeliverBy("20:59", 3), "23:59", "23:59 es el ultimo vencimiento posible");
  assert.equal(r.suggestDeliverBy("21:00", 3), null, "seria 00:00 del dia siguiente: el CHECK lo rechaza");
  assert.equal(r.suggestDeliverBy("20:58", 3), "23:58");
  assert.equal(r.suggestDeliverBy("nada", 3), null);
});

test("localParts arma el formateador una vez por zona (en /live se llamaba varias veces por Turbo)", () => {
  const Original = Intl.DateTimeFormat;
  let armados = 0;
  Intl.DateTimeFormat = function (...args) { armados++; return new Original(...args); };
  try {
    // Una zona que no usa ninguna otra prueba de este archivo.
    for (let i = 0; i < 50; i++) r.localParts(new Date(Date.UTC(2026, 8, 24, 12, i)), "America/Argentina/Cordoba");
  } finally {
    Intl.DateTimeFormat = Original;
  }
  assert.equal(armados, 1);
  assert.equal(r.localParts(new Date("2026-09-24T23:30:00-03:00"), "America/Argentina/Cordoba").hour, 23);
});

test("hasCoords: las dos cargadas, en rango y distintas de (0,0)", () => {
  assert.equal(r.hasCoords({ latitude: -34.6037, longitude: -58.3816 }), true);
  assert.equal(r.hasCoords({ latitude: "-34.6", longitude: "-58.4" }), true);
  assert.equal(r.hasCoords({ latitude: -34603722, longitude: -58381559 }), false, "cargada sin el punto");
  assert.equal(r.hasCoords({ latitude: 91, longitude: -58.4 }), false);
  assert.equal(r.hasCoords({ latitude: -34.6, longitude: 181 }), false);
  assert.equal(r.hasCoords({ latitude: null, longitude: -58.4 }), false, "media coordenada no es una ubicación");
  assert.equal(r.hasCoords({ latitude: "", longitude: "" }), false);
  assert.equal(r.hasCoords({ latitude: 0, longitude: 0 }), false);
});
