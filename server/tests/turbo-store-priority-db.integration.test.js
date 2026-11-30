// Prioridad de la tienda en los Turbos programados (9-nov) contra un Postgres
// REAL: hasta las 09:00 (Buenos Aires) del día del servicio, los de una tienda
// con choferes asignados son solo de ellos; la lista «Turbos de mañana» y
// «Lo tomo» aplican la misma regla. Cada prueba corre en BEGIN … ROLLBACK.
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

const svc = require("../current/turbo/turboDispatchService");
const storeDrivers = require("../current/turbo/storeTurboDriversService");
const cfg = require("../current/turbo/turboConfigService");

const TZ = "America/Argentina/Buenos_Aires";
const T0 = new Date("2026-09-24T09:31:00-03:00"); // jueves; los programados son para el viernes 25
const at = (iso) => new Date(iso);
const MANANA_10 = "2026-09-25T10:00:00-03:00", MANANA_12 = "2026-09-25T12:00:00-03:00";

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

function fakeDeps(now = T0) {
  const sent = [], admin = [];
  return { sent, admin, now, tz: TZ, notify: async (userId, msg) => { sent.push({ userId, ...msg }); }, notifyAdmins: async (msg) => { admin.push(msg); } };
}
const when = (d, now) => ({ ...d, now });

let seq = 0;
const uniq = () => `${Date.now().toString(36)}p${(seq++).toString(36)}`;
const STORE = { latitude: -34.60, longitude: -58.40 };
const RING8 = { radius_km: 8, ring_size: 3, offer_timeout_seconds: 60 };

async function mkDriver(db, { enabled = true, pos = null } = {}) {
  const u = uniq();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [`prio_${u}`, `prio_${u}@test.local`]
  )).rows[0].id;
  const driver = (await db.query(
    `INSERT INTO public.driver_data (user_id, vehiculo, active, turbo_enabled) VALUES ($1, 'Moto', true, $2) RETURNING id::int AS id`, [user, enabled]
  )).rows[0].id;
  await db.query(
    `INSERT INTO legacy.driver_status (username, available, turbo_active, updated_at) VALUES ($1, true, true, NOW())
     ON CONFLICT (username) DO UPDATE SET turbo_active = true`, [`prio_${u}`]
  );
  if (pos) {
    await db.query(
      `INSERT INTO public.driver_positions (driver_id, latitude, longitude, recorded_at, received_at, source) VALUES ($1, $2, $3, NOW(), NOW(), 'test')`,
      [driver, pos.latitude, pos.longitude]
    );
  }
  return { id: driver, user_id: user };
}

async function mkStore(db) {
  return (await db.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, latitude, longitude, active) VALUES ($1, 'Av. Siempreviva 742', $2, $3, true) RETURNING id::int AS id`,
    [`Tienda prioridad ${uniq()}`, STORE.latitude, STORE.longitude]
  )).rows[0].id;
}

// Un Turbo programado para mañana (promesa de Mercado Libre de 10 a 12).
async function programado(db, storeId, d) {
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal, delivery_latitude, delivery_longitude, tipo_envio, is_turbo, tracking, ml_created_at)
     VALUES ($1, 'Comprador', 'Calle Falsa 123', '1425', -34.61, -58.40, 'flex', true, $2, $3) RETURNING id::int AS id`,
    [storeId, 91000000000 + Math.floor(Math.random() * 1e9), T0]
  )).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, ops_status) VALUES ($1, 'Entered', $2, 'ENTERED')`, [id, T0]);
  const eta = { type: "known_frame", date: MANANA_10, offset: { date: MANANA_12 } };
  await db.query(
    `INSERT INTO public.delivery_ml_data (delivery_id, estimated_delivery_date, raw_shipment) VALUES ($1, $2, $3::jsonb)`,
    [id, MANANA_10, JSON.stringify({ shipping_option: { estimated_delivery_time: eta } })]
  );
  const out = await svc.dispatchTurbo(db, { deliveryId: id }, d);
  assert.equal(out.scheduled, true, "queda programado para mañana");
  return { routeId: out.route.id, deliveryId: id };
}

async function setup(db) {
  // La base de prueba puede tener choferes habilitados: dentro de la transacción quedan afuera.
  await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
  await cfg.updateConfig(db, {
    active: true, radius_km: 8, rings: [RING8, RING8], position_max_age_minutes: 10, store_driver_radius_km: 8,
    store_offer_timeout_seconds: null, max_turbos_morning: 3, max_turbos_other: 3, scheduled_offer_at: "08:30",
  });
  await cfg.replaceWindows(db, [{ weekday: 4, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" }]);
  const store = await mkStore(db);
  const K = await mkDriver(db); // asignado 1
  const L = await mkDriver(db); // asignado 2
  const X = await mkDriver(db, { pos: { latitude: -34.605, longitude: -58.40 } }); // ajeno a la tienda, cerca
  await storeDrivers.replaceForStore(db, store, [K.id, L.id], { actor: "test" });
  return { store, K, L, X };
}

const routeOf = async (db, routeId) => (await db.query(`SELECT status, driver_id::int AS driver_id FROM public.routes WHERE id = $1`, [routeId])).rows[0];
const offersTo = async (db, routeId, driverId) => (await db.query(`SELECT source, response FROM public.route_offers WHERE route_id = $1 AND driver_id = $2`, [routeId, driverId])).rows;
const sees = async (db, driverId, routeId, d) => (await svc.availableScheduled(db, driverId, d)).some((t) => t.route_id === routeId);

test("límite exacto: 09:00 de Buenos Aires del día del servicio (12:00 UTC); a las 08:59:59 sigue la prioridad", () => {
  assert.equal(svc.STORE_PRIORITY_UNTIL, "09:00");
  assert.equal(svc.storePriorityActive("2026-09-25", at("2026-09-25T08:59:59-03:00"), TZ), true);
  assert.equal(svc.storePriorityActive("2026-09-25", at("2026-09-25T11:59:59.999Z"), TZ), true);
  assert.equal(svc.storePriorityActive("2026-09-25", at("2026-09-25T12:00:00Z"), TZ), false, "09:00 en punto ya es libre");
  assert.equal(svc.storePriorityActive("2026-09-25", at("2026-09-25T09:00:00-03:00"), TZ), false);
  // La noche anterior (en UTC ya es el día 25) sigue siendo antes del límite.
  assert.equal(svc.storePriorityActive("2026-09-25", at("2026-09-24T23:30:00-03:00"), TZ), true);
  // Solo bloquea a un ajeno de una tienda con asignados, antes del límite.
  const base = { day: "2026-09-25", now: at("2026-09-25T08:00:00-03:00"), tz: TZ };
  assert.equal(svc.storePriorityBlocks({ ...base, hasDrivers: true, mine: false }), true);
  assert.equal(svc.storePriorityBlocks({ ...base, hasDrivers: true, mine: true }), false);
  assert.equal(svc.storePriorityBlocks({ ...base, hasDrivers: false, mine: false }), false);
  assert.equal(svc.storePriorityBlocks({ ...base, now: at("2026-09-25T09:00:00-03:00"), hasDrivers: true, mine: false }), false);
});

test("asignado: lo ve y lo toma antes de las 09:00 (por «Lo tomo» o aceptando la oferta de la tienda)", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    const b = await programado(db, f.store, d);
    assert.equal(await sees(db, f.K.id, a.routeId, d), true);
    const r = await svc.claimScheduled(db, a.routeId, f.K.id, when(d, at("2026-09-24T22:00:00-03:00")));
    assert.equal(r.route.driver_id, f.K.id);
    const acc = await svc.acceptOffer(db, b.routeId, f.L.id, when(d, at("2026-09-24T22:05:00-03:00")));
    assert.equal(acc.route.driver_id, f.L.id);
  })
);

test("dos asignados con la misma prioridad: el primero que acepta se lo queda; el otro recibe TAKEN", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    // Los dos tienen la misma oferta de la tienda (ring 0, STORE).
    assert.deepEqual((await offersTo(db, a.routeId, f.K.id)).map((o) => o.source), ["STORE"]);
    assert.deepEqual((await offersTo(db, a.routeId, f.L.id)).map((o) => o.source), ["STORE"]);
    await svc.acceptOffer(db, a.routeId, f.L.id, when(d, at("2026-09-24T20:00:00-03:00")));
    await assert.rejects(() => svc.acceptOffer(db, a.routeId, f.K.id, when(d, at("2026-09-24T20:00:01-03:00"))), (e) => e.code === "TAKEN");
    await assert.rejects(() => svc.claimScheduled(db, a.routeId, f.K.id, when(d, at("2026-09-24T20:00:02-03:00"))), (e) => e.code === "TAKEN");
    assert.equal((await routeOf(db, a.routeId)).driver_id, f.L.id);
  })
);

test("ajeno a la tienda: no lo ve y «Lo tomo» da 409 STORE_PRIORITY, sin crear oferta ni tocar el recorrido", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    for (const now of [T0, at("2026-09-24T23:59:00-03:00")]) {
      assert.equal(await sees(db, f.X.id, a.routeId, when(d, now)), false);
      await assert.rejects(() => svc.claimScheduled(db, a.routeId, f.X.id, when(d, now)),
        (e) => e.statusCode === 409 && e.code === "STORE_PRIORITY" && /choferes de la tienda hasta las 09:00/.test(e.message));
    }
    assert.deepEqual(await offersTo(db, a.routeId, f.X.id), []);
    assert.deepEqual(await routeOf(db, a.routeId), { status: "PLANNED", driver_id: null });
    // Sin oferta tampoco puede aceptarlo por el otro camino.
    await assert.rejects(() => svc.acceptOffer(db, a.routeId, f.X.id, d), (e) => e.code === "NOT_OFFERED");
    // Los asignados lo siguen pudiendo tomar.
    assert.equal(await sees(db, f.K.id, a.routeId, d), true);
  })
);

test("desde las 09:00 del día del servicio, si sigue disponible, lo toma otro chofer elegible", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    await assert.rejects(() => svc.claimScheduled(db, a.routeId, f.X.id, d), (e) => e.code === "STORE_PRIORITY");
    // Los asignados no tienen posición: a las 09:00 el despacho va a los cercanos.
    const nueve = at("2026-09-25T09:00:00-03:00");
    const t = await svc.tick(db, { ...when(d, nueve), onlyRouteIds: [a.routeId] });
    assert.equal(t.scheduledActivated, 1);
    assert.deepEqual((await offersTo(db, a.routeId, f.X.id)).map((o) => [o.source, o.response]), [["NEAREST", null]]);
    const acc = await svc.acceptOffer(db, a.routeId, f.X.id, when(d, at("2026-09-25T09:00:30-03:00")));
    assert.equal(acc.route.driver_id, f.X.id);
  })
);

test("tienda sin choferes asignados (o con todos dados de baja): sin exclusividad", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const libre = await mkStore(db);
    const a = await programado(db, libre, d);
    assert.equal(await sees(db, f.X.id, a.routeId, d), true);
    assert.equal((await svc.claimScheduled(db, a.routeId, f.X.id, d)).route.driver_id, f.X.id);
    // Los asignados de la tienda dejan de estar habilitados: ya no hay a quién reservárselo.
    const b = await programado(db, f.store, d);
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE id = ANY($1::int[])`, [[f.K.id, f.L.id]]);
    assert.equal(await sees(db, f.X.id, b.routeId, d), true);
    assert.equal((await svc.claimScheduled(db, b.routeId, f.X.id, d)).route.driver_id, f.X.id);
  })
);

test("asignación manual de coordinación: funciona igual durante la prioridad", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    const m = await svc.assignManual(db, { deliveryId: a.deliveryId, driverId: f.X.id, expectedDriverId: null }, { ...d, actor: "coordinador" });
    assert.equal(m.route.driver_id, f.X.id);
    assert.equal((await routeOf(db, a.routeId)).driver_id, f.X.id);
  })
);

test("la lista y «Lo tomo» aplican la misma política: lo que se ve se puede tomar, y lo que no se ve da 409", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const libre = await mkStore(db);
    const cases = [
      { driver: f.X, store: f.store },
      { driver: f.K, store: f.store },
      { driver: f.X, store: libre },
    ];
    for (const c of cases) {
      const a = await programado(db, c.store, d);
      const visible = await sees(db, c.driver.id, a.routeId, d);
      const took = await svc.claimScheduled(db, a.routeId, c.driver.id, d).then(() => true, (e) => {
        assert.equal(e.code, "STORE_PRIORITY");
        return false;
      });
      assert.equal(took, visible, `chofer ${c.driver.id}, tienda ${c.store}: ve=${visible}, toma=${took}`);
    }
  })
);

/* ===== Alternativa A: la salida de las 08:30 espera a las 09:00 en las tiendas con asignados ===== */

const dispatchStatus = async (db, routeId) => (await db.query(`SELECT status FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0].status;
const tickAt = (db, d, iso, ids) => svc.tick(db, { ...when(d, at(iso)), onlyRouteIds: ids });

test("08:30 con asignados: no sale; las ofertas de todos los asignados siguen vivas hasta las 09:00 y el ajeno no recibe nada", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    for (const hora of ["2026-09-25T08:30:00-03:00", "2026-09-25T08:45:00-03:00", "2026-09-25T08:59:59-03:00"]) {
      const t = await tickAt(db, d, hora, [a.routeId]);
      assert.equal(t.scheduledActivated, 0, `a las ${hora} todavía es de la tienda`);
    }
    assert.equal(await dispatchStatus(db, a.routeId), "SCHEDULED");
    const vivas = (await db.query(`SELECT driver_id::int AS driver_id, source, response, expires_at FROM public.route_offers WHERE route_id = $1 ORDER BY driver_id`, [a.routeId])).rows;
    assert.deepEqual(vivas.map((o) => [o.driver_id, o.source, o.response]), [[f.K.id, "STORE", null], [f.L.id, "STORE", null]].sort((x, y) => x[0] - y[0]));
    assert.ok(vivas.every((o) => new Date(o.expires_at).toISOString() === at("2026-09-25T09:00:00-03:00").toISOString()), "vencen a las 09:00");
    assert.deepEqual(await offersTo(db, a.routeId, f.X.id), [], "el ajeno no recibe oferta automática");
    // Un asignado la acepta a las 08:50, todavía dentro de la prioridad.
    const acc = await svc.acceptOffer(db, a.routeId, f.K.id, when(d, at("2026-09-25T08:50:00-03:00")));
    assert.equal(acc.route.driver_id, f.K.id);
    await assert.rejects(() => svc.acceptOffer(db, a.routeId, f.L.id, when(d, at("2026-09-25T08:50:01-03:00"))), (e) => e.code === "TAKEN");
  })
);

test("aceptado por un asignado antes: a las 09:00 no se vuelve a despachar", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const a = await programado(db, f.store, d);
    await svc.acceptOffer(db, a.routeId, f.L.id, d);
    const t = await tickAt(db, d, "2026-09-25T09:00:00-03:00", [a.routeId]);
    assert.equal(t.scheduledActivated, 0);
    assert.equal((await routeOf(db, a.routeId)).driver_id, f.L.id);
    assert.deepEqual(await offersTo(db, a.routeId, f.X.id), []);
  })
);

test("tienda sin asignados: sigue saliendo a las 08:30 y la vista dice 08:30; con asignados dice 09:00", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const libre = await mkStore(db);
    const a = await programado(db, libre, d);
    const b = await programado(db, f.store, d);
    const today = require("../current/turbo/turboTodayService");
    const filas = (await today.listToday(db, {}, { now: () => T0, tz: TZ })).turbos;
    assert.match(filas.find((x) => x.delivery_id === a.deliveryId).detalle, /sale a ofrecerse a las 08:30$/);
    assert.match(filas.find((x) => x.delivery_id === b.deliveryId).detalle, /sale a ofrecerse a las 09:00$/);
    const t = await tickAt(db, d, "2026-09-25T08:30:00-03:00", [a.routeId, b.routeId]);
    assert.equal(t.scheduledActivated, 1, "solo el de la tienda sin asignados");
    assert.equal(await dispatchStatus(db, a.routeId), "OFFERING");
    assert.deepEqual((await offersTo(db, a.routeId, f.X.id)).map((o) => o.source), ["NEAREST"]);
    assert.equal(await dispatchStatus(db, b.routeId), "SCHEDULED");
  })
);
