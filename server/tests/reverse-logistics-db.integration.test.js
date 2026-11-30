// B2 contra un Postgres REAL (ambiente de prueba con la migración aplicada):
// las tres etapas de la logística inversa, «a verificar», la recepción ITEM,
// la cobranza independiente y dos coordinadores a la vez.
//
// Se saltea sin TEST_PG_HOST:
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/
//
// Las pruebas de flujo corren en BEGIN … ROLLBACK. La de concurrencia necesita
// dos conexiones con COMMIT: deja el envío como estaba y borra su historial.

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 3,
  });
}
test.after(() => pool?.end());

const svc = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const baul = require("../current/baul/baulService");
const reverse = require("../current/delivery/reverseService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); } finally {
    try { await client.query("ROLLBACK"); } catch {}
    client.release();
  }
}

async function setup(db) {
  await db.query(`UPDATE public.baul_config SET start_at = NOW() - interval '1 day'`);
  const driver = (await db.query(
    `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`
  )).rows[0].id;
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const id = (await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND COALESCE(d.tipo_envio, '') <> 'flex' AND d.reverse_kind IS NULL ORDER BY d.id LIMIT 1`
  )).rows[0].id;
  await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
  return { driver, warehouse, id };
}

async function deliver(db, driver, id, warehouseId, declaration = null) {
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "admin", warehouse_id: warehouseId });
  await svc.assignDriver(db, route.id, driver);
  await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await svc.setExpectedCount(db, route.id, 1);
  await svc.confirmLoad(db, route.id, 1, { driverId: driver });
  const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app" });
  await svc.recordOutcome(db, r.stops[0].id, id, "DELIVERED", { driverId: driver, actor: "chofer", declaration });
  const rsd = (await db.query(`SELECT id::int AS id FROM public.route_stop_deliveries WHERE delivery_id = $1 ORDER BY id DESC LIMIT 1`, [id])).rows[0].id;
  return rsd;
}
const start = { startAt: new Date(0) };

test("pedido sin entregar: ni custodia ni «a verificar»", { skip }, () => tx(async (db) => {
  const { driver, id } = await setup(db);
  await reverse.setReverse(db, id, { kind: "CAMBIO", note: "talle M" }, { actor: "coord" });
  assert.equal((await baul.itemsPending(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), false);
  assert.equal((await baul.reverseToVerify(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), false);
}));

test("pedido + entregado sin declarar → «a verificar» (no en el Baúl); el picker lo recibe como ITEM con la solicitud y sale; después no se cambia", { skip }, () => tx(async (db) => {
  const { driver, warehouse, id } = await setup(db);
  await reverse.setReverse(db, id, { kind: "CAMBIO", note: "talle M" }, { actor: "coord" });
  const rsd = await deliver(db, driver, id, warehouse);
  const v = (await baul.reverseToVerify(db, { ...start, driverId: driver })).find((x) => x.delivery_id === id);
  assert.deepEqual([v?.rsd_id, v?.reverse_kind], [rsd, "CAMBIO"]);
  assert.equal((await baul.itemsPending(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), false, "sin custodia ficticia");
  const r = await baul.receiveItem(db, driver, rsd, { actor: "picker", warehouseId: warehouse });
  assert.deepEqual([r.movement.closure, r.movement.notes], ["CAMBIO", "talle M"]);
  assert.equal((await baul.reverseToVerify(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), false);
  await assert.rejects(baul.receiveItem(db, driver, rsd, { actor: "picker", warehouseId: warehouse }), (e) => e.statusCode === 409);
  await assert.rejects(reverse.setReverse(db, id, { kind: null }, { actor: "coord" }), (e) => e.code === "REVERSE_ALREADY_RECEIVED");
  const d = await reverse.detail(db, id);
  assert.deepEqual([d.log.length, !!d.received, d.to_verify], [1, true, false]);
}));

test("pedido + declarado OTRO al entregar → en el Baúl (ITEM pendiente), no «a verificar»", { skip }, () => tx(async (db) => {
  const { driver, warehouse, id } = await setup(db);
  await reverse.setReverse(db, id, { kind: "OTRO", note: "control remoto" }, { actor: "coord" });
  await deliver(db, driver, id, warehouse, { closure: "OTRO", return_item: "control remoto" });
  assert.ok((await baul.itemsPending(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id && x.closure === "OTRO"));
  assert.equal((await baul.reverseToVerify(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), false);
}));

test("cobranza y retorno son independientes: los dos pendientes a la vez; rendir uno no resuelve el otro", { skip }, () => tx(async (db) => {
  const { driver, warehouse, id } = await setup(db);
  await db.query(`INSERT INTO public.delivery_financials (delivery_id, importe_cobranza) VALUES ($1, 2500)`, [id]);
  await reverse.setReverse(db, id, { kind: "RECUPERO", note: "caja" }, { actor: "coord" });
  const rsd = await deliver(db, driver, id, warehouse);
  assert.ok((await baul.cashPending(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id));
  assert.ok((await baul.reverseToVerify(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id));
  await baul.settleMoney(db, driver, [{ rsd_id: rsd, method: "CASH", received_amount: 2500 }], { actor: "picker", warehouseId: warehouse });
  assert.equal((await baul.cashPending(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), false);
  assert.ok((await baul.reverseToVerify(db, { ...start, driverId: driver })).some((x) => x.delivery_id === id), "rendir la plata no da por recibido el retorno");
}));

test("dos coordinadores a la vez: se ordenan por la fila, los dos quedan en el historial y gana el último", { skip }, async () => {
  const id = (await pool.query(`SELECT id::int AS id FROM public.deliveries WHERE reverse_kind IS NULL ORDER BY id DESC LIMIT 1`)).rows[0].id;
  const a = await pool.connect(), b = await pool.connect();
  try {
    await a.query("BEGIN"); await b.query("BEGIN");
    await reverse.setReverse(a, id, { kind: "CAMBIO", note: "A" }, { actor: "coordA" });
    const second = reverse.setReverse(b, id, { kind: "RECUPERO", note: "B" }, { actor: "coordB" }); // espera el lock de A
    await new Promise((r) => setTimeout(r, 200));
    await a.query("COMMIT");
    await second; await b.query("COMMIT");
    const d = await reverse.detail(pool, id);
    assert.equal(d.reverse.kind, "RECUPERO");
    assert.deepEqual(d.log.map((x) => [x.prev_kind, x.kind, x.actor]), [[null, "CAMBIO", "coordA"], ["CAMBIO", "RECUPERO", "coordB"]]);
  } finally {
    try { await a.query("ROLLBACK"); } catch {}
    try { await b.query("ROLLBACK"); } catch {}
    await pool.query(`DELETE FROM public.delivery_reverse_log WHERE delivery_id = $1 AND actor IN ('coordA','coordB')`, [id]);
    await pool.query(`UPDATE public.deliveries SET reverse_kind = NULL, reverse_note = NULL, reverse_by = NULL, reverse_at = NULL WHERE id = $1`, [id]);
    a.release(); b.release();
  }
});
