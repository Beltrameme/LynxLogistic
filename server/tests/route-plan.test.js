// Ruteador del chofer: orden sugerido (routeOrder) y el servicio que propone y
// guarda el orden de un reparto (routePlanService). Sin base: una base falsa
// que contesta por SQL, y la matriz de Valhalla inyectada.

const test = require("node:test");
const assert = require("node:assert/strict");

const { planOrder, haversineKm } = require("../current/routes/routeOrder");
const plan = require("../current/routes/routePlanService");
const { StreetRoutingError } = require("../current/routes/streetRoutingService");

/* ---------- routeOrder: los casos de src/lib/routeOrder.test.ts ---------- */

const linea = (n) => Array.from({ length: n }, (_, i) => ({ lat: -34.6, lng: -58.5 + i * 0.011 }));

test("planOrder: con costo por calle (mano única) ordena por ese costo y no por la línea recta", () => {
  const pts = linea(4);
  const ini = { lat: -34.6, lng: -58.5 + 0.0165 };
  const pos = (n) => (n === "start" ? 1.5 : n === "end" ? 0 : n);
  const cost = (a, b) => { const d = pos(b) - pos(a); return d >= 0 ? d : -d * 10; };
  const calle = planOrder(pts, ini, null, cost);
  assert.deepEqual(calle.order, [0, 1, 2, 3]);
  assert.notDeepEqual(planOrder(pts, ini).order, calle.order);
  assert.ok(Math.abs(calle.total - 18) < 1e-6);
});

test("planOrder: con costo asimétrico nunca empeora el vecino más cercano", () => {
  const pts = Array.from({ length: 40 }, (_, i) => ({ lat: -34.6 + ((i * 37) % 23) * 0.004, lng: -58.45 + ((i * 53) % 29) * 0.004 }));
  const dep = { lat: -34.65, lng: -58.49 };
  const P = (n) => (n === "start" || n === "end" ? dep : pts[n]);
  const cost = (a, b) => haversineKm(P(a), P(b)) * (P(b).lat > P(a).lat ? 2 : 1);
  const r = planOrder(pts, dep, dep, cost);
  assert.equal(new Set(r.order).size, 40);
  const left = new Set(pts.map((_, i) => i));
  let cur = "start", nn = 0;
  while (left.size) {
    let best = -1;
    left.forEach((i) => { if (best === -1 || cost(cur, i) < cost(cur, best)) best = i; });
    nn += cost(cur, best); left.delete(best); cur = best;
  }
  nn += cost(cur, "end");
  assert.ok(r.total <= nn + 1e-9);
});

test("planOrder: ordena una línea desde el inicio; con fin termina en la punta más cercana al fin", () => {
  const pts = linea(8);
  const mezcla = [pts[5], pts[1], pts[7], pts[0], pts[3], pts[6], pts[2], pts[4]];
  assert.deepEqual(planOrder(mezcla, { lat: -34.6, lng: -58.52 }).order.map((i) => mezcla[i]), pts);
  const five = linea(5);
  const r = planOrder(five, { lat: -34.6, lng: -58.5 + 0.022 }, { lat: -34.6, lng: -58.3 });
  assert.equal(r.order[r.order.length - 1], 4);
});

test("planOrder: sin coordenadas (null, 0,0, fuera del país) van al final, en su orden", () => {
  const pts = linea(3);
  const items = [null, pts[2], { lat: 0, lng: 0 }, pts[0], { lat: 40.4, lng: -3.7 }, pts[1]];
  const r = planOrder(items, pts[0]);
  assert.deepEqual(r.order, [3, 5, 1, 0, 2, 4]);
  assert.deepEqual(r.missing, [0, 2, 4]);
});

/* ---------- servicio ---------- */

const WAREHOUSE = { id: 3, name: "Planta Barracas", address: "Iriarte 2000", latitude: -34.64, longitude: -58.38 };
const HOME = { address: "Av. Rivadavia 6000", latitude: -34.625, longitude: -58.445 };

// Paradas a lo largo de una calle; el depósito queda al este.
const at = (i) => ({ lat: -34.63, lng: -58.40 - i * 0.01 });
const stopRow = (id, status, i, extra = {}) => ({ id, status, stop_lat: at(i).lat, stop_lng: at(i).lng, delivery_lat: null, delivery_lng: null, ...extra });

function fakeDb({ route = {}, stops = [], warehouse = WAREHOUSE, home = HOME, vehiculo = "Auto" } = {}) {
  const r = { id: 158, type: "DELIVERY", status: "LOADED", warehouse_id: 3, driver_id: 7, ...route };
  const calls = [];
  const db = {
    calls,
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (/FROM public\.routes WHERE id = \$1/.test(sql)) return { rows: [r] };
      if (/FROM public\.warehouses w/.test(sql)) return { rows: warehouse ? [warehouse] : [] };
      if (/FROM public\.driver_data dd WHERE dd\.id/.test(sql)) return { rows: [home ? { ...home, updated_at: null, updated_by: null } : { address: null, latitude: null, longitude: null }] };
      if (/SELECT vehiculo FROM public\.driver_data/.test(sql)) return { rows: [{ vehiculo }] };
      if (/LEFT JOIN LATERAL/.test(sql)) return { rows: stops };
      if (/SELECT id::int AS id, status FROM public\.route_stops/.test(sql)) return { rows: stops.map(({ id, status }) => ({ id, status })) };
      if (/JOIN public\.users u/.test(sql)) return { rows: [] };
      if (/FROM public\.route_stops rs\s+LEFT JOIN public\.route_stop_pickups/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  return db;
}

// Matriz por calle falsa: tiempo = distancia en línea recta, pero ir hacia el
// oeste cuesta el triple (como una mano única).
function fakeMatrix(log = []) {
  return async (points, opts) => {
    log.push({ points, opts });
    const seconds = points.map((a) => points.map((b) => {
      const km = haversineKm(a, b);
      return Math.round(km * 120 * (b.lng < a.lng ? 3 : 1));
    }));
    const km = points.map((a) => points.map((b) => Math.round(haversineKm(a, b) * 1000) / 1000));
    return { seconds, km };
  };
}

test("preview: sale del depósito y termina en el domicilio, con coordenadas que resuelve el servidor", async () => {
  const stops = [stopRow(11, "PENDING", 3), stopRow(12, "PENDING", 1), stopRow(13, "PENDING", 2)];
  const log = [];
  const db = fakeDb({ stops });
  const r = await plan.preview(db, 158, 7, {
    start: { kind: "WAREHOUSE", latitude: 0, longitude: 0 }, // la app no impone coordenadas del depósito
    end: { kind: "HOME" },
  }, { matrix: fakeMatrix(log) });
  assert.deepEqual(r.stop_ids, [12, 13, 11], "del depósito (este) hacia el domicilio (oeste)");
  assert.deepEqual(r.current_stop_ids, [11, 12, 13]);
  assert.equal(r.vehicle, "default");
  assert.deepEqual(r.start, { kind: "WAREHOUSE", label: "Planta Barracas" });
  assert.deepEqual(r.end, { kind: "HOME", label: "Mi domicilio" });
  // Una sola matriz: 3 paradas + depósito + domicilio, con las coordenadas de la base.
  assert.equal(log.length, 1);
  assert.equal(log[0].points.length, 5);
  assert.deepEqual(log[0].points[3], { lat: WAREHOUSE.latitude, lng: WAREHOUSE.longitude });
  assert.deepEqual(log[0].points[4], { lat: HOME.latitude, lng: HOME.longitude });
  assert.equal(log[0].opts.vehicle, undefined, "auto: el perfil del servidor");
  assert.ok(r.proposed.minutes <= r.current.minutes);
  assert.equal(r.proposed.unreachable_legs, 0);
  assert.ok(!db.calls.some((c) => /^\s*(UPDATE|INSERT|DELETE)|FOR UPDATE/.test(c.sql)), "la vista previa no escribe ni bloquea");
});

test("preview: lo ya visitado no se mueve y se fijan primera y última", async () => {
  const stops = [stopRow(21, "DONE", 5), stopRow(22, "PENDING", 1), stopRow(23, "ARRIVED", 6), stopRow(24, "PENDING", 2), stopRow(25, "PENDING", 3), stopRow(26, "PENDING", 4)];
  const r = await plan.preview(fakeDb({ stops, route: { status: "IN_PROGRESS" } }), 158, 7, {
    start: { kind: "GPS", latitude: -34.63, longitude: -58.39 }, end: { kind: "NONE" }, first_stop_id: 26, last_stop_id: 22,
  }, { matrix: fakeMatrix() });
  assert.equal(r.stop_ids[0], 21);
  assert.equal(r.stop_ids[2], 23);
  const pending = r.stop_ids.filter((x) => ![21, 23].includes(x));
  assert.equal(pending[0], 26);
  assert.equal(pending[pending.length - 1], 22);
  assert.equal(r.end, null);
  assert.deepEqual(r.start, { kind: "GPS", label: "Tu ubicación" });
});

test("preview: usa la ubicación actual del envío antes que la copiada en la parada; sin ninguna, al final y se informa", async () => {
  const stops = [
    stopRow(31, "PENDING", 1, { stop_lat: 0, stop_lng: 0, delivery_lat: at(2).lat, delivery_lng: at(2).lng }),
    stopRow(32, "PENDING", 1, { stop_lat: null, stop_lng: null }),
    stopRow(33, "PENDING", 1),
  ];
  const log = [];
  const r = await plan.preview(fakeDb({ stops }), 158, 7, { start: { kind: "WAREHOUSE" }, end: { kind: "NONE" } }, { matrix: fakeMatrix(log) });
  assert.deepEqual(r.stop_ids, [33, 31, 32]);
  assert.deepEqual(r.missing_stop_ids, [32]);
  assert.deepEqual(log[0].points[0], { lat: at(2).lat, lng: at(2).lng }, "la 31, con la ubicación del envío");
  assert.equal(log[0].points.length, 3, "31, 33 y el depósito: la 32 no tiene ubicación");
});

test("preview: con moto pide la matriz de moto; Valhalla caído → sin propuesta (nunca línea recta)", async () => {
  const stops = [stopRow(41, "PENDING", 2), stopRow(42, "PENDING", 1)];
  const log = [];
  await plan.preview(fakeDb({ stops, vehiculo: "Moto 110cc" }), 158, 7, { start: { kind: "WAREHOUSE" }, end: { kind: "HOME" } }, { matrix: fakeMatrix(log) });
  assert.equal(log[0].opts.vehicle, "motorcycle");
  assert.equal(log[0].opts.timeoutMs, 15000);
  const down = async () => { throw new StreetRoutingError("Valhalla no responde", 503); };
  const db = fakeDb({ stops });
  await assert.rejects(plan.preview(db, 158, 7, { start: { kind: "WAREHOUSE" }, end: { kind: "HOME" } }, { matrix: down }),
    (e) => e.statusCode === 503 && e.code === "ROUTING_UNAVAILABLE" && /Valhalla no responde/.test(e.message) && /Tu orden no cambió/.test(e.message));
  assert.ok(!db.calls.some((c) => /^\s*(UPDATE|INSERT|DELETE)/.test(c.sql)), "la vista previa no escribe");
  // Un error que no es de ruteo no se tapa.
  await assert.rejects(plan.preview(fakeDb({ stops }), 158, 7, {}, { matrix: async () => { throw new TypeError("bug"); } }), TypeError);
});

test("preview: un tramo sin camino por calle no se elige y se cuenta", async () => {
  const stops = [stopRow(51, "PENDING", 1), stopRow(52, "PENDING", 2)];
  const matrix = async (points) => {
    const m = await fakeMatrix()(points);
    m.seconds[0][1] = null; // 51 → 52 sin camino
    return m;
  };
  const r = await plan.preview(fakeDb({ stops }), 158, 7, { start: { kind: "GPS", latitude: -34.63, longitude: -58.405 } }, { matrix });
  assert.deepEqual(r.stop_ids, [52, 51]);
  assert.equal(r.proposed.unreachable_legs, 0);
  assert.equal(r.current.unreachable_legs, 1);
});

test("preview: sin domicilio, o sin depósito con ubicación, se informa (422) para elegir otro punto", async () => {
  const stops = [stopRow(61, "PENDING", 1)];
  await assert.rejects(plan.preview(fakeDb({ stops, home: null }), 158, 7, { end: { kind: "HOME" } }, { matrix: fakeMatrix() }),
    (e) => e.statusCode === 422 && e.code === "END_UNAVAILABLE" && /Mi domicilio/.test(e.message));
  await assert.rejects(plan.preview(fakeDb({ stops, home: { address: "Calle 1", latitude: null, longitude: null } }), 158, 7, { end: { kind: "HOME" } }, { matrix: fakeMatrix() }),
    (e) => e.code === "END_UNAVAILABLE");
  await assert.rejects(plan.preview(fakeDb({ stops, warehouse: { ...WAREHOUSE, latitude: 0, longitude: 0 } }), 158, 7, { start: { kind: "WAREHOUSE" } }, { matrix: fakeMatrix() }),
    (e) => e.code === "START_UNAVAILABLE");
  await assert.rejects(plan.preview(fakeDb({ stops }), 158, 7, { start: { kind: "CUSTOM", latitude: 40.4, longitude: -3.7 } }, { matrix: fakeMatrix() }),
    (e) => e.statusCode === 400);
  await assert.rejects(plan.preview(fakeDb({ stops }), 158, 7, { first_stop_id: 999 }, { matrix: fakeMatrix() }), (e) => e.statusCode === 400);
});

test("preview y places: solo el chofer del recorrido, solo repartos abiertos", async () => {
  const stops = [stopRow(71, "PENDING", 1)];
  await assert.rejects(plan.preview(fakeDb({ stops }), 158, 8, {}, { matrix: fakeMatrix() }), (e) => e.statusCode === 403);
  for (const route of [{ type: "TURBO" }, { type: "PICKUP" }, { status: "COMPLETED" }, { status: "PLANNED" }]) {
    await assert.rejects(plan.places(fakeDb({ stops, route }), 158, 7), (e) => e.statusCode === 409 && e.code === "NOT_PLANNABLE", JSON.stringify(route));
  }
  const p = await plan.places(fakeDb({ stops }), 158, 7);
  assert.equal(p.warehouse.valid, true);
  assert.equal(p.home.valid, true);
  assert.equal((await plan.places(fakeDb({ stops, home: null, warehouse: null }), 158, 7)).home, null);
});

test("saveDriverOrder: guarda en dos pasadas, toca updated_at y devuelve el recorrido", async () => {
  const stops = [stopRow(81, "DONE", 1), stopRow(82, "PENDING", 2), stopRow(83, "PENDING", 3)];
  const db = fakeDb({ stops });
  const route = await plan.saveDriverOrder(db, 158, 7, { stop_ids: [81, 83, 82], expected_stop_ids: [81, 82, 83] });
  assert.equal(route.order_changed, true);
  assert.ok(db.calls.some((c) => /FOR UPDATE/.test(c.sql)), "bloquea el recorrido");
  const seqs = db.calls.filter((c) => /UPDATE public\.route_stops SET sequence/.test(c.sql)).map((c) => c.params);
  assert.deepEqual(seqs, [[81, 100000], [83, 100001], [82, 100002], [81, 1], [83, 2], [82, 3]]);
  assert.ok(db.calls.some((c) => /UPDATE public\.routes SET updated_at = NOW\(\)/.test(c.sql)));
});

test("saveDriverOrder: sin cambios no escribe; recorrido cambiado → 409; lo visitado no se mueve", async () => {
  const stops = [stopRow(91, "ARRIVED", 1), stopRow(92, "PENDING", 2), stopRow(93, "PENDING", 3)];
  const same = fakeDb({ stops });
  assert.equal((await plan.saveDriverOrder(same, 158, 7, { stop_ids: [91, 92, 93], expected_stop_ids: [91, 92, 93] })).order_changed, false);
  assert.ok(!same.calls.some((c) => /^\s*UPDATE/.test(c.sql)));
  await assert.rejects(plan.saveDriverOrder(fakeDb({ stops }), 158, 7, { stop_ids: [91, 93, 92], expected_stop_ids: [91, 92] }),
    (e) => e.statusCode === 409 && e.code === "ROUTE_CHANGED");
  await assert.rejects(plan.saveDriverOrder(fakeDb({ stops }), 158, 7, { stop_ids: [92, 91, 93], expected_stop_ids: [91, 92, 93] }),
    (e) => e.statusCode === 409 && e.code === "FIXED_STOP_MOVED");
  await assert.rejects(plan.saveDriverOrder(fakeDb({ stops }), 158, 7, { stop_ids: [91, 92, 92], expected_stop_ids: [91, 92, 93] }), (e) => e.statusCode === 400);
  await assert.rejects(plan.saveDriverOrder(fakeDb({ stops }), 158, 7, { stop_ids: [91, 92, 93] }), (e) => e.statusCode === 400);
  await assert.rejects(plan.saveDriverOrder(fakeDb({ stops, route: { type: "TURBO" } }), 158, 7, { stop_ids: [91, 92, 93], expected_stop_ids: [91, 92, 93] }),
    (e) => e.code === "NOT_PLANNABLE");
  await assert.rejects(plan.saveDriverOrder(fakeDb({ stops }), 158, 99, { stop_ids: [91, 92, 93], expected_stop_ids: [91, 92, 93] }), (e) => e.statusCode === 403);
});

test("preview: una parada sin camino por calle con ninguna otra se informa por id (no se esconde al final)", async () => {
  const stops = [stopRow(101, "PENDING", 1), stopRow(102, "PENDING", 2), stopRow(103, "PENDING", 3)];
  const matrix = async (points) => {
    const m = await fakeMatrix()(points);
    for (let j = 0; j < points.length; j++) if (j !== 1) { m.seconds[1][j] = null; m.seconds[j][1] = null; }
    return m;
  };
  await assert.rejects(plan.preview(fakeDb({ stops }), 158, 7, { start: { kind: "WAREHOUSE" } }, { matrix }),
    (e) => e.statusCode === 422 && e.code === "UNREACHABLE_STOPS" && JSON.stringify(e.stop_ids) === "[102]" && /revisá su ubicación/.test(e.message));
  // El inicio inalcanzable: se pide otro punto.
  const startOff = async (points) => {
    const m = await fakeMatrix()(points);
    const k = points.length - 1;
    for (let j = 0; j < k; j++) { m.seconds[k][j] = null; m.seconds[j][k] = null; }
    return m;
  };
  await assert.rejects(plan.preview(fakeDb({ stops }), 158, 7, { start: { kind: "WAREHOUSE" } }, { matrix: startOff }),
    (e) => e.code === "UNREACHABLE_STOPS" && /punto de salida/.test(e.message) && e.stop_ids.length === 0);
});

test("preview: sin ninguna parada con ubicación, o más paradas que el tope, no hay propuesta", async () => {
  const none = [stopRow(111, "PENDING", 1, { stop_lat: null, stop_lng: null }), stopRow(112, "PENDING", 1, { stop_lat: 0, stop_lng: 0 })];
  let called = 0;
  await assert.rejects(plan.preview(fakeDb({ stops: none }), 158, 7, { start: { kind: "WAREHOUSE" }, end: { kind: "HOME" } }, { matrix: async () => { called++; } }),
    (e) => e.statusCode === 422 && e.code === "NOTHING_TO_ROUTE" && JSON.stringify(e.stop_ids) === "[111,112]");
  const many = Array.from({ length: 201 }, (_, i) => stopRow(1000 + i, "PENDING", (i % 50) / 10));
  await assert.rejects(plan.preview(fakeDb({ stops: many }), 158, 7, { start: { kind: "WAREHOUSE" }, end: { kind: "HOME" } }, { matrix: async () => { called++; } }),
    (e) => e.code === "TOO_MANY_STOPS");
  assert.equal(called, 0, "no se llama a Valhalla");
});

test("places: un recorrido por escaneo (sin depósito) toma el depósito del que salieron sus paquetes, solo si es uno", async () => {
  const db = fakeDb({ route: { warehouse_id: null } });
  await plan.places(db, 158, 7);
  const q = db.calls.find((c) => /FROM public\.warehouses w/.test(c.sql));
  assert.deepEqual(q.params, [158, null]);
  assert.match(q.sql, /count\(DISTINCT rsd\.load_warehouse_id\) = 1/);
  assert.match(q.sql, /rsd\.released_at IS NULL/);
  const assigned = fakeDb({ route: { warehouse_id: 3 } });
  await plan.places(assigned, 158, 7);
  assert.deepEqual(assigned.calls.find((c) => /FROM public\.warehouses w/.test(c.sql)).params, [158, 3], "con depósito asignado, ese");
});

/* ---------- shape: el trazado por calles para el mapa del chofer ---------- */

test("shape: dibuja en el orden GUARDADO con las ubicaciones del servidor; las paradas sin ubicación se informan", async () => {
  const stops = [stopRow(101, "DONE", 3), stopRow(102, "PENDING", 1, { stop_lat: null, stop_lng: null }), stopRow(103, "PENDING", 2), stopRow(104, "PENDING", 0)];
  const log = [];
  const streetShape = async (points) => { log.push(points); return { shapes: ["abc", "def"], km: 4.2, seconds: 600 }; };
  const s = await plan.shape(fakeDb({ stops }), 158, 7, { streetShape });
  assert.deepEqual(log[0], [at(3), at(2), at(0)], "en el orden de route_stops.sequence, sin la que no tiene ubicación");
  assert.deepEqual(s, { route_id: 158, stop_ids: [101, 103, 104], missing_stop_ids: [102], shapes: ["abc", "def"], precision: 6, km: 4.2, seconds: 600 });
});

test("shape: solo el chofer del recorrido y solo repartos abiertos (como el resto del ruteador)", async () => {
  const stops = [stopRow(111, "PENDING", 1), stopRow(112, "PENDING", 2)];
  const streetShape = async () => ({ shapes: [], km: 0, seconds: 0 });
  await assert.rejects(plan.shape(fakeDb({ stops }), 158, 8, { streetShape }), (e) => e.statusCode === 403);
  for (const route of [{ type: "PICKUP" }, { type: "TURBO" }, { status: "COMPLETED" }]) {
    await assert.rejects(plan.shape(fakeDb({ stops, route }), 158, 7, { streetShape }), (e) => e.code === "NOT_PLANNABLE", JSON.stringify(route));
  }
});

test("shape: menos de dos paradas con ubicación → 422 NOTHING_TO_ROUTE; demasiadas → 422 TOO_MANY_STOPS; Valhalla caído → 503", async () => {
  const sinUbicacion = [stopRow(121, "PENDING", 1), stopRow(122, "PENDING", 2, { stop_lat: null, stop_lng: null })];
  await assert.rejects(plan.shape(fakeDb({ stops: sinUbicacion }), 158, 7, { streetShape: async () => ({}) }),
    (e) => e.statusCode === 422 && e.code === "NOTHING_TO_ROUTE" && e.stop_ids[0] === 122);
  const muchas = Array.from({ length: 203 }, (_, i) => ({ id: 1000 + i, status: "PENDING", stop_lat: -34.6, stop_lng: -58.4 - i * 0.0005, delivery_lat: null, delivery_lng: null }));
  await assert.rejects(plan.shape(fakeDb({ stops: muchas }), 158, 7, { streetShape: async () => ({}) }), (e) => e.statusCode === 422 && e.code === "TOO_MANY_STOPS");
  const ok = [stopRow(131, "PENDING", 1), stopRow(132, "PENDING", 2)];
  await assert.rejects(plan.shape(fakeDb({ stops: ok }), 158, 7, { streetShape: async () => { throw new StreetRoutingError("El ruteo por calles respondió 502", 503); } }),
    (e) => e.statusCode === 503 && e.code === "ROUTING_UNAVAILABLE");
});

test("shape con stopIds (vista previa): dibuja ESE orden con las ubicaciones del servidor; repetidas, faltantes o ajenas no", async () => {
  const stops = [stopRow(141, "PENDING", 1), stopRow(142, "PENDING", 2, { stop_lat: null, stop_lng: null }), stopRow(143, "PENDING", 3)];
  const log = [];
  const streetShape = async (points) => { log.push(points); return { shapes: ["x"], km: 1, seconds: 60 }; };
  const s = await plan.shape(fakeDb({ stops }), 158, 7, { streetShape, stopIds: [143, 142, 141] });
  assert.deepEqual(log[0], [at(3), at(1)], "en el orden pedido, sin la que no tiene ubicación");
  assert.deepEqual([s.stop_ids, s.missing_stop_ids], [[143, 141], [142]]);
  for (const bad of [[141, 141, 143], ["x"], [], "141,142"]) {
    await assert.rejects(plan.shape(fakeDb({ stops }), 158, 7, { streetShape, stopIds: bad }), (e) => e.statusCode === 400, JSON.stringify(bad));
  }
  for (const changed of [[141, 142], [141, 142, 143, 999], [141, 142, 999]]) {
    await assert.rejects(plan.shape(fakeDb({ stops }), 158, 7, { streetShape, stopIds: changed }), (e) => e.statusCode === 409 && e.code === "ROUTE_CHANGED", JSON.stringify(changed));
  }
  assert.equal(log.length, 1, "nada inválido llega a Valhalla");
  await assert.rejects(plan.shape(fakeDb({ stops }), 158, 8, { streetShape, stopIds: [141, 142, 143] }), (e) => e.statusCode === 403);
});
