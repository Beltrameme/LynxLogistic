// Turbos de hoy (current/turbo/turboTodayService.js) sin base: la validación
// de la fecha y lo que `decorate` arma para cada fila (estado, motivo,
// vencimiento). `decorate` es pura: recibe la fila de la consulta.

const test = require("node:test");
const assert = require("node:assert/strict");

const today = require("../current/turbo/turboTodayService");

// Una base que no se tiene que tocar.
const dbQueRevienta = { query: async () => { throw new Error("no debería consultar la base"); } };

test("listToday: una fecha que no existe da 400 sin tocar la base", async () => {
  for (const date of ["2026-02-30", "2026-13-01", "2026-04-31", "2026-1-01", "hoy"]) {
    await assert.rejects(
      () => today.listToday(dbQueRevienta, { date }),
      (e) => e.statusCode === 400 && e.code === "BAD_VALUE",
      date
    );
  }
});

/* =========================
   decorate: estado y motivo de cada fila
   ========================= */

const TZ = "America/Argentina/Buenos_Aires";
const NOW = new Date("2026-09-24T12:00:00-03:00"); // jueves
const WINDOWS = [{ weekday: 4, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" }];
const CFG = { active: true, radius_km: 8 };
// Un grado de latitud con el radio que usa haversineKm (6371 km).
const KM_POR_GRADO = (2 * Math.PI * 6371) / 360;

const fila = (extra = {}) => ({
  delivery_id: 1, tracking: 1, store_id: 10, store_name: "Tienda",
  store_latitude: -34.6, store_longitude: -58.4, delivery_latitude: -34.61, delivery_longitude: -58.4,
  ml_created_at: new Date("2026-09-24T09:30:00-03:00"), fecha_wynflex: null,
  ops_status: "ENTERED", status_ml: null,
  ...extra,
});
const deco = (r, ctx = {}) => today.decorate(r, { now: NOW, tz: TZ, windows: WINDOWS, cfg: CFG, ...ctx });

test("motivo sin despacho: las reglas del automático, rotulado «probable»", () => {
  // Tienda en (0,0): para el despacho no tiene ubicación (antes: «fuera del radio» a miles de km).
  let t = deco(fila({ store_latitude: 0, store_longitude: 0 }));
  assert.equal(t.estado, "SIN_CHOFER");
  assert.equal(t.detalle, "sin despacho automático, motivo probable: la tienda no tiene ubicación");

  // 8,04 km con radio 8: el despacho compara con 2 decimales y lo saltea (antes, con 1 decimal, «8 km» no superaba el radio).
  t = deco(fila({ delivery_latitude: -34.6 - 8.04 / KM_POR_GRADO }));
  assert.equal(t.detalle, "sin despacho automático, motivo probable: fuera del radio (8.04 km, el radio es 8 km)");

  t = deco(fila({ ml_created_at: new Date("2026-09-24T11:30:00-03:00") }));
  assert.equal(t.detalle, "sin despacho automático, motivo probable: fuera de franja (compró 11:30)");

  t = deco(fila(), { cfg: { active: false, radius_km: 8 } });
  assert.equal(t.detalle, "sin despacho automático, motivo probable: el módulo Turbo está apagado");

  // Sin ubicación del comprador el automático igual despacha (GEO_PENDING): no es el motivo.
  t = deco(fila({ delivery_latitude: null, delivery_longitude: null }));
  assert.doesNotMatch(t.detalle, /ubicación del comprador/);
  assert.equal(t.detalle, "sin despacho automático (no corrió o el envío estaba en otro recorrido)");
});

test("no entregado: «según Mercado Libre» solo si lo dice Mercado Libre", () => {
  // Sin resultado ni «no entregado» de ML no es un intento (D6): quedó con el chofer.
  const custodia = deco(fila({ ops_status: "NOT_DELIVERED" }));
  assert.deepEqual([custodia.estado, custodia.detalle], ["EN_CUSTODIA", "sin intento: quedó con el chofer"]);
  assert.equal(deco(fila({ ops_status: "NOT_DELIVERED", delivery_outcome: "RETURNED" })).estado, "NO_ENTREGADO");
  assert.equal(deco(fila({ status_ml: "not_delivered" })).detalle, "no entregado según Mercado Libre");
  assert.equal(deco(fila({ ops_status: "NOT_DELIVERED", delivery_outcome: "NOT_DELIVERED" })).detalle, "el chofer marcó no entregado");
});

test("vencimiento estimado: un Turbo sin compra de Mercado Libre (LightData) usa el alta en Lynx", () => {
  const t = deco(fila({ ml_created_at: null, fecha_wynflex: new Date("2026-09-24T09:30:00-03:00") }));
  assert.equal(t.vence_at, new Date("2026-09-24T12:00:00-03:00").toISOString());
  assert.equal(t.vence_estimado, true);
});

test("vencimiento estimado: con la promesa de ML de hoy vence al fin de esa promesa; sin el fin, con la franja de Lynx", () => {
  const promesa = (end, endEstimated = false) =>
    new Map([[1, { start: new Date("2026-09-24T11:00:00-03:00"), end: new Date(end), endEstimated }]]);
  let t = deco(fila(), { promesas: promesa("2026-09-24T13:00:00-03:00") });
  assert.equal(t.vence_at, new Date("2026-09-24T13:00:00-03:00").toISOString(), "la tienda tiene otro rango en ML: 13, no las 12 de Lynx");
  assert.equal(t.vence_estimado, true);
  t = deco(fila(), { promesas: promesa("2026-09-24T13:00:00-03:00", true) });
  assert.equal(t.vence_at, new Date("2026-09-24T12:00:00-03:00").toISOString(), "sin el fin de ML, la franja de Lynx");
  // Con despacho, manda el vencimiento que guardó el despacho.
  t = deco(fila({ dispatch_route_id: 5, dispatch_status: "OFFERING", deadline_at: new Date("2026-09-24T12:00:00-03:00") }), { promesas: promesa("2026-09-24T13:00:00-03:00") });
  assert.equal(t.vence_at, new Date("2026-09-24T12:00:00-03:00").toISOString());
  assert.equal(t.vence_estimado, false);
});

test("escalado: los avisos del despacho van traducidos", () => {
  const t = deco(fila({
    dispatch_route_id: 5, dispatch_status: "ESCALATED", dispatch_route_status: "PLANNED", ring: 0,
    warnings: ["FORCED", "OUT_OF_WINDOW", "NO_CANDIDATES"],
  }));
  assert.equal(t.detalle, "escalado: forzado por el coordinador, fuera de franja, sin choferes disponibles");
});

test("escalado porque ya no estaba para retirar (NOT_DISPATCHABLE): el aviso va traducido", () => {
  const t = deco(fila({
    dispatch_route_id: 5, dispatch_status: "ESCALATED", dispatch_route_status: "PLANNED", ring: 1,
    warnings: ["NOT_DISPATCHABLE"],
  }));
  assert.equal(t.detalle, "escalado: ya no estaba para retirar en la tienda");
});
