// B1 contra un Postgres REAL (ambiente de prueba con la migración aplicada):
// cancelados que siguen con el chofer, su recepción sin tocar CANCELLED, y
// `attempted` con varios recorridos. Cada prueba corre en BEGIN … ROLLBACK.
//
// Se saltea sin TEST_PG_HOST:
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/
//
// Dentro de una transacción NOW() no avanza: las pruebas corren las horas a
// mano («retirado hace una hora») para que el orden retiro → cancelación exista.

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

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); } finally {
    try { await client.query("ROLLBACK"); } catch {}
    client.release();
  }
}

async function setup(db, n) {
  await baul.setStartAt(db, new Date().toISOString().slice(0, 10), { actor: "prueba" });
  await db.query(`UPDATE public.baul_config SET start_at = NOW() - interval '1 day'`);
  const drivers = (await db.query(
    `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 2`
  )).rows.map((r) => r.id);
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const ids = (await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND COALESCE(d.tipo_envio, '') <> 'flex' ORDER BY d.id LIMIT $1`, [n]
  )).rows.map((r) => r.id);
  assert.equal(ids.length, n, "hacen falta envíos ENTERED en la base de prueba");
  for (const id of ids) await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
  return { drivers, warehouse, ids };
}

// Reparto en la calle (carga confirmada = retirado). Devuelve las paradas.
async function onTheStreet(db, driver, ids, warehouseId) {
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "admin", warehouse_id: warehouseId });
  await svc.assignDriver(db, route.id, driver);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await svc.setExpectedCount(db, route.id, ids.length);
  await svc.confirmLoad(db, route.id, ids.length, { driverId: driver });
  const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app" });
  return { routeId: route.id, stops: r.stops.map((s) => s.id) };
}
const ago = (db, id) => Promise.all([
  // Solo corre la carga que existe: a una fila sin cargar no le inventa un retiro.
  db.query(`UPDATE public.route_stop_deliveries SET loaded_at = loaded_at - interval '1 hour' WHERE delivery_id = $1 AND loaded_at IS NOT NULL`, [id]),
  db.query(`UPDATE public.delivery_ops_events SET at = at - interval '1 hour' WHERE delivery_id = $1`, [id]),
]);
const parcelsOf = async (db, driver) => (await baul.parcelsPending(db, { driverId: driver, startAt: new Date(0) }));

test("cancelado en la calle (retirado): entra al Baúl del chofer como CANCELLED; recibido → TIENDA, sigue CANCELLED y sale del Baúl", { skip }, () => tx(async (db) => {
  const { drivers: [a], warehouse, ids: [id] } = await setup(db, 1);
  await onTheStreet(db, a, [id], warehouse);
  await ago(db, id);
  await ops.transition(db, id, ops.OPS.CANCELLED, { source: "admin", actor: "prueba" });
  const p = (await parcelsOf(db, a)).find((x) => x.delivery_id === id);
  assert.deepEqual([p?.kind, p?.attempted], ["CANCELLED", false]);
  const r = await baul.receiveParcel(db, a, id, { actor: "picker", warehouseId: warehouse });
  assert.deepEqual([r.destination, r.ops_status], ["TIENDA", "CANCELLED"]);
  assert.equal((await db.query(`SELECT ops_status, return_destination FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].ops_status, "CANCELLED");
  assert.equal((await parcelsOf(db, a)).some((x) => x.delivery_id === id), false);
  assert.ok((await baul.toReturn(db, {})).some((x) => x.delivery_id === id));
}));

test("cancelado asignado SIN retirar: no es custodia, no entra al Baúl", { skip }, () => tx(async (db) => {
  const { drivers: [a], warehouse, ids: [id] } = await setup(db, 1);
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "admin", warehouse_id: warehouse });
  await svc.assignDriver(db, route.id, a);
  await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await ago(db, id);
  await ops.transition(db, id, ops.OPS.CANCELLED, { source: "admin", actor: "prueba" });
  assert.equal((await parcelsOf(db, a)).some((x) => x.delivery_id === id), false);
}));

test("cancelado en estantería: sigue CANCELLED y no se puede volver a armar en un recorrido", { skip }, () => tx(async (db) => {
  const { drivers: [a], warehouse, ids: [id] } = await setup(db, 1);
  const shelf = (await db.query(`INSERT INTO public.warehouse_shelves (warehouse_id, code, name) VALUES ($1, $2, 'b1') RETURNING id::int AS id`,
    [warehouse, `B1-${Date.now() % 100000}`])).rows[0].id;
  await onTheStreet(db, a, [id], warehouse);
  await ago(db, id);
  await ops.transition(db, id, ops.OPS.CANCELLED, { source: "admin", actor: "prueba" });
  const r = await baul.receiveParcel(db, a, id, { destination: "ESTANTERIA", shelfId: shelf, actor: "picker", warehouseId: warehouse });
  assert.deepEqual([r.destination, r.ops_status], ["ESTANTERIA", "CANCELLED"]);
  assert.equal((await svc.attachableDeliveries(db, "DELIVERY", { shelfId: shelf })).some((d) => d.id === id || d.delivery_id === id), false);
  const other = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-08", created_by: "admin" });
  await assert.rejects(svc.addStop(db, other.id, { type: "DELIVERY", delivery_ids: [id] }));
}));

test("attempted con varios recorridos: intento en el 1º → true; reintento en el 2º cerrado sin resultado → false", { skip }, () => tx(async (db) => {
  const { drivers: [a], warehouse, ids: [id] } = await setup(db, 1);
  const r1 = await onTheStreet(db, a, [id], warehouse);
  await svc.recordOutcome(db, r1.stops[0], id, "NOT_DELIVERED", { driverId: a, actor: "chofer" });
  assert.equal((await parcelsOf(db, a)).find((x) => x.delivery_id === id)?.attempted, true);
  await svc.transitionStop(db, r1.stops[0], "DONE", { driverId: a });
  await svc.transitionRoute(db, r1.routeId, "COMPLETED", { driverId: a, source: "driver_app" });
  // Sale de nuevo con el mismo chofer y el recorrido se cierra sin resultado.
  const r2 = await onTheStreet(db, a, [id], warehouse);
  await svc.transitionStop(db, r2.stops[0], "DONE", { driverId: a });
  await svc.transitionRoute(db, r2.routeId, "COMPLETED", { driverId: a, source: "driver_app" });
  const p = (await parcelsOf(db, a)).find((x) => x.delivery_id === id);
  assert.deepEqual([p?.kind, p?.attempted], ["NOT_DELIVERED", false]);
}));
