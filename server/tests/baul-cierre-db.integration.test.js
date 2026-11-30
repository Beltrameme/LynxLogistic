// Cierre del Baúl (B1, 9-nov) contra un Postgres REAL: esperado, declarado y
// recibido separados; transferencia con lo acreditado explícito; diferencias
// con motivo; buscar por la etiqueta original; declaración tardía cuando
// Mercado Libre o LightData cerraron la entrega; texto CLOSED de Planta.
// Cada prueba corre en BEGIN … ROLLBACK.
//
// Se saltea sin TEST_PG_HOST:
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

// Dos choferes, un depósito y N envíos en planta con cobranza (o sin).
async function setup(db, n, cobranzas = []) {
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

async function onTheStreet(db, driver, ids, { warehouseId = null } = {}) {
  const route = await svc.createRoute(db, {
    type: "DELIVERY", scheduled_date: "2026-11-09", created_by: "admin", warehouse_id: warehouseId,
  });
  await svc.assignDriver(db, route.id, driver);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await svc.setExpectedCount(db, route.id, ids.length);
  await svc.confirmLoad(db, route.id, ids.length, { driverId: driver });
  const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app" });
  return { routeId: route.id, stops: r.stops.map((s) => s.id) };
}

const noMl = { refreshGeo: async () => ({ status: "pending", retried: true }) };
const byDelivery = (list, id) => list.find((r) => r.delivery_id === id);

test("totales: esperado, declarado y sin declarar por separado (bien declarado, en $0, sin declarar, transferencia distinta)", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a, b, c, e] } = await setup(db, 4, [10000, 8000, 3000, 5000]);
    const { stops } = await onTheStreet(db, driver, [a, b, c, e]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 10000 } });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 0 } });
    await svc.recordOutcome(db, stops[2], c, "DELIVERED", { driverId: driver });
    await svc.recordOutcome(db, stops[3], e, "DELIVERED", { driverId: driver, declaration: { payment_method: "TRANSFER", collected_amount: 4500 } });

    const det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.cash.map((r) => r.delivery_id).sort(), [a, b, c, e].sort(), "declarar $0 o no declarar no saca la cobranza");
    const t = det.totals;
    // compatibilidad: cash_amount y transfer_amount siguen siendo lo esperado
    assert.equal(t.cash_amount, 21000);
    assert.equal(t.transfer_amount, 5000);
    assert.equal(t.expected_amount, 26000);
    assert.equal(t.declared_amount, 14500, "10.000 + 0 + 4.500: lo no declarado no suma como declarado");
    assert.equal(t.undeclared_count, 1);
    assert.equal(t.difference_count, 2, "el $0 y la transferencia por menos");
    assert.equal(t.cash_expected_amount, 21000);
    assert.equal(t.cash_declared_amount, 10000);
    assert.equal(t.cash_undeclared_count, 1);
    assert.equal(t.transfer_expected_amount, 5000);
    assert.equal(t.transfer_declared_amount, 4500);
    assert.deepEqual(det.settled, { count: 0, expected_amount: 0, received_amount: 0, difference: 0, with_difference: 0 });
    assert.equal(byDelivery(det.cash, c).declared_amount, null);
    assert.equal(byDelivery(det.cash, c).provider_closed, false);
    assert.ok(byDelivery(det.cash, a).route_stop_id, "la fila trae la parada (para declarar desde la app)");

    const sum = await baul.summary(db);
    const row = sum.drivers.find((d) => d.id === driver);
    assert.equal(row.expected_amount, 26000);
    assert.equal(row.declared_amount, 14500);
    assert.equal(row.undeclared_count, 1);
  })
);

test("rendición: recibido explícito, diferencia con motivo, rendición parcial y lo recibido a la vista", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], warehouse, ids: [a, b, c] } = await setup(db, 3, [10000, 5000, 2000]);
    const { stops } = await onTheStreet(db, driver, [a, b, c]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 10000 } });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { payment_method: "TRANSFER", collected_amount: 5000 } });
    await svc.recordOutcome(db, stops[2], c, "DELIVERED", { driverId: driver });
    const det = await baul.driverDetail(db, driver);
    const [ra, rb, rc] = [a, b, c].map((id) => byDelivery(det.cash, id).rsd_id);

    // una diferencia sin motivo no se registra, y no queda nada a medias
    await assert.rejects(
      () => baul.settleMoney(db, driver, [{ rsd_id: ra, method: "CASH", received_amount: 10000 }, { rsd_id: rc, method: "CASH", received_amount: 1500 }], { actor: "picker", warehouseId: warehouse }),
      (e) => e.statusCode === 400 && e.code === "DIFFERENCE_NEEDS_NOTE" && e.delivery_id === c && /motivo/.test(e.message)
    );
    assert.equal((await baul.driverDetail(db, driver)).cash.length, 3);

    // parcial: el efectivo justo y la transferencia (el picker la anota como efectivo: queda escrito); c queda
    const res = await baul.settleMoney(db, driver, [
      { rsd_id: ra, method: "CASH", received_amount: 10000 },
      { rsd_id: rb, method: "CASH", received_amount: 4800, notes: "la pagó en efectivo, faltan 200" },
    ], { actor: "picker", warehouseId: warehouse });
    assert.equal(res.totals.cash_expected, 15000);
    assert.equal(res.totals.cash_received, 14800);
    assert.equal(res.totals.difference, -200);

    const after = await baul.driverDetail(db, driver);
    assert.deepEqual(after.cash.map((r) => r.delivery_id), [c], "lo no rendido sigue pendiente");
    const mb = after.movements.find((m) => m.delivery_id === b);
    assert.equal(mb.kind, "CASH");
    assert.equal(mb.expected_amount, 5000);
    assert.equal(mb.declared_amount, 5000);
    assert.equal(mb.declared_method, "TRANSFER");
    assert.equal(mb.received_amount, 4800);
    assert.equal(mb.difference, -200);
    assert.equal(mb.created_by, "picker");
    assert.ok(mb.warehouse_id === warehouse && mb.created_at);
    assert.match(mb.notes, /el chofer declaró transferencia/);
    assert.match(mb.notes, /faltan 200/);
    assert.deepEqual(after.settled, { count: 2, expected_amount: 15000, received_amount: 14800, difference: -200, with_difference: 1 });

    // el motivo general también vale
    await baul.settleMoney(db, driver, [{ rsd_id: rc, method: "CASH", received_amount: 0 }], { actor: "picker", warehouseId: warehouse, notes: "el cliente no pagó" });
    assert.equal((await baul.driverDetail(db, driver)).cash.length, 0);
  })
);

test("transferencia: sin esperado y declarada $20.000, se rinde por lo acreditado (nunca $0); sin acreditar queda pendiente", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], warehouse, ids: [a, b] } = await setup(db, 2, [null, 7000]);
    const { stops } = await onTheStreet(db, driver, [a, b]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "TRANSFER", collected_amount: 20000 } });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { payment_method: "TRANSFER", collected_amount: 7000 } });
    let det = await baul.driverDetail(db, driver);
    const ra = byDelivery(det.cash, a);
    assert.equal(ra.expected_amount, 0);
    assert.equal(ra.declared_amount, 20000);
    assert.equal(det.totals.transfer_declared_amount, 27000);

    // sin importe acreditado no se rinde
    await assert.rejects(() => baul.settleMoney(db, driver, [{ rsd_id: ra.rsd_id, method: "TRANSFER" }], { actor: "picker", warehouseId: warehouse }), /importe recibido/);
    // acreditado 20.000 contra esperado 0: diferencia, con motivo
    await assert.rejects(() => baul.settleMoney(db, driver, [{ rsd_id: ra.rsd_id, method: "TRANSFER", received_amount: 20000 }], { actor: "picker", warehouseId: warehouse }), /motivo/);
    const res = await baul.settleMoney(db, driver, [{ rsd_id: ra.rsd_id, method: "TRANSFER", received_amount: 20000, notes: "envío sin cobranza cargada" }], { actor: "picker", warehouseId: warehouse });
    assert.equal(res.movements[0].received_amount, 20000, "nunca $0");
    assert.equal(res.totals.transfer_received, 20000);
    assert.equal(res.totals.total_difference, 20000);

    det = await baul.driverDetail(db, driver);
    assert.deepEqual(det.cash.map((r) => r.delivery_id), [b], "la transferencia no verificada sigue en el Baúl");
    assert.equal(det.totals.transfer_count, 1);
  })
);

test("buscar por la etiqueta: cobranza, paquete, cambio y retorno a verificar; otro depósito no muestra datos", { skip }, () =>
  tx(async (db) => {
    const { drivers: [d1, d2], warehouse, ids: [a, b, c, e, f] } = await setup(db, 5, [9000, null, null, null, 4000]);
    const w2 = (await db.query(`INSERT INTO public.warehouses (name, type, active) VALUES ('Depósito prueba lookup', 'CROSSDOCK', true) RETURNING id::int AS id`)).rows[0].id;
    const r1 = await onTheStreet(db, d1, [a, b, c, e], { warehouseId: warehouse });
    const r2 = await onTheStreet(db, d2, [f], { warehouseId: w2 });
    await svc.recordOutcome(db, r1.stops[0], a, "DELIVERED", { driverId: d1, declaration: { payment_method: "CASH", collected_amount: 9000 } });
    await svc.recordOutcome(db, r1.stops[1], b, "NOT_DELIVERED", { driverId: d1 });
    await svc.recordOutcome(db, r1.stops[2], c, "DELIVERED", { driverId: d1, declaration: { closure: "CAMBIO", return_item: "remera talle M" } });
    await db.query(`UPDATE public.deliveries SET reverse_kind = 'RECUPERO', reverse_note = 'caja vacía' WHERE id = $1`, [e]);
    await svc.recordOutcome(db, r1.stops[3], e, "DELIVERED", { driverId: d1 });
    await svc.recordOutcome(db, r2.stops[0], f, "DELIVERED", { driverId: d2 });

    let l = await baul.lookup(db, a, { warehouseId: warehouse });
    assert.equal(l.delivery.id, a);
    assert.deepEqual(l.cash.map((r) => r.delivery_id), [a]);
    assert.deepEqual(l.drivers.map((d) => d.id), [d1]);
    assert.match(l.message, /cobranza de \$9\.000 sin rendir \(declaró \$9\.000\)/);
    assert.equal(l.other_warehouse, false);

    l = await baul.lookup(db, b, { warehouseId: warehouse });
    assert.equal(l.parcels.length, 1);
    assert.match(l.message, /paquete sin entregar/);

    l = await baul.lookup(db, c, { warehouseId: warehouse });
    assert.equal(l.items.length, 1);
    assert.match(l.message, /cambio para recibir: remera talle M/);

    l = await baul.lookup(db, e, { warehouseId: warehouse });
    assert.equal(l.to_verify.length, 1);
    assert.equal(l.to_verify[0].outcome_by, null, "lo cerró el chofer, no un proveedor");
    assert.match(l.message, /retorno pedido por coordinación/);

    // del otro depósito: existe, pero sin chofer ni importes
    l = await baul.lookup(db, f, { warehouseId: warehouse });
    assert.deepEqual([l.cash.length, l.parcels.length, l.items.length, l.to_verify.length, l.drivers.length], [0, 0, 0, 0, 0]);
    assert.equal(l.other_warehouse, true);
    assert.match(l.message, /otro depósito/);
    assert.ok(!/\$/.test(l.message));
    // sin depósito (admin): ve todo
    assert.equal((await baul.lookup(db, f)).cash.length, 1);

    // nada pendiente después de rendir
    await baul.settleMoney(db, d1, [{ rsd_id: (await baul.lookup(db, a)).cash[0].rsd_id, method: "CASH", received_amount: 9000 }], { actor: "picker", warehouseId: warehouse });
    l = await baul.lookup(db, a, { warehouseId: warehouse });
    assert.equal(l.message, "Este envío no tiene nada pendiente en el Baúl.");
    await assert.rejects(() => baul.lookup(db, 999999999), (err) => err.statusCode === 404);
  })
);

test("escanear como paquete un entregado: 409 DELIVERED_NOT_PARCEL con sus renglones, sin registrar nada; ajeno, el mensaje de siempre", { skip }, () =>
  tx(async (db) => {
    const { drivers: [d1, d2], warehouse, ids: [a, b, c] } = await setup(db, 3, [6000, null, null]);
    const { stops } = await onTheStreet(db, d1, [a, b, c], { warehouseId: warehouse });
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: d1 });
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: d1, declaration: { closure: "RECUPERO", return_item: "control remoto" } });
    await svc.recordOutcome(db, stops[2], c, "DELIVERED", { driverId: d1 });
    const det = await baul.driverDetail(db, d1);

    await assert.rejects(
      () => baul.receiveParcel(db, d1, a, { actor: "picker", warehouseId: warehouse }),
      (e) => e.statusCode === 409 && e.code === "DELIVERED_NOT_PARCEL" && e.cash[0] === byDelivery(det.cash, a).rsd_id && /cobranza para rendir/.test(e.message)
    );
    await assert.rejects(
      () => baul.receiveParcel(db, d1, b, { actor: "picker", warehouseId: warehouse }),
      (e) => e.code === "DELIVERED_NOT_PARCEL" && e.items[0] === det.items[0].rsd_id && e.cash.length === 0
    );
    // de otro chofer: no se dice qué tiene
    await assert.rejects(
      () => baul.receiveParcel(db, d2, a, { actor: "picker", warehouseId: warehouse }),
      (e) => e.code === undefined && /no está en el Baúl de ningún chofer/.test(e.message)
    );
    // sin nada pendiente: lo de siempre
    await assert.rejects(
      () => baul.receiveParcel(db, d1, c, { actor: "picker", warehouseId: warehouse }),
      (e) => e.code === undefined && /no está en el Baúl de ningún chofer/.test(e.message)
    );
    const moves = await db.query(`SELECT count(*)::int AS n FROM public.baul_movements WHERE delivery_id = ANY($1::bigint[])`, [[a, b, c]]);
    assert.equal(moves.rows[0].n, 0, "no registra nada");
  })
);

test("declaración tardía: Mercado Libre cerró la entrega; el chofer declara después (también con el recorrido completado)", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver, other], warehouse, ids: [a, b, c] } = await setup(db, 3, [12000, 3000, 4000]);
    const { routeId, stops } = await onTheStreet(db, driver, [a, b, c], { warehouseId: warehouse });
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'flex' WHERE id = $1`, [a]);
    await ops.reconcileFromProvider(db, a, "delivered");
    let det = await baul.driverDetail(db, driver);
    let row = byDelivery(det.cash, a);
    assert.equal(row.provider_closed, true);
    assert.equal(row.outcome_by, "mercadolibre");
    assert.equal(row.declared_amount, null);

    // otro chofer no declara en una parada ajena
    await assert.rejects(() => svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: other, declaration: { payment_method: "CASH", collected_amount: 12000 } }), (e) => e.statusCode === 403);
    // un Flex cerrado por ML: la declaración entra igual (no es marcarlo entregado a mano)
    const decl = { payment_method: "CASH", collected_amount: 12000 };
    const st = await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, actor: "chofer1", declaration: decl });
    assert.equal(st.late_declaration, true);
    assert.equal(st.already, false);
    assert.equal(st.closed_by, "mercadolibre");
    const saved = (await db.query(`SELECT outcome, outcome_by, payment_method, collected_amount::float AS amount, notes FROM public.route_stop_deliveries WHERE route_stop_id = $1`, [stops[0]])).rows[0];
    assert.deepEqual([saved.outcome, saved.outcome_by, saved.payment_method, saved.amount], ["DELIVERED", "mercadolibre", "CASH", 12000]);
    assert.match(saved.notes, /declarado por chofer1 después del cierre de Mercado Libre/);
    assert.equal((await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [a])).rows[0].ops_status, "DELIVERED", "no toca el estado");

    // reintento idéntico (sin red): mismo resultado, sin repetir la nota
    const again = await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, actor: "chofer1", declaration: decl });
    assert.equal(again.already, true);
    const notes = (await db.query(`SELECT notes FROM public.route_stop_deliveries WHERE route_stop_id = $1`, [stops[0]])).rows[0].notes;
    assert.equal(notes.match(/declarado por/g).length, 1);
    // otra cosa: 409
    await assert.rejects(
      () => svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 10000 } }),
      (e) => e.statusCode === 409 && e.code === "ALREADY_DECLARED"
    );
    det = await baul.driverDetail(db, driver);
    row = byDelivery(det.cash, a);
    assert.equal(row.declared_amount, 12000);

    // b: el picker ya rindió la cobranza antes de que el chofer declare
    await ops.reconcileFromProvider(db, b, "delivered");
    det = await baul.driverDetail(db, driver);
    await baul.settleMoney(db, driver, [{ rsd_id: byDelivery(det.cash, b).rsd_id, method: "CASH", received_amount: 3000 }], { actor: "picker", warehouseId: warehouse });
    await assert.rejects(
      () => svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 3000 } }),
      (e) => e.statusCode === 409 && e.code === "ALREADY_SETTLED"
    );
    // pero lo que trae de vuelta sí se declara
    await svc.recordOutcome(db, stops[1], b, "DELIVERED", { driverId: driver, declaration: { closure: "CAMBIO", return_item: "zapatillas" } });
    assert.ok((await baul.driverDetail(db, driver)).items.some((i) => i.delivery_id === b));

    // c: el recorrido se completó y LightData informó la entrega después
    await db.query(`UPDATE public.routes SET status = 'COMPLETED' WHERE id = $1`, [routeId]);
    await ops.reconcileFromProvider(db, c, "delivered", { actor: "lightdata", providerLabel: "LightData", outcomeBy: "lightdata" });
    const late = await svc.recordOutcome(db, stops[2], c, "DELIVERED", { driverId: driver, actor: "chofer1", declaration: { payment_method: "TRANSFER", collected_amount: 4000 } });
    assert.equal(late.closed_by, "lightdata");
    assert.equal(byDelivery((await baul.driverDetail(db, driver)).cash, c).declared_method, "TRANSFER");
  })
);

test("declaración tardía: sin cierre del proveedor no cambia nada (reintento sigue en 409 «ya tiene resultado»)", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1, [1000]);
    const { stops } = await onTheStreet(db, driver, [a]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver });
    await assert.rejects(
      () => svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver, declaration: { payment_method: "CASH", collected_amount: 1000 } }),
      /ya tiene resultado/
    );
  })
);

test("retorno a verificar: outcome_by dice si la entrega la cerró el proveedor", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], ids: [a] } = await setup(db, 1);
    await onTheStreet(db, driver, [a]);
    await db.query(`UPDATE public.deliveries SET reverse_kind = 'CAMBIO', reverse_note = 'buzo' WHERE id = $1`, [a]);
    await ops.reconcileFromProvider(db, a, "delivered");
    const det = await baul.driverDetail(db, driver);
    assert.equal(det.to_verify.length, 1);
    assert.equal(det.to_verify[0].outcome_by, "mercadolibre");
  })
);

test("Planta: el aviso CLOSED dice quién lo cerró y si está entregado o cancelado (no siempre «Mercado Libre»)", { skip }, () =>
  tx(async (db) => {
    const { drivers: [driver], warehouse, ids: [a, b, c, e] } = await setup(db, 4);
    const { stops } = await onTheStreet(db, driver, [a, b, c, e]);
    await ops.reconcileFromProvider(db, a, "delivered");
    await ops.reconcileFromProvider(db, b, "delivered", { actor: "lightdata", providerLabel: "LightData", outcomeBy: "lightdata" });
    await svc.recordOutcome(db, stops[2], c, "DELIVERED", { driverId: driver });
    await ops.reconcileFromProvider(db, e, "cancelled");

    const closed = async (id) => (await recv.receive(db, { deliveryId: id, actor: "picker", warehouseId: warehouse, ml: noMl })).alerts.find((x) => x.code === "CLOSED");
    const ca = await closed(a);
    assert.equal(ca.closed_by, "Mercado Libre");
    assert.match(ca.text, /^Mercado Libre lo dio por entregado: no vuelve a planta\. .*Baúl/);
    assert.match((await closed(b)).text, /^LightData lo dio por entregado/);
    const cc = await closed(c);
    assert.equal(cc.closed_by, null);
    assert.match(cc.text, /^Este envío ya está entregado/);
    assert.doesNotMatch(cc.text, /Mercado Libre/);
    assert.match((await closed(e)).text, /^Mercado Libre lo canceló: no vuelve a reparto/);
  })
);
