// Circuito operativo contra un Postgres REAL (copia del ambiente de prueba con
// la migración aplicada): cancelar un recorrido, escanear = aceptar y
// retirar, ofertas de cualquier recorrido, QR de estantería, sumar paquetes y
// la reserva en la base. Cada prueba corre en BEGIN … ROLLBACK.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const routes = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const claims = require("../current/routes/claimService");
const offers = require("../current/routes/offerService");
const baul = require("../current/baul/baulService");
const recv = require("../current/warehouse/receiveService");

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    try { await client.query("ROLLBACK"); } catch {}
    client.release();
  }
}

const TODAY = claims.todayAr();

// Un depósito CROSSDOCK con una estantería nueva, dos choferes activos y
// `n` envíos estanteados ahí (ENTERED -> ARRIVED_WAREHOUSE -> SHELVED).
async function fixtures(db, n = 4) {
  const wh = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active AND type = 'CROSSDOCK' ORDER BY id LIMIT 1`)).rows[0].id;
  const shelf = (await db.query(
    `INSERT INTO public.warehouse_shelves (warehouse_id, code, name) VALUES ($1, $2, 'prueba circuito') RETURNING id::int AS id, qr_token::text AS qr_token`,
    [wh, `CIRC-${Date.now() % 100000}`]
  )).rows[0];
  const drivers = (await db.query(
    `SELECT d.id::int AS id, d.user_id::int AS user_id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
      WHERE d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false ORDER BY d.id LIMIT 2`
  )).rows;
  const ids = (await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries r WHERE r.delivery_id = d.id)
      ORDER BY d.id DESC LIMIT $1`, [n]
  )).rows.map((r) => r.id);
  assert.equal(ids.length, n, "hacen falta envíos ENTERED sin recorrido");
  for (const id of ids) {
    await ops.transition(db, id, ops.OPS.ARRIVED_WAREHOUSE, { source: "scanner", actor: "prueba", warehouseId: wh });
    await ops.transition(db, id, ops.OPS.SHELVED, { source: "scanner", actor: "prueba", warehouseId: wh });
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [id, shelf.id]);
  }
  return { wh, shelf, d1: drivers[0], d2: drivers[1], ids };
}

const state = async (db, id) => (await db.query(
  `SELECT ops_status, shelf_id::int AS shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];

// loaded_at de la fila abierta del envío (null si no la retiró nadie).
const loadedAt = async (db, id) => (await db.query(
  `SELECT loaded_at FROM public.route_stop_deliveries WHERE delivery_id = $1 AND outcome IS NULL AND released_at IS NULL ORDER BY id DESC LIMIT 1`, [id])).rows[0]?.loaded_at ?? null;

// Chofer en cuyo Baúl figura el envío (null si en ninguno).
const baulOf = async (db, id) => (await baul.parcelsPending(db, { deliveryId: id, startAt: "2000-01-01" }))[0]?.driver_id ?? null;

async function deliveryRoute(db, ids, { status = null, driverId = null } = {}) {
  const route = await routes.createRoute(db, {
    type: "DELIVERY", scheduled_date: TODAY, created_by: "prueba", stops: ids.map((id) => ({ type: "DELIVERY", delivery_ids: [id] })),
  });
  if (driverId) await routes.assignDriver(db, route.id, driverId, { actor: "prueba" });
  if (status === "LOADED" || status === "IN_PROGRESS") {
    // Como en el depósito: se cuenta y el chofer confirma; así queda «cargado».
    await routes.setExpectedCount(db, route.id, ids.length);
    await routes.confirmLoad(db, route.id, ids.length, { actor: "prueba", driverId });
  }
  if (status === "IN_PROGRESS") await routes.transitionRoute(db, route.id, "IN_PROGRESS", { actor: "prueba" });
  return route.id;
}

/* ---------- cancelar un recorrido ---------- */

test("cancelar: lo que sigue en la estantería vuelve a ella; lo que tiene el chofer queda con él", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, ids } = await fixtures(db, 3);
    const [a, b, c] = ids;
    const planned = await deliveryRoute(db, [a]);
    const loaded = await deliveryRoute(db, [b], { status: "LOADED", driverId: d1.id });
    const street = await deliveryRoute(db, [c], { status: "IN_PROGRESS", driverId: d1.id });
    assert.equal((await state(db, c)).ops_status, "OUT_FOR_DELIVERY");

    for (const r of [planned, loaded, street]) await routes.transitionRoute(db, r, "CANCELLED", { actor: "prueba" });

    assert.deepEqual(await state(db, a), { ops_status: "SHELVED", shelf_id: shelf.id }, "sin cargar: vuelve a su estantería");
    assert.deepEqual(await state(db, b), { ops_status: "NOT_DELIVERED", shelf_id: null }, "cargado: queda con el chofer");
    assert.deepEqual(await state(db, c), { ops_status: "NOT_DELIVERED", shelf_id: null }, "en la calle: queda con el chofer");
    const released = await db.query(
      `SELECT count(*)::int AS n FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
        WHERE rs.route_id = ANY($1) AND rsd.released_at IS NOT NULL`, [[planned, loaded, street]]);
    assert.equal(released.rows[0].n, 3, "dejan de estar reservados");
    // Y se pueden volver a armar.
    const again = await deliveryRoute(db, [a]);
    assert.ok(again);
  })
);

test("sumado a un reparto cargado sin escanear: no sale solo, no se da por no entregado y al cancelar vuelve a su estantería", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a], { status: "LOADED", driverId: d1.id });
    const rsd = (await db.query(`SELECT loaded_at, loaded_by FROM public.route_stop_deliveries WHERE delivery_id = $1`, [a])).rows[0];
    assert.ok(rsd.loaded_at, "el conteo que coincide lo deja cargado");
    assert.equal(rsd.loaded_by, "prueba");
    await routes.addDeliveries(db, routeId, [b], { actor: "admin" });
    const r = await routes.transitionRoute(db, routeId, "IN_PROGRESS", { actor: "chofer", driverId: d1.id });
    assert.equal((await state(db, a)).ops_status, "OUT_FOR_DELIVERY", "lo cargado sale");
    assert.deepEqual(await state(db, b), { ops_status: "ASSIGNED_TO_ROUTE", shelf_id: shelf.id }, "lo sumado sin escanear sigue en su estantería");
    const stopB = r.stops.find((s) => s.deliveries.some((d) => d.delivery_id === b)).id;
    await assert.rejects(
      () => routes.recordOutcome(db, stopB, b, "NOT_DELIVERED", { driverId: d1.id, actor: "chofer" }),
      (e) => e.code === "NOT_LOADED" && e.statusCode === 409
    );
    const c = await routes.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    assert.deepEqual(await state(db, a), { ops_status: "NOT_DELIVERED", shelf_id: null }, "lo que tenía el chofer queda en su Baúl");
    assert.deepEqual(await state(db, b), { ops_status: "SHELVED", shelf_id: shelf.id }, "lo no retirado vuelve a su estantería");
    assert.match(c.warnings.find((w) => w.code === "LEFT_ROUTE").message, /^1 al Baúl de .+ · 1 a la estantería CIRC-/);
  })
);

// Re-auditoría 1-nov (N-ope-1): el conteo del depósito se hacía antes de sumar
// un paquete, el chofer confirmaba ese mismo número (la app se lo muestra) y
// confirmLoad daba por cargado todo el reparto: lo sumado salía a la calle
// sin que nadie lo retirara.
test("sumado después del conteo del depósito: el conteo viejo no lo da por cargado y el depósito vuelve a contar", { skip }, () =>
  tx(async (db) => {
    const { d1, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a], { driverId: d1.id });
    await routes.setExpectedCount(db, routeId, 1);
    const added = await routes.addDeliveries(db, routeId, [b], { actor: "admin" });
    assert.equal(added.route.load_expected_count, null, "sumar anula el conteo: el depósito vuelve a contar");
    const c = await routes.confirmLoad(db, routeId, 1, { actor: "chofer", driverId: d1.id }).catch((e) => ({ ok: false, rejected: e.message }));
    assert.equal(c.ok, false, "con el número viejo no se carga");
    assert.equal((await routes.getRoute(db, routeId)).status, "ASSIGNED");
    assert.equal(await loadedAt(db, b), null, "b no lo retiró nadie");
    await routes.setExpectedCount(db, routeId, 2);
    assert.equal((await routes.confirmLoad(db, routeId, 2, { actor: "chofer", driverId: d1.id })).ok, true, "con el conteo nuevo sale como siempre");
  })
);

test("quitado después del conteo, o un conteo que no es el del reparto: no se carga", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a, b], { driverId: d1.id });
    await routes.setExpectedCount(db, routeId, 2);
    const stopB = (await routes.getRoute(db, routeId)).stops.find((s) => s.deliveries.some((d) => d.delivery_id === b)).id;
    const r = await routes.removeStop(db, routeId, stopB, { actor: "admin" });
    assert.equal(r.load_expected_count, null, "quitar anula el conteo");
    assert.deepEqual(await state(db, b), { ops_status: "SHELVED", shelf_id: shelf.id });
    // El depósito vuelve a cargar 2 (b quedó en la camioneta): no coincide con el reparto.
    await routes.setExpectedCount(db, routeId, 2);
    const c = await routes.confirmLoad(db, routeId, 2, { actor: "chofer", driverId: d1.id });
    assert.equal(c.ok, false);
    assert.match(c.discrepancy.reason, /el reparto tiene 1 paquete\(s\) y el depósito contó 2/);
    assert.equal(await loadedAt(db, a), null);
    await assert.rejects(() => routes.transitionRoute(db, routeId, "LOADED", { actor: "admin" }), /volver a contar/, "tampoco a mano");
  })
);

test("completar con paradas sin resultado: lo de la calle va al Baúl del chofer y lo no retirado vuelve a su estantería", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a], { status: "IN_PROGRESS", driverId: d1.id });
    await routes.addDeliveries(db, routeId, [b], { actor: "admin" }); // sumado y nunca retirado
    for (const s of (await routes.getRoute(db, routeId)).stops) await routes.transitionStop(db, s.id, "SKIPPED", { driverId: d1.id });
    const done = await routes.transitionRoute(db, routeId, "COMPLETED", { actor: "chofer", driverId: d1.id });
    assert.equal(done.status, "COMPLETED");
    assert.deepEqual(await state(db, a), { ops_status: "NOT_DELIVERED", shelf_id: null }, "lo de la calle queda con el chofer");
    assert.deepEqual(await state(db, b), { ops_status: "SHELVED", shelf_id: shelf.id }, "lo no retirado vuelve a su estantería");
    const enBaul = await baul.parcelsPending(db, { driverId: d1.id, deliveryId: a, startAt: "2000-01-01" });
    assert.equal(enBaul.length, 1, "figura en el Baúl de su chofer");
    assert.match(done.warnings.find((w) => w.code === "LEFT_ROUTE").message, /^1 al Baúl de .+ · 1 a la estantería CIRC-/);
  })
);

test("con paquetes ya retirados no se reasigna, no se desasigna ni se quita lo retirado; cancelar lo deja en el Baúl del chofer", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, d2, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a, b], { driverId: d1.id });
    await claims.claimDelivery(db, { driverId: d1.id, deliveryId: a, actor: "uno" }); // escaneado: lo tiene el chofer
    await assert.rejects(() => routes.assignDriver(db, routeId, d2.id, { actor: "admin" }), (e) => e.code === "ROUTE_HAS_LOADED" && e.statusCode === 409);
    await assert.rejects(() => routes.assignDriver(db, routeId, null, { actor: "admin" }), (e) => e.code === "ROUTE_HAS_LOADED");
    const route = await routes.getRoute(db, routeId);
    const stopOf = (id) => route.stops.find((s) => s.deliveries.some((d) => d.delivery_id === id)).id;
    await assert.rejects(() => routes.detachDelivery(db, routeId, stopOf(a), a, { actor: "admin" }), (e) => e.code === "DELIVERY_LOADED" && e.statusCode === 409);
    await assert.rejects(() => routes.removeStop(db, routeId, stopOf(a), { actor: "admin" }), (e) => e.code === "DELIVERY_LOADED");
    // Lo no retirado se quita como siempre, y confirmar el mismo chofer no es reasignar.
    await routes.detachDelivery(db, routeId, stopOf(b), b, { actor: "admin" });
    assert.deepEqual(await state(db, b), { ops_status: "SHELVED", shelf_id: shelf.id });
    await routes.assignDriver(db, routeId, d1.id, { actor: "admin" });
    await routes.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    assert.equal((await state(db, a)).ops_status, "NOT_DELIVERED");
    const enBaul = await baul.parcelsPending(db, { deliveryId: a, startAt: "2000-01-01" });
    assert.equal(enBaul[0]?.driver_id, d1.id, "en el Baúl del chofer que lo retiró");
  })
);

test("un no entregado solo vuelve a salir con el chofer que lo tiene: entra cargado y, quitado, vuelve a su Baúl", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 2);
    const [x, y] = ids;
    const first = await deliveryRoute(db, [x], { status: "IN_PROGRESS", driverId: d1.id });
    await routes.transitionRoute(db, first, "CANCELLED", { actor: "admin" });
    assert.equal((await state(db, x)).ops_status, "NOT_DELIVERED");
    assert.equal(await ops.holderDriverId(db, x), d1.id);
    // No entra a un recorrido sin chofer ni al de otro chofer.
    await assert.rejects(() => deliveryRoute(db, [x]), (e) => e.code === "HELD_BY_DRIVER" && e.statusCode === 409);
    const ofB = await deliveryRoute(db, [], { driverId: d2.id });
    await assert.rejects(() => routes.addDeliveries(db, ofB, [x], { actor: "admin" }), (e) => e.code === "HELD_BY_DRIVER");
    assert.equal((await state(db, x)).ops_status, "NOT_DELIVERED", "sigue en el Baúl del primero");
    // En uno del mismo chofer entra cargado; quitado, vuelve a su Baúl.
    const ofA = await deliveryRoute(db, [], { driverId: d1.id });
    const added = await routes.addDeliveries(db, ofA, [x], { actor: "admin" });
    const row = added.route.stops[0].deliveries[0];
    assert.equal(row.ops_status, "ASSIGNED_TO_ROUTE");
    assert.ok(row.loaded_at, "entra cargado: ya lo tiene el chofer");
    await routes.detachDelivery(db, ofA, added.route.stops[0].id, x, { actor: "admin" });
    assert.equal((await state(db, x)).ops_status, "NOT_DELIVERED");
    assert.equal((await baul.parcelsPending(db, { deliveryId: x, startAt: "2000-01-01" }))[0]?.driver_id, d1.id);
    // Sumado a su reparto en la calle, sale con él.
    const street = await deliveryRoute(db, [y], { status: "IN_PROGRESS", driverId: d1.id });
    await routes.addDeliveries(db, street, [x], { actor: "admin" });
    assert.equal((await state(db, x)).ops_status, "OUT_FOR_DELIVERY");
  })
);

// Re-auditoría 1-nov (N-ope-2): quitado mientras el recorrido se arma, el no
// entregado quedaba atado a ESE recorrido (entra cargado y leaveRoute lo
// trataba como retirado ahí). El Baúl atribuye por el chofer del recorrido:
// reasignarlo lo pasaba al Baúl de otro, y desasignarlo lo sacaba del de todos.
async function heldBy(db, x, driverId) {
  const first = await deliveryRoute(db, [x], { status: "IN_PROGRESS", driverId });
  await routes.transitionRoute(db, first, "CANCELLED", { actor: "admin" });
  assert.equal(await ops.holderDriverId(db, x), driverId);
  return first;
}

test("no entregado sumado y quitado del reparto de su chofer: reasignar ese reparto no lo pasa al Baúl de otro", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 1);
    const [x] = ids;
    await heldBy(db, x, d1.id);
    const ofA = await deliveryRoute(db, [], { driverId: d1.id });
    const added = await routes.addDeliveries(db, ofA, [x], { actor: "admin" });
    await routes.removeStop(db, ofA, added.route.stops[0].id, { actor: "admin" });
    assert.equal(await baulOf(db, x), d1.id);
    await routes.assignDriver(db, ofA, d2.id, { actor: "admin" });
    assert.deepEqual({ baul: await baulOf(db, x), holder: await ops.holderDriverId(db, x) }, { baul: d1.id, holder: d1.id });
  })
);

test("no entregado sumado y quitado: desasignar ese reparto no lo saca del Baúl ni le impide al chofer volver a escanearlo", { skip }, () =>
  tx(async (db) => {
    const { d1, ids } = await fixtures(db, 1);
    const [x] = ids;
    await heldBy(db, x, d1.id);
    const ofA = await deliveryRoute(db, [], { driverId: d1.id });
    const added = await routes.addDeliveries(db, ofA, [x], { actor: "admin" });
    await routes.detachDelivery(db, ofA, added.route.stops[0].id, x, { actor: "admin" });
    await routes.assignDriver(db, ofA, null, { actor: "admin" });
    assert.equal(await baulOf(db, x), d1.id);
    const again = await claims.claimDelivery(db, { driverId: d1.id, deliveryId: x, actor: "chofer" }).then((r) => r.result, (e) => e.code ?? e.message);
    assert.equal(again, "resumed", "el reintento por escaneo sigue siendo suyo: lo retoma del Baúl");
  })
);

// Re-auditoría 1-nov (N-ope-4): lo que el chofer ya retiró y devuelve antes de
// salir daba IN_ROUTE («sacalo del recorrido en el panel»), que con el reparto
// cargado el panel no puede; cancelar lo mandaba al Baúl del chofer aunque
// estaba en Planta.
test("devuelto en Planta antes de salir: se recibe, sale del recorrido y cancelar no lo manda al Baúl", { skip }, () =>
  tx(async (db) => {
    const { d1, ids } = await fixtures(db, 4);
    const [a, b, c, e] = ids;
    const routeId = await deliveryRoute(db, [a, b], { status: "LOADED", driverId: d1.id });
    const rec = await recv.receive(db, { deliveryId: a, actor: "picker" });
    const codes = rec.alerts.map((x) => x.code);
    assert.ok(!codes.includes("IN_ROUTE"), `no manda a quitarlo en el panel: ${codes}`);
    assert.ok(codes.includes("LEFT_ROUTE"));
    assert.deepEqual(rec.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);
    assert.equal(await loadedAt(db, a), null, "ya no está reservado");
    await routes.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    assert.equal((await state(db, a)).ops_status, "SHELVED", "está en Planta: cancelar no lo manda al Baúl");
    assert.equal((await state(db, b)).ops_status, "NOT_DELIVERED", "lo otro sigue con el chofer");
    // Escaneado en un reparto que todavía se arma: igual, y su parada (vacía) se puede quitar.
    const other = await deliveryRoute(db, [c, e], { driverId: d1.id });
    await claims.claimDelivery(db, { driverId: d1.id, deliveryId: c, actor: "chofer" });
    assert.ok((await recv.receive(db, { deliveryId: c, actor: "picker" })).alerts.some((x) => x.code === "LEFT_ROUTE"));
    const stopC = (await db.query(`SELECT route_stop_id::int AS id FROM public.route_stop_deliveries WHERE delivery_id = $1`, [c])).rows[0].id;
    const left = await routes.removeStop(db, other, stopC, { actor: "admin" });
    assert.equal(left.stops.length, 1);
    assert.equal((await state(db, c)).ops_status, "SHELVED");
  })
);

// Re-auditoría 1-nov (N-ope-5): lo liberado al recibirlo en Planta seguía en
// la parada del chofer. Cargarle un resultado daba un error crudo de
// transición o, si ya estaba en otro reparto, lo movía al Baúl del chofer
// anterior.
test("recibido en Planta desde un reparto en curso: deja de figurar en la parada del chofer", { skip }, () =>
  tx(async (db) => {
    const { d1, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a, b], { status: "IN_PROGRESS", driverId: d1.id });
    const stopA = (await routes.getRoute(db, routeId)).stops.find((s) => s.deliveries.some((d) => d.delivery_id === a)).id;
    assert.ok((await recv.receive(db, { deliveryId: a, actor: "picker" })).alerts.some((x) => x.code === "LEFT_ROUTE"));
    const route = await routes.getRoute(db, routeId);
    assert.ok(!route.stops.some((s) => s.deliveries.some((d) => d.delivery_id === a)), "lo liberado no se le muestra al chofer");
    assert.equal(route.deliveries_count, 1);
    await assert.rejects(
      () => routes.recordOutcome(db, stopA, a, "NOT_DELIVERED", { driverId: d1.id, actor: "chofer" }),
      (e) => e.code === "RELEASED" && e.statusCode === 409 && /lo recibieron en el depósito/.test(e.message)
    );
    const closed = await routes.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    assert.ok(closed.stops.some((s) => s.deliveries.some((d) => d.delivery_id === a)), "cerrado el recorrido, queda en la historia");
  })
);

test("recibido en Planta y replanificado: el resultado del chofer anterior desde su pantalla vieja no lo mueve", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const r1 = await deliveryRoute(db, [a, b], { status: "IN_PROGRESS", driverId: d1.id });
    const stale = (await routes.getRoute(db, r1)).stops.find((s) => s.deliveries.some((d) => d.delivery_id === a)).id;
    await recv.receive(db, { deliveryId: a, actor: "picker" });
    await deliveryRoute(db, [a], { driverId: d2.id });
    await assert.rejects(
      () => routes.recordOutcome(db, stale, a, "NOT_DELIVERED", { driverId: d1.id, actor: "chofer" }),
      (e) => e.code === "RELEASED"
    );
    assert.equal((await state(db, a)).ops_status, "ASSIGNED_TO_ROUTE", "sigue en el reparto nuevo");
    assert.equal(await baulOf(db, a), null, "no entra al Baúl del chofer anterior");
  })
);

// Re-auditoría 1-nov (N-ope-6): el backfill de loaded_at estaba en el delta,
// que se vuelve a correr en cada deploy. Después del primero, marcaba como
// retirado lo sumado a un reparto cargado sin escanear (al iniciar salía a la
// calle sin que nadie lo llevara). Va aparte y de una sola corrida.
test("backfill de loaded_at: fuera del delta y de una sola corrida", { skip }, () =>
  tx(async (db) => {
    const fs = require("node:fs");
    const path = require("node:path");
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, "../migration"), "utf8"), /SET loaded_at = /,
      "el delta se vuelve a correr en cada deploy: no puede marcar cargas");
    const once = fs.readFileSync(path.join(__dirname, "../migration-loaded-at-backfill.sql"), "utf8")
      .split("\n").filter((l) => !/^\s*(--|\\)/.test(l)).join("\n");
    const { shelf, d1, ids } = await fixtures(db, 4);
    const [a, b, c, e] = ids;
    // Como quedaban con el código anterior: cargado por conteo, o en la calle, sin loaded_at.
    const loaded = await deliveryRoute(db, [a], { status: "LOADED", driverId: d1.id });
    const street = await deliveryRoute(db, [b], { status: "IN_PROGRESS", driverId: d1.id });
    await db.query(`UPDATE public.route_stop_deliveries SET loaded_at = NULL, loaded_by = NULL WHERE delivery_id = ANY($1::bigint[])`, [[a, b]]);
    await routes.addDeliveries(db, street, [c], { actor: "admin" });
    await db.query(once);
    assert.ok(await loadedAt(db, a), "lo cargado por conteo queda marcado");
    assert.ok(await loadedAt(db, b), "lo que está en la calle queda marcado");
    assert.equal(await loadedAt(db, c), null, "lo sumado sin escanear, no");
    // Ya con el código nuevo: se suma e a un reparto cargado y alguien vuelve a correr el archivo.
    await routes.addDeliveries(db, loaded, [e], { actor: "admin" });
    await db.query(once);
    assert.equal(await loadedAt(db, e), null, "la segunda corrida no hace nada");
    await routes.transitionRoute(db, loaded, "IN_PROGRESS", { actor: "chofer", driverId: d1.id });
    assert.deepEqual(await state(db, e), { ops_status: "ASSIGNED_TO_ROUTE", shelf_id: shelf.id }, "sigue en su estantería");
  })
);

// Re-auditoría 1-nov (N-ope-7): por HTTP, como lo ve el panel. Quitar no decía
// dónde quedaba cada envío, y el 409 ROUTE_HAS_LOADED llegaba sin la lista.
function txPool(client) {
  const inner = {
    query: (sql, params) => {
      const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
      if (s === "BEGIN") return client.query("SAVEPOINT http_tx");
      if (s === "COMMIT") return client.query("RELEASE SAVEPOINT http_tx");
      if (s === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT http_tx");
      return client.query(sql, params);
    },
    release: () => {},
  };
  return { query: (sql, params) => client.query(sql, params), connect: async () => inner };
}

async function withApi(db, fn) {
  const express = require("express");
  const { createRouter } = require("../current/routes/routes");
  const admin = (await db.query(`SELECT user_id::int AS id FROM public.admin_data WHERE db_access AND active IS DISTINCT FROM false LIMIT 1`)).rows[0];
  assert.ok(admin, "hace falta un admin con db_access");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: admin.id, username: "admin-test", rol: "ADMIN" }; next(); });
  app.use("/v2/routes", createRouter({ pool: txPool(db) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const call = (method, p, body) => fetch(`http://localhost:${server.address().port}/v2/routes${p}`, {
    method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try { await fn(call); } finally { await new Promise((resolve) => server.close(resolve)); }
}

test("HTTP: quitar y cancelar dicen dónde quedó cada envío; ROUTE_HAS_LOADED trae delivery_ids", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 4);
    const [a, b, c, e] = ids;
    const scanned = await deliveryRoute(db, [b, e], { driverId: d1.id });
    await claims.claimDelivery(db, { driverId: d1.id, deliveryId: b, actor: "chofer" });
    const planned = await deliveryRoute(db, [c], { driverId: d1.id });
    const loaded = await deliveryRoute(db, [a], { status: "LOADED", driverId: d1.id });
    await withApi(db, async (call) => {
      const re = await call("PUT", `/${scanned}/driver`, { driver_id: d2.id });
      assert.deepEqual([re.status, re.body.code, re.body.delivery_ids], [409, "ROUTE_HAS_LOADED", [b]]);
      const stopE = (await routes.getRoute(db, scanned)).stops.find((s) => s.deliveries.some((d) => d.delivery_id === e)).id;
      const detach = await call("DELETE", `/${scanned}/stops/${stopE}/deliveries/${e}`);
      assert.match(detach.body.route?.warnings?.[0]?.message ?? "", /^1 a la estantería CIRC-/);
      const stopC = (await routes.getRoute(db, planned)).stops[0].id;
      const removed = await call("DELETE", `/${planned}/stops/${stopC}`);
      assert.deepEqual(removed.body.route?.warnings?.map((w) => w.code), ["LEFT_ROUTE"]);
      const cancel = await call("PUT", `/${loaded}/status`, { status: "CANCELLED" });
      assert.match(cancel.body.route?.warnings?.find((w) => w.code === "LEFT_ROUTE")?.message ?? "", /^1 al Baúl de /);
    });
  })
);

/* ---------- escanear = aceptar y retirar ---------- */

test("escanear: arma el recorrido del chofer, lo retira de la estantería y lo deja listo para salir", { skip }, () =>
  tx(async (db) => {
    const { wh, d1, ids } = await fixtures(db, 2);
    const [x, y] = ids;
    const r1 = await claims.claimDelivery(db, { driverId: d1.id, deliveryId: x, actor: "chofer" });
    assert.equal(r1.result, "claimed");
    assert.equal(r1.route.driver_id, d1.id);
    assert.equal(r1.route.status, "LOADED", "escaneado = cargado, sin conteo del depósito");
    assert.deepEqual(await state(db, x), { ops_status: "ASSIGNED_TO_ROUTE", shelf_id: null });
    const rsd = (await db.query(`SELECT loaded_at, loaded_by, load_warehouse_id::int AS wh FROM public.route_stop_deliveries WHERE delivery_id = $1`, [x])).rows[0];
    assert.ok(rsd.loaded_at);
    assert.equal(rsd.loaded_by, "chofer");
    assert.equal(rsd.wh, wh, "queda de qué depósito salió");
    const kind = (await db.query(`SELECT kind, status FROM public.route_dispatches WHERE route_id = $1`, [r1.route.id])).rows[0];
    assert.deepEqual(kind, { kind: "SCAN", status: "ASSIGNED" });

    const r2 = await claims.claimDelivery(db, { driverId: d1.id, deliveryId: y, actor: "chofer" });
    assert.equal(r2.route.id, r1.route.id, "el segundo va al mismo recorrido del día");
    assert.equal(r2.route.load_confirmed_count, 2);
    const again = await claims.claimDelivery(db, { driverId: d1.id, deliveryId: x, actor: "chofer" });
    assert.equal(again.result, "already", "reescanear no duplica");

    // Sale a la calle sin pasos extra.
    const out = await routes.transitionRoute(db, r1.route.id, "IN_PROGRESS", { actor: "chofer", driverId: d1.id });
    assert.equal(out.status, "IN_PROGRESS");
    assert.equal((await state(db, x)).ops_status, "OUT_FOR_DELIVERY");
  })
);

test("escanear: lo reservado para otro, lo cerrado y lo que no está en un depósito no se lleva", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 2);
    const [x, y] = ids;
    await claims.claimDelivery(db, { driverId: d1.id, deliveryId: x, actor: "uno" });
    await assert.rejects(() => claims.claimDelivery(db, { driverId: d2.id, deliveryId: x, actor: "dos" }), (e) => e.code === "RESERVED" && !!e.route_id);
    await ops.transition(db, y, ops.OPS.CANCELLED, { source: "system" });
    await assert.rejects(() => claims.claimDelivery(db, { driverId: d1.id, deliveryId: y, actor: "uno" }), (e) => e.code === "CLOSED");
    const entered = (await db.query(
      `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE ds.ops_status = 'ENTERED' ORDER BY d.id LIMIT 1`)).rows[0].id;
    await assert.rejects(() => claims.claimDelivery(db, { driverId: d1.id, deliveryId: entered, actor: "uno" }), (e) => e.code === "NOT_IN_WAREHOUSE");
  })
);

test("escanear: un no entregado de otro chofer tiene que pasar por el depósito; el propio se reintenta", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 1);
    const [x] = ids;
    const r = await deliveryRoute(db, [x], { status: "IN_PROGRESS", driverId: d1.id });
    await routes.transitionRoute(db, r, "CANCELLED", { actor: "prueba" });
    assert.equal((await state(db, x)).ops_status, "NOT_DELIVERED");
    await assert.rejects(() => claims.claimDelivery(db, { driverId: d2.id, deliveryId: x, actor: "dos" }), (e) => e.code === "HELD_BY_DRIVER");
    const mine = await claims.claimDelivery(db, { driverId: d1.id, deliveryId: x, actor: "uno" });
    assert.equal(mine.result, "resumed", "lo retoma de su Baúl");
  })
);

/* ---------- orden de candados: recorrido → parada → envío ---------- */

// Dos conexiones necesitan datos confirmados: un reparto de un envío,
// asignado (o en la calle, con `start`), que se borra al final y deja el
// envío como estaba. `a` es la conexión que lo armó; las pruebas la usan
// para trabar el recorrido como lo harían iniciarlo o cancelarlo.
async function committedRoute(fn, { start = false } = {}) {
  const a = await pool.connect();
  let routeId = null, deliveryId = null, before = null, lastEvent = 0;
  try {
    const d1 = (await a.query(
      `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
        WHERE d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false ORDER BY d.id LIMIT 1`)).rows[0];
    deliveryId = (await a.query(
      `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE ds.ops_status = 'ENTERED' AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries r WHERE r.delivery_id = d.id)
        ORDER BY d.id DESC LIMIT 1`)).rows[0]?.id ?? null;
    assert.ok(deliveryId, "hace falta un envío ENTERED sin recorrido");
    before = (await a.query(
      `SELECT ops_status, ops_status_at, ops_updated_by, updated_at, shelf_id, shelved_at FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId])).rows[0];
    lastEvent = (await a.query(`SELECT COALESCE(max(id), 0)::bigint AS m FROM public.delivery_ops_events`)).rows[0].m;
    await a.query("BEGIN");
    await ops.transition(a, deliveryId, ops.OPS.ARRIVED_WAREHOUSE, { source: "scanner", actor: "prueba" });
    const route = await routes.createRoute(a, { type: "DELIVERY", scheduled_date: TODAY, created_by: "prueba", stops: [{ type: "DELIVERY", delivery_ids: [deliveryId] }] });
    routeId = route.id;
    await routes.assignDriver(a, routeId, d1.id, { actor: "prueba" });
    if (start) {
      await routes.setExpectedCount(a, routeId, 1);
      await routes.confirmLoad(a, routeId, 1, { actor: "prueba", driverId: d1.id });
      await routes.transitionRoute(a, routeId, "IN_PROGRESS", { actor: "prueba", driverId: d1.id });
    }
    await a.query("COMMIT");
    await fn({ a, routeId, deliveryId, driverId: d1.id, stopId: route.stops[0].id });
  } finally {
    try { await a.query("ROLLBACK"); } catch {}
    if (routeId) await a.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]);
    if (before) {
      await a.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = $1 AND id > $2`, [deliveryId, lastEvent]);
      await a.query(
        `UPDATE public.delivery_status SET ops_status = $2, ops_status_at = $3, ops_updated_by = $4, updated_at = $5, shelf_id = $6, shelved_at = $7
          WHERE delivery_id = $1`,
        [deliveryId, before.ops_status, before.ops_status_at, before.ops_updated_by, before.updated_at, before.shelf_id, before.shelved_at]
      );
    }
    a.release();
  }
}

// Con el recorrido trabado por `a`, `work(b)` corre en otra conexión y tiene
// que quedarse esperando el recorrido SIN haber trabado antes `lockSql` (si lo
// trabara, iniciar o cancelar el recorrido haría deadlock con él).
async function waitsForRouteFirst(a, routeId, work, lockSql, params) {
  await a.query("BEGIN");
  await a.query(`SELECT id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId]);
  const b = await pool.connect();
  try {
    await b.query("BEGIN");
    const pending = work(b).then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 300));
    const nowait = await a.query(`${lockSql} FOR UPDATE NOWAIT`, params).then(() => null, (e) => e);
    await a.query("ROLLBACK"); // suelta el recorrido: el otro sigue
    const err = await pending;
    assert.equal(nowait, null, `se trabó antes de esperar el recorrido: ${nowait?.message}`);
    assert.equal(err, null, err?.message);
  } finally {
    await b.query("ROLLBACK").catch(() => {});
    b.release();
  }
}

test("candados: escanear un paquete de un recorrido que se está iniciando espera al recorrido sin trabar antes el envío", { skip }, () =>
  committedRoute(({ a, routeId, deliveryId, driverId }) => waitsForRouteFirst(
    a, routeId,
    (b) => claims.claimDelivery(b, { driverId, deliveryId, actor: "chofer" }),
    `SELECT 1 FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]
  ))
);

test("candados: un resultado cargado mientras se cancela el recorrido espera al recorrido sin trabar antes la parada", { skip }, () =>
  committedRoute(({ a, routeId, deliveryId, driverId, stopId }) => waitsForRouteFirst(
    a, routeId,
    (b) => routes.recordOutcome(b, stopId, deliveryId, "NOT_DELIVERED", { driverId, actor: "chofer" }),
    `SELECT 1 FROM public.route_stops WHERE id = $1`, [stopId]
  ), { start: true })
);

// Re-auditoría 1-nov (N-ope-9): con un paquete nuevo, escanear trababa el envío
// y después el recorrido de escaneo del chofer; «Sumar paquetes» del panel a
// ese recorrido traba el recorrido y después el envío: deadlock.
test("candados: escanear un paquete nuevo mientras el panel lo suma al recorrido de escaneo del chofer no hace deadlock", { skip }, async () => {
  const a = await pool.connect();
  const b = await pool.connect();
  let routeId = null, lastEvent = 0;
  const before = new Map();
  try {
    const d1 = (await a.query(
      `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
        WHERE d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false ORDER BY d.id LIMIT 1`)).rows[0].id;
    const [z, x] = (await a.query(
      `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE ds.ops_status = 'ENTERED' AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries r WHERE r.delivery_id = d.id)
        ORDER BY d.id DESC LIMIT 2`)).rows.map((r) => r.id);
    assert.ok(z && x, "hacen falta dos envíos ENTERED sin recorrido");
    for (const id of [z, x]) {
      before.set(id, (await a.query(
        `SELECT ops_status, ops_status_at, ops_updated_by, updated_at, shelf_id, shelved_at FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0]);
    }
    lastEvent = (await a.query(`SELECT COALESCE(max(id), 0)::bigint AS m FROM public.delivery_ops_events`)).rows[0].m;
    // Datos confirmados: el chofer ya escaneó z (tiene su recorrido de escaneo) y x está en el depósito.
    await a.query("BEGIN");
    for (const id of [z, x]) await ops.transition(a, id, ops.OPS.ARRIVED_WAREHOUSE, { source: "scanner", actor: "prueba" });
    routeId = (await claims.claimDelivery(a, { driverId: d1, deliveryId: z, actor: "chofer" })).route.id;
    await a.query("COMMIT");

    await a.query("BEGIN");
    await a.query(`SELECT id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId]); // el panel empieza a sumar
    await b.query("BEGIN");
    const scan = claims.claimDelivery(b, { driverId: d1, deliveryId: x, actor: "chofer" }).then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 300));
    await a.query("SAVEPOINT s");
    const nowait = await a.query(`SELECT 1 FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE NOWAIT`, [x]).then(() => null, (e) => e);
    await a.query("ROLLBACK TO SAVEPOINT s");
    const add = await routes.addDeliveries(a, routeId, [x], { actor: "admin" }).then(() => null, (e) => e);
    await a.query("ROLLBACK");
    const scanned = await scan;
    await b.query("ROLLBACK");
    assert.equal(nowait, null, `el escaneo trabó el envío antes que el recorrido: ${nowait?.message}`);
    assert.equal(add, null, add?.message);
    assert.equal(scanned, null, scanned?.message);
  } finally {
    // Las dos conexiones se devuelven siempre: una tomada de más deja colgada la corrida.
    try {
      await a.query("ROLLBACK").catch(() => {});
      await b.query("ROLLBACK").catch(() => {});
      if (routeId) await a.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]);
      for (const [id, s] of before) {
        await a.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = $1 AND id > $2`, [id, lastEvent]);
        await a.query(
          `UPDATE public.delivery_status SET ops_status = $2, ops_status_at = $3, ops_updated_by = $4, updated_at = $5, shelf_id = $6, shelved_at = $7
            WHERE delivery_id = $1`,
          [id, s.ops_status, s.ops_status_at, s.ops_updated_by, s.updated_at, s.shelf_id, s.shelved_at]
        );
      }
    } finally {
      a.release();
      b.release();
    }
  }
});

// Engineering Baseline, matriz de pruebas: el 409 RETRY de claimDelivery no
// tenía prueba. El escaneo mira el recorrido del paquete sin candado, traba,
// y vuelve a mirar: si en el medio el panel lo sumó a otro recorrido, no se
// lo lleva a ciegas. Acá el panel lo suma con el envío trabado; el escaneo
// queda esperando ese candado, el panel confirma y el escaneo da RETRY sin
// escribir nada. Escaneado otra vez, la respuesta ya es definitiva (RESERVED).
test("escanear: si el paquete cambia de recorrido mientras se escanea, 409 RETRY sin escribir nada; el reintento ya contesta", { skip }, async () => {
  const a = await pool.connect();
  const b = await pool.connect();
  let routeId = null, lastEvent = 0, before = null, x = null;
  try {
    const d1 = (await a.query(
      `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
        WHERE d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false ORDER BY d.id LIMIT 1`)).rows[0].id;
    x = (await a.query(
      `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE ds.ops_status = 'ENTERED' AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries r WHERE r.delivery_id = d.id)
        ORDER BY d.id DESC LIMIT 1`)).rows[0]?.id ?? null;
    assert.ok(x, "hace falta un envío ENTERED sin recorrido");
    before = (await a.query(
      `SELECT ops_status, ops_status_at, ops_updated_by, updated_at, shelf_id, shelved_at FROM public.delivery_status WHERE delivery_id = $1`, [x])).rows[0];
    lastEvent = (await a.query(`SELECT COALESCE(max(id), 0)::bigint AS m FROM public.delivery_ops_events`)).rows[0].m;
    await ops.transition(a, x, ops.OPS.ARRIVED_WAREHOUSE, { source: "scanner", actor: "prueba" });

    // El panel arma un reparto con x, con el envío ya trabado.
    await a.query("BEGIN");
    await a.query(`SELECT 1 FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`, [x]);
    routeId = (await routes.createRoute(a, {
      type: "DELIVERY", scheduled_date: TODAY, created_by: "prueba", stops: [{ type: "DELIVERY", delivery_ids: [x] }],
    })).id;

    // El chofer escanea x: todavía no ve el reparto y se queda esperando el envío.
    const { rows: [{ pid }] } = await b.query(`SELECT pg_backend_pid() AS pid`);
    await b.query("BEGIN");
    const scan = claims.claimDelivery(b, { driverId: d1, deliveryId: x, actor: "chofer" }).then(() => null, (e) => e);
    let esperando = false;
    for (let i = 0; i < 250 && !esperando; i += 1) {
      esperando = (await a.query(`SELECT cardinality(pg_blocking_pids($1)) > 0 AS w`, [pid])).rows[0].w;
      if (!esperando) await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(esperando, "el escaneo no quedó esperando el envío");
    await a.query("COMMIT");

    const err = await scan;
    assert.equal(err?.code, "RETRY", err?.message);
    assert.equal(err.statusCode, 409);
    assert.equal(err.route_id, routeId);
    // Nada escrito: el chofer no tiene recorrido de escaneo con x ni x quedó retirado.
    const suyo = (await b.query(
      `SELECT count(*)::int AS n FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
         JOIN public.routes r ON r.id = rs.route_id WHERE rsd.delivery_id = $1 AND r.id <> $2`, [x, routeId])).rows[0].n;
    assert.equal(suyo, 0);
    assert.equal(await loadedAt(b, x), null);
    await b.query("ROLLBACK");

    // Escaneado otra vez: el reparto es de nadie todavía, así que está reservado.
    await b.query("BEGIN");
    await assert.rejects(() => claims.claimDelivery(b, { driverId: d1, deliveryId: x, actor: "chofer" }), (e) => e.code === "RESERVED" && e.route_id === routeId);
    await b.query("ROLLBACK");
  } finally {
    try {
      await a.query("ROLLBACK").catch(() => {});
      await b.query("ROLLBACK").catch(() => {});
      if (routeId) await a.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]);
      if (before) {
        await a.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = $1 AND id > $2`, [x, lastEvent]);
        await a.query(
          `UPDATE public.delivery_status SET ops_status = $2, ops_status_at = $3, ops_updated_by = $4, updated_at = $5, shelf_id = $6, shelved_at = $7
            WHERE delivery_id = $1`,
          [x, before.ops_status, before.ops_status_at, before.ops_updated_by, before.updated_at, before.shelf_id, before.shelved_at]
        );
      }
    } finally {
      a.release();
      b.release();
    }
  }
});

/* ---------- ofertas ---------- */

test("oferta: asignado a mano mientras está en oferta, el que acepta después recibe TAKEN; el elegido, no", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 2);
    const routeId = await deliveryRoute(db, ids);
    const now = new Date();
    await offers.offerRoute(db, routeId, { driverIds: [d1.id, d2.id], expiresMinutes: 30, actor: "admin", now });
    await routes.assignDriver(db, routeId, d2.id, { actor: "admin" });
    await assert.rejects(() => offers.acceptOffer(db, routeId, d1.id, { now }), (e) => e.code === "TAKEN");
    assert.equal((await routes.getRoute(db, routeId)).driver_id, d2.id, "sigue con el que eligió el admin");
    const elegido = await offers.acceptOffer(db, routeId, d2.id, { now });
    assert.equal(elegido.route.driver_id, d2.id);
    assert.equal(elegido.dispatch.status, "ASSIGNED");
  })
);

test("oferta: con el recorrido cancelado, el «Aceptar» del mismo chofer ya no vale y el despacho no pasa a ASSIGNED", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 2);
    const now = new Date();
    // Asignado a mano mientras estaba en oferta, y cancelado antes del tick.
    const routeId = await deliveryRoute(db, [ids[0]]);
    await offers.offerRoute(db, routeId, { driverIds: [d1.id, d2.id], expiresMinutes: 30, actor: "admin", now });
    await routes.assignDriver(db, routeId, d1.id, { actor: "admin" });
    await routes.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    await assert.rejects(() => offers.acceptOffer(db, routeId, d1.id, { now }), (e) => e.code === "NOT_OFFERING" && e.statusCode === 409);
    assert.notEqual((await offers.loadDispatch(db, routeId)).status, "ASSIGNED");
    // Aceptado y cancelado después: el reintento tampoco contesta «ya aceptado».
    const other = await deliveryRoute(db, [ids[1]]);
    await offers.offerRoute(db, other, { driverIds: [d2.id], expiresMinutes: 30, actor: "admin", now });
    await offers.acceptOffer(db, other, d2.id, { now });
    await routes.transitionRoute(db, other, "CANCELLED", { actor: "admin" });
    await assert.rejects(() => offers.acceptOffer(db, other, d2.id, { now }), (e) => e.code === "NOT_OFFERING" && e.statusCode === 409);
  })
);

test("oferta: el primero que acepta se lo queda, los avisos vuelven sin mandarse", { skip }, () =>
  tx(async (db) => {
    const { d1, d2, ids } = await fixtures(db, 2);
    const routeId = await deliveryRoute(db, ids);
    const now = new Date();
    const o = await offers.offerRoute(db, routeId, { driverIds: [d1.id, d2.id], expiresMinutes: 30, actor: "admin", now });
    assert.equal(o.offers.length, 2);
    assert.equal(o.notifications.length, 2);
    assert.equal(o.notifications[0].message.type, "ROUTE_OFFER");
    assert.equal(o.dispatch.status, "OFFERING");

    const mine = await offers.pendingOffersFor(db, d1.id, { now });
    assert.equal(mine.find((m) => m.route_id === routeId)?.deliveries, 2);

    const acc = await offers.acceptOffer(db, routeId, d2.id, { now, actor: "dos" });
    assert.equal(acc.route.driver_id, d2.id);
    assert.equal(acc.dispatch.status, "ASSIGNED");
    await assert.rejects(() => offers.acceptOffer(db, routeId, d1.id, { now }), (e) => e.code === "TAKEN");
    const twice = await offers.acceptOffer(db, routeId, d2.id, { now });
    assert.equal(twice.already, true, "reintento del mismo chofer");
    const resp = (await db.query(`SELECT driver_id::int AS d, response FROM public.route_offers WHERE route_id = $1 ORDER BY driver_id`, [routeId])).rows;
    assert.deepEqual(new Set(resp.map((r) => r.response)), new Set(["ACCEPTED", "SUPERSEDED"]));

    // Escanear lo aceptado es retirarlo; con todo escaneado queda LOADED.
    await claims.claimDelivery(db, { driverId: d2.id, deliveryId: ids[0], actor: "dos" });
    const half = await routes.getRoute(db, routeId);
    assert.equal(half.status, "ASSIGNED", "falta retirar uno");
    const full = await claims.claimDelivery(db, { driverId: d2.id, deliveryId: ids[1], actor: "dos" });
    assert.equal(full.result, "loaded");
    assert.equal(full.route.status, "LOADED");
  })
);

test("oferta: vence sin respuesta, avisa a los coordinadores, y no se ofrece lo que ya tiene chofer", { skip }, () =>
  tx(async (db) => {
    const { d1, ids } = await fixtures(db, 1);
    const routeId = await deliveryRoute(db, ids);
    const now = new Date();
    await offers.offerRoute(db, routeId, { driverIds: [d1.id], expiresMinutes: 5, actor: "admin", now });
    await assert.rejects(() => offers.declineOffer(db, routeId, d1.id + 100000, { now }), (e) => e.code === "NOT_OFFERED");
    const later = new Date(now.getTime() + 6 * 60_000);
    const t = await offers.tick(db, { now: later });
    assert.ok(t.expired >= 1);
    assert.ok(t.notifications.some((n) => n.admins && n.message.data.routeId === routeId));
    assert.equal((await offers.loadDispatch(db, routeId)).status, "EXPIRED");
    await assert.rejects(() => offers.acceptOffer(db, routeId, d1.id, { now: later }), (e) => e.code === "NOT_OFFERING");

  })
);

test("oferta: errores de entrada", { skip }, () =>
  tx(async (db) => {
    const { d1, ids } = await fixtures(db, 1);
    const routeId = await deliveryRoute(db, ids, { driverId: d1.id });
    await assert.rejects(() => offers.offerRoute(db, routeId, { driverIds: [d1.id] }), (e) => e.code === "NOT_PLANNED");
    const other = await deliveryRoute(db, (await fixtures(db, 1)).ids);
    await assert.rejects(() => offers.offerRoute(db, other, { driverIds: [] }), (e) => e.code === "NO_DRIVERS");
    await assert.rejects(() => offers.offerRoute(db, other, { driverIds: [999999] }), (e) => e.code === "BAD_DRIVERS");
    await assert.rejects(() => offers.offerRoute(db, other, { driverIds: [d1.id], expiresMinutes: 0 }), (e) => e.code === "BAD_EXPIRES");
  })
);

/* ---------- QR de estantería ---------- */

test("QR de estantería: muestra qué se puede llevar y se lleva el conjunto, salteando lo reservado", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, d2, ids } = await fixtures(db, 3);
    const [a, b, c] = ids;
    await deliveryRoute(db, [c], { driverId: d2.id }); // reservado para otro
    const p = await claims.shelfPreview(db, { driverId: d1.id, shelfToken: shelf.qr_token });
    assert.deepEqual(p.eligible.map((d) => d.id).sort(), [a, b].sort());
    assert.equal(p.excluded.find((d) => d.id === c)?.reason.startsWith("Reservado"), true);

    const r = await claims.shelfClaim(db, { driverId: d1.id, shelfToken: shelf.qr_token, deliveryIds: [a, b, c], actor: "uno" });
    assert.deepEqual(r.claimed.map((x) => x.id).sort(), [a, b].sort());
    assert.equal(r.skipped.length, 1);
    assert.equal(r.route.status, "LOADED");
    assert.equal((await state(db, a)).shelf_id, null);
  })
);

test("QR de estantería: retirar 30 paquetes no crece con el cuadrado; el recorrido se arma una vez", { skip }, (t) =>
  tx(async (db) => {
    const { shelf, d1, ids } = await fixtures(db, 30);
    // Cuenta lo que pasa por la conexión (la transacción de la prueba).
    let n = 0;
    const counted = { query: (...args) => { n++; return db.query(...args); } };
    const r = await claims.shelfClaim(counted, { driverId: d1.id, shelfToken: shelf.qr_token, actor: "uno" });
    assert.equal(r.claimed.length, 30);
    assert.equal(r.route.stops.length, 30, "el recorrido que devuelve ya tiene todo lo retirado");
    assert.equal(r.route.status, "LOADED");
    // Antes: getRoute completo por paquete, y getRoute pedía cada parada
    // aparte (unas 1.750 consultas, 58 por paquete).
    t.diagnostic(`${n} consultas para retirar 30 paquetes`);
    assert.ok(n < 40 * 30, `${n} consultas para retirar 30 paquetes (${(n / 30).toFixed(1)} por paquete)`);

    // getRoute: las mismas consultas tenga las paradas que tenga, y lo mismo
    // que pedir cada parada por separado.
    n = 0;
    const route = await routes.getRoute(counted, r.route.id);
    assert.ok(n <= 4, `getRoute de 30 paradas hizo ${n} consultas`);
    const one = [];
    for (const s of route.stops) one.push(await routes.getStop(db, s.id));
    assert.deepEqual(route.stops, one);
    assert.deepEqual(route.stops.map((s) => s.deliveries[0].delivery_id).sort(), [...ids].sort());
  })
);

/* ---------- sumar paquetes, estantería completa, reserva ---------- */

test("sumar paquetes a un recorrido en la calle: queda reservado hasta que el chofer lo escanea", { skip }, () =>
  tx(async (db) => {
    const { shelf, d1, ids } = await fixtures(db, 2);
    const [a, b] = ids;
    const routeId = await deliveryRoute(db, [a], { status: "IN_PROGRESS", driverId: d1.id });
    const r = await routes.addDeliveries(db, routeId, [b], { actor: "admin" });
    assert.deepEqual(r.added, [b]);
    assert.deepEqual(await state(db, b), { ops_status: "ASSIGNED_TO_ROUTE", shelf_id: shelf.id }, "sigue en la estantería");
    const c = await claims.claimDelivery(db, { driverId: d1.id, deliveryId: b, actor: "uno" });
    assert.equal(c.result, "loaded");
    assert.deepEqual(await state(db, b), { ops_status: "OUT_FOR_DELIVERY", shelf_id: null });
  })
);

test("estantería completa en un reparto; lo reservado no se colecta en otro recorrido", { skip }, () =>
  tx(async (db) => {
    const { shelf, d2, ids } = await fixtures(db, 2);
    const made = await routes.createRouteFromShelf(db, { shelfId: shelf.id, scheduledDate: TODAY, actor: "admin" });
    assert.equal(made.count, 2);
    assert.equal(made.route.stops.length, 2);
    await assert.rejects(() => routes.createRouteFromShelf(db, { shelfId: shelf.id, scheduledDate: TODAY }), /no tiene paquetes/);
    // Otro chofer no lo puede «colectar» desde un Dropoff ni sumarlo a otro recorrido.
    const other = await deliveryRoute(db, [], { driverId: d2.id });
    await assert.rejects(() => routes.addDeliveries(db, other, [ids[0]], { actor: "admin" }), /ya está en el recorrido/);
  })
);
