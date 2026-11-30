// Lotes y Turbos de mañana (etapa 3) contra un Postgres REAL (el del
// ambiente de prueba, con la migración aplicada): cualquier chofer toma antes
// un programado; a la hora de salida, los que nadie tomó de una tienda se
// ofrecen como un lote que se acepta entero y que, si nadie lo toma, se parte.
// Cada prueba corre en una transacción que se deshace al final. Valhalla se
// reemplaza por una matriz fija (deps.streetMatrix).
//
// Se saltea si no hay TEST_PG_* en el ambiente (ver turbo-db.integration.test.js).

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
const groups = require("../current/turbo/turboGroupService");
const cfg = require("../current/turbo/turboConfigService");
const routes = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const lotes = require("../current/turbo/turboLoteService");
const storeDrivers = require("../current/turbo/storeTurboDriversService");

const TZ = "America/Argentina/Buenos_Aires";
const T0 = new Date("2026-09-24T09:31:00-03:00"); // jueves, franja 09-10 → vence 12:00
const secs = (n) => new Date(T0.getTime() + n * 1000);

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

// Valhalla falso: `minutes` entre cualquier par de puntos distintos.
const matrixOf = (minutes) => async (points) => ({ seconds: points.map((_, i) => points.map((__, j) => (i === j ? 0 : minutes * 60))) });
function fakeDeps({ now = T0, minutes = 5 } = {}) {
  const sent = [], admin = [];
  return {
    sent, admin, now, tz: TZ, streetMatrix: matrixOf(minutes),
    notify: async (userId, msg) => { sent.push({ userId, ...msg }); },
    notifyAdmins: async (msg) => { admin.push(msg); },
  };
}
const depsAt = (d, n) => ({ ...d, now: secs(n) });

let seq = 0;
const uniq = () => `${Date.now().toString(36)}l${(seq++).toString(36)}`;

async function mkDriver(db, pos) {
  const u = uniq();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [`turbo_${u}`, `turbo_${u}@test.local`]
  )).rows[0].id;
  const driver = (await db.query(
    `INSERT INTO public.driver_data (user_id, vehiculo, active, turbo_enabled) VALUES ($1, 'Moto', true, true) RETURNING id::int AS id`, [user]
  )).rows[0].id;
  await db.query(
    `INSERT INTO legacy.driver_status (username, available, turbo_active, updated_at) VALUES ($1, true, true, NOW())
     ON CONFLICT (username) DO UPDATE SET turbo_active = EXCLUDED.turbo_active`,
    [`turbo_${u}`]
  );
  await db.query(
    `INSERT INTO public.driver_positions (driver_id, latitude, longitude, recorded_at, received_at, source) VALUES ($1, $2, $3, NOW(), NOW(), 'test')`,
    [driver, pos.latitude, pos.longitude]
  );
  return { id: driver, user_id: user, username: `turbo_${u}` };
}

const mkStore = async (db, lat = -34.60) => (await db.query(
  `INSERT INTO public.store_data (nombre_fantasia, direccion, latitude, longitude, active) VALUES ($1, 'Av. Siempreviva 742', $2, -58.40, true) RETURNING id::int AS id`,
  [`Tienda grupo ${uniq()}`, lat]
)).rows[0].id;

async function mkDelivery(db, storeId, purchaseAt = T0) {
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal, delivery_latitude, delivery_longitude, tipo_envio, is_turbo, tracking, ml_created_at)
     VALUES ($1, 'Comprador', 'Calle Falsa 123', '1425', -34.61, -58.41, 'flex', true, $2, $3) RETURNING id::int AS id`,
    [storeId, 91000000000 + Math.floor(Math.random() * 1e9), purchaseAt]
  )).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, ops_status) VALUES ($1, 'Entered', $2, 'ENTERED')`, [id, purchaseAt]);
  return id;
}

async function setup(db) {
  await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
  const ring = { radius_km: 8, ring_size: 3, offer_timeout_seconds: 60 };
  await cfg.updateConfig(db, {
    active: true, radius_km: 8, rings: [ring, ring], position_max_age_minutes: 10, store_driver_radius_km: 8, store_offer_timeout_seconds: null,
    max_turbos_morning: 10, max_turbos_other: 5, morning_until: "13:00", pickup_minutes: 10, dropoff_minutes: 5, plan_margin_minutes: 10,
  });
  await cfg.replaceWindows(db, [
    { weekday: 4, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" },
    { weekday: 4, starts_at: "10:00", ends_at: "11:00", deliver_by: "13:00" },
  ]);
  const store = await mkStore(db);
  const store2 = await mkStore(db, -34.605);
  const A = await mkDriver(db, { latitude: -34.601, longitude: -58.40 }); // el más cercano
  const B = await mkDriver(db, { latitude: -34.62, longitude: -58.40 });
  return { store, store2, A, B };
}

const groupOf = async (db, routeId) => (await db.query(`SELECT turbo_group_id::int AS g FROM public.routes WHERE id = $1`, [routeId])).rows[0].g;
// Un Turbo nuevo de la tienda que A acepta (A es el más cercano: le llega la oferta).
async function dispatchAndAccept(db, d, storeId, driver, n) {
  const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, storeId) }, depsAt(d, n));
  assert.ok(out.offers.some((o) => o.driver_id === driver.id), `se le ofrece a ${driver.username}: ${JSON.stringify(out.offers.map((o) => o.driver_id))}`);
  const acc = await svc.acceptOffer(db, out.route.id, driver.id, depsAt(d, n + 1));
  return { routeId: out.route.id, deliveryId: out.dispatch?.delivery_id ?? null, acc };
}
// Una oferta del anillo puesta a mano: para probar el «Acepto» de alguien al que el filtro ya no le ofrecería.
const forceOffer = (db, routeId, driverId, n) => db.query(
  `INSERT INTO public.route_offers (route_id, driver_id, ring, distance_km, offered_at, expires_at, source) VALUES ($1, $2, 1, 1, $3, $4, 'NEAREST')
   ON CONFLICT (route_id, driver_id) DO UPDATE SET response = NULL, expires_at = EXCLUDED.expires_at`,
  [routeId, driverId, secs(n), secs(n + 60)]
);


// La promesa como la guarda el poller (ver turbo-db.integration.test.js).
async function setPromise(db, deliveryId, start, end = null) {
  const eta = { type: "known_frame", date: start, ...(end ? { offset: { date: end } } : {}) };
  await db.query(
    `INSERT INTO public.delivery_ml_data (delivery_id, estimated_delivery_date, raw_shipment) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (delivery_id) DO UPDATE SET estimated_delivery_date = EXCLUDED.estimated_delivery_date, raw_shipment = EXCLUDED.raw_shipment`,
    [deliveryId, start, JSON.stringify({ shipping_option: { estimated_delivery_time: eta } })]
  );
}
// Mañana (25-sep) a las 08:31: ya salieron los programados (08:30).
const MANANA = new Date("2026-09-25T08:31:00-03:00");
// Los de una tienda con choferes asignados salen al terminar su prioridad (09:00).
const SALIDA_TIENDA = new Date("2026-09-25T09:01:00-03:00");
const at = (base, min) => new Date(base.getTime() + min * 60_000);
// Programados de mañana de la tienda, de 10 a 12 (o la franja que se pida).
async function programados(db, d, storeId, n, { desde = "10:00", hasta = "12:00" } = {}) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const deliveryId = await mkDelivery(db, storeId);
    await setPromise(db, deliveryId, `2026-09-25T${desde}:00-03:00`, `2026-09-25T${hasta}:00-03:00`);
    const out = await svc.dispatchTurbo(db, { deliveryId }, depsAt(d, i));
    assert.equal(out.scheduled, true);
    ids.push(out.route.id);
  }
  return ids;
}
const groupRow = async (db, id) => (await db.query(`SELECT kind, status, driver_id::int AS driver_id FROM public.turbo_groups WHERE id = $1`, [id])).rows[0];
const loteDe = async (db, routeId) => (await db.query(
  `SELECT g.id::int AS id FROM public.routes r JOIN public.turbo_groups g ON g.id = r.turbo_group_id WHERE r.id = $1 AND g.kind = 'LOTE'`, [routeId]
)).rows[0]?.id ?? null;

test("Turbos de mañana: cualquier chofer habilitado lo ve y lo toma antes; el segundo, ya no", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const [ruta] = await programados(db, d, f.store, 1);
    const vistos = await svc.availableScheduled(db, f.B.id, d);
    assert.ok(vistos.some((t) => t.route_id === ruta && t.scheduled_date === "2026-09-25"), "B lo ve en «Turbos de mañana»");
    const r = await svc.claimScheduled(db, ruta, f.B.id, depsAt(d, 10));
    assert.equal(r.route.driver_id, f.B.id);
    assert.equal(r.route.scheduled_date, "2026-09-25", "queda para el día prometido");
    assert.ok(r.group_id, "y en un grupo de ese día");
    assert.equal((await db.query(`SELECT status FROM public.turbo_dispatches WHERE route_id = $1`, [ruta])).rows[0].status, "ASSIGNED");
    assert.ok(!(await svc.availableScheduled(db, f.A.id, d)).some((t) => t.route_id === ruta), "tomado, ya no sale para los demás");
    await assert.rejects(() => svc.claimScheduled(db, ruta, f.A.id, depsAt(d, 20)), (e) => e.code === "TAKEN");
    // Uno sin habilitar no lo toma.
    const [otra] = await programados(db, d, f.store, 1);
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE id = $1`, [f.A.id]);
    await assert.rejects(() => svc.claimScheduled(db, otra, f.A.id, depsAt(d, 30)), (e) => e.code === "NOT_ENABLED" && /no estás habilitado/.test(e.message));
  })
);

test("lotes: a la hora de salida, los programados de una tienda se ofrecen juntos al chofer de la tienda y se aceptan enteros", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await storeDrivers.replaceForStore(db, f.store, [f.A.id], { actor: "test" });
    const d = fakeDeps();
    const rutas = await programados(db, d, f.store, 3);
    // Antes de las 09:00 no sale nada: ni a las 08:30 (la tienda tiene chofer asignado, sigue su prioridad).
    await svc.tick(db, { ...d, now: new Date("2026-09-25T08:00:00-03:00"), onlyRouteIds: rutas });
    assert.equal(await loteDe(db, rutas[0]), null);
    await svc.tick(db, { ...d, now: MANANA, onlyRouteIds: rutas });
    assert.equal(await loteDe(db, rutas[0]), null, "a las 08:31 todavía es de la tienda");
    const t = await svc.tick(db, { ...d, now: SALIDA_TIENDA, onlyRouteIds: rutas });
    assert.equal(t.lotesCreated, 1);
    const lote = await loteDe(db, rutas[0]);
    assert.ok(lote);
    assert.deepEqual(await groupRow(db, lote), { kind: "LOTE", status: "OFFERING", driver_id: null });
    for (const r of rutas) assert.equal(await loteDe(db, r), lote, "los tres en el mismo lote");
    const ofertas = await svc.pendingOffersFor(db, f.A.id, { now: at(SALIDA_TIENDA, 0.2) });
    assert.deepEqual(ofertas.map((o) => o.group_id), [lote, lote, lote], "al chofer de la tienda, una oferta por Turbo con el lote");
    assert.ok(d.sent.some((m) => m.userId === f.A.user_id && m.title === "Lote de 3 Turbos"), "un solo aviso: «Lote de 3 Turbos»");
    // De a uno, no.
    await assert.rejects(() => svc.acceptOffer(db, rutas[0], f.A.id, { ...d, now: at(SALIDA_TIENDA, 0.3) }), (e) => e.code === "LOTE");
    // A otro (sin oferta), no.
    await assert.rejects(() => lotes.acceptLote(db, lote, f.B.id, { ...d, now: at(SALIDA_TIENDA, 0.4) }), (e) => e.code === "NOT_OFFERED");
    // Dentro del plazo de la oferta (60 s, el del chofer de la tienda).
    const acc = await lotes.acceptLote(db, lote, f.A.id, { ...d, now: at(SALIDA_TIENDA, 0.5) });
    assert.equal(acc.group.driver_id, f.A.id);
    assert.equal(acc.group.turbos.length, 3);
    assert.ok(acc.group.turbos.every((x) => x.route_status === "ASSIGNED"));
    assert.deepEqual(await groupRow(db, lote), { kind: "LOTE", status: "OPEN", driver_id: f.A.id });
    // Ya es un grupo de A: lo ve en sus grupos.
    const mine = await groups.groupsForDriver(db, f.A.id, "2026-09-25", { ...d, now: at(SALIDA_TIENDA, 3) });
    assert.deepEqual(mine.groups.map((g) => g.id), [lote]);
  })
);

test("lote rechazado: pasa al anillo siguiente; si nadie lo toma en 10 minutos, se parte y cada Turbo sigue solo", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await storeDrivers.replaceForStore(db, f.store, [f.A.id], { actor: "test" });
    const d = fakeDeps();
    const rutas = await programados(db, d, f.store, 2);
    await svc.tick(db, { ...d, now: SALIDA_TIENDA, onlyRouteIds: rutas });
    const lote = await loteDe(db, rutas[0]);
    await lotes.declineLote(db, lote, f.A.id, { ...d, now: at(SALIDA_TIENDA, 1) });
    const deB = await svc.pendingOffersFor(db, f.B.id, { now: at(SALIDA_TIENDA, 2) });
    assert.deepEqual(deB.map((o) => o.group_id), [lote, lote], "rechazado por el de la tienda, va al anillo de cercanía (B)");
    // Pasan 10 minutos sin respuesta: se parte.
    const t = await svc.tick(db, { ...d, now: at(SALIDA_TIENDA, 11), onlyRouteIds: rutas });
    assert.equal(t.lotesSplit, 1);
    assert.equal((await groupRow(db, lote)).status, "SPLIT");
    for (const r of rutas) {
      assert.equal(await loteDe(db, r), null, "sin lote");
      const o = (await db.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE group_id IS NULL)::int AS solas FROM public.route_offers WHERE route_id = $1 AND response IS NULL`, [r])).rows[0];
      assert.ok(o.n >= 1 && o.n === o.solas, `el #${r} se ofrece solo (${JSON.stringify(o)})`);
    }
    // Y se acepta de a uno, como siempre.
    const una = (await svc.pendingOffersFor(db, f.A.id, { now: at(SALIDA_TIENDA, 12) }))[0] ?? (await svc.pendingOffersFor(db, f.B.id, { now: at(SALIDA_TIENDA, 12) }))[0];
    assert.ok(una && una.group_id == null);
  })
);

test("lote: un Turbo que se cancela sale del lote; si queda uno solo, se parte", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await storeDrivers.replaceForStore(db, f.store, [f.A.id], { actor: "test" });
    const d = fakeDeps();
    const rutas = await programados(db, d, f.store, 2);
    await svc.tick(db, { ...d, now: SALIDA_TIENDA, onlyRouteIds: rutas });
    const lote = await loteDe(db, rutas[0]);
    const dl = (await db.query(`SELECT delivery_id::int AS id FROM public.turbo_dispatches WHERE route_id = $1`, [rutas[1]])).rows[0].id;
    await ops.reconcileFromProvider(db, dl, "cancelled");
    await svc.tick(db, { ...d, now: at(SALIDA_TIENDA, 1), onlyRouteIds: rutas });
    assert.equal((await groupRow(db, lote)).status, "SPLIT");
    assert.equal(await loteDe(db, rutas[0]), null);
  })
);

test("lotes apagados: a la hora de salida cada programado sale solo, como antes", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await cfg.updateConfig(db, { lote_enabled: false });
    const d = fakeDeps();
    const rutas = await programados(db, d, f.store, 2);
    const t = await svc.tick(db, { ...d, now: MANANA, onlyRouteIds: rutas });
    assert.equal(t.lotesCreated, 0);
    for (const r of rutas) assert.equal(await loteDe(db, r), null);
  })
);

test.after(async () => { await pool?.end(); });
