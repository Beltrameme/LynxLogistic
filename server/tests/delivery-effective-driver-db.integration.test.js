// Chofer efectivo de un envío (effectiveDriver.js, recorrido #351): Lista de
// envíos mostraba «Sin asignar» porque leía deliveries.driver_id, que la
// operación por recorridos nunca escribe. Postgres REAL; la regla, cada
// prueba en BEGIN … ROLLBACK; el contrato HTTP, solo lectura.
// Se saltea sin TEST_PG_HOST.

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
test.after(() => pool?.end());

const svc = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const claims = require("../current/routes/claimService");
const { EFFECTIVE_DRIVER_JOIN, EFFECTIVE_DRIVER_COLUMNS } = require("../current/delivery/effectiveDriver");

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

let seq = 0;
const tag = () => `${Date.now().toString(36)}e${(seq++).toString(36)}`;

async function mkDriver(db) {
  const u = tag();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'Chofer', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [`eff_${u}`, `eff_${u}@test.local`]
  )).rows[0].id;
  const id = (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user])).rows[0].id;
  return { id, username: `eff_${u}` };
}

// Envíos nuevos ya en el depósito (o, con `entered`, todavía en la tienda, como un Turbo), sin cobranza.
async function enPlanta(db, n, { entered = false } = {}) {
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const store = (await db.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, active) VALUES ($1, 'Calle 1', true) RETURNING id::int AS id`, [`Tienda eff ${tag()}`]
  )).rows[0].id;
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = (await db.query(
      `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal) VALUES ($1, 'Comprador', 'Calle 2', '1824') RETURNING id::int AS id`,
      [store]
    )).rows[0].id;
    await db.query(`INSERT INTO public.delivery_status (delivery_id, status, ops_status) VALUES ($1, 'Entered', 'ENTERED')`, [id]);
    if (!entered) await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
    ids.push(id);
  }
  return { warehouse, ids };
}

async function enLaCalle(db, driverId, ids) {
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-11-10", created_by: "admin" });
  await svc.assignDriver(db, route.id, driverId);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await svc.setExpectedCount(db, route.id, ids.length);
  await svc.confirmLoad(db, route.id, ids.length, { driverId });
  const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId, source: "driver_app" });
  return { routeId: route.id, stops: r.stops.map((s) => s.id) };
}

const effective = async (db, id) => (await db.query(
  `SELECT d.driver_id::int AS legacy_driver_id, ${EFFECTIVE_DRIVER_COLUMNS}
     FROM public.deliveries d
     LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
     ${EFFECTIVE_DRIVER_JOIN}
    WHERE d.id = $1`, [id])).rows[0];

test("escaneado con «Asignarme»: el chofer efectivo es el del recorrido aunque deliveries.driver_id siga vacío (#351)", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { ids: [id] } = await enPlanta(db, 1);
    const r = await claims.claimDelivery(db, { driverId: driver.id, deliveryId: id, actor: driver.username });
    const e = await effective(db, id);
    assert.equal(e.legacy_driver_id, null, "la asignación operativa no se duplica en deliveries.driver_id");
    assert.equal(e.effective_driver_id, driver.id);
    assert.equal(e.effective_driver_source, "ROUTE");
    assert.equal(e.effective_route_id, r.route.id);
    assert.equal(e.effective_driver_last_name, driver.username);
  })
);

test("reasignar el recorrido cambia el chofer efectivo; sin chofer queda reservado (null) y la asignación manual no manda", { skip }, () =>
  tx(async (db) => {
    const [a, b] = [await mkDriver(db), await mkDriver(db)];
    const { ids: [id] } = await enPlanta(db, 1);
    const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-11-10", created_by: "admin" });
    await svc.assignDriver(db, route.id, a.id);
    await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
    await db.query(`UPDATE public.deliveries SET driver_id = $2 WHERE id = $1`, [id, b.id]);
    assert.deepEqual([(await effective(db, id)).effective_driver_id, (await effective(db, id)).effective_driver_source], [a.id, "ROUTE"]);

    await svc.assignDriver(db, route.id, b.id);
    assert.equal((await effective(db, id)).effective_driver_id, b.id);

    await svc.assignDriver(db, route.id, null);
    const e = await effective(db, id);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source, e.effective_route_id], [null, "ROUTE", route.id]);
  })
);

test("no entregado: lo tiene el chofer del intento (Baúl); recibido en planta deja de tenerlo", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { warehouse, ids: [id] } = await enPlanta(db, 1);
    const { routeId, stops } = await enLaCalle(db, driver.id, [id]);
    await svc.recordOutcome(db, stops[0], id, "NOT_DELIVERED", { driverId: driver.id, declaration: { closure: "REENTREGA" } });
    let e = await effective(db, id);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source, e.effective_route_id], [driver.id, "BAUL", routeId]);

    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
    e = await effective(db, id);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source], [null, null]);
  })
);

test("retomado del Baúl por escaneo: vuelve a ser del recorrido (ROUTE), con el mismo chofer", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { ids: [id] } = await enPlanta(db, 1);
    const { stops } = await enLaCalle(db, driver.id, [id]);
    await svc.recordOutcome(db, stops[0], id, "NOT_DELIVERED", { driverId: driver.id, declaration: { closure: "REENTREGA" } });
    const r = await claims.claimDelivery(db, { driverId: driver.id, deliveryId: id, actor: driver.username });
    assert.equal(r.result, "resumed");
    const e = await effective(db, id);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source, e.effective_route_id, e.effective_active_routes], [driver.id, "ROUTE", r.route.id, 1]);
  })
);

test("entregado: queda el chofer que lo entregó, también con el recorrido cerrado; cerrado por el proveedor también", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { ids: [a, b] } = await enPlanta(db, 2);
    const { routeId, stops } = await enLaCalle(db, driver.id, [a, b]);
    await svc.recordOutcome(db, stops[0], a, "DELIVERED", { driverId: driver.id });
    await ops.reconcileFromProvider(db, b, "delivered", { actor: "lightdata", providerLabel: "LightData", outcomeBy: "lightdata" });
    await svc.transitionRoute(db, routeId, "COMPLETED", { driverId: driver.id, source: "driver_app" });
    for (const id of [a, b]) {
      const e = await effective(db, id);
      assert.deepEqual([e.effective_driver_id, e.effective_driver_source, e.effective_route_id], [driver.id, "ROUTE_DELIVERED", routeId], `envío ${id}`);
    }
  })
);

test("recorrido cancelado: el envío sin resultado se libera y vuelve a la asignación manual (o a ninguna)", { skip }, () =>
  tx(async (db) => {
    const [driver, manual] = [await mkDriver(db), await mkDriver(db)];
    const { ids: [a, b] } = await enPlanta(db, 2);
    const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-11-10", created_by: "admin" });
    await svc.assignDriver(db, route.id, driver.id);
    await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [a] });
    await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [b] });
    await db.query(`UPDATE public.deliveries SET driver_id = $2 WHERE id = $1`, [b, manual.id]);
    await svc.transitionRoute(db, route.id, "CANCELLED", { actor: "admin" });
    assert.deepEqual([(await effective(db, a)).effective_driver_id, (await effective(db, a)).effective_driver_source], [null, null]);
    const e = await effective(db, b);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source, e.effective_route_id], [manual.id, "LEGACY", null]);
  })
);

test("Turbo: el chofer del recorrido Turbo es el efectivo; sin chofer, reservado (null)", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { ids: [a, b] } = await enPlanta(db, 2, { entered: true });
    const turbo = await svc.createRoute(db, { type: "TURBO", scheduled_date: "2026-11-10", stops: [{ type: "DELIVERY", delivery_ids: [a] }] });
    await svc.assignDriver(db, turbo.id, driver.id);
    let e = await effective(db, a);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source, e.effective_route_id], [driver.id, "ROUTE", turbo.id]);
    const libre = await svc.createRoute(db, { type: "TURBO", scheduled_date: "2026-11-10", stops: [{ type: "DELIVERY", delivery_ids: [b] }] });
    e = await effective(db, b);
    assert.deepEqual([e.effective_driver_id, e.effective_route_id], [null, libre.id]);
  })
);

test("en dos recorridos abiertos (la base no lo impide): gana el más nuevo y effective_active_routes lo deja a la vista", { skip }, () =>
  tx(async (db) => {
    const [a, b] = [await mkDriver(db), await mkDriver(db)];
    const { ids: [id] } = await enPlanta(db, 1);
    const r1 = await claims.claimDelivery(db, { driverId: a.id, deliveryId: id, actor: a.username });
    assert.equal((await effective(db, id)).effective_active_routes, 1);

    // La app no deja sumar un envío reservado a otro recorrido: se fuerza con SQL.
    const r2 = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-11-10", created_by: "admin" });
    await svc.assignDriver(db, r2.id, b.id);
    const stop = (await db.query(`INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1, 1, 'DELIVERY') RETURNING id::int AS id`, [r2.id])).rows[0].id;
    await db.query(`INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id) VALUES ($1, $2)`, [stop, id]);

    const e = await effective(db, id);
    assert.ok(r2.id > r1.route.id);
    assert.deepEqual([e.effective_driver_id, e.effective_route_id, e.effective_active_routes], [b.id, r2.id, 2]);
    for (let i = 0; i < 3; i++) assert.equal((await effective(db, id)).effective_route_id, r2.id, "siempre el mismo resultado");
  })
);

test("fuera de un recorrido abierto effective_active_routes es 0 (Baúl, entregado, Legacy, sin nada)", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { ids: [a, b] } = await enPlanta(db, 2);
    const { stops } = await enLaCalle(db, driver.id, [a]);
    await svc.recordOutcome(db, stops[0], a, "NOT_DELIVERED", { driverId: driver.id, declaration: { closure: "REENTREGA" } });
    assert.deepEqual([(await effective(db, a)).effective_driver_source, (await effective(db, a)).effective_active_routes], ["BAUL", 0]);
    assert.equal((await effective(db, b)).effective_active_routes, 0);
  })
);

test("liberado en planta con el recorrido abierto (lo que hace receiveService): deja de ser del chofer", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const { ids: [id] } = await enPlanta(db, 1);
    await claims.claimDelivery(db, { driverId: driver.id, deliveryId: id, actor: driver.username });
    await db.query(`UPDATE public.route_stop_deliveries SET released_at = NOW() WHERE delivery_id = $1`, [id]);
    const e = await effective(db, id);
    assert.deepEqual([e.effective_driver_id, e.effective_driver_source], [null, null]);
  })
);

// El router usa el pool de la app (no la transacción): el admin de la prueba
// se crea y se borra (admin_data cae en cascada); los envíos solo se leen.
test("contrato HTTP: GET /v2/deliveries y /:id traen el chofer efectivo de la regla, sin cambiar driver_id", { skip }, async () => {
  const express = require("express");
  const router = require("../current/delivery/delivery");
  const u = tag();
  const admin = (await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'Admin', $1, $2, 'x', 'ADMIN') RETURNING id::int AS id`,
    [`effadm_${u}`, `effadm_${u}@test.local`]
  )).rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, active) VALUES ($1, true, true, true)`, [admin]);

  const app = express();
  app.use((req, _res, next) => { req.user = { id: admin, rol: "ADMIN" }; next(); });
  app.use("/v2/deliveries", router);
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const base = `http://localhost:${server.address().port}/v2/deliveries`;
    const keys = ["effective_driver_id", "effective_driver_source", "effective_route_id", "effective_active_routes", "effective_driver_first_name", "effective_driver_last_name"];
    const list = await fetch(base).then((r) => r.json());
    assert.ok(list.ok, JSON.stringify(list).slice(0, 200));
    assert.ok(list.deliveries.length > 0, "hacen falta envíos en la base de prueba");
    assert.equal(list.deliveries.length, new Set(list.deliveries.map((d) => d.id)).size, "un envío, una fila");
    for (const row of list.deliveries) {
      for (const k of keys) assert.ok(k in row, `listado: falta ${k}`);
      const e = await effective(pool, row.id);
      assert.deepEqual([row.effective_driver_id, row.effective_driver_source, row.effective_route_id], [e.effective_driver_id, e.effective_driver_source, e.effective_route_id], `envío ${row.id}`);
    }
    const sample = list.deliveries[0];
    const one = await fetch(`${base}/${sample.id}`).then((r) => r.json());
    assert.ok(one.ok, JSON.stringify(one).slice(0, 200));
    for (const k of keys) assert.ok(k in one.delivery, `detalle: falta ${k}`);
    assert.equal(one.delivery.driver_id, sample.driver_id, "driver_id sigue siendo la asignación manual");
  } finally {
    server.close();
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [admin]);
  }
});
