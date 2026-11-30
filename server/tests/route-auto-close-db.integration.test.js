// Cierre automático de repartos de días anteriores (routeAutoCloseJob.js)
// contra un Postgres REAL. Cada prueba corre en BEGIN … ROLLBACK; el job abre
// sus transacciones sobre un pool que las traduce a SAVEPOINT.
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
const job = require("../current/routes/routeAutoCloseJob");

// 00:05 del 8-sep en Buenos Aires: «ayer» es el 7, «hoy» el 8.
const AYER = "2026-09-07", HOY = "2026-09-08", MANANA = "2026-09-09";
const NOW = new Date("2026-09-08T00:05:00-03:00");
const quiet = { log() {}, error() {} };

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

// BEGIN/COMMIT/ROLLBACK del job → SAVEPOINT de la transacción de la prueba.
// `onQuery` permite simular otra transacción que tiene el recorrido trabado.
function txPool(client, onQuery = null) {
  const inner = {
    query: (sql, params) => {
      const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
      if (s === "BEGIN") return client.query("SAVEPOINT cierre_tx");
      if (s === "COMMIT") return client.query("RELEASE SAVEPOINT cierre_tx");
      if (s === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT cierre_tx");
      const fake = onQuery?.(sql, params);
      return fake ?? client.query(sql, params);
    },
    release: () => {},
  };
  return { query: (sql, params) => client.query(sql, params), connect: async () => inner };
}

let seq = 0;
const tag = () => `${Date.now().toString(36)}c${(seq++).toString(36)}`;

async function base(db) {
  await baul.setStartAt(db, "2026-09-01", { actor: "prueba" });
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia, direccion, active) VALUES ($1, 'Calle 1', true) RETURNING id::int AS id`, [`Tienda cierre ${tag()}`])).rows[0].id;
  const u = tag();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`, [`cierre_${u}`, `cierre_${u}@test.local`]
  )).rows[0].id;
  const driver = (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user])).rows[0].id;
  return { warehouse, store, driver };
}

async function envios(db, f, n, { cobranza = null } = {}) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const id = (await db.query(
      `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal, delivery_latitude, delivery_longitude, tracking)
       VALUES ($1, 'Comprador', 'Calle Falsa 123', '1425', -34.6, -58.4, $2) RETURNING id::int AS id`, [f.store, 93000000000 + Math.floor(Math.random() * 1e9)]
    )).rows[0].id;
    await db.query(`INSERT INTO public.delivery_status (delivery_id, status, ops_status) VALUES ($1, 'Entered', 'ENTERED')`, [id]);
    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: f.warehouse });
    if (cobranza != null) await db.query(`INSERT INTO public.delivery_financials (delivery_id, importe_cobranza) VALUES ($1, $2)`, [id, cobranza]);
    ids.push(id);
  }
  return ids;
}

// Reparto de `date` con una parada por envío, hasta el estado pedido.
async function reparto(db, f, date, ids, until = "IN_PROGRESS") {
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: date, created_by: "prueba", warehouse_id: f.warehouse });
  await svc.assignDriver(db, route.id, f.driver);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  if (until === "ASSIGNED") return { routeId: route.id, stops: (await svc.getRoute(db, route.id)).stops.map((s) => s.id) };
  await svc.setExpectedCount(db, route.id, ids.length);
  await svc.confirmLoad(db, route.id, ids.length, { driverId: f.driver });
  if (until === "LOADED") return { routeId: route.id, stops: (await svc.getRoute(db, route.id)).stops.map((s) => s.id) };
  const r = await svc.transitionRoute(db, route.id, "IN_PROGRESS", { driverId: f.driver, source: "driver_app" });
  return { routeId: route.id, stops: r.stops.map((s) => s.id) };
}

const routeRow = async (db, id) => (await db.query(`SELECT status, notes FROM public.routes WHERE id = $1`, [id])).rows[0];
const stopRows = async (db, routeId) => (await db.query(`SELECT id::int AS id, status, notes FROM public.route_stops WHERE route_id = $1 ORDER BY sequence`, [routeId])).rows;
const opsOf = async (db, id) => (await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].ops_status;
const rsdOf = async (db, id) => (await db.query(`SELECT outcome, outcome_by, released_at FROM public.route_stop_deliveries WHERE delivery_id = $1 ORDER BY id DESC LIMIT 1`, [id])).rows[0];
const eventsOf = async (db, ids) => (await db.query(`SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE delivery_id = ANY($1::bigint[])`, [ids])).rows[0].n;

test("reparto en curso de ayer: queda COMPLETED; lo entregado sigue entregado, lo pendiente va al Baúl sin resultado ni intento falso", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const [a, b, c] = await envios(db, f, 3, { cobranza: 5000 });
    const r = await reparto(db, f, AYER, [a, b, c]);
    await svc.recordOutcome(db, r.stops[0], a, "DELIVERED", { driverId: f.driver, declaration: { payment_method: "CASH", collected_amount: 5000 } });
    await svc.recordOutcome(db, r.stops[1], b, "NOT_DELIVERED", { driverId: f.driver });
    // c sigue en la calle, sin resultado.
    const out = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(out.completed.includes(r.routeId));
    const route = await routeRow(db, r.routeId);
    assert.equal(route.status, "COMPLETED");
    assert.match(route.notes, /cerrada automáticamente \(fin del día\)/);
    const stops = await stopRows(db, r.routeId);
    assert.deepEqual(stops.map((s) => s.status), ["DONE", "DONE", "SKIPPED"], "las resueltas se cierran, la pendiente se saltea");
    assert.match(stops[2].notes, /cerrada automáticamente/);
    assert.equal(await opsOf(db, a), "DELIVERED", "lo entregado sigue entregado");
    assert.equal(await opsOf(db, c), "NOT_DELIVERED", "lo que tenía el chofer queda en su Baúl");
    assert.equal((await rsdOf(db, c)).outcome, null, "sin resultado inventado");
    const det = await baul.driverDetail(db, f.driver);
    assert.ok(det.cash.some((x) => x.delivery_id === a), "la cobranza sigue pendiente en el Baúl");
    assert.deepEqual(det.parcels.map((p) => p.delivery_id).sort(), [b, c].sort(), "los dos paquetes siguen en el Baúl");
    assert.equal(det.parcels.find((p) => p.delivery_id === c).attempted, false, "no cuenta como intento de entrega");
    // Después del cierre, un resultado tardío sobre el recorrido de ayer da 409: el paquete se retoma escaneándolo.
    await assert.rejects(() => svc.recordOutcome(db, r.stops[2], c, "DELIVERED", { driverId: f.driver }), (e) => e.statusCode === 409);
  })
);

test("reparto de ayer sin salir: cargado o asignado → CANCELLED; lo retirado al Baúl, lo no retirado al depósito", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const [a] = await envios(db, f, 1);
    const [b] = await envios(db, f, 1);
    const loaded = await reparto(db, f, AYER, [a], "LOADED");
    const assigned = await reparto(db, f, AYER, [b], "ASSIGNED");
    const out = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(out.cancelled.includes(loaded.routeId) && out.cancelled.includes(assigned.routeId));
    assert.equal((await routeRow(db, loaded.routeId)).status, "CANCELLED");
    assert.equal((await routeRow(db, assigned.routeId)).status, "CANCELLED");
    assert.equal(await opsOf(db, a), "NOT_DELIVERED", "retirado: queda con el chofer");
    assert.ok(["SHELVED", "ARRIVED_WAREHOUSE"].includes(await opsOf(db, b)), "sin retirar: vuelve al depósito");
    assert.ok((await rsdOf(db, b)).released_at, "deja de estar reservado");
  })
);

test("completados, cancelados, de hoy y de mañana no se tocan; colectas y Turbo tampoco", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const [a, b, c, d] = await envios(db, f, 4);
    const hecho = await reparto(db, f, AYER, [a]);
    await svc.recordOutcome(db, hecho.stops[0], a, "DELIVERED", { driverId: f.driver });
    await svc.transitionRoute(db, hecho.routeId, "COMPLETED", { driverId: f.driver });
    const cancelado = await reparto(db, f, AYER, [b], "ASSIGNED");
    await svc.transitionRoute(db, cancelado.routeId, "CANCELLED", { actor: "admin" });
    const hoy = await reparto(db, f, HOY, [c]);
    const manana = await reparto(db, f, MANANA, [d], "ASSIGNED");
    const colecta = await svc.createRoute(db, { type: "PICKUP", scheduled_date: AYER, created_by: "prueba", stops: [{ type: "PICKUP", store_id: f.store }] });
    await svc.assignDriver(db, colecta.id, f.driver);
    const turbo = (await db.query(
      `INSERT INTO public.routes (type, status, scheduled_date, created_by) VALUES ('TURBO', 'PLANNED', $1, 'prueba') RETURNING id::int AS id`, [AYER]
    )).rows[0].id;
    const before = {};
    for (const id of [hecho.routeId, cancelado.routeId, hoy.routeId, manana.routeId, colecta.id, turbo]) before[id] = await routeRow(db, id);
    const out = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    const touched = [...out.completed, ...out.cancelled];
    for (const id of Object.keys(before).map(Number)) {
      assert.ok(!touched.includes(id), `#${id} no se cierra`);
      assert.deepEqual(await routeRow(db, id), before[id], `#${id} queda igual`);
    }
  })
);

test("idempotente: correrlo dos veces no cierra nada más ni duplica eventos", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const ids = await envios(db, f, 2);
    const r = await reparto(db, f, AYER, ids);
    const first = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(first.completed.includes(r.routeId));
    const events = await eventsOf(db, ids);
    const notes = (await routeRow(db, r.routeId)).notes;
    const second = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(!second.completed.includes(r.routeId) && !second.cancelled.includes(r.routeId));
    assert.equal(await eventsOf(db, ids), events, "sin eventos nuevos");
    assert.equal((await routeRow(db, r.routeId)).notes, notes, "sin nota repetida");
  })
);

test("concurrencia: un recorrido trabado por otra transacción (un resultado en curso) se saltea, sin tocarlo", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const ids = await envios(db, f, 1);
    const r = await reparto(db, f, AYER, ids);
    // Otra transacción lo tiene trabado: FOR UPDATE SKIP LOCKED no lo devuelve.
    const locked = (sql) => (/FOR UPDATE SKIP LOCKED/.test(sql) ? Promise.resolve({ rows: [] }) : null);
    const out = await job.closeStaleDeliveryRoutes(txPool(db, locked), { now: NOW, log: quiet });
    assert.ok(!out.completed.includes(r.routeId) && !out.failed.includes(r.routeId));
    assert.equal((await routeRow(db, r.routeId)).status, "IN_PROGRESS");
    // El resultado que estaba en curso entra; la pasada siguiente lo cierra con ese resultado.
    await svc.recordOutcome(db, r.stops[0], ids[0], "DELIVERED", { driverId: f.driver });
    const later = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(later.completed.includes(r.routeId));
    assert.equal(await opsOf(db, ids[0]), "DELIVERED");
    assert.deepEqual((await stopRows(db, r.routeId)).map((s) => s.status), ["DONE"]);
  })
);

test("el job: corre una vez por fecha de Buenos Aires desde la hora configurada", async () => {
  const calls = [];
  const fakePool = { query: async (sql, params) => { calls.push(params?.[0]); return { rows: [] }; }, connect: async () => { throw new Error("no debería abrir transacciones"); } };
  const j = job.startRouteAutoCloseJob({ pool: fakePool, hour: 0, intervalMs: 3_600_000, log: quiet });
  try {
    await new Promise((r) => setImmediate(r));
    calls.length = 0;
    await j.tick(new Date("2026-09-08T00:00:30-03:00"));
    await j.tick(new Date("2026-09-08T00:01:30-03:00"));
    await j.tick(new Date("2026-09-08T23:59:00-03:00"));
    assert.deepEqual(calls, ["2026-09-08"], "una sola pasada el 8 (lo anterior al 8)");
    await j.tick(new Date("2026-09-09T00:00:10-03:00"));
    assert.deepEqual(calls, ["2026-09-08", "2026-09-09"], "y otra al cambiar el día");
    // Con otra hora configurada, espera a esa hora de Buenos Aires.
    const k =job.startRouteAutoCloseJob({ pool: fakePool, hour: 3, intervalMs: 3_600_000, log: quiet });
    await new Promise((r) => setImmediate(r));
    calls.length = 0;
    await k.tick(new Date("2026-09-09T02:30:00-03:00"));
    assert.deepEqual(calls, [], "con hora 3, a las 02:30 no corre");
    await k.tick(new Date("2026-09-09T03:00:00-03:00"));
    assert.deepEqual(calls, ["2026-09-09"]);
    k.stop();
  } finally {
    j.stop();
  }
});

/* ---------- Retomar del Baúl después del cierre (claimDelivery → 'resumed') ---------- */

const claims = require("../current/routes/claimService");
const eventRows = async (db, id) => (await db.query(
  `SELECT from_status, to_status, route_id::int AS route_id, source FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY id`, [id]
)).rows;

// Ayer: a entregado con cobranza, b no entregado, c en la calle. Cierra el job.
async function cerradoAyer(db) {
  const f = await base(db);
  const [a, b, c] = await envios(db, f, 3, { cobranza: 5000 });
  const r = await reparto(db, f, AYER, [a, b, c]);
  await svc.recordOutcome(db, r.stops[0], a, "DELIVERED", { driverId: f.driver, declaration: { payment_method: "CASH", collected_amount: 5000 } });
  await svc.recordOutcome(db, r.stops[1], b, "NOT_DELIVERED", { driverId: f.driver });
  await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
  return { f, a, b, c, ayer: r.routeId };
}

test("retomar del Baúl sin reparto de hoy: crea el recorrido del día, sale del Baúl y lo demás queda", { skip }, () =>
  tx(async (db) => {
    const { f, a, b, c, ayer } = await cerradoAyer(db);
    const res = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    assert.equal(res.result, "resumed");
    assert.notEqual(res.route.id, ayer);
    const nuevo = (await db.query(`SELECT scheduled_date::text AS d, driver_id::int AS driver, type, status FROM public.routes WHERE id = $1`, [res.route.id])).rows[0];
    assert.deepEqual(nuevo, { d: HOY, driver: f.driver, type: "DELIVERY", status: "LOADED" }, "reparto de hoy, del chofer, ya cargado");
    assert.equal(await opsOf(db, c), "ASSIGNED_TO_ROUTE");
    const rsd = (await db.query(
      `SELECT rsd.loaded_at IS NOT NULL AS loaded FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
        WHERE rsd.delivery_id = $1 AND rs.route_id = $2 AND rsd.released_at IS NULL`, [c, res.route.id]
    )).rows[0];
    assert.equal(rsd.loaded, true, "retirado: no vuelve a pasar por el depósito");
    const det = await baul.driverDetail(db, f.driver);
    assert.deepEqual(det.parcels.map((p) => p.delivery_id), [b], "c sale del Baúl; b sigue pendiente");
    assert.ok(det.cash.some((x) => x.delivery_id === a), "la cobranza de a sigue pendiente");
    assert.equal((await routeRow(db, ayer)).status, "COMPLETED", "el recorrido de ayer no se reabre");
  })
);

test("retomar del Baúl con un reparto suyo de hoy en curso: se suma a ese, en la calle", { skip }, () =>
  tx(async (db) => {
    const { f, c } = await cerradoAyer(db);
    const [d] = await envios(db, f, 1);
    const hoy = await reparto(db, f, HOY, [d]);
    const res = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    assert.equal(res.result, "resumed");
    assert.equal(res.route.id, hoy.routeId, "va al reparto compatible que ya tiene");
    assert.equal(await opsOf(db, c), "OUT_FOR_DELIVERY");
    const n = (await db.query(`SELECT count(*)::int AS n FROM public.routes WHERE driver_id = $1 AND scheduled_date = $2::date AND type = 'DELIVERY'`, [f.driver, HOY])).rows[0].n;
    assert.equal(n, 1, "no crea otro recorrido");
  })
);

test("retomar: duplicado, otro chofer y entregado", { skip }, () =>
  tx(async (db) => {
    const { f, a, c } = await cerradoAyer(db);
    const otro = (await base(db)).driver;
    await assert.rejects(() => claims.claimDelivery(db, { driverId: otro, deliveryId: c, actor: "otro", now: NOW }), (e) => e.code === "HELD_BY_DRIVER" && e.statusCode === 409);
    const first = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    const events = await eventsOf(db, [c]);
    const again = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    assert.equal(again.result, "already");
    assert.equal(again.route.id, first.route.id);
    assert.equal(await eventsOf(db, [c]), events, "el segundo escaneo no escribe eventos");
    const open = (await db.query(`SELECT count(*)::int AS n FROM public.route_stop_deliveries WHERE delivery_id = $1 AND released_at IS NULL AND outcome IS NULL`, [c])).rows[0].n;
    assert.equal(open, 1, "una sola reserva abierta");
    await assert.rejects(() => claims.claimDelivery(db, { driverId: otro, deliveryId: c, actor: "otro", now: NOW }), (e) => e.code === "RESERVED");
    await assert.rejects(() => claims.claimDelivery(db, { driverId: f.driver, deliveryId: a, actor: "chofer", now: NOW }), (e) => e.code === "CLOSED" && e.statusCode === 409);
  })
);

test("job repetido después de retomar: no toca el reparto de hoy ni lo retomado", { skip }, () =>
  tx(async (db) => {
    const { f, c } = await cerradoAyer(db);
    const res = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    const events = await eventsOf(db, [c]);
    const again = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(![...again.completed, ...again.cancelled].includes(res.route.id));
    assert.equal((await routeRow(db, res.route.id)).status, "LOADED");
    assert.equal(await opsOf(db, c), "ASSIGNED_TO_ROUTE");
    assert.equal(await eventsOf(db, [c]), events);
  })
);

test("concurrencia: el cierre entra entre la lectura y el candado del escaneo → el paquete se retoma, sin quedar a medias", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const [c] = await envios(db, f, 1);
    const r = await reparto(db, f, AYER, [c]);
    // El escaneo leyó el recorrido de ayer abierto; antes de trabarlo, el job lo cierra.
    let fired = false;
    const racing = {
      query: async (sql, params) => {
        if (!fired && /FROM public\.routes WHERE id = \$1 FOR UPDATE/.test(sql)) {
          fired = true;
          const out = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
          assert.ok(out.completed.includes(r.routeId));
        }
        return db.query(sql, params);
      },
    };
    const res = await claims.claimDelivery(racing, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    assert.ok(fired);
    assert.equal(res.result, "resumed");
    assert.notEqual(res.route.id, r.routeId);
    assert.equal((await routeRow(db, r.routeId)).status, "COMPLETED");
    assert.equal(await opsOf(db, c), "ASSIGNED_TO_ROUTE");
  })
);

test("concurrencia: el escaneo gana el candado → el job saltea y reintenta; antes del cierre el paquete sigue en el recorrido de ayer", { skip }, () =>
  tx(async (db) => {
    const f = await base(db);
    const [c] = await envios(db, f, 1);
    const r = await reparto(db, f, AYER, [c]);
    const locked = (sql) => (/FOR UPDATE SKIP LOCKED/.test(sql) ? Promise.resolve({ rows: [] }) : null);
    const out = await job.closeStaleDeliveryRoutes(txPool(db, locked), { now: NOW, log: quiet });
    assert.ok(out.skipped.includes(r.routeId), "queda para la vuelta siguiente");
    const res = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    assert.equal(res.result, "already", "todavía es del recorrido de ayer");
    const later = await job.closeStaleDeliveryRoutes(txPool(db), { now: NOW, log: quiet });
    assert.ok(later.completed.includes(r.routeId));
    assert.equal((await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW })).result, "resumed");
  })
);

test("historial: en la calle → Baúl (cierre) → recorrido de hoy (retomado), sin recepción ni estanteado", { skip }, () =>
  tx(async (db) => {
    const { f, c, ayer } = await cerradoAyer(db);
    const before = await eventRows(db, c);
    const close = before.filter((e) => e.to_status === "NOT_DELIVERED");
    assert.equal(close.length, 1, "un solo NOT_DELIVERED, el del cierre");
    assert.equal(close[0].from_status, "OUT_FOR_DELIVERY");
    assert.equal(close[0].route_id, ayer);
    const res = await claims.claimDelivery(db, { driverId: f.driver, deliveryId: c, actor: "chofer", now: NOW });
    const added = (await eventRows(db, c)).slice(before.length);
    assert.deepEqual(added.map((e) => [e.from_status, e.to_status, e.route_id]), [["NOT_DELIVERED", "ASSIGNED_TO_ROUTE", res.route.id]], "un solo evento, sin pasar por el depósito");
    assert.equal(await ops.holderDriverId(db, c), f.driver, "la custodia sigue siendo del chofer");
  })
);
