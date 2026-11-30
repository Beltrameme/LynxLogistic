// Baúl del chofer contra un Postgres REAL (el del ambiente de prueba, con la
// migración aplicada). Cada prueba corre dentro de una transacción que se
// deshace al final: la base queda como estaba.
//
// Se saltea si no hay TEST_PG_* en el ambiente:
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

const svc = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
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

const opsOf = async (db, id) => (await db.query(`SELECT ops_status, return_destination, shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];

// Dos choferes, un depósito y N envíos en planta con cobranza (o sin).
async function setup(db, n, cobranzas = []) {
  // El Baúl cuenta desde hoy: lo que haya en la base de antes no se mezcla.
  await baul.setStartAt(db, new Date().toISOString().slice(0, 10), { actor: "prueba" });
  await db.query(`UPDATE public.baul_config SET start_at = NOW() - interval '1 second'`);
  const drivers = (await db.query(
    `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 2`
  )).rows.map((r) => r.id);
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const ids = (await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND COALESCE(d.tipo_envio, '') <> 'flex' ORDER BY d.id LIMIT $1`, [n]
  )).rows.map((r) => r.id);
  assert.equal(ids.length, n, "hacen falta envíos ENTERED en la base de prueba");
  for (const [i, id] of ids.entries()) {
    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
    await db.query(`DELETE FROM public.delivery_financials WHERE delivery_id = $1`, [id]);
    if (cobranzas[i] != null) {
      await db.query(`INSERT INTO public.delivery_financials (delivery_id, importe_cobranza) VALUES ($1, $2)`, [id, cobranzas[i]]);
    }
  }
  return { drivers, warehouse, ids };
}

// Reparto en la calle con un envío por parada; devuelve los ids de parada.
// El chofer se asigna antes de sumar los envíos: un no entregado solo vuelve
// a salir con el chofer que lo tiene.
async function onTheStreet(db, driver, ids, { warehouseId = null } = {}) {
  const route = await svc.createRoute(db, {
    type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "admin", warehouse_id: warehouseId,
  });
  await svc.assignDriver(db, route.id, driver);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await svc.setExpectedCount(db, route.id, ids.length);
  await svc.confirmLoad(db, route.id, ids.length, { driverId: driver });
  const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app" });
  return { routeId: route.id, stops: r.stops.map((s) => s.id) };
}

test("declaración del chofer: valida medio de pago, cierre y lo que trae de vuelta", () => {
  assert.equal(baul.normalizeDeclaration("DELIVERED", {}), null);
  assert.equal(baul.normalizeDeclaration("DELIVERED", { payment_method: "", closure: null }), null);
  assert.deepEqual(baul.normalizeDeclaration("DELIVERED", { payment_method: "transfer", collected_amount: 1500.555 }),
    { payment_method: "TRANSFER", collected_amount: 1500.56, closure: null, return_item: null });
  assert.deepEqual(baul.normalizeDeclaration("NOT_DELIVERED", { closure: "cancelacion" }),
    { payment_method: null, collected_amount: null, closure: "CANCELACION", return_item: null });
  assert.throws(() => baul.normalizeDeclaration("DELIVERED", { payment_method: "CHEQUE" }), /medio de pago inválido/);
  assert.throws(() => baul.normalizeDeclaration("NOT_DELIVERED", { payment_method: "CASH" }), /solo en un envío entregado/);
  assert.throws(() => baul.normalizeDeclaration("DELIVERED", { collected_amount: -1 }), /mayor o igual a 0/);
  assert.throws(() => baul.normalizeDeclaration("DELIVERED", { closure: "DEVOLUCION" }), /inválido para un envío entregado/);
  assert.throws(() => baul.normalizeDeclaration("NOT_DELIVERED", { closure: "CAMBIO" }), /inválido para un envío no entregado/);
  assert.throws(() => baul.normalizeDeclaration("DELIVERED", { closure: "CAMBIO" }), /qué trae de vuelta/);
  assert.throws(() => baul.normalizeDeclaration("DELIVERED", { return_item: "una caja" }), /va con un cierre/);
  assert.equal(baul.normalizeDeclaration("DELIVERED", { closure: "RECUPERO", return_item: " consola " }).return_item, "consola");
});

test("plata: lo cobrado entrando queda en el Baúl; efectivo con diferencia y transferencia verificada lo sacan", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver, other], warehouse, ids: [a, b, c] } = await setup(db, 3, [10000, 5000, null]);
    const { stops } = await onTheStreet(db, driver, [a, b, c]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, actor: "chofer" });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, actor: "chofer", declaration: { payment_method: "TRANSFER" } });
    await svc.recordOutcome(db, stops[2], c, "DELIVERED", { driverId: driver, actor: "chofer" });

    let det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.cash.map((r) => r.delivery_id), [a, b], "c no tiene cobranza: no entra");
    assert.equal(det.totals.cash_amount, 10000);
    assert.equal(det.totals.transfer_amount, 5000);
    const sum = await baul.summary(db);
    assert.ok(sum.drivers.some((d) => d.id === driver && d.cash_count === 1 && d.transfer_count === 1));

    const [ra, rb] = det.cash.map((r) => r.rsd_id);
    // no se rinde lo de otro chofer
    await assert.rejects(() => baul.settleMoney(db, other, [{ rsd_id: ra, method: "CASH" }], { actor: "picker" }), /no es de este chofer/);
    const res = await baul.settleMoney(db, driver, [
      { rsd_id: ra, method: "CASH", received_amount: 9500, notes: "faltan 500" },
      { rsd_id: rb, method: "TRANSFER", received_amount: 5000 },
    ], { actor: "picker", warehouseId: warehouse });
    assert.deepEqual(res.totals, {
      cash_expected: 10000, cash_received: 9500, difference: -500, transfers: 1,
      transfer_expected: 5000, transfer_received: 5000, total_difference: -500,
    });
    det = await baul.driverDetail(db, driver);
    assert.equal(det.cash.length, 0, "rendido: sale del Baúl");
    assert.equal(det.movements.length, 2);
    assert.equal(det.movements.find((m) => m.kind === "CASH").difference, -500);
    // una cobranza se rinde una sola vez
    await assert.rejects(() => baul.settleMoney(db, driver, [{ rsd_id: ra }], { actor: "picker" }), /ya rendida/);

    // anular la del efectivo la devuelve al Baúl, con traza
    const cashMove = det.movements.find((m) => m.kind === "CASH");
    await assert.rejects(() => baul.voidMovement(db, cashMove.id, { actor: "admin" }), /por qué/);
    await baul.voidMovement(db, cashMove.id, { actor: "admin", reason: "contó mal" });
    det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.cash.map((r) => r.delivery_id), [a]);
    assert.equal(det.movements.find((m) => m.id === cashMove.id).voided_by, "admin");
    await assert.rejects(() => baul.voidMovement(db, cashMove.id, { actor: "admin", reason: "otra vez" }), /ya estaba anulado/);
  })
);

test("lo esperado es la cobranza; lo declarado por el chofer va aparte con la diferencia; antes de la fecha de inicio no cuenta", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1, [8000]);
    const { stops } = await onTheStreet(db, driver, [a]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 7000 } });
    let det = await baul.driverDetail(db, driver);
    assert.equal(det.cash[0].expected_amount, 8000);
    assert.equal(det.cash[0].importe_cobranza, 8000);
    assert.equal(det.cash[0].declared_amount, 7000);
    assert.equal(det.cash[0].declared_difference, -1000);
    assert.equal(det.totals.cash_amount, 8000);
    await db.query(`UPDATE public.baul_config SET start_at = NOW() + interval '1 day'`);
    det = await baul.driverDetail(db, driver);
    assert.equal(det.cash.length, 0);
    await assert.rejects(() => baul.setStartAt(db, "ayer"), /AAAA-MM-DD/);
  })
);

test("paquetes: el no entregado queda con el chofer; reentrega se reestantea, devolución queda para la tienda y no sale a reparto", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver, other], warehouse, ids: [a, b, c] } = await setup(db, 3);
    const { stops } = await onTheStreet(db, driver, [a, b, c]);
    await assert.rejects(
      () => svc.recordOutcome(db, stops[0], a, "NOT_DELIVERED", { driverId: driver, declaration: { closure: "CAMBIO" } }),
      (e) => e.statusCode === 400 && /no entregado/.test(e.message)
    );
    await svc.recordOutcome(db, stops[0], a, "NOT_DELIVERED", { driverId: driver, notes: "ausente", declaration: { closure: "REENTREGA" } });
    await svc.recordOutcome(db, stops[1], b, "NOT_DELIVERED", { driverId: driver, declaration: { closure: "DEVOLUCION" } });
    await svc.recordOutcome(db, stops[2], c, "RETURNED", { driverId: driver });
    assert.equal((await opsOf(db, b)).return_destination, "TIENDA", "el destino se marca al declarar");

    let det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.parcels.map((p) => p.delivery_id).sort(), [a, b, c].sort());
    assert.equal(det.parcels.find((p) => p.delivery_id === a).driver_notes, "ausente");

    // un paquete de otro chofer no se recibe en este Baúl
    await assert.rejects(() => baul.receiveParcel(db, other, a, { actor: "picker", warehouseId: warehouse }), /Baúl de/);

    const ra = await baul.receiveParcel(db, driver, a, { actor: "picker", warehouseId: warehouse });
    assert.equal(ra.destination, "REPARTO");
    assert.ok(ra.shelf, "reentrega: vuelve a una estantería");
    assert.equal((await opsOf(db, a)).ops_status, "SHELVED");

    const rb = await baul.receiveParcel(db, driver, b, { actor: "picker", warehouseId: warehouse });
    assert.equal(rb.destination, "TIENDA");
    assert.deepEqual(await opsOf(db, b), { ops_status: "ARRIVED_WAREHOUSE", return_destination: "TIENDA", shelf_id: null });

    // el picker corrige lo que declaró el chofer (c no declaró nada: sería reentrega)
    const rc = await baul.receiveParcel(db, driver, c, { destination: "CANCELACION", actor: "picker", warehouseId: warehouse });
    assert.equal(rc.destination, "TIENDA");
    await assert.rejects(() => baul.receiveParcel(db, driver, c, { actor: "picker", warehouseId: warehouse }), /no está en el Baúl/);

    det = await baul.driverDetail(db, driver);
    assert.equal(det.parcels.length, 0);
    const parcelMoves = det.movements.filter((m) => m.kind === "PARCEL");
    assert.equal(parcelMoves.length, 3);
    await assert.rejects(() => baul.voidMovement(db, parcelMoves[0].id, { actor: "admin", reason: "x" }), /no se anula/);

    const back = (await baul.toReturn(db)).map((r) => r.delivery_id);
    assert.ok(back.includes(b) && back.includes(c) && !back.includes(a));
    const attachable = (await svc.attachableDeliveries(db, "DELIVERY", { limit: 1000 })).map((r) => r.id);
    assert.ok(attachable.includes(a), "la reentrega puede volver a salir");
    assert.ok(!attachable.includes(b) && !attachable.includes(c), "lo que vuelve a la tienda no sale a reparto");
  })
);

test("recorrido cancelado con la carga arriba: los paquetes quedan en el Baúl del chofer", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1);
    const { routeId } = await onTheStreet(db, driver, [a]);
    await svc.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    const det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.parcels.map((p) => p.delivery_id), [a]);
    assert.equal((await opsOf(db, a)).ops_status, "NOT_DELIVERED");
  })
);

test("lo que trae de vuelta: declarado al entregar o cargado por el picker, se recibe una vez", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver, other], warehouse, ids: [a, b] } = await setup(db, 2);
    const { stops } = await onTheStreet(db, driver, [a, b]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { closure: "CAMBIO", return_item: "zapatillas talle 40" } });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver });

    let det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.items.map((i) => [i.delivery_id, i.closure, i.return_item]), [[a, "CAMBIO", "zapatillas talle 40"]]);
    const rsdA = det.items[0].rsd_id;
    const rsdB = det.recent_deliveries.find((r) => r.delivery_id === b).rsd_id;

    await assert.rejects(() => baul.receiveItem(db, other, rsdA, { actor: "picker" }), /no es de este chofer/);
    await baul.receiveItem(db, driver, rsdA, { actor: "picker", warehouseId: warehouse });
    await assert.rejects(() => baul.receiveItem(db, driver, rsdA, { actor: "picker" }), /ya se recibió/);
    // b no lo declaró: el picker dice qué es
    await assert.rejects(() => baul.receiveItem(db, driver, rsdB, { actor: "picker" }), /tipo inválido/);
    await assert.rejects(() => baul.receiveItem(db, driver, rsdB, { kind: "VA_Y_VUELVE", actor: "picker" }), /qué trajo/);
    await baul.receiveItem(db, driver, rsdB, { kind: "VA_Y_VUELVE", description: "sobre con la consola", actor: "picker" });

    det = await baul.driverDetail(db, driver);
    assert.equal(det.items.length, 0);
    assert.deepEqual(det.movements.filter((m) => m.kind === "ITEM").map((m) => m.notes).sort(), ["sobre con la consola", "zapatillas talle 40"]);
  })
);

/* ===== Hallazgos de la auditoría del Baúl ===== */

test("declarado en 0: la cobranza no desaparece y el esperado sigue siendo la cobranza; sin cobranza pero declarado, entra", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a, b] } = await setup(db, 2, [8000, null]);
    const { stops } = await onTheStreet(db, driver, [a, b]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 0 } });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 500 } });
    const det = await baul.driverDetail(db, driver);
    const ra = det.cash.find((r) => r.delivery_id === a);
    const rb = det.cash.find((r) => r.delivery_id === b);
    assert.ok(ra, "declarada en 0: sigue en el Baúl");
    assert.equal(ra.expected_amount, 8000);
    assert.equal(ra.declared_amount, 0);
    assert.equal(ra.declared_difference, -8000);
    assert.ok(rb, "sin cobranza pero el chofer declaró que cobró: entra");
    assert.equal(rb.expected_amount, 0);
    assert.equal(rb.declared_amount, 500);
    // se rinde contra el esperado (la cobranza), no contra lo declarado
    const res = await baul.settleMoney(db, driver, [{ rsd_id: ra.rsd_id, method: "CASH", received_amount: 0 }], { actor: "picker", notes: "el cliente no pagó" });
    assert.deepEqual(res.totals, {
      cash_expected: 8000, cash_received: 0, difference: -8000, transfers: 0,
      transfer_expected: 0, transfer_received: 0, total_difference: -8000,
    });
  })
);

test("efectivo: lo recibido es obligatorio, numérico, >= 0 y con tope; lo declarado también tiene tope", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a, b] } = await setup(db, 2, [1500, 2000]);
    const { stops } = await onTheStreet(db, driver, [a, b]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver });
    const rsd = (await baul.driverDetail(db, driver)).cash[0].rsd_id;
    for (const bad of [undefined, null, "", "  ", "abc", -1, "1,5", true, baul.MAX_AMOUNT + 1]) {
      await assert.rejects(
        () => baul.settleMoney(db, driver, [{ rsd_id: rsd, method: "CASH", received_amount: bad }], { actor: "picker" }),
        (e) => e.statusCode === 400 && /importe recibido/.test(e.message),
        `received_amount ${String(bad)} tendría que dar 400`
      );
    }
    // la transferencia también lleva lo recibido (lo acreditado): sin importe o en 0 no se rinde
    for (const bad of [undefined, null, "1500"]) {
      await assert.rejects(
        () => baul.settleMoney(db, driver, [{ rsd_id: rsd, method: "TRANSFER", received_amount: bad }], { actor: "picker" }),
        (e) => e.statusCode === 400 && /importe recibido/.test(e.message)
      );
    }
    await assert.rejects(
      () => baul.settleMoney(db, driver, [{ rsd_id: rsd, method: "TRANSFER", received_amount: 0 }], { actor: "picker" }),
      (e) => e.statusCode === 400 && /dejala pendiente/.test(e.message)
    );
    const ok = await baul.settleMoney(db, driver, [{ rsd_id: rsd, method: "TRANSFER", received_amount: 1500 }], { actor: "picker" });
    assert.equal(ok.totals.transfers, 1);
    assert.equal(ok.totals.transfer_received, 1500);

    assert.throws(() => baul.normalizeDeclaration("DELIVERED", { collected_amount: 1e12 }), (e) => e.statusCode === 400 && /fuera de rango/.test(e.message));
    // un importe imposible no rompe con 500 ni deja la entrega a medias
    await assert.rejects(
      () => svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { collected_amount: 1e12 } }),
      (e) => e.statusCode === 400 && /fuera de rango/.test(e.message)
    );
    const st = await db.query(`SELECT outcome FROM public.route_stop_deliveries WHERE route_stop_id = $1 AND delivery_id = $2`, [stops[1], b]);
    assert.equal(st.rows[0].outcome, null);
  })
);

test("un envío marcado para la tienda no entra a un recorrido por alta directa (409)", { skip }, () =>
  tx(async (db) => {
    const { ids: [a] } = await setup(db, 1);
    await db.query(`UPDATE public.delivery_status SET return_destination = 'TIENDA' WHERE delivery_id = $1`, [a]);
    await assert.rejects(
      () => svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "admin", stops: [{ type: "DELIVERY", delivery_ids: [a] }] }),
      (e) => e.statusCode === 409 && /devolver a la tienda/.test(e.message)
    );
  })
);

test("cobranza doble: el cierre del proveedor no toca paradas liberadas y el Baúl cuenta una sola fila por envío", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1, [6000]);
    const first = await onTheStreet(db, driver, [a]);
    await svc.transitionRoute(db, first.routeId, "CANCELLED", { actor: "admin" });
    const second = await onTheStreet(db, driver, [a]);
    await ops.reconcileFromProvider(db, a, "delivered");
    const rows = (await db.query(
      `SELECT id::int AS id, outcome, released_at FROM public.route_stop_deliveries WHERE delivery_id = $1 ORDER BY id`, [a]
    )).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].outcome, null, "la parada liberada del recorrido cancelado no se marca entregada");
    assert.equal(rows[1].outcome, "DELIVERED");

    // dato viejo con las dos filas DELIVERED: cuenta solo la más reciente
    await db.query(`UPDATE public.route_stop_deliveries SET outcome = 'DELIVERED', outcome_at = NOW() WHERE id = $1`, [rows[0].id]);
    let det = await baul.driverDetail(db, driver);
    assert.equal(det.cash.length, 1);
    assert.equal(det.cash[0].route_id, second.routeId);
    assert.equal(det.cash[0].rsd_id, rows[1].id);
    await assert.rejects(() => baul.settleMoney(db, driver, [{ rsd_id: rows[0].id, method: "TRANSFER", received_amount: 6000 }], { actor: "picker" }), /ya rendida/);
    await baul.settleMoney(db, driver, [{ rsd_id: rows[1].id, method: "TRANSFER", received_amount: 6000 }], { actor: "picker" });
    det = await baul.driverDetail(db, driver);
    assert.equal(det.cash.length, 0, "rendido por una fila, la otra no lo vuelve a mostrar");
    // y la base no deja rendir el mismo envío por la otra fila
    await db.query("SAVEPOINT dup");
    await assert.rejects(
      () => db.query(
        `INSERT INTO public.baul_movements (driver_id, kind, delivery_id, route_stop_delivery_id, expected_amount, received_amount, created_by)
         VALUES ($1,'CASH',$2,$3,6000,6000,'prueba')`, [driver, a, rows[0].id]),
      (e) => e.code === "23505" && e.constraint === "ux_baul_movements_money_delivery"
    );
    await db.query("ROLLBACK TO SAVEPOINT dup");
  })
);

test("cada depósito con su picker: solo ve y rinde lo de recorridos de su depósito", { skip }, () =>
  tx(async (db) => {
    const { drivers: [d1, d2], warehouse, ids: [a, b, c, e] } = await setup(db, 4, [1000, 2000, null, null]);
    const w2 = (await db.query(`INSERT INTO public.warehouses (name, type, active) VALUES ('Depósito de prueba Baúl', 'CROSSDOCK', true) RETURNING id::int AS id`)).rows[0].id;
    const r1 = await onTheStreet(db, d1, [a]); // sin warehouse_id: el depósito por defecto
    const r2 = await onTheStreet(db, d2, [b, c, e], { warehouseId: w2 });
    await svc.recordOutcome(db, r1.stops[0], a, "DELIVERED", { driverId: d1 });
    await svc.recordOutcome(db, r2.stops[0], b, "DELIVERED", { driverId: d2 });
    await svc.recordOutcome(db, r2.stops[1], c, "NOT_DELIVERED", { driverId: d2 });
    await svc.recordOutcome(db, r2.stops[2], e, "DELIVERED", { driverId: d2, declaration: { closure: "CAMBIO", return_item: "remera" } });

    const mine = await baul.summary(db, { warehouseId: warehouse });
    assert.ok(mine.drivers.some((d) => d.id === d1));
    assert.ok(!mine.drivers.some((d) => d.id === d2), "el chofer del otro depósito no aparece");
    const other = await baul.driverDetail(db, d2, { warehouseId: warehouse });
    assert.deepEqual([other.cash.length, other.parcels.length, other.items.length], [0, 0, 0]);
    const there = await baul.driverDetail(db, d2, { warehouseId: w2 });
    assert.deepEqual([there.cash.map((r) => r.delivery_id), there.parcels.map((p) => p.delivery_id), there.items.map((i) => i.delivery_id)], [[b], [c], [e]]);
    assert.ok(there.cash.every((r) => r.warehouse_id === w2));
    const all = await baul.driverDetail(db, d2);
    assert.equal(all.cash.length, 1, "sin depósito (admin): ve todo");

    await assert.rejects(() => baul.settleMoney(db, d2, [{ rsd_id: there.cash[0].rsd_id, method: "TRANSFER", received_amount: there.cash[0].expected_amount }], { actor: "picker", warehouseId: warehouse }), /otro depósito/);
    await assert.rejects(() => baul.receiveParcel(db, d2, c, { actor: "picker", warehouseId: warehouse }), /otro depósito/);
    await assert.rejects(() => baul.receiveItem(db, d2, there.items[0].rsd_id, { actor: "picker", warehouseId: warehouse }), /otro depósito/);
    const ok = await baul.settleMoney(db, d2, [{ rsd_id: there.cash[0].rsd_id, method: "TRANSFER", received_amount: there.cash[0].expected_amount }], { actor: "picker", warehouseId: w2 });
    assert.equal(ok.totals.transfers, 1);
  })
);

test("«para la tienda»: el admin quita la marca con motivo y queda registrado; entrar por Planta avisa", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], warehouse, ids: [a, b] } = await setup(db, 2);
    const { stops } = await onTheStreet(db, driver, [a]);
    await svc.recordOutcome(db, stops[0], a, "NOT_DELIVERED", { driverId: driver, declaration: { closure: "DEVOLUCION" } });
    await baul.receiveParcel(db, driver, a, { actor: "picker", warehouseId: warehouse });
    assert.ok((await baul.toReturn(db, { warehouseId: warehouse })).some((r) => r.delivery_id === a));

    await assert.rejects(() => baul.clearReturnDestination(db, a, { actor: "admin" }), (e) => e.statusCode === 400);
    const res = await baul.clearReturnDestination(db, a, { actor: "admin", reason: "la tienda pidió reenviarlo" });
    assert.equal((await opsOf(db, a)).return_destination, null);
    assert.ok(!(await baul.toReturn(db)).some((r) => r.delivery_id === a));
    const move = (await baul.driverDetail(db, driver)).movements.find((m) => m.kind === "UNMARK");
    assert.equal(move.id, res.movement.id);
    assert.match(move.notes, /la tienda pidió reenviarlo/);
    assert.equal(move.created_by, "admin");
    await assert.rejects(() => baul.voidMovement(db, move.id, { actor: "admin", reason: "x" }), /no se anula/);
    await assert.rejects(() => baul.clearReturnDestination(db, a, { actor: "admin", reason: "otra vez" }), (e) => e.statusCode === 409);
    const attachable = (await svc.attachableDeliveries(db, "DELIVERY", { limit: 1000 })).map((r) => r.id);
    assert.ok(attachable.includes(a), "sin la marca vuelve a poder salir");

    // un envío marcado que entra por la recepción normal de Planta: no se frena, pero avisa y queda escrito
    await db.query(`UPDATE public.delivery_status SET return_destination = 'TIENDA' WHERE delivery_id = $1`, [b]);
    const noMl = { refreshGeo: async () => ({ status: "pending", retried: true }) };
    const rcv = await recv.receive(db, { deliveryId: b, actor: "picker", warehouseId: warehouse, ml: noMl });
    assert.ok(rcv.alerts.some((x) => x.code === "RETURN_TO_STORE"));
    const ev = await db.query(`SELECT notes FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY id DESC LIMIT 1`, [b]);
    assert.match(ev.rows[0].notes, /marcado para devolver a la tienda/);
  })
);

test("dos pickers a la vez: el índice único se traduce en 409 «ya se rindió», no en 500", async () => {
  const fake = {
    async query(sql) {
      if (/FROM public\.baul_config/.test(sql)) return { rows: [{ start_at: new Date(0) }] };
      if (/FROM public\.route_stop_deliveries rsd/.test(sql)) {
        return { rows: [{ rsd_id: 1, delivery_id: 9, driver_id: 5, warehouse_id: 1, expected_amount: 100, declared_method: null }] };
      }
      if (/INSERT INTO public\.baul_movements/.test(sql)) {
        const err = new Error("duplicate key value violates unique constraint");
        err.code = "23505"; err.constraint = "ux_baul_movements_money";
        throw err;
      }
      throw new Error(`consulta inesperada: ${sql}`);
    },
  };
  await assert.rejects(
    () => baul.settleMoney(fake, 5, [{ rsd_id: 1, method: "CASH", received_amount: 100 }], { actor: "picker" }),
    (e) => e instanceof baul.BaulError && e.statusCode === 409 && /ya se rindió/.test(e.message)
  );
});

test("paquetes: un «no entregado» posterior sin recorrido no lo saca del Baúl", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1);
    const { routeId } = await onTheStreet(db, driver, [a]);
    await svc.transitionRoute(db, routeId, "CANCELLED", { actor: "admin" });
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, notes)
       VALUES ($1,'NOT_DELIVERED','NOT_DELIVERED','system','prueba','evento sin recorrido')`, [a]
    );
    const det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.parcels.map((p) => [p.delivery_id, p.route_id]), [[a, routeId]]);
  })
);

test("fecha de inicio: al moverla hacia adelante dice cuánto pendiente queda afuera", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a, b] } = await setup(db, 2, [3000]);
    const { stops } = await onTheStreet(db, driver, [a, b]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { closure: "RECUPERO", return_item: "caja" } });
    const later = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const before = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const preview = await baul.startAtPreview(db, later);
    assert.ok(preview.cash >= 1 && preview.cash_amount >= 3000 && preview.items >= 1);
    assert.deepEqual(await baul.startAtPreview(db, before), { cash: 0, cash_amount: 0, parcels: 0, items: 0 });
    const saved = await baul.setStartAt(db, later, { actor: "admin" });
    assert.deepEqual(saved.left_out, preview);
    assert.equal((await baul.driverDetail(db, driver)).cash.length, 0);
  })
);

test("un resultado de entrega se registra solo con el recorrido en curso: en ASSIGNED el paquete sigue en la estantería (409)", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1);
    const route = await svc.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "admin", stops: [{ type: "DELIVERY", delivery_ids: [a] }],
    });
    await svc.assignDriver(db, route.id, driver);
    const stop = route.stops[0].id;
    await assert.rejects(
      () => svc.recordOutcome(db, stop, a, "NOT_DELIVERED", { driverId: driver, declaration: { closure: "DEVOLUCION" } }),
      (e) => e instanceof svc.RouteError && e.statusCode === 409 && /en curso/.test(e.message)
    );
    const st = await opsOf(db, a);
    assert.equal(st.ops_status, "ASSIGNED_TO_ROUTE", "el paquete no pasó a «no entregado»");
    assert.equal(st.return_destination, null);
    // sacarle el chofer no deja nada huérfano: nunca entró al Baúl
    await svc.assignDriver(db, route.id, null);
    assert.equal((await baul.driverDetail(db, driver)).parcels.length, 0);
  })
);

test("recorrido sin depósito (armado por escaneo): cuenta el depósito de donde salió el paquete", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], warehouse, ids: [a, b] } = await setup(db, 2, [1000, null]);
    const w2 = (await db.query(`INSERT INTO public.warehouses (name, type, active) VALUES ('Depósito de prueba Baúl 2', 'CROSSDOCK', true) RETURNING id::int AS id`)).rows[0].id;
    const { routeId, stops } = await onTheStreet(db, driver, [a, b]); // routes.warehouse_id NULL
    await db.query(
      `UPDATE public.route_stop_deliveries rsd SET load_warehouse_id = $2
         FROM public.route_stops rs WHERE rs.id = rsd.route_stop_id AND rs.route_id = $1`, [routeId, w2]
    );
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver });
    await svc.recordOutcome(db, stops[1], b, "NOT_DELIVERED", { driverId: driver, declaration: { closure: "DEVOLUCION" } });

    const there = await baul.driverDetail(db, driver, { warehouseId: w2 });
    assert.deepEqual([there.cash.map((r) => r.delivery_id), there.parcels.map((p) => p.delivery_id)], [[a], [b]]);
    assert.ok([...there.cash, ...there.parcels].every((r) => r.warehouse_id === w2));
    assert.ok((await baul.summary(db, { warehouseId: w2 })).drivers.some((d) => d.id === driver));
    const def = await baul.driverDetail(db, driver, { warehouseId: warehouse });
    assert.deepEqual([def.cash.length, def.parcels.length], [0, 0], "no se le atribuye al primer depósito activo");

    await assert.rejects(() => baul.settleMoney(db, driver, [{ rsd_id: there.cash[0].rsd_id, method: "TRANSFER", received_amount: there.cash[0].expected_amount }], { actor: "picker", warehouseId: warehouse }), /otro depósito/);
    const ok = await baul.settleMoney(db, driver, [{ rsd_id: there.cash[0].rsd_id, method: "TRANSFER", received_amount: there.cash[0].expected_amount }], { actor: "picker", warehouseId: w2 });
    assert.equal(ok.totals.transfers, 1);
    await assert.rejects(() => baul.receiveParcel(db, driver, b, { actor: "picker", warehouseId: warehouse }), /otro depósito/);
    const rcv = await baul.receiveParcel(db, driver, b, { actor: "picker", warehouseId: w2 });
    assert.equal(rcv.destination, "TIENDA");
  })
);

test("fecha de inicio imposible (2026-02-30) es 400, no un 500 de la base", async () => {
  const fake = {
    async query(sql) {
      if (/FROM public\.baul_config/.test(sql)) return { rows: [{ start_at: new Date(0) }] };
      const err = new Error("date/time field value out of range");
      err.code = "22008";
      throw err;
    },
  };
  for (const bad of ["2026-02-30", "2026-13-01", "2025-02-29", "2026-00-10"]) {
    await assert.rejects(() => baul.startAtPreview(fake, bad), (e) => e instanceof baul.BaulError && e.statusCode === 400, `${bad} tendría que dar 400`);
    await assert.rejects(() => baul.setStartAt(fake, bad), (e) => e instanceof baul.BaulError && e.statusCode === 400, `${bad} tendría que dar 400`);
  }
});

test("importes: solo números; un texto es 400 («1.500» no es 1,5)", async () => {
  for (const bad of ["1.500", "1500", "1500.5"]) {
    assert.throws(() => baul.normalizeDeclaration("DELIVERED", { collected_amount: bad }),
      (e) => e.statusCode === 400 && /collected_amount/.test(e.message), `collected_amount ${bad} tendría que dar 400`);
  }
  assert.equal(baul.normalizeDeclaration("DELIVERED", { collected_amount: 1500 }).collected_amount, 1500);
  const fake = {
    async query(sql) {
      if (/FROM public\.baul_config/.test(sql)) return { rows: [{ start_at: new Date(0) }] };
      if (/FROM public\.route_stop_deliveries rsd/.test(sql)) {
        return { rows: [{ rsd_id: 1, delivery_id: 9, driver_id: 5, warehouse_id: 1, expected_amount: 1500, declared_method: null }] };
      }
      if (/INSERT INTO public\.baul_movements/.test(sql)) {
        return { rows: [{ id: 1, kind: "CASH", delivery_id: 9, expected_amount: 1500, received_amount: 1.5, difference: -1498.5 }] };
      }
      throw new Error(`consulta inesperada: ${sql}`);
    },
  };
  for (const bad of ["1.500", "1500"]) {
    await assert.rejects(
      () => baul.settleMoney(fake, 5, [{ rsd_id: 1, method: "CASH", received_amount: bad }], { actor: "picker" }),
      (e) => e instanceof baul.BaulError && e.statusCode === 400 && /importe recibido/.test(e.message),
      `received_amount ${bad} tendría que dar 400`
    );
  }
});

test("fecha de inicio: el día empieza a las 0 h de Buenos Aires aunque la sesión de Postgres esté en UTC", { skip }, () =>
  tx(async (db) => {
    const stored = async () => (await db.query(`SELECT start_at::text AS t FROM public.baul_config WHERE id = 1`)).rows[0].t;
    await db.query(`SET LOCAL TimeZone = 'UTC'`);
    const utc = await baul.setStartAt(db, "2026-10-01", { actor: "prueba" });
    // 2026-10-01 00:00 en Buenos Aires son las 03:00 en UTC: antes quedaba
    // 00:00 UTC (las 21 h del 30 de septiembre en el depósito).
    assert.equal(await stored(), "2026-10-01 03:00:00");
    assert.equal(utc.start_at_day, "2026-10-01");
    assert.equal((await baul.getConfig(db)).start_at_day, "2026-10-01");
    assert.equal((await baul.summary(db)).start_at_day, "2026-10-01");

    await db.query(`SET LOCAL TimeZone = 'America/Argentina/Buenos_Aires'`);
    const ar = await baul.setStartAt(db, "2026-10-01", { actor: "prueba" });
    assert.equal(await stored(), "2026-10-01 00:00:00", "con la sesión en hora argentina es el valor de siempre");
    assert.equal(ar.start_at_day, "2026-10-01");
  })
);

test("totales en centavos: sumar muchos importes con decimales da exacto", async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    rsd_id: i + 1, delivery_id: i + 1, driver_id: 5, warehouse_id: 1, expected_amount: 0.1, declared_method: i % 2 ? "TRANSFER" : null,
  }));
  const fake = {
    async query(sql) {
      if (/FROM public\.baul_config/.test(sql)) return { rows: [{ start_at: new Date(0), start_at_day: "1970-01-01" }] };
      if (/FROM public\.driver_data d JOIN public\.users u/.test(sql)) return { rows: [{ id: 5, username: "chofer" }] };
      if (/m\.kind = 'ITEM'/.test(sql) && /rsd\.closure IN/.test(sql)) return { rows: [] };
      if (/d\.reverse_kind IS NOT NULL/.test(sql)) return { rows: [] }; // retornos a verificar (B2)
      if (/FROM public\.route_stop_deliveries rsd/.test(sql)) return { rows };
      if (/FROM public\.delivery_status ds/.test(sql)) return { rows: [] };
      throw new Error(`consulta inesperada: ${sql}`);
    },
  };
  const s = await baul.summary(fake);
  assert.equal(s.start_at_day, "1970-01-01");
  assert.equal(s.drivers[0].cash_amount, 50);
  assert.equal(s.drivers[0].transfer_amount, 50);
  assert.equal(s.drivers[0].cash_count, 500);
});
