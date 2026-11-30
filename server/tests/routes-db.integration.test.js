// Recorridos contra un Postgres REAL (el del ambiente de prueba, con la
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
const tpl = require("../current/routes/templateService");

// Corre fn(client) dentro de BEGIN … ROLLBACK.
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

async function fixtures(db) {
  // Tiendas que HOY tengan envíos en ENTERED: las pruebas retiran en la primera,
  // y con el ambiente en uso la tienda de id más bajo puede haber quedado vacía.
  const stores = (await db.query(
    `SELECT s.id::int AS id FROM public.store_data s
      WHERE EXISTS (SELECT 1 FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
                     WHERE d.store_id = s.id AND ds.ops_status = 'ENTERED')
      ORDER BY s.id LIMIT 2`
  )).rows.map((r) => r.id);
  const driver = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0].id;
  // envíos de la primera tienda en ENTERED, y dos cualesquiera para el reparto
  const ofStore = (await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.store_id = $1 AND ds.ops_status = 'ENTERED' ORDER BY d.id LIMIT 3`, [stores[0]]
  )).rows.map((r) => r.id);
  const any = (await db.query(
    `SELECT d.id::int AS id FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ds.ops_status = 'ENTERED' AND d.store_id IS DISTINCT FROM $1 ORDER BY d.id LIMIT 3`, [stores[0]]
  )).rows.map((r) => r.id);
  return { stores, driver, ofStore, any };
}

const opsOf = async (db, id) => (await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].ops_status;

test("horarios de corte: reemplazo semanal, validación, y corte vigente por fecha", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const rows = await svc.replaceCutoffs(db, stores[0], [
      { weekday: 1, cutoff_time: "12:00" }, { weekday: 1, window_seq: 2, cutoff_time: "17:30" }, { weekday: 6, cutoff_time: "11:00" },
    ]);
    assert.equal(rows.length, 3);
    // 2026-09-07 es lunes, 2026-09-06 domingo
    assert.equal(await svc.cutoffFor(db, stores[0], "2026-09-07"), "12:00:00");
    assert.equal(await svc.cutoffFor(db, stores[0], "2026-09-07", 2), "17:30:00");
    assert.equal(await svc.cutoffFor(db, stores[0], "2026-09-06"), null, "sin fila = ese día no se colecta");
    await assert.rejects(() => svc.replaceCutoffs(db, stores[0], [{ weekday: 7, cutoff_time: "12:00" }]), /weekday inválido/);
    await assert.rejects(() => svc.replaceCutoffs(db, stores[0], [{ weekday: 1, cutoff_time: "12:00" }, { weekday: 1, cutoff_time: "13:00" }]), /repetida/);
  })
);

test("colecta completa: dos tiendas (una repetida), corte congelado, llegada, retiro, tienda lista, cierre", { skip }, () =>
  tx(async (db) => {
    const { stores, driver, ofStore } = await fixtures(db);
    assert.ok(ofStore.length >= 1, "hace falta un envío ENTERED de la primera tienda");
    await svc.replaceCutoffs(db, stores[0], [{ weekday: 1, cutoff_time: "12:00" }]);

    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: "2026-09-07", created_by: "admin",
      stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "PICKUP", store_id: stores[1] }, { type: "PICKUP", store_id: stores[0], window_seq: 2 }],
    });
    assert.equal(route.status, "PLANNED");
    assert.equal(route.stops.length, 3);
    assert.equal(route.stops[0].cutoff_snapshot, "12:00:00", "corte congelado en la parada");
    assert.equal(route.stops[2].cutoff_snapshot, null, "segunda pasada sin horario cargado");
    assert.equal(route.stops[0].address, undefined, "una parada de retiro no expone campos de entrega");

    await assert.rejects(() => svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: ofStore }), /no admite paradas DELIVERY/);
    await assert.rejects(() => svc.transitionRoute(db, route.id, "IN_PROGRESS"), /desde ASSIGNED/);

    let r = await svc.assignDriver(db, route.id, driver, { actor: "admin" });
    assert.equal(r.status, "ASSIGNED");
    await assert.rejects(() => svc.transitionRoute(db, route.id, "LOADED"), /no pasa por la carga/);
    r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app", actor: "chofer" });
    assert.equal(r.status, "IN_PROGRESS");
    assert.ok(r.started_at);

    const stop1 = r.stops[0].id;
    await assert.rejects(() => svc.recordOutcome(db, stop1, ofStore[0], "COLLECTED", { driverId: driver }), /llegada/);
    await assert.rejects(() => svc.transitionStop(db, stop1, "ARRIVED", { driverId: driver + 1 }), /no es de un recorrido de este chofer/);
    let s = await svc.transitionStop(db, stop1, "ARRIVED", { driverId: driver });
    assert.equal(s.status, "ARRIVED");
    assert.ok(s.arrived_at);

    s = await svc.recordOutcome(db, stop1, ofStore[0], "COLLECTED", { driverId: driver, actor: "chofer" });
    assert.equal(s.collected_count, 1);
    assert.equal(s.deliveries[0].outcome, "COLLECTED");
    assert.equal(await opsOf(db, ofStore[0]), "COLLECTED");
    await assert.rejects(() => svc.recordOutcome(db, stop1, ofStore[0], "COLLECTED", { driverId: driver }), /ya tiene resultado/);
    await assert.rejects(() => svc.recordOutcome(db, stop1, ofStore[0], "DELIVERED", { driverId: driver }), /inválido para una parada PICKUP/);

    s = await svc.markStoreReady(db, stop1, { driverId: driver });
    assert.ok(s.store_ready_at);
    s = await svc.transitionStop(db, stop1, "DONE", { driverId: driver });
    assert.equal(s.status, "DONE");

    await assert.rejects(() => svc.transitionRoute(db, route.id, "COMPLETED"), /quedan 2 paradas/);
    await svc.transitionStop(db, r.stops[1].id, "SKIPPED", { driverId: driver, notes: "cerrada" });
    await svc.transitionStop(db, r.stops[2].id, "SKIPPED", { driverId: driver });
    r = await svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver });
    assert.equal(r.status, "COMPLETED");
    assert.ok(r.completed_at);

    const ev = await ops.events(db, ofStore[0]);
    assert.deepEqual(ev.map((e) => e.to_status), ["COLLECTED"]);
    assert.equal(ev[0].route_stop_id, stop1);
  })
);

test("reparto completo: solo entra lo que está en planta, compuerta de carga con discrepancia, salida y resultados", { skip }, () =>
  tx(async (db) => {
    const { driver, any } = await fixtures(db);
    const [a, b, c] = any;
    // a y b entran a planta; c queda ENTERED
    await ops.transition(db, a, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await ops.transition(db, b, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await ops.transition(db, b, "SHELVED", { source: "scanner" });
    const shelf = (await db.query(
      `INSERT INTO public.warehouse_shelves (warehouse_id, code, name)
       VALUES ((SELECT id FROM public.warehouses WHERE active ORDER BY id LIMIT 1), $1, 'prueba reparto') RETURNING id::int AS id`,
      [`REP-${Date.now() % 100000}`]
    )).rows[0].id;
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [b, shelf]);

    await assert.rejects(
      () => svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", stops: [{ type: "DELIVERY", delivery_ids: [c] }] }),
      (e) => /ENTERED y no puede entrar/.test(e.message) && e.statusCode === 409
    );
    const route = await svc.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-07", warehouse_id: 1, capacity: 10, created_by: "admin",
      stops: [{ type: "DELIVERY", delivery_ids: [a] }, { type: "DELIVERY", delivery_ids: [b] }],
    });
    assert.equal(await opsOf(db, a), "ASSIGNED_TO_ROUTE");
    assert.equal(await opsOf(db, b), "ASSIGNED_TO_ROUTE");
    assert.equal(route.stops[0].store_id, undefined, "una parada de entrega no expone campos de retiro");
    assert.ok(route.stops[0].address !== undefined);
    assert.ok(route.qr_token);

    // el mismo envío no entra a dos recorridos abiertos
    await assert.rejects(
      () => svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", stops: [{ type: "DELIVERY", delivery_ids: [a] }] }),
      /ya está en el recorrido/
    );

    // sacar b y volverlo a poner: vuelve a SHELVED (de donde venía)
    let r = await svc.detachDelivery(db, route.id, route.stops[1].id, b, { actor: "admin" });
    assert.equal(await opsOf(db, b), "SHELVED");
    assert.equal((await db.query(`SELECT shelf_id::int AS s FROM public.delivery_status WHERE delivery_id = $1`, [b])).rows[0].s, shelf, "en su estantería");
    assert.equal(r.stops.length, 1, "la parada vacía se borra");
    await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [b] });
    const before = (await svc.getRoute(db, route.id)).stops.map((s) => s.id);
    await assert.rejects(() => svc.reorderStops(db, route.id, [before[0]]), /todas las paradas/);
    r = await svc.reorderStops(db, route.id, [...before].reverse());
    assert.deepEqual(r.stops.map((s) => s.sequence), [1, 2]);
    assert.equal(r.stops[0].deliveries[0].delivery_id, b, "reordenado: b primero");

    await svc.assignDriver(db, route.id, driver);
    await assert.rejects(() => svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver }), /solo después de LOADED/);
    await assert.rejects(() => svc.confirmLoad(db, route.id, 2, { driverId: driver }), /load_expected_count/);

    await svc.setExpectedCount(db, route.id, 2);
    let load = await svc.confirmLoad(db, route.id, 1, { driverId: driver, actor: "chofer" });
    assert.equal(load.ok, false);
    assert.equal(load.discrepancy.difference, -1);
    assert.equal(load.route.status, "ASSIGNED", "con diferencia no sale");
    await assert.rejects(() => svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver }), /solo después de LOADED/);

    load = await svc.confirmLoad(db, route.id, 2, { driverId: driver, actor: "chofer" });
    assert.equal(load.ok, true);
    assert.equal(load.route.status, "LOADED");

    // a es Flex y Mercado Libre todavía no lo muestra «En camino»: la salida
    // avisa sin frenar (Nico, punto 11). b no es Flex: se entrega a mano.
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'flex' WHERE id = $1`, [a]);
    await db.query(`UPDATE public.delivery_status SET status_ml = 'Listo para enviar' WHERE delivery_id = $1`, [a]);
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'otro' WHERE id = $1`, [b]);
    r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app", actor: "chofer" });
    assert.equal(await opsOf(db, a), "OUT_FOR_DELIVERY");
    assert.equal(await opsOf(db, b), "OUT_FOR_DELIVERY");
    assert.deepEqual(r.warnings.map((w) => w.delivery_id), [a]);
    assert.match(r.warnings[0].message, /Listo para enviar/);

    // En reparto no hace falta «Llegué»: el resultado se registra desde PENDING (punto 14).
    const [stopB, stopA] = r.stops.map((s) => s.id);
    let s = await svc.recordOutcome(db, stopB, b, "DELIVERED", { driverId: driver, actor: "chofer" });
    assert.equal(s.deliveries[0].outcome, "DELIVERED");
    assert.equal(await opsOf(db, b), "DELIVERED");
    await svc.transitionStop(db, stopB, "DONE", { driverId: driver });

    await svc.transitionStop(db, stopA, "ARRIVED", { driverId: driver });
    s = await svc.recordOutcome(db, stopA, a, "NOT_DELIVERED", { driverId: driver, actor: "chofer", notes: "ausente" });
    assert.equal(await opsOf(db, a), "NOT_DELIVERED");
    await svc.transitionStop(db, stopA, "DONE", { driverId: driver });

    r = await svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver });
    assert.equal(r.status, "COMPLETED");

    // el no entregado vuelve a salir en otro recorrido, con el chofer que lo
    // tiene, y entra cargado
    const again = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-08" });
    await svc.assignDriver(db, again.id, driver);
    await svc.addStop(db, again.id, { type: "DELIVERY", delivery_ids: [a] });
    const retry = (await svc.getRoute(db, again.id)).stops[0].deliveries[0];
    assert.equal(retry.ops_status, "ASSIGNED_TO_ROUTE");
    assert.ok(retry.loaded_at);

    const byQr = await svc.routeByQr(db, route.qr_token);
    assert.equal(byQr.id, route.id);
    const list = await svc.listRoutes(db, { date: "2026-09-07", driverId: driver });
    assert.ok(list.some((x) => x.id === route.id && x.deliveries_count === 2));
  })
);

test("turbo: retiro en la tienda y entrega al comprador sin pasar por planta", { skip }, () =>
  tx(async (db) => {
    const { stores, driver, ofStore } = await fixtures(db);
    const d = ofStore[1] ?? ofStore[0];
    const route = await svc.createRoute(db, {
      type: "TURBO", scheduled_date: "2026-09-07",
      stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "DELIVERY", delivery_ids: [d] }],
    });
    assert.equal(await opsOf(db, d), "ENTERED", "en turbo el envío no cambia hasta el retiro");
    await svc.assignDriver(db, route.id, driver);
    let r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    assert.equal(await opsOf(db, d), "ENTERED", "sin retiro todavía no está en la calle");

    const [pick, drop] = r.stops.map((s) => s.id);
    await svc.transitionStop(db, pick, "ARRIVED", { driverId: driver });
    await svc.recordOutcome(db, pick, d, "COLLECTED", { driverId: driver });
    assert.equal(await opsOf(db, d), "OUT_FOR_DELIVERY", "turbo: de la tienda al comprador");
    // Colecta nativa de Lynx: el escaneo en la tienda registra la fecha efectiva de colecta.
    const col = (await db.query(`SELECT collected_at, collected_source FROM public.delivery_status WHERE delivery_id = $1`, [d])).rows[0];
    assert.equal(col.collected_source, "lynx_scan");
    assert.ok(col.collected_at, "fecha de colecta registrada");
    await svc.transitionStop(db, pick, "DONE", { driverId: driver });
    await svc.transitionStop(db, drop, "ARRIVED", { driverId: driver });
    // Flex: el chofer no puede simular el «entregado» (punto 12); lo informa
    // Mercado Libre y ese cierre también resuelve la parada.
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'flex' WHERE id = $1`, [d]);
    await assert.rejects(
      () => svc.recordOutcome(db, drop, d, "DELIVERED", { driverId: driver }),
      (e) => /Envíos Flex/.test(e.message) && e.statusCode === 409
    );
    assert.deepEqual(await ops.reconcileFromProvider(db, d, "delivered"), { from: "OUT_FOR_DELIVERY", to: "DELIVERED" });
    assert.equal(await opsOf(db, d), "DELIVERED");
    const dropStop = await svc.getStop(db, drop);
    assert.equal(dropStop.deliveries[0].outcome, "DELIVERED");
    assert.equal(dropStop.deliveries[0].outcome_by, "mercadolibre");
    await svc.transitionStop(db, drop, "DONE", { driverId: driver });
    r = await svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver });
    assert.equal(r.status, "COMPLETED");
    const ev = await ops.events(db, d);
    assert.deepEqual(ev.map((e) => e.to_status), ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"]);
  })
);

test("turbo: en la tienda solo se retira lo que el recorrido va a entregar (409 TURBO_NOT_IN_ROUTE)", { skip }, () =>
  tx(async (db) => {
    const { driver } = await fixtures(db);
    // Una tienda con dos pendientes que nunca pasaron por un recorrido.
    const tienda = (await db.query(
      `SELECT s.id::int AS store_id, array_agg(d.id::int ORDER BY d.id) AS ids
         FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id JOIN public.store_data s ON s.id = d.store_id
        WHERE ds.ops_status = 'ENTERED' AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries r WHERE r.delivery_id = d.id)
        GROUP BY s.id HAVING count(*) >= 2 ORDER BY s.id LIMIT 1`
    )).rows[0];
    assert.ok(tienda, "hace falta una tienda con dos envíos ENTERED libres");
    const [ajeno, d] = tienda.ids;
    const route = await svc.createRoute(db, {
      type: "TURBO", scheduled_date: "2026-09-07",
      stops: [{ type: "PICKUP", store_id: tienda.store_id }, { type: "DELIVERY", delivery_ids: [d] }],
    });
    await svc.assignDriver(db, route.id, driver);
    const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    const pick = r.stops[0].id;
    await svc.transitionStop(db, pick, "ARRIVED", { driverId: driver });
    for (const outcome of ["COLLECTED", "NOT_READY"]) {
      await assert.rejects(
        () => svc.recordOutcome(db, pick, ajeno, outcome, { driverId: driver }),
        (e) => e.code === "TURBO_NOT_IN_ROUTE" && e.statusCode === 409, outcome
      );
    }
    assert.equal(await opsOf(db, ajeno), "ENTERED", "el ajeno sigue en la tienda");
    await svc.recordOutcome(db, pick, d, "COLLECTED", { driverId: driver });
    assert.equal(await opsOf(db, d), "OUT_FOR_DELIVERY", "el del Turbo sale");
  })
);

// Regla de Nico (17-oct): lo que tiene el chofer sigue con él hasta que un
// picker lo recibe. Antes esta prueba esperaba ARRIVED_WAREHOUSE (el bulto
// «volvía a planta» sin que nadie lo escaneara).
test("cancelar un recorrido en curso deja los envíos con el chofer (no entregado) y saltea las paradas abiertas", { skip }, () =>
  tx(async (db) => {
    const { driver, any } = await fixtures(db);
    const [a] = any;
    await ops.transition(db, a, "ARRIVED_WAREHOUSE", { source: "scanner" });
    const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", stops: [{ type: "DELIVERY", delivery_ids: [a] }] });
    await svc.assignDriver(db, route.id, driver);
    await svc.setExpectedCount(db, route.id, 1);
    await svc.confirmLoad(db, route.id, 1, { driverId: driver });
    await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    const r = await svc.transitionRoute(db, route.id, "CANCELLED", { actor: "admin" });
    assert.equal(r.status, "CANCELLED");
    assert.equal(r.stops[0].status, "SKIPPED");
    assert.equal(await opsOf(db, a), "NOT_DELIVERED");
    await assert.rejects(() => svc.transitionRoute(db, route.id, "PLANNED"), /no admite cambios/);
  })
);

test("un Flex que Mercado Libre entrega después del cierre: sale del Baúl y el resultado queda en la parada", { skip }, () =>
  tx(async (db) => {
    const { driver, any } = await fixtures(db);
    const [a] = any;
    await ops.transition(db, a, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'flex' WHERE id = $1`, [a]);
    const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", stops: [{ type: "DELIVERY", delivery_ids: [a] }] });
    await svc.assignDriver(db, route.id, driver);
    await svc.setExpectedCount(db, route.id, 1);
    await svc.confirmLoad(db, route.id, 1, { driverId: driver });
    const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    // El chofer lo entregó y cierra la parada: el «entregado» de un Flex lo pone ML.
    await svc.transitionStop(db, r.stops[0].id, "DONE", { driverId: driver });
    await svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver });
    assert.equal(await opsOf(db, a), "NOT_DELIVERED", "hasta que ML confirme, queda en el Baúl del chofer");
    assert.deepEqual(await ops.reconcileFromProvider(db, a, "delivered"), { from: "NOT_DELIVERED", to: "DELIVERED" });
    const stop = await svc.getStop(db, r.stops[0].id);
    assert.equal(stop.deliveries[0].outcome, "DELIVERED", "el resultado queda en la parada");
    assert.equal(stop.deliveries[0].outcome_by, "mercadolibre");
  })
);

test("cierre automático desde el proveedor deja evento system y respeta lo ya cerrado", { skip }, () =>
  tx(async (db) => {
    const { any } = await fixtures(db);
    const [a] = any;
    assert.deepEqual(await ops.reconcileFromProvider(db, a, "delivered"), { from: "ENTERED", to: "DELIVERED" });
    assert.equal(await ops.reconcileFromProvider(db, a, "cancelled"), null);
    const ev = await ops.events(db, a);
    assert.equal(ev.at(-1).source, "system");
    assert.match(ev.at(-1).notes, /delivered/);
  })
);

test.after(async () => { if (pool) await pool.end(); });

test("un recorrido de una fecha futura no se inicia; el de hoy y el atrasado sí", { skip }, () =>
  tx(async (db) => {
    const { stores, driver } = await fixtures(db);
    const mk = async (date) => {
      const r = await svc.createRoute(db, { type: "PICKUP", scheduled_date: date, stops: [{ type: "PICKUP", store_id: stores[0] }] });
      await svc.assignDriver(db, r.id, driver);
      // Etapa 1 de colectas: ahora hace falta que el chofer confirme antes de
      // poder arrancar — no es lo que este test ejercita (ejercita el gate de
      // fecha), así que se satisface acá para no mezclar los dos chequeos.
      await tpl.setConfirmation(db, r.id, { driverId: driver, response: "ACCEPTED" });
      return r.id;
    };
    const hoy = new Date("2026-09-15T12:00:00");
    const manana = await mk("2026-09-16");
    await assert.rejects(() => svc.transitionRoute(db, manana, "IN_PROGRESS", { driverId: driver, now: hoy }), /se inicia ese día/);
    // llegado el día, sale
    const r = await svc.transitionRoute(db, manana, "IN_PROGRESS", { driverId: driver, now: new Date("2026-09-16T08:00:00") });
    assert.equal(r.status, "IN_PROGRESS");
    const ayer = await mk("2026-09-14");
    assert.equal((await svc.transitionRoute(db, ayer, "IN_PROGRESS", { driverId: driver, now: hoy })).status, "IN_PROGRESS", "el atrasado puede salir");
  })
);

// Auditoría del ruteo simple (23-oct): el orden de un Turbo, el aviso al
// chofer al reordenar y quitar una parada entera en una sola operación.
// Re-auditoría 1-nov (N-ope-3): todo Turbo es Flex, la app no pide resultado
// en un Flex y el poller pasa cada 5 minutos. Si el chofer completaba antes,
// el cierre tardío buscaba la ÚLTIMA fila del envío, que en un Turbo es la del
// retiro: la parada de entrega quedaba sin resultado.
test("turbo Flex que Mercado Libre entrega después del cierre: el resultado queda en su parada de entrega", { skip }, () =>
  tx(async (db) => {
    const { stores, driver, ofStore } = await fixtures(db);
    const [d] = ofStore;
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'flex' WHERE id = $1`, [d]);
    const route = await svc.createRoute(db, {
      type: "TURBO", scheduled_date: "2026-09-07",
      stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "DELIVERY", delivery_ids: [d] }],
    });
    await svc.assignDriver(db, route.id, driver);
    const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    const [pick, drop] = r.stops.map((s) => s.id);
    await svc.transitionStop(db, pick, "ARRIVED", { driverId: driver });
    await svc.recordOutcome(db, pick, d, "COLLECTED", { driverId: driver });
    await svc.transitionStop(db, pick, "DONE", { driverId: driver });
    await svc.transitionStop(db, drop, "DONE", { driverId: driver });
    await svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver });
    assert.equal(await opsOf(db, d), "NOT_DELIVERED", "hasta que ML confirme, en el Baúl");
    await ops.reconcileFromProvider(db, d, "delivered");
    assert.equal(await opsOf(db, d), "DELIVERED");
    assert.equal((await svc.getStop(db, drop)).deliveries[0]?.outcome, "DELIVERED", "el resultado queda en la parada de entrega");
    assert.equal((await svc.getStop(db, pick)).deliveries[0]?.outcome, "COLLECTED", "el retiro no se toca");
  })
);

test("turbo: reordenar con la entrega antes del retiro se rechaza; el orden válido pasa", { skip }, () =>
  tx(async (db) => {
    const { stores, ofStore } = await fixtures(db);
    const d = ofStore[1] ?? ofStore[0];
    const route = await svc.createRoute(db, {
      type: "TURBO", scheduled_date: "2026-09-07",
      stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "DELIVERY", delivery_ids: [d] }],
    });
    const [pick, drop] = route.stops.map((s) => s.id);
    assert.equal(route.stops[1].deliveries[0].store_id, stores[0], "cada envío de la parada dice de qué tienda es");
    await assert.rejects(
      () => svc.reorderStops(db, route.id, [drop, pick]),
      (e) => /va antes que su entrega/.test(e.message) && e.statusCode === 409 && e.code === "TURBO_PICKUP_AFTER_DELIVERY"
    );
    const r = await svc.reorderStops(db, route.id, [pick, drop]);
    assert.deepEqual(r.stops.map((s) => s.id), [pick, drop]);
    assert.equal(r.order_changed, false, "mismo orden: no cambió nada");
  })
);

test("reordenar un recorrido con chofer arma el aviso «Recorrido actualizado»; sin chofer, no", { skip }, () =>
  tx(async (db) => {
    const { driver, any } = await fixtures(db);
    const [a, b] = any;
    for (const x of [a, b]) await ops.transition(db, x, "ARRIVED_WAREHOUSE", { source: "scanner" });
    const route = await svc.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-07",
      stops: [{ type: "DELIVERY", delivery_ids: [a] }, { type: "DELIVERY", delivery_ids: [b] }],
    });
    const ids = route.stops.map((s) => s.id);
    let r = await svc.reorderStops(db, route.id, [...ids].reverse());
    assert.equal(r.order_changed, true);
    assert.deepEqual(await svc.driverUpdateNotifications(db, r, { body: "x" }), [], "sin chofer no hay a quién avisar");

    await svc.assignDriver(db, route.id, driver);
    r = await svc.reorderStops(db, route.id, ids);
    assert.equal(r.status, "ASSIGNED");
    assert.equal(r.order_changed, true);
    const userId = (await db.query(`SELECT user_id::int AS user_id FROM public.driver_data WHERE id = $1`, [driver])).rows[0].user_id;
    const n = await svc.driverUpdateNotifications(db, r, { body: "Cambió el orden", data: { reordered: true } });
    assert.equal(n.length, 1);
    assert.equal(n[0].userId, userId);
    assert.equal(n[0].message.type, "ROUTE_UPDATED");
    assert.equal(n[0].message.recipient, "DRIVER");
    assert.deepEqual(n[0].message.data, { routeId: route.id, reordered: true });
    // volver a mandar el mismo orden no es un cambio (no se avisa de nuevo)
    assert.equal((await svc.reorderStops(db, route.id, ids)).order_changed, false);
  })
);

test("quitar una parada de entrega entera: todos sus envíos vuelven y la parada se borra, o no se toca nada", { skip }, () =>
  tx(async (db) => {
    const { stores, driver, any } = await fixtures(db);
    const [a, b, c] = any;
    for (const x of [a, b, c]) await ops.transition(db, x, "ARRIVED_WAREHOUSE", { source: "scanner" });
    await ops.transition(db, b, "SHELVED", { source: "scanner" });
    const shelf = (await db.query(
      `INSERT INTO public.warehouse_shelves (warehouse_id, code, name)
       VALUES ((SELECT id FROM public.warehouses WHERE active ORDER BY id LIMIT 1), $1, 'prueba parada') RETURNING id::int AS id`,
      [`PAR-${Date.now() % 100000}`]
    )).rows[0].id;
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [b, shelf]);
    const route = await svc.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-07",
      stops: [{ type: "DELIVERY", delivery_ids: [a, b] }, { type: "DELIVERY", delivery_ids: [c] }],
    });
    const [s1, s2] = route.stops.map((s) => s.id);

    // con un envío ya con resultado, no sale ninguno
    await db.query(`UPDATE public.route_stop_deliveries SET outcome = 'NOT_DELIVERED' WHERE route_stop_id = $1 AND delivery_id = $2`, [s1, b]);
    await assert.rejects(() => svc.removeStop(db, route.id, s1), /con resultado/);
    assert.equal(await opsOf(db, a), "ASSIGNED_TO_ROUTE", "no se desató a medias");
    await db.query(`UPDATE public.route_stop_deliveries SET outcome = NULL WHERE route_stop_id = $1`, [s1]);

    const r = await svc.removeStop(db, route.id, s1, { actor: "admin" });
    assert.deepEqual(r.stops.map((s) => s.id), [s2]);
    assert.equal(await opsOf(db, a), "ARRIVED_WAREHOUSE");
    assert.equal(await opsOf(db, b), "SHELVED", "vuelve a su estantería");
    assert.equal(await opsOf(db, c), "ASSIGNED_TO_ROUTE");

    await assert.rejects(() => svc.removeStop(db, route.id, s1), (e) => e.statusCode === 404);
    const otra = await svc.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-07", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    await assert.rejects(() => svc.removeStop(db, route.id, otra.stops[0].id), (e) => e.statusCode === 404, "parada de otro recorrido");
    // Una parada de retiro también se quita mientras la colecta se arma
    // (Nico, b38cfaa, colectas eventuales): antes esta línea esperaba un 400.
    assert.equal((await svc.removeStop(db, otra.id, otra.stops[0].id)).stops.length, 0);

    // ya cargado, el recorrido no se arma más
    await svc.assignDriver(db, route.id, driver);
    await svc.setExpectedCount(db, route.id, 1);
    await svc.confirmLoad(db, route.id, 1, { driverId: driver });
    await assert.rejects(() => svc.removeStop(db, route.id, s2), /ya no se puede armar/);
  })
);

// Etapa 1 de colectas (ver informe "LYNX — auditoría final colectas"): estas
// pruebas documentan comportamiento que YA EXISTÍA sin cambios de código —
// reinicio de confirmación al reasignar, y los dos guards de setConfirmation
// (chofer actual, estado compatible) — más el guard nuevo (no arranca sin
// ACCEPTED). Se corren contra Postgres real para probar, no solo asumir, que
// lo existente sigue intacto.
test("reasignar una colecta reinicia la confirmación; el chofer anterior ya no puede confirmarla", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const drivers = (await db.query(
      `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 2`
    )).rows.map((r) => r.id);
    if (drivers.length < 2) { console.log("  (saltea: hacen falta 2 choferes activos)"); return; }
    const [driverA, driverB] = drivers;

    const route = await svc.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-07", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    let r = await svc.assignDriver(db, route.id, driverA, { actor: "admin" });
    assert.equal(r.driver_confirmation, null, "recién asignada, sin confirmar todavía");

    r = await tpl.setConfirmation(db, route.id, { driverId: driverA, response: "ACCEPTED" });
    assert.equal(r.driver_confirmation, "ACCEPTED");

    // reasignar a B reinicia la confirmación (comportamiento existente de assignDriver, sin tocar)
    r = await svc.assignDriver(db, route.id, driverB, { actor: "admin" });
    assert.equal(r.driver_id, driverB);
    assert.equal(r.driver_confirmation, null, "la reasignación reinicia la confirmación");
    assert.equal(r.driver_notified_at, null);

    // A, el chofer de antes, ya no puede confirmarla — ni aceptar ni rechazar
    await assert.rejects(() => tpl.setConfirmation(db, route.id, { driverId: driverA, response: "ACCEPTED" }), /no está asignado a este chofer/);

    // la colecta no arranca hasta que B (el chofer actual) la acepte
    await assert.rejects(() => svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driverB }), /no fue confirmada/);
    r = await tpl.setConfirmation(db, route.id, { driverId: driverB, response: "ACCEPTED" });
    assert.equal(r.driver_confirmation, "ACCEPTED");
    r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driverB });
    assert.equal(r.status, "IN_PROGRESS");
  })
);

test("una colecta pendiente o rechazada no arranca; una cancelada ya no se confirma", { skip }, () =>
  tx(async (db) => {
    const { stores, driver } = await fixtures(db);

    // pendiente (nunca contestó)
    let route = await svc.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-07", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    await svc.assignDriver(db, route.id, driver);
    await assert.rejects(() => svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver }), /no fue confirmada/);

    // rechazada
    await tpl.setConfirmation(db, route.id, { driverId: driver, response: "DECLINED" });
    await assert.rejects(() => svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver }), /no fue confirmada/);

    // cancelada: ya no se confirma, en ningún sentido
    route = await svc.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-07", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    await svc.assignDriver(db, route.id, driver);
    await svc.transitionRoute(db, route.id, "CANCELLED");
    await assert.rejects(() => tpl.setConfirmation(db, route.id, { driverId: driver, response: "ACCEPTED" }), /ya no se confirma/);

    // aceptada sí arranca (control positivo)
    route = await svc.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-07", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    await svc.assignDriver(db, route.id, driver);
    await tpl.setConfirmation(db, route.id, { driverId: driver, response: "ACCEPTED" });
    const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver });
    assert.equal(r.status, "IN_PROGRESS");
  })
);

test("la API expone driver_confirmation en el detalle y en la lista de recorridos", { skip }, () =>
  tx(async (db) => {
    const { stores, driver } = await fixtures(db);
    const route = await svc.createRoute(db, { type: "PICKUP", scheduled_date: "2026-09-07", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    await svc.assignDriver(db, route.id, driver);
    await tpl.setConfirmation(db, route.id, { driverId: driver, response: "ACCEPTED" });

    const detail = await svc.getRoute(db, route.id);
    assert.equal(detail.driver_confirmation, "ACCEPTED");
    assert.ok(detail.driver_confirmation_at);

    const list = await svc.listRoutes(db, { date: "2026-09-07", driverId: driver });
    const row = list.find((x) => x.id === route.id);
    assert.ok(row, "aparece en la lista");
    assert.equal(row.driver_confirmation, "ACCEPTED");
  })
);

test("reparto: al finalizar, las paradas con todos sus envíos resueltos (entregado por ML o con resultado) se cierran solas", { skip }, () =>
  tx(async (db) => {
    const { driver, any } = await fixtures(db);
    assert.ok(any.length >= 3, "hacen falta tres envíos ENTERED");
    const [a, b, c] = any;
    for (const d of [a, b, c]) await ops.transition(db, d, "ARRIVED_WAREHOUSE", { source: "scanner" });
    const route = await svc.createRoute(db, {
      type: "DELIVERY", scheduled_date: "2026-09-07", warehouse_id: 1, capacity: 10, created_by: "admin",
      stops: [{ type: "DELIVERY", delivery_ids: [a] }, { type: "DELIVERY", delivery_ids: [b, c] }],
    });
    await svc.assignDriver(db, route.id, driver);
    await svc.setExpectedCount(db, route.id, 3);
    await svc.confirmLoad(db, route.id, 3, { driverId: driver, actor: "chofer" });
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'flex' WHERE id = $1`, [a]);
    await db.query(`UPDATE public.deliveries SET tipo_envio = 'otro' WHERE id = ANY($1::int[])`, [[b, c]]);
    let r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: driver, source: "driver_app", actor: "chofer" });
    const [stopA, stopBC] = r.stops.map((s) => s.id);

    // a: Flex que entrega Mercado Libre; el chofer dejó una observación al llegar.
    await svc.transitionStop(db, stopA, "ARRIVED", { driverId: driver, notes: "timbre roto" });
    await ops.reconcileFromProvider(db, a, "delivered");
    // b entregado a mano; c todavía sin resultado: esa parada sigue abierta.
    await svc.recordOutcome(db, stopBC, b, "DELIVERED", { driverId: driver, actor: "chofer" });

    // Con una parada pendiente de verdad no se finaliza, y no queda nada a medias.
    await db.query("SAVEPOINT intento");
    await assert.rejects(() => svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver }), /quedan 1 paradas sin cerrar/);
    await db.query("ROLLBACK TO SAVEPOINT intento");
    assert.equal((await svc.getStop(db, stopA)).status, "ARRIVED", "el intento fallido no cerró nada");

    await svc.recordOutcome(db, stopBC, c, "NOT_DELIVERED", { driverId: driver, actor: "chofer", notes: "ausente" });
    r = await svc.transitionRoute(db, route.id, "COMPLETED", { driverId: driver });
    assert.equal(r.status, "COMPLETED");
    const [sa, sbc] = r.stops;
    assert.equal(sa.status, "DONE");
    assert.ok(sa.completed_at);
    assert.equal(sa.notes, "timbre roto · cerrada al finalizar: todos sus envíos resueltos", "la observación se conserva");
    assert.equal(sbc.status, "DONE");
    assert.equal(sa.deliveries[0].provider === null || typeof sa.deliveries[0].provider === "string", true);
    // El no entregado sigue con el chofer (Baúl), igual que antes.
    assert.equal(await opsOf(db, c), "NOT_DELIVERED");
    assert.equal(await opsOf(db, a), "DELIVERED");
  })
);
