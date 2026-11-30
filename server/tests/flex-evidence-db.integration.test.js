// Aviso «el Flex no figura En camino» solo con evidencia (10-nov): lo que lee
// Lynx de Mercado Libre se avisa como siempre; lo que informa LightData se
// avisa diciendo la fuente; un envío de LightData sin estado no se avisa, no
// queda en la bandeja Flex y la recepción lo marca como desconocido (ok null).
// Contra un Postgres REAL, en BEGIN … ROLLBACK.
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

test("regla: confirmado por Mercado Libre, informado por LightData o desconocido", () => {
  const n = ops.flexNotShippedNotice;
  assert.equal(n({ tracking: "T1", statusMl: "shipped" }), null, "en camino: sin aviso");
  assert.equal(n({ tracking: "T1", statusMl: "delivered", lightdata: true }), null, "cerrado: sin aviso");
  assert.deepEqual(n({ tracking: "T1", statusMl: "ready_to_ship" }), { source: "mercadolibre", message: "El Flex T1 figura «ready_to_ship» en Mercado Libre, no «En camino»" });
  assert.deepEqual(n({ tracking: "T1", statusMl: null }), { source: "mercadolibre", message: "El Flex T1 figura «sin estado» en Mercado Libre, no «En camino»" }, "Mercado Libre: igual que antes");
  assert.deepEqual(n({ tracking: "T1", statusMl: "ready_to_ship", lightdata: true }), { source: "lightdata", message: "Según LightData, el Flex T1 figura «ready_to_ship» en Mercado Libre, no «En camino»" });
  assert.equal(n({ tracking: "T1", statusMl: null, lightdata: true }), null, "LightData sin estado: no se sabe, no se avisa");
});

let seq = 0;
const tag = () => `${Date.now().toString(36)}f${(seq++).toString(36)}`;

async function base(db) {
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia, direccion, active) VALUES ($1, 'Calle 1', true) RETURNING id::int AS id`, [`Tienda flex ${tag()}`])).rows[0].id;
  const ld = (await db.query(`INSERT INTO public.account_data (provider, display_name) VALUES ('lightdata', $1) RETURNING id::int AS id`, [`LD ${tag()}`])).rows[0].id;
  const ml = (await db.query(`INSERT INTO public.account_data (provider, display_name, ml_user_id) VALUES ('mercadolibre', $1, 123) RETURNING id::int AS id`, [`ML ${tag()}`])).rows[0].id;
  const u = tag();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`, [`flex_${u}`, `flex_${u}@test.local`]
  )).rows[0].id;
  const driver = (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user])).rows[0].id;
  return { warehouse, store, ld, ml, driver };
}

// Un Flex en planta: de LightData (sin cuenta ML propia) o de Mercado Libre.
async function flex(db, f, { lightdata, statusMl }) {
  const tracking = 94000000000 + Math.floor(Math.random() * 1e9);
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, account_id, usuario_ml_id, nombre_destinatario, direccion, codigo_postal, tipo_envio, tracking)
     VALUES ($1, $2, $3, 'Comprador', 'Calle Falsa 123', '1425', 'flex', $4) RETURNING id::int AS id`,
    [f.store, lightdata ? f.ld : f.ml, lightdata ? null : 123, tracking]
  )).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, status, ops_status, status_ml) VALUES ($1, 'Entered', 'ENTERED', $2)`, [id, statusMl]);
  await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: f.warehouse });
  return { id, tracking };
}

test("al salir a la calle: avisa lo de Mercado Libre y lo informado por LightData (con la fuente); no lo de LightData sin estado", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const ldNull = await flex(db, f, { lightdata: true, statusMl: null });
    const ldReady = await flex(db, f, { lightdata: true, statusMl: "ready_to_ship" });
    const mlNull = await flex(db, f, { lightdata: false, statusMl: null });
    const mlShipped = await flex(db, f, { lightdata: false, statusMl: "shipped" });
    const all = [ldNull, ldReady, mlNull, mlShipped];
    const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "prueba", warehouse_id: f.warehouse });
    await svc.assignDriver(db, route.id, f.driver);
    for (const d of all) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [d.id] });
    await svc.setExpectedCount(db, route.id, all.length);
    await svc.confirmLoad(db, route.id, all.length, { driverId: f.driver });
    const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: f.driver, source: "driver_app" });
    const warned = (r.warnings ?? []).filter((w) => all.some((d) => d.id === w.delivery_id));
    assert.deepEqual(warned.map((w) => [w.delivery_id, w.source]).sort(), [[ldReady.id, "lightdata"], [mlNull.id, "mercadolibre"]].sort());
    assert.match(warned.find((w) => w.delivery_id === ldReady.id).message, /^Según LightData, el Flex/);
    assert.match(warned.find((w) => w.delivery_id === mlNull.id).message, /^El Flex .* figura «sin estado» en Mercado Libre/, "Mercado Libre sin estado: igual que antes");
  })
);

test("recepción en planta y bandeja Flex: LightData sin estado es desconocido, no un Flex trabado", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const noMl = { refreshGeo: async () => ({ status: "ok", retried: false }) };
    const ldNull = await flex(db, f, { lightdata: true, statusMl: null });
    const ldReady = await flex(db, f, { lightdata: true, statusMl: "ready_to_ship" });
    const mlReady = await flex(db, f, { lightdata: false, statusMl: "ready_to_ship" });
    const r1 = await recv.receive(db, { deliveryId: ldNull.id, actor: "picker", warehouseId: f.warehouse, ml: noMl });
    assert.ok(!r1.alerts.some((a) => a.code === "FLEX_NOT_SHIPPED"), "sin evidencia, sin alerta");
    assert.equal(r1.flex.ok, null, "desconocido");
    assert.equal(r1.flex.source, "lightdata");
    const r2 = await recv.receive(db, { deliveryId: ldReady.id, actor: "picker", warehouseId: f.warehouse, ml: noMl });
    const a2 = r2.alerts.find((a) => a.code === "FLEX_NOT_SHIPPED");
    assert.equal(a2.source, "lightdata");
    assert.match(a2.text, /según LightData/);
    const r3 = await recv.receive(db, { deliveryId: mlReady.id, actor: "picker", warehouseId: f.warehouse, ml: noMl });
    const a3 = r3.alerts.find((a) => a.code === "FLEX_NOT_SHIPPED");
    assert.equal(a3.source, "mercadolibre");
    assert.equal(a3.text, recv.ALERT_TEXT.FLEX_NOT_SHIPPED, "Mercado Libre: el texto de siempre");
    // La bandeja Flex muestra lo que tiene evidencia; lo de LightData sin estado no queda ahí para siempre.
    await db.query(`UPDATE public.delivery_status SET ops_status = 'COLLECTED' WHERE delivery_id = ANY($1::bigint[])`, [[ldNull.id, ldReady.id, mlReady.id]]);
    const tray = await recv.flexNotShippedTray(db, { limit: 1000 });
    const mine = tray.filter((t) => [ldNull.id, ldReady.id, mlReady.id].includes(t.id)).map((t) => [t.id, t.source]).sort();
    assert.deepEqual(mine, [[ldReady.id, "lightdata"], [mlReady.id, "mercadolibre"]].sort());
  })
);
