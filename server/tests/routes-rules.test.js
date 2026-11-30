// Reglas puras de recorridos y del ciclo operativo (sin base de datos).

const test = require("node:test");
const assert = require("node:assert/strict");

const svc = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const statusSync = require("../integrations/lightdata/statusSync");

test("stopTypesAllowed / needsLoadGate: colecta solo retiros, reparto solo entregas, turbo las dos; solo el reparto pasa por la carga", () => {
  assert.deepEqual(svc.stopTypesAllowed("PICKUP"), ["PICKUP"]);
  assert.deepEqual(svc.stopTypesAllowed("DELIVERY"), ["DELIVERY"]);
  assert.deepEqual(svc.stopTypesAllowed("TURBO"), ["PICKUP", "DELIVERY"]);
  assert.equal(svc.needsLoadGate("DELIVERY"), true);
  assert.equal(svc.needsLoadGate("PICKUP"), false);
  assert.equal(svc.needsLoadGate("TURBO"), false);
});

test("routeTransitionError: el reparto no sale sin LOADED, y LOADED exige que los conteos coincidan", () => {
  const r = (over) => ({ type: "DELIVERY", status: "ASSIGNED", load_expected_count: 30, load_confirmed_count: null, ...over });
  assert.match(svc.routeTransitionError(r(), "IN_PROGRESS"), /solo después de LOADED/);
  assert.match(svc.routeTransitionError(r(), "LOADED"), /sin confirmar/);
  assert.match(svc.routeTransitionError(r({ load_confirmed_count: 28 }), "LOADED"), /28.*30/);
  assert.equal(svc.routeTransitionError(r({ load_confirmed_count: 30 }), "LOADED"), null);
  assert.equal(svc.routeTransitionError(r({ status: "LOADED" }), "IN_PROGRESS"), null);
  assert.match(svc.routeTransitionError(r({ load_expected_count: null, load_confirmed_count: 0 }), "LOADED"), /load_expected_count/);
});

test("routeTransitionError: LOADED exige que el conteo del depósito sea el del reparto (open_deliveries)", () => {
  const r = (over) => ({ type: "DELIVERY", status: "ASSIGNED", load_expected_count: 2, load_confirmed_count: 2, ...over });
  assert.equal(svc.routeTransitionError(r({ open_deliveries: 2 }), "LOADED"), null);
  assert.equal(svc.routeTransitionError(r(), "LOADED"), null, "sin el dato, como antes");
  assert.match(svc.routeTransitionError(r({ open_deliveries: 3 }), "LOADED") ?? "", /el reparto tiene 3 paquete\(s\) y el depósito contó 2: hay que volver a contar/);
  assert.match(svc.routeTransitionError(r({ open_deliveries: 1 }), "LOADED") ?? "", /tiene 1 paquete\(s\)/, "también si se quitó algo");
});

test("routeTransitionError: colecta y turbo salen directo desde ASSIGNED y no pasan por LOADED", () => {
  for (const type of ["PICKUP", "TURBO"]) {
    const r = { type, status: "ASSIGNED", load_expected_count: null, load_confirmed_count: null, driver_confirmation: "ACCEPTED" };
    assert.equal(svc.routeTransitionError(r, "IN_PROGRESS"), null, type);
    assert.match(svc.routeTransitionError(r, "LOADED"), /no pasa por la carga/);
  }
});

// Etapa 1 de colectas (ver informe "LYNX — auditoría final colectas"): una
// colecta no arranca sin que el chofer la haya aceptado. TURBO no usa
// driver_confirmation (su confirmación es la oferta/despacho) y DELIVERY ni
// siquiera llega a este chequeo porque pasa por LOADED antes.
test("routeTransitionError: una colecta (PICKUP) no arranca sin confirmación ACCEPTED del chofer", () => {
  const r = (confirmation) => ({ type: "PICKUP", status: "ASSIGNED", load_expected_count: null, load_confirmed_count: null, driver_confirmation: confirmation });
  assert.match(svc.routeTransitionError(r(null), "IN_PROGRESS"), /no fue confirmada/);
  assert.match(svc.routeTransitionError(r(undefined), "IN_PROGRESS"), /no fue confirmada/);
  assert.match(svc.routeTransitionError(r("DECLINED"), "IN_PROGRESS"), /no fue confirmada/);
  assert.equal(svc.routeTransitionError(r("ACCEPTED"), "IN_PROGRESS"), null);
});

test("routeTransitionError: TURBO arranca sin driver_confirmation (no usa ese campo)", () => {
  const r = { type: "TURBO", status: "ASSIGNED", load_expected_count: null, load_confirmed_count: null, driver_confirmation: null };
  assert.equal(svc.routeTransitionError(r, "IN_PROGRESS"), null);
});

test("routeTransitionError: DELIVERY sigue exigiendo LOADED, nunca mira driver_confirmation", () => {
  const r = { type: "DELIVERY", status: "ASSIGNED", load_expected_count: 10, load_confirmed_count: 10, driver_confirmation: null };
  // Falla por no pasar por LOADED, no por falta de confirmación — el mensaje lo deja claro.
  assert.match(svc.routeTransitionError(r, "IN_PROGRESS"), /solo después de LOADED/);
  assert.equal(svc.routeTransitionError({ ...r, status: "LOADED" }, "IN_PROGRESS"), null);
});

test("routeTransitionError: orden del ciclo y estados finales", () => {
  const r = (status, type = "PICKUP") => ({ type, status, load_expected_count: null, load_confirmed_count: null });
  assert.equal(svc.routeTransitionError(r("PLANNED"), "ASSIGNED"), null);
  assert.equal(svc.routeTransitionError(r("ASSIGNED"), "PLANNED"), null);
  assert.match(svc.routeTransitionError(r("PLANNED"), "IN_PROGRESS"), /desde ASSIGNED o LOADED/);
  assert.match(svc.routeTransitionError(r("PLANNED"), "COMPLETED"), /desde IN_PROGRESS/);
  assert.equal(svc.routeTransitionError(r("IN_PROGRESS"), "COMPLETED"), null);
  for (const from of ["PLANNED", "ASSIGNED", "LOADED", "IN_PROGRESS"]) assert.equal(svc.routeTransitionError(r(from), "CANCELLED"), null, from);
  assert.match(svc.routeTransitionError(r("COMPLETED"), "CANCELLED"), /no admite cambios/);
  assert.match(svc.routeTransitionError(r("CANCELLED"), "PLANNED"), /no admite cambios/);
  assert.match(svc.routeTransitionError(r("ASSIGNED"), "ASSIGNED"), /ya está/);
  assert.match(svc.routeTransitionError(r("ASSIGNED"), "FLYING"), /inválido/);
});

test("stopTransitionError: PENDING → ARRIVED → DONE; saltar se puede antes de cerrar; no se vuelve atrás", () => {
  const s = (status, type = "PICKUP") => ({ status, type });
  assert.equal(svc.stopTransitionError(s("PENDING"), "ARRIVED"), null);
  assert.match(svc.stopTransitionError(s("PENDING"), "DONE"), /llegada/);
  // En reparto la llegada es opcional: se cierra desde PENDING (Nico, punto 14).
  assert.equal(svc.stopTransitionError(s("PENDING", "DELIVERY"), "DONE"), null);
  assert.equal(svc.stopTransitionError(s("ARRIVED", "DELIVERY"), "DONE"), null);
  assert.equal(svc.stopTransitionError(s("ARRIVED"), "DONE"), null);
  assert.equal(svc.stopTransitionError(s("PENDING"), "SKIPPED"), null);
  assert.equal(svc.stopTransitionError(s("ARRIVED"), "SKIPPED"), null);
  assert.match(svc.stopTransitionError(s("DONE"), "ARRIVED"), /está DONE/);
  assert.match(svc.stopTransitionError(s("ARRIVED"), "PENDING"), /no se vuelve/);
});

test("opsAllowedToAttach: a un reparto entra lo que está en planta o volvió; a turbo lo recién ingresado", () => {
  assert.deepEqual(svc.opsAllowedToAttach("DELIVERY"), ["ARRIVED_WAREHOUSE", "SHELVED", "NOT_DELIVERED"]);
  assert.deepEqual(svc.opsAllowedToAttach("TURBO"), ["ENTERED", "COLLECTED"]);
});

test("ops.canTransition: el ciclo operativo y sus atajos", () => {
  const ok = [
    ["ENTERED", "COLLECTED"], ["ENTERED", "ARRIVED_WAREHOUSE"], ["COLLECTED", "ARRIVED_WAREHOUSE"], ["COLLECTED", "OUT_FOR_DELIVERY"],
    ["ARRIVED_WAREHOUSE", "SHELVED"], ["SHELVED", "ASSIGNED_TO_ROUTE"], ["ASSIGNED_TO_ROUTE", "OUT_FOR_DELIVERY"],
    ["ASSIGNED_TO_ROUTE", "SHELVED"], ["OUT_FOR_DELIVERY", "DELIVERED"], ["OUT_FOR_DELIVERY", "NOT_DELIVERED"],
    ["NOT_DELIVERED", "ARRIVED_WAREHOUSE"], ["NOT_DELIVERED", "OUT_FOR_DELIVERY"], ["ENTERED", "CANCELLED"], ["OUT_FOR_DELIVERY", "CANCELLED"],
    ["OUT_FOR_DELIVERY", "ARRIVED_WAREHOUSE"], ["NOT_DELIVERED", "ASSIGNED_TO_ROUTE"],
  ];
  for (const [a, b] of ok) assert.equal(ops.canTransition(a, b), true, `${a} → ${b}`);
  const no = [
    ["ENTERED", "DELIVERED"], ["ENTERED", "OUT_FOR_DELIVERY"], ["SHELVED", "DELIVERED"], ["DELIVERED", "CANCELLED"],
    ["CANCELLED", "ENTERED"], ["DELIVERED", "OUT_FOR_DELIVERY"], ["ENTERED", "ENTERED"], ["ENTERED", "LOST"], ["NADA", "ENTERED"],
  ];
  for (const [a, b] of no) assert.equal(ops.canTransition(a, b), false, `${a} → ${b}`);
});

test("ops.transition: exige source válido y rechaza transiciones prohibidas sin escribir", async () => {
  const calls = [];
  const db = { async query(sql, params) { calls.push(sql); return { rows: [{ ops_status: "ENTERED" }] }; } };
  await assert.rejects(() => ops.transition(db, 1, "COLLECTED", { source: "excel" }), /source inválido/);
  await assert.rejects(() => ops.transition(db, 1, "DELIVERED", { source: "admin" }), (e) => e.name === "OpsTransitionError" && e.statusCode === 409 && e.from === "ENTERED");
  assert.equal(calls.filter((s) => /UPDATE public\.|INSERT INTO/.test(s)).length, 0, "solo lecturas");
  const r = await ops.transition(db, 1, "COLLECTED", { source: "driver_app", actor: "juan", routeId: 5, routeStopId: 9 });
  assert.deepEqual(r, { from: "ENTERED", to: "COLLECTED" });
  // 2 UPDATE: el ops_status en sí, y la limpieza de shelf_id/shelved_at (PR 4,
  // punto 7 -- igual que ya pasaba con OUT_FOR_DELIVERY: colectar libera la
  // ubicación física, sea que venía de un Dropoff shelveado o -como acá- de
  // ENTERED, donde ya estaba en NULL y la limpieza es un no-op inofensivo).
  assert.equal(calls.filter((s) => /UPDATE public\.delivery_status/.test(s)).length, 2);
  assert.equal(calls.filter((s) => /INSERT INTO public\.delivery_ops_events/.test(s)).length, 1);
});

test("ops.reconcileFromProvider: solo terminales de ML cierran solos, y nunca sobre un envío ya cerrado", async () => {
  const mk = (status) => {
    const calls = [];
    return { calls, async query(sql) { calls.push(sql); return { rows: [{ ops_status: status }] }; } };
  };
  let db = mk("OUT_FOR_DELIVERY");
  assert.deepEqual(await ops.reconcileFromProvider(db, 1, "delivered"), { from: "OUT_FOR_DELIVERY", to: "DELIVERED" });
  assert.ok(db.calls.some((s) => /'system'/.test(s)));
  db = mk("SHELVED");
  assert.deepEqual(await ops.reconcileFromProvider(db, 1, "cancelled"), { from: "SHELVED", to: "CANCELLED" });
  db = mk("DELIVERED");
  assert.equal(await ops.reconcileFromProvider(db, 1, "cancelled"), null);
  db = mk("OUT_FOR_DELIVERY");
  assert.equal(await ops.reconcileFromProvider(db, 1, "shipped"), null, "no terminal: no toca nada");
  assert.equal(db.calls.length, 0);
});

// Un pool falso: lo que pasa por la transacción queda como «tx …» y lo que
// va suelto, como «pool …». Las lecturas de LightData van por el pool.
function fakePool({ failOn = null } = {}) {
  const log = [];
  const verb = (sql) => String(sql).trim().split(/\s+/)[0];
  const client = {
    async query(sql) {
      log.push(`tx ${verb(sql)}`);
      if (failOn && failOn.test(sql)) throw new Error("falló la base");
      return /FOR UPDATE/.test(sql) ? { rows: [{ ops_status: "OUT_FOR_DELIVERY" }], rowCount: 1 } : { rows: [], rowCount: 1 };
    },
    release() { log.push("release"); },
  };
  const pool = {
    async connect() { log.push("connect"); return client; },
    async query(sql) {
      log.push(`pool ${verb(sql)}`);
      if (/account_data/.test(sql)) return { rows: [{ ok: 1 }] };
      if (/delivery_external_refs/.test(sql)) return { rows: [{ external_id: "77" }] };
      if (/legacy\.envios/.test(sql)) return { rows: [{ lightdata_id: 77, estado: "Entregado", estado_ml: "delivered" }] };
      return { rows: [{ ops_status: "OUT_FOR_DELIVERY" }], rowCount: 1 };
    },
  };
  return { log, pool };
}

test("cierre por proveedor con el pool (poller de ML, escaneo de LightData): todo en una transacción propia", async () => {
  let { log, pool } = fakePool();
  assert.deepEqual(await ops.reconcileFromProvider(pool, 1, "delivered"), { from: "OUT_FOR_DELIVERY", to: "DELIVERED" });
  assert.deepEqual([log[0], log[1], log.at(-2), log.at(-1)], ["connect", "tx BEGIN", "tx COMMIT", "release"]);
  assert.ok(!log.some((l) => l.startsWith("pool")), `nada suelto por el pool: ${log.join(", ")}`);

  ({ log, pool } = fakePool());
  const r = await statusSync.refreshOne(pool, 1);
  assert.deepEqual(r.closed, { from: "OUT_FOR_DELIVERY", to: "DELIVERED" });
  const writes = log.filter((l) => /UPDATE|INSERT/.test(l));
  assert.ok(writes.length >= 3 && writes.every((l) => l.startsWith("tx")), `las escrituras van en la transacción: ${log.join(", ")}`);
  assert.ok(log.indexOf("tx BEGIN") < log.indexOf(writes[0]) && log.lastIndexOf("tx COMMIT") > log.lastIndexOf(writes.at(-1)));

  // Si algo falla a mitad de camino, no queda nada a medias.
  ({ log, pool } = fakePool({ failOn: /INSERT/ }));
  await assert.rejects(() => ops.reconcileFromProvider(pool, 1, "cancelled"), /falló la base/);
  assert.deepEqual(log.slice(-2), ["tx ROLLBACK", "release"]);
});

test("ops.placeAfterRoute: lo que sale de un recorrido sin resultado queda donde está físicamente", () => {
  const p = (over) => ops.placeAfterRoute({ routeType: "DELIVERY", loaded: false, prevFrom: "SHELVED", shelfId: 7, ...over });
  assert.deepEqual(p({ opsStatus: "OUT_FOR_DELIVERY" }), { to: "NOT_DELIVERED" }, "en la calle: al Baúl del chofer");
  assert.deepEqual(p({ opsStatus: "OUT_FOR_DELIVERY", routeType: "TURBO" }), { to: "NOT_DELIVERED" });
  assert.deepEqual(p({ opsStatus: "ASSIGNED_TO_ROUTE", loaded: true, shelfId: null }), { to: "NOT_DELIVERED" }, "retirado: al Baúl del chofer");
  assert.deepEqual(p({ opsStatus: "ASSIGNED_TO_ROUTE" }), { to: "SHELVED" }, "sin retirar: a su estantería, aunque el recorrido esté cargado");
  assert.deepEqual(p({ opsStatus: "ASSIGNED_TO_ROUTE", shelfId: null }), { to: "ARRIVED_WAREHOUSE" }, "sin estantería: a su depósito");
  assert.deepEqual(p({ opsStatus: "ASSIGNED_TO_ROUTE", prevFrom: "NOT_DELIVERED", shelfId: null }), { to: "NOT_DELIVERED", holder: true }, "un no entregado: al Baúl de quien lo tenía");
  assert.deepEqual(p({ opsStatus: "ASSIGNED_TO_ROUTE", prevFrom: "NOT_DELIVERED", loaded: true, shelfId: null }), { to: "NOT_DELIVERED", holder: true },
    "un no entregado entra cargado y igual vuelve al Baúl de quien lo tenía, no al de este recorrido");
  assert.deepEqual(p({ opsStatus: "ASSIGNED_TO_ROUTE", loaded: true, routeType: "TURBO" }), { to: "SHELVED" }, "en un Turbo no hay carga");
  for (const s of ["ENTERED", "COLLECTED", "ARRIVED_WAREHOUSE", "SHELVED", "NOT_DELIVERED", "DELIVERED", "CANCELLED"]) {
    assert.equal(p({ opsStatus: s }), null, `${s}: no se toca`);
  }
});

test("turboOrderError: en un Turbo cada retiro va antes que la entrega de su tienda", () => {
  const pick = (id) => ({ type: "PICKUP", store_id: id, store_name: `Tienda ${id}` });
  const drop = (...stores) => ({ type: "DELIVERY", store_id: null, delivery_store_ids: stores });
  assert.equal(svc.turboOrderError([pick(1), drop(1), pick(2), drop(2)]), null);
  assert.equal(svc.turboOrderError([pick(1), pick(2), drop(2), drop(1)]), null);
  assert.match(svc.turboOrderError([drop(1), pick(1)]), /retiro en Tienda 1 va antes que su entrega \(parada 1\)/);
  assert.match(svc.turboOrderError([pick(1), drop(1, 2), pick(2)]), /Tienda 2.*parada 2/);
  // sin retiro de esa tienda en el recorrido (ya venía colectado): no se ata
  assert.equal(svc.turboOrderError([drop(9), pick(1), drop(1)]), null);
  // un Dropoff no es retiro de ninguna tienda
  assert.equal(svc.turboOrderError([{ type: "PICKUP", store_id: null }, drop(3)]), null);
});

// Un db falso para transitionRoute: el recorrido que se pide, cuántas paradas
// quedan abiertas y el registro de cada consulta (en orden).
function fakeRouteDb(route, { openAfter = 0 } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push(String(sql));
      if (/FROM public\.routes WHERE id = \$1/.test(sql)) return { rows: [{ ...route }] };
      if (/count\(\*\)::int AS n FROM public\.route_stops/.test(sql)) return { rows: [{ n: openAfter }] };
      return { rows: [], rowCount: 0, params };
    },
  };
}

test("transitionRoute COMPLETED: en un reparto cierra solas las paradas con todos sus envíos resueltos, antes de contar las abiertas", async () => {
  const route = { id: 9, type: "DELIVERY", status: "IN_PROGRESS", driver_id: null, scheduled_date: "2026-11-05" };
  const db = fakeRouteDb(route);
  const r = await svc.transitionRoute(db, 9, "COMPLETED");
  assert.equal(r.id, 9);
  const close = db.calls.findIndex((s) => /UPDATE public\.route_stops rs\s+SET status = 'DONE'/.test(s));
  const count = db.calls.findIndex((s) => /count\(\*\)::int AS n FROM public\.route_stops/.test(s));
  assert.ok(close >= 0 && close < count, "cierra antes de contar");
  const sql = db.calls[close];
  assert.match(sql, /rs\.type = 'DELIVERY'/, "solo paradas de entrega");
  assert.match(sql, /rs\.status IN \('PENDING','ARRIVED'\)/, "solo las abiertas: idempotente");
  assert.match(sql, /AND EXISTS \(SELECT 1 FROM public\.route_stop_deliveries x\s+WHERE x\.route_stop_id = rs\.id AND x\.released_at IS NULL\)/, "una parada vacía no se cierra");
  assert.match(sql, /x\.outcome IS NULL AND ds\.ops_status IS DISTINCT FROM 'DELIVERED'/, "resuelto = con resultado o entregado (no un cancelado sin resultado)");
  assert.match(sql, /COALESCE\(rs\.notes \|\| ' · ', ''\) \|\| /, "la observación del chofer se conserva");
});

test("transitionRoute COMPLETED: colecta y Turbo no cierran paradas solas; con paradas abiertas sigue frenando", async () => {
  for (const type of ["PICKUP", "TURBO"]) {
    const db = fakeRouteDb({ id: 9, type, status: "IN_PROGRESS", driver_id: null, scheduled_date: "2026-11-05" });
    await svc.transitionRoute(db, 9, "COMPLETED");
    assert.ok(!db.calls.some((s) => /UPDATE public\.route_stops rs\s+SET status = 'DONE'/.test(s)), `${type}: sin cierre automático`);
  }
  const db = fakeRouteDb({ id: 9, type: "DELIVERY", status: "IN_PROGRESS", driver_id: null, scheduled_date: "2026-11-05" }, { openAfter: 1 });
  await assert.rejects(() => svc.transitionRoute(db, 9, "COMPLETED"), /quedan 1 paradas sin cerrar/);
  assert.ok(!db.calls.some((s) => /UPDATE public\.routes SET status/.test(s)), "no se completa");
  // Otras transiciones no tocan las paradas.
  const start = fakeRouteDb({ id: 9, type: "DELIVERY", status: "IN_PROGRESS", driver_id: null, scheduled_date: "2026-11-05" });
  await svc.transitionRoute(start, 9, "CANCELLED");
  assert.ok(!start.calls.some((s) => /SET status = 'DONE'/.test(s)));
});

test("stopsWhere: cada envío trae su provider (canal comercial) sin deducirlo del tracking ni de tipo_envio", async () => {
  const calls = [];
  const db = {
    async query(sql) {
      calls.push(String(sql));
      // La de envíos sale de route_stop_deliveries unida a route_stops; la de
      // paradas también la nombra (STOP_DELIVERY_PLACE), pero no así.
      if (/FROM public\.route_stops rs/.test(sql) && !/route_stop_deliveries rsd\s+JOIN public\.route_stops rs/.test(sql)) return { rows: [{ id: 1, type: "DELIVERY" }] };
      return { rows: [{ route_stop_id: 1, delivery_id: 5, provider: "mercadolibre" }] };
    },
  };
  const stop = await svc.getStop(db, 1);
  assert.equal(stop.deliveries[0].provider, "mercadolibre");
  const sql = calls.find((s) => /AS provider/.test(s));
  assert.ok(sql, "la consulta de envíos calcula provider");
  assert.match(sql, /lower\(btrim\(acc\.provider\)\) IN \('mercadolibre','tiendanube','shopify','woocommerce'\)/);
  assert.match(sql, /delivery_external_refs er WHERE er\.delivery_id = d\.id AND er\.provider = 'mercadolibre'/);
  assert.match(sql, /LEFT JOIN public\.account_data acc ON acc\.id = d\.account_id/);
  assert.doesNotMatch(sql.slice(sql.indexOf("CASE"), sql.indexOf("AS provider")), /tracking|tipo_envio|nombre_fantasia/);
});
