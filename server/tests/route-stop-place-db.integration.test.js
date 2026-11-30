// Ubicación de una parada de reparto (recorrido #351, 10-nov): la parada
// guarda una copia de la dirección y las coordenadas del envío al crearse
// (route_stop_dropoffs). Si el envío se geolocaliza o se completa después,
// el detalle del recorrido tiene que mostrar lo vigente, igual que el
// optimizador; la copia queda solo como respaldo. Postgres REAL, cada prueba
// en BEGIN … ROLLBACK. Se saltea sin TEST_PG_HOST.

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
const plan = require("../current/routes/routePlanService");
const ops = require("../current/delivery/opsService");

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
const tag = () => `${Date.now().toString(36)}p${(seq++).toString(36)}`;

async function mkDriver(db) {
  const u = tag();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [`place_${u}`, `place_${u}@test.local`]
  )).rows[0].id;
  return (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user])).rows[0].id;
}

// Reparto del chofer con una parada por envío. `rows`: datos de cada envío al armar la parada.
async function reparto(db, driverId, rows) {
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const store = (await db.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, active) VALUES ($1, 'Calle 1', true) RETURNING id::int AS id`, [`Tienda place ${tag()}`]
  )).rows[0].id;
  const ids = [];
  for (const r of rows) {
    const id = (await db.query(
      `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal, delivery_latitude, delivery_longitude)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::int AS id`,
      [store, r.receiver ?? null, r.address ?? null, r.cp ?? null, r.lat ?? null, r.lng ?? null]
    )).rows[0].id;
    await db.query(`INSERT INTO public.delivery_status (delivery_id, status, ops_status) VALUES ($1, 'Entered', 'ENTERED')`, [id]);
    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
    ids.push(id);
  }
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-11-10", created_by: "prueba", warehouse_id: warehouse });
  await svc.assignDriver(db, route.id, driverId);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  return { routeId: route.id, ids };
}

const stopOf = async (db, routeId, deliveryId) =>
  (await svc.getRoute(db, routeId)).stops.find((s) => s.deliveries.some((d) => d.delivery_id === deliveryId));

test("geolocalizado después de armar la parada: el detalle devuelve las coordenadas del envío y la copia no cambia (caso 813246)", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const r = await reparto(db, driver, [{ address: "Catamarca 1", cp: "1824", receiver: "Comprador" }]);
    const [id] = r.ids;
    assert.equal((await stopOf(db, r.routeId, id)).latitude, null, "sin coordenadas al armarla");

    await db.query(`UPDATE public.deliveries SET delivery_latitude = -34.70, delivery_longitude = -58.39 WHERE id = $1`, [id]);
    const stop = await stopOf(db, r.routeId, id);
    assert.equal(stop.latitude, -34.70);
    assert.equal(stop.longitude, -58.39);
    assert.equal(stop.address, "Catamarca 1");

    const copy = (await db.query(`SELECT latitude, longitude FROM public.route_stop_dropoffs WHERE route_stop_id = $1`, [stop.id])).rows[0];
    assert.deepEqual(copy, { latitude: null, longitude: null }, "la copia de la parada no se reescribe");
  })
);

test("dirección completada después (LightData): el detalle la muestra en vez de «sin informar»", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const r = await reparto(db, driver, [{}]);
    const [id] = r.ids;
    const before = await stopOf(db, r.routeId, id);
    assert.equal(before.address, null);
    assert.equal(before.receiver_name, null);

    await db.query(
      `UPDATE public.deliveries SET direccion = 'Av. Siempre Viva 742', codigo_postal = '1824', nombre_destinatario = 'Comprador',
              delivery_latitude = -34.71, delivery_longitude = -58.38 WHERE id = $1`, [id]);
    const after = await stopOf(db, r.routeId, id);
    assert.equal(after.address, "Av. Siempre Viva 742");
    assert.equal(after.postal_code, "1824");
    assert.equal(after.receiver_name, "Comprador");
    assert.equal(after.latitude, -34.71);
  })
);

test("sin coordenadas en el envío (o en 0,0) se usa la copia de la parada", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const r = await reparto(db, driver, [{ address: "Calle 2", lat: -34.60, lng: -58.40 }]);
    const [id] = r.ids;
    await db.query(`UPDATE public.deliveries SET delivery_latitude = 0, delivery_longitude = 0 WHERE id = $1`, [id]);
    const stop = await stopOf(db, r.routeId, id);
    assert.equal(stop.latitude, -34.60);
    assert.equal(stop.longitude, -58.40);
  })
);

test("el trazado y el detalle usan el mismo punto: la parada corregida entra al cálculo y deja de faltar", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const r = await reparto(db, driver, [{ address: "A", lat: -34.60, lng: -58.40 }, { address: "B" }]);
    const streetShape = async (points) => ({ shapes: points.map((_, i) => `t${i}`), km: 1, seconds: 60, points });
    await assert.rejects(plan.shape(db, r.routeId, driver, { streetShape }), (e) => e.code === "NOTHING_TO_ROUTE");

    await db.query(`UPDATE public.deliveries SET delivery_latitude = -34.61, delivery_longitude = -58.41 WHERE id = $1`, [r.ids[1]]);
    const s = await plan.shape(db, r.routeId, driver, { streetShape });
    assert.deepEqual(s.missing_stop_ids, []);
    const detail = await svc.getRoute(db, r.routeId);
    assert.deepEqual(detail.stops.map((x) => [x.latitude, x.longitude]), [[-34.60, -58.40], [-34.61, -58.41]]);
  })
);

test("un envío liberado de la parada no aporta su ubicación", { skip }, () =>
  tx(async (db) => {
    const driver = await mkDriver(db);
    const r = await reparto(db, driver, [{ address: "Original", lat: -34.60, lng: -58.40 }]);
    const [id] = r.ids;
    const stop = await stopOf(db, r.routeId, id);
    await db.query(`UPDATE public.route_stop_deliveries SET released_at = NOW() WHERE route_stop_id = $1`, [stop.id]);
    await db.query(`UPDATE public.deliveries SET direccion = 'Otra', delivery_latitude = -34.99, delivery_longitude = -58.99 WHERE id = $1`, [id]);
    const row = (await svc.getStop(db, stop.id));
    assert.equal(row.address, "Original");
    assert.equal(row.latitude, -34.60);
  })
);
