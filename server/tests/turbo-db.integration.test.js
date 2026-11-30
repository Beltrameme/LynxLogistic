// Turbo automático contra un Postgres REAL (el del ambiente de prueba, con
// la migración aplicada). Cada prueba corre en una transacción que se
// deshace al final y arma sus propios choferes, tienda y envíos: no asume
// nada del estado previo de la base.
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

const svc = require("../current/turbo/turboDispatchService");
const storeDrivers = require("../current/turbo/storeTurboDriversService");
const cfg = require("../current/turbo/turboConfigService");
const routes = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const today = require("../current/turbo/turboTodayService");
const liveSvc = require("../current/turbo/turboLiveService");
const locations = require("../current/driver/locationService");

const TZ = "America/Argentina/Buenos_Aires";
const T0 = new Date("2026-09-24T09:31:00-03:00"); // jueves, dentro de la franja 09-10
const secs = (n) => new Date(T0.getTime() + n * 1000);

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

// Avisos falsos: acumulan lo que se mandó.
function fakeDeps(now = T0) {
  const sent = [], admin = [];
  return {
    sent, admin, now, tz: TZ,
    notify: async (userId, msg) => { sent.push({ userId, ...msg }); },
    notifyAdmins: async (msg) => { admin.push(msg); },
    at: (n) => ({ ...arguments[0], now: secs(n) }),
  };
}
const depsAt = (d, n) => ({ ...d, now: secs(n) });
// La base es compartida y puede tener despachos reales en curso: cada prueba
// acota el tick a sus propios recorridos.
const tickOn = (db, d, n, ids) => svc.tick(db, { ...depsAt(d, n), onlyRouteIds: ids });

let seq = 0;
const uniq = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

const STORE = { latitude: -34.60, longitude: -58.40 };
// Dos anillos iguales de 8 km: el comportamiento de antes de tener anillos configurables.
const RING8 = { radius_km: 8, ring_size: 3, offer_timeout_seconds: 60 };

async function mkDriver(db, { enabled = true, active = true, pos = null, ageSec = 0 } = {}) {
  const u = uniq();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [`turbo_${u}`, `turbo_${u}@test.local`]
  )).rows[0].id;
  const driver = (await db.query(
    `INSERT INTO public.driver_data (user_id, vehiculo, active, turbo_enabled) VALUES ($1, 'Moto', true, $2) RETURNING id::int AS id`,
    [user, enabled]
  )).rows[0].id;
  await db.query(
    `INSERT INTO legacy.driver_status (username, available, turbo_active, updated_at) VALUES ($1, true, $2, NOW())
     ON CONFLICT (username) DO UPDATE SET turbo_active = EXCLUDED.turbo_active`,
    [`turbo_${u}`, active]
  );
  if (pos) {
    await db.query(
      `INSERT INTO public.driver_positions (driver_id, latitude, longitude, recorded_at, received_at, source) VALUES ($1, $2, $3, NOW() - ($4 * INTERVAL '1 second'), NOW(), 'test')`,
      [driver, pos.latitude, pos.longitude, ageSec]
    );
  }
  return { id: driver, user_id: user, username: `turbo_${u}` };
}

async function mkStore(db, coords = STORE) {
  return (await db.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, latitude, longitude, active) VALUES ($1, 'Av. Siempreviva 742', $2, $3, true) RETURNING id::int AS id`,
    [`Tienda turbo ${uniq()}`, coords?.latitude ?? null, coords?.longitude ?? null]
  )).rows[0].id;
}

async function mkDelivery(db, storeId, { turbo = true, coords = { latitude: -34.61, longitude: -58.40 }, purchaseAt = T0 } = {}) {
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal, delivery_latitude, delivery_longitude, tipo_envio, is_turbo, tracking, ml_created_at)
     VALUES ($1, 'Comprador', 'Calle Falsa 123', '1425', $2, $3, 'flex', $4, $5, $6) RETURNING id::int AS id`,
    [storeId, coords?.latitude ?? null, coords?.longitude ?? null, turbo, 90000000000 + Math.floor(Math.random() * 1e9), purchaseAt]
  )).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, ops_status) VALUES ($1, 'Entered', $2, 'ENTERED')`, [id, purchaseAt]);
  return id;
}

async function setup(db) {
  // La base es compartida y puede tener choferes reales habilitados y activos
  // (el ambiente de prueba, o alguien probando la app): dentro de la
  // transacción, que se deshace, los sacamos del juego para que los anillos
  // sean solo los de esta prueba.
  await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
  // Tope de 1 Turbo por chofer: como antes de los grupos, uno a la vez. Las
  // pruebas de grupos lo suben.
  await cfg.updateConfig(db, { active: true, radius_km: 8, rings: [RING8, RING8], position_max_age_minutes: 10, store_driver_radius_km: 8, store_offer_timeout_seconds: null, max_turbos_morning: 1, max_turbos_other: 1 });
  await cfg.replaceWindows(db, [
    { weekday: 4, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" },
    { weekday: 4, starts_at: "10:00", ends_at: "11:00", deliver_by: "13:00" },
  ]);
  const store = await mkStore(db);
  const A = await mkDriver(db, { pos: { latitude: -34.605, longitude: -58.40 } });               // ~0.6 km
  const B = await mkDriver(db, { pos: { latitude: -34.61, longitude: -58.40 } });                // ~1.1 km
  const C = await mkDriver(db, { pos: { latitude: -34.62, longitude: -58.40 } });                // ~2.2 km
  const D = await mkDriver(db, { pos: { latitude: -34.63, longitude: -58.40 } });                // ~3.3 km → anillo 2
  const E = await mkDriver(db, { enabled: false, pos: { latitude: -34.601, longitude: -58.40 } }); // no habilitado
  const F = await mkDriver(db, { pos: { latitude: -34.602, longitude: -58.40 }, ageSec: 30 * 60 }); // posición vieja
  const G = await mkDriver(db, { active: false, pos: { latitude: -34.603, longitude: -58.40 } });  // interruptor apagado
  return { store, A, B, C, D, E, F, G };
}

const offersOf = async (db, routeId) => (await db.query(`SELECT driver_id::int AS driver_id, ring, source, response FROM public.route_offers WHERE route_id = $1 ORDER BY ring, distance_km`, [routeId])).rows;
const dispatchOf = async (db, routeId) => (await db.query(`SELECT status, ring FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0];
const routeOf = async (db, routeId) => (await db.query(`SELECT status, driver_id::int AS driver_id FROM public.routes WHERE id = $1`, [routeId])).rows[0];
const warningsOf = async (db, routeId) => (await db.query(`SELECT warnings FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0].warnings;
// Recibe Turbos: habilitado y con lugar en el tope (las pruebas son de la mañana).
const isEligible = async (db, driverId, today = null) => {
  const c = await cfg.getConfig(db);
  return (await svc.eligibleDrivers(db, { today })).some((e) => e.driver_id === driverId && svc.underCap(e, c, "morning", TZ));
};
// El cierre lo informa el proveedor (poller de Mercado Libre o LightData), con
// la hora real; `closedAgo` la corre para atrás respecto del reloj de la prueba.
const closedAgo = (db, deliveryId, minutes) =>
  db.query(`UPDATE public.delivery_status SET ops_status_at = $2 WHERE delivery_id = $1`, [deliveryId, new Date(T0.getTime() - minutes * 60_000)]);

test("configuración: rangos, franjas y sugerencia", { skip }, () =>
  tx(async (db) => {
    const c = await cfg.updateConfig(db, { radius_km: 7, rings: [{ radius_km: 3, ring_size: 3, offer_timeout_seconds: 45 }, { radius_km: 5, ring_size: 4, offer_timeout_seconds: 30 }] });
    assert.equal(c.radius_km, 7);
    assert.deepEqual(c.rings, [{ radius_km: 3, ring_size: 3, offer_timeout_seconds: 45 }, { radius_km: 5, ring_size: 4, offer_timeout_seconds: 30 }]);
    await assert.rejects(() => cfg.updateConfig(db, { rings: [{ radius_km: 3, ring_size: 0, offer_timeout_seconds: 60 }] }), /anillo 1: choferes fuera de rango/);
    await assert.rejects(() => cfg.updateConfig(db, { rings: [{ radius_km: 5, ring_size: 3, offer_timeout_seconds: 60 }, { radius_km: 3, ring_size: 3, offer_timeout_seconds: 60 }] }), /del más chico al más grande/);
    await assert.rejects(() => cfg.updateConfig(db, { rings: [] }), /entre 1 y 5 anillos/);
    await assert.rejects(() => cfg.updateConfig(db, { ring_size: 3 }), /campo desconocido/);
    await assert.rejects(() => cfg.updateConfig(db, { foo: 1 }), /campo desconocido/);
    await assert.rejects(() => cfg.replaceWindows(db, [{ weekday: 1, starts_at: "09:00", ends_at: "10:00", deliver_by: "08:00" }]), /no puede cruzar la medianoche/);
    const w = await cfg.replaceWindows(db, [{ weekday: 1, starts_at: "09:00", ends_at: "10:00", deliver_by: "12:00" }]);
    assert.equal(w.length, 1);
    assert.equal(w[0].deliver_by, "12:00");
    const s = await cfg.windowSuggestion(db, "10:00");
    assert.equal(s.deliver_by, "13:00");
  })
);

test("despacho: recorrido TURBO + ofertas a los 3 habilitados más cercanos; el primero que acepta se lo queda", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const deliveryId = await mkDelivery(db, f.store);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.equal(out.dispatched, true);
    assert.equal(out.route.type, "TURBO");
    assert.equal(out.route.status, "PLANNED");
    assert.equal(out.route.stops.length, 2);
    assert.equal(out.route.stops[0].type, "PICKUP");
    assert.equal(out.route.stops[1].deliveries[0].delivery_id, deliveryId);
    assert.deepEqual(out.offers.map((o) => o.driver_id), [f.A.id, f.B.id, f.C.id], "los 3 más cercanos, sin E (no habilitado), F (posición vieja) ni G (interruptor apagado)");
    assert.equal(d.sent.length, 3);
    assert.equal(d.sent[0].type, "TURBO_OFFER");
    assert.equal(d.sent[0].userId, f.A.user_id);
    assert.match(d.sent[0].body, /antes de 12:00/);
    const disp = await dispatchOf(db, out.route.id);
    assert.equal(disp.status, "OFFERING");
    assert.equal(disp.ring, 1);
    const dl = (await db.query(`SELECT deadline_at, distance_km, purchase_at FROM public.turbo_dispatches WHERE route_id = $1`, [out.route.id])).rows[0];
    assert.equal(new Date(dl.deadline_at).toISOString(), new Date("2026-09-24T12:00:00-03:00").toISOString());
    assert.ok(Number(dl.distance_km) > 1 && Number(dl.distance_km) < 1.3);

    // el chofer lo ve
    const mine = await svc.pendingOffersFor(db, f.B.id, d);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].route_id, out.route.id);
    assert.ok(mine[0].seconds_left > 0 && mine[0].seconds_left <= 60);

    // B acepta primero, después A llega tarde
    const acc = await svc.acceptOffer(db, out.route.id, f.B.id, depsAt(d, 10));
    assert.equal(acc.route.status, "ASSIGNED");
    assert.equal(acc.route.driver_id, f.B.id);
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 12)), (e) => e.code === "TAKEN");
    const offers = await offersOf(db, out.route.id);
    assert.deepEqual(offers.map((o) => o.response).sort(), ["ACCEPTED", "SUPERSEDED", "SUPERSEDED"]);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");
    assert.equal((await svc.pendingOffersFor(db, f.A.id, d)).length, 0);
    // el mismo envío no se despacha dos veces
    assert.equal((await svc.dispatchTurbo(db, { deliveryId }, d)).skipped, "ALREADY_DISPATCHED");
    // B ya tiene un turbo entre manos: no entra en el próximo anillo
    const deliveryId2 = await mkDelivery(db, f.store);
    const out2 = await svc.dispatchTurbo(db, { deliveryId: deliveryId2 }, depsAt(d, 20));
    assert.deepEqual(out2.offers.map((o) => o.driver_id), [f.A.id, f.C.id, f.D.id]);
  })
);

test("anillos: vencido el primero pasa al segundo; vencido el segundo escala a los coordinadores", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const deliveryId = await mkDelivery(db, f.store);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.equal(out.offers.length, 3);

    let t = await tickOn(db, d, 30, [out.route.id]);
    assert.equal(t.advanced, 0, "a los 30 s las ofertas siguen vivas");
    t = await tickOn(db, d, 61, [out.route.id]);
    assert.equal(t.advanced, 1);
    let disp = await dispatchOf(db, out.route.id);
    assert.equal(disp.ring, 2);
    assert.equal(disp.status, "OFFERING");
    let offers = await offersOf(db, out.route.id);
    assert.deepEqual(offers.filter((o) => o.ring === 1).map((o) => o.response), ["EXPIRED", "EXPIRED", "EXPIRED"]);
    assert.deepEqual(offers.filter((o) => o.ring === 2).map((o) => o.driver_id), [f.D.id], "el anillo 2 es el que quedaba");
    assert.equal(d.sent.length, 4);
    assert.equal(d.admin.length, 0);

    // D acepta a tiempo: listo
    const acc = await svc.acceptOffer(db, out.route.id, f.D.id, depsAt(d, 90));
    assert.equal(acc.route.driver_id, f.D.id);

    // otro turbo: nadie contesta nunca → escalado
    const deliveryId2 = await mkDelivery(db, f.store);
    const out2 = await svc.dispatchTurbo(db, { deliveryId: deliveryId2 }, depsAt(d, 100));
    assert.deepEqual(out2.offers.map((o) => o.driver_id), [f.A.id, f.B.id, f.C.id]);
    await tickOn(db, d, 161, [out.route.id, out2.route.id]);
    disp = await dispatchOf(db, out2.route.id);
    assert.equal(disp.status, "ESCALATED", "sin más candidatos (D está ocupado) escala directo");
    assert.equal(d.admin.length, 1);
    assert.equal(d.admin[0].title, "Turbo sin chofer");
    assert.equal(d.admin[0].data.routeId, out2.route.id);
    await assert.rejects(() => svc.acceptOffer(db, out2.route.id, f.A.id, depsAt(d, 170)), (e) => e.code === "NOT_OFFERING" || e.code === "EXPIRED");
    // el coordinador lo vuelve a ofrecer más tarde
    const re = await svc.reoffer(db, out2.route.id, depsAt(d, 400));
    assert.equal(re.offers.length, 3);
    assert.equal((await dispatchOf(db, out2.route.id)).status, "OFFERING");
  })
);

// El aviso falso "Turbo sin chofer" sobre un turbo ya aceptado: el job elige
// la rama con una lectura SIN candado y, si el chofer acepta en el medio, el
// `loadDispatch` con candado ya devuelve ASSIGNED. La carrera entre dos
// transacciones no se puede montar dentro de una sola (esta prueba corre en
// una que se deshace), asi que se reproduce el estado exacto que deja esa
// carrera y se llama a las mismas funciones que llama el job.
test("carrera: si el chofer acepta mientras el job avanza, no se escala ni se avisa", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const deliveryId = await mkDelivery(db, f.store);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    const routeId = out.route.id;

    // Llevarlo al ultimo anillo con todo vencido: el escenario donde el job
    // escalaria.
    await tickOn(db, d, 61, [routeId]);
    assert.equal((await dispatchOf(db, routeId)).ring, 2);

    // El chofer del anillo 2 acepta (esto deja recorrido ASSIGNED + despacho
    // ASSIGNED, igual que en produccion).
    await svc.acceptOffer(db, routeId, f.D.id, depsAt(d, 90));
    assert.equal((await dispatchOf(db, routeId)).status, "ASSIGNED");
    const avisosPrevios = d.admin.length;

    // Lo que hace el job con el valor viejo: el dispatch que le llega ya
    // viene ASSIGNED del SELECT con candado.
    const fresco = await svc.loadDispatch(db, routeId, { lock: true });
    assert.equal(fresco.status, "ASSIGNED");
    const r = await svc.advanceIfRingDone(db, fresco, depsAt(d, 121));
    assert.equal(r.advanced, false, "no hay nada que avanzar: ya tiene chofer");

    // Segunda cerradura: escalate directo tampoco debe pisar el estado.
    await svc.escalate(db, fresco, depsAt(d, 121), "RINGS_EXHAUSTED");

    const disp = await dispatchOf(db, routeId);
    assert.equal(disp.status, "ASSIGNED", "el despacho sigue asignado");
    assert.equal((await routeOf(db, routeId)).driver_id, f.D.id, "el recorrido conserva su chofer");
    assert.equal(d.admin.length, avisosPrevios, "no se avisa 'Turbo sin chofer' de un turbo que tiene chofer");
    assert.equal((await offersOf(db, routeId)).find((o) => o.driver_id === f.D.id).response, "ACCEPTED");

    // Y el tick completo, con el recorrido ya asignado, lo cierra sin avisar.
    const t = await tickOn(db, d, 150, [routeId]);
    assert.equal(t.checked, 0, "un despacho ASSIGNED ya no entra en el ciclo");
    assert.equal(d.admin.length, avisosPrevios);
  })
);

test("rechazos: si todo el anillo dice que no, sigue enseguida; una oferta vencida no se puede aceptar", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const deliveryId = await mkDelivery(db, f.store);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.declineOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    await svc.declineOffer(db, out.route.id, f.B.id, depsAt(d, 6));
    assert.equal((await dispatchOf(db, out.route.id)).ring, 1, "todavía queda C");
    const r = await svc.declineOffer(db, out.route.id, f.C.id, depsAt(d, 7));
    assert.equal(r.advanced, true);
    assert.equal((await dispatchOf(db, out.route.id)).ring, 2);
    await assert.rejects(() => svc.declineOffer(db, out.route.id, f.A.id, depsAt(d, 8)), (e) => e.code === "NOT_OFFERED");
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.D.id, depsAt(d, 200)), (e) => e.code === "EXPIRED");
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.E.id, depsAt(d, 9)), (e) => e.code === "NOT_OFFERED");
  })
);

test("asignación manual desde el panel cierra la oferta; cancelar el recorrido también", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    await routes.assignDriver(db, out.route.id, f.D.id, { actor: "admin" });
    const t = await tickOn(db, d, 5, [out.route.id]);
    assert.equal(t.closed, 1);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");
    assert.deepEqual((await offersOf(db, out.route.id)).map((o) => o.response), ["SUPERSEDED", "SUPERSEDED", "SUPERSEDED"]);

    const out2 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 10));
    await routes.transitionRoute(db, out2.route.id, "CANCELLED", { actor: "admin" });
    await tickOn(db, d, 15, [out.route.id, out2.route.id]);
    assert.equal((await dispatchOf(db, out2.route.id)).status, "CANCELLED");
    const list = await svc.listDispatches(db, {}, depsAt(d, 20));
    const mine = list.filter((x) => [out.route.id, out2.route.id].includes(x.route_id));
    assert.equal(mine.length, 2);
    assert.equal(mine.find((x) => x.route_id === out.route.id).driver_id, f.D.id);
    await assert.rejects(() => svc.listDispatches(db, { status: "NOPE" }), /status inválido/);
  })
);

test("carrera: asignado a mano (PUT) mientras se ofrece, el que acepta después recibe TAKEN; el elegido que tenía oferta, no", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    await routes.assignDriver(db, out.route.id, f.B.id, { actor: "coordinador" });
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5)), (e) => e.code === "TAKEN");
    assert.equal((await routeOf(db, out.route.id)).driver_id, f.B.id, "sigue con el que eligió el coordinador");
    const b = await svc.acceptOffer(db, out.route.id, f.B.id, depsAt(d, 6));
    assert.equal(b.route.driver_id, f.B.id);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");
  })
);

test("asignación a mano sobre un Turbo en oferta: cierra las ofertas; nadie más lo toma y el elegido conserva su «Aceptar»", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    const m = await svc.assignManual(db, { deliveryId, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });
    assert.equal(m.created, false);
    assert.equal(m.route.id, out.route.id);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");
    assert.deepEqual((await offersOf(db, out.route.id)).map((o) => o.response), ["SUPERSEDED", "SUPERSEDED", "SUPERSEDED"]);
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.B.id, depsAt(d, 8)), (e) => e.code === "TAKEN");
    const a = await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 9));
    assert.equal(a.already, true);
    assert.equal((await routeOf(db, out.route.id)).driver_id, f.A.id);
  })
);

test("asignación a mano con lo que vio el panel: si en el medio lo tomó otro, 409 y no se lo pisa; sin el dato, 400", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 3));
    await assert.rejects(
      () => svc.assignManual(db, { deliveryId, driverId: f.D.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" }),
      (e) => e.code === "DRIVER_CHANGED" && e.statusCode === 409 && /mientras elegías, lo tomó T turbo_/.test(e.message)
    );
    assert.equal((await routeOf(db, out.route.id)).driver_id, f.A.id, "no se pisó al que aceptó");
    // Viéndolo con A, reasignar es una decisión del coordinador: pasa.
    const re = await svc.assignManual(db, { deliveryId, driverId: f.D.id, expectedDriverId: f.A.id }, { ...depsAt(d, 6), actor: "coordinador" });
    assert.equal(re.route.driver_id, f.D.id);
    // Sin el dato no hay contra qué comparar: 400 y no se toca nada.
    await assert.rejects(
      () => svc.assignManual(db, { deliveryId, driverId: f.B.id }, { ...depsAt(d, 7), actor: "coordinador" }),
      (e) => e.statusCode === 400 && e.code === "EXPECTED_REQUIRED"
    );
    assert.equal((await routeOf(db, out.route.id)).driver_id, f.D.id, "sigue con el que eligió el coordinador");
  })
);

test("recorrido cancelado: el «Aceptar» del mismo chofer ya no vale, ni asignado a mano ni como reintento", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    // Asignado a mano a A mientras se ofrecía, y cancelado antes del tick.
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    await routes.assignDriver(db, out.route.id, f.A.id, { actor: "coordinador" });
    await routes.transitionRoute(db, out.route.id, "CANCELLED", { actor: "coordinador" });
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5)), (e) => e.code === "NOT_OFFERING" && e.statusCode === 409);
    assert.notEqual((await dispatchOf(db, out.route.id)).status, "ASSIGNED", "el despacho no queda ASSIGNED sobre un recorrido cancelado");
    // Aceptado por B y cancelado después: su reintento tampoco contesta «ya aceptado».
    const out2 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 10));
    await svc.acceptOffer(db, out2.route.id, f.B.id, depsAt(d, 12));
    await routes.transitionRoute(db, out2.route.id, "CANCELLED", { actor: "coordinador" });
    await assert.rejects(() => svc.acceptOffer(db, out2.route.id, f.B.id, depsAt(d, 15)), (e) => e.code === "NOT_OFFERING" && e.statusCode === 409);
  })
);

/* =========================
   Barrido: el envío se cerró por fuera del módulo
   ========================= */

test("barrido: un Turbo cancelado en Mercado Libre mientras se ofrece se cierra, sin pasar de anillo ni escalar", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    const pushes = d.sent.length;
    await ops.reconcileFromProvider(db, deliveryId, "cancelled");
    const t = await tickOn(db, d, 61, [out.route.id]);
    assert.equal(t.closed, 1);
    assert.equal((await routeOf(db, out.route.id)).status, "CANCELLED");
    assert.equal((await dispatchOf(db, out.route.id)).status, "CANCELLED");
    assert.deepEqual(await warningsOf(db, out.route.id), ["DELIVERY_CANCELLED"]);
    const offers = await offersOf(db, out.route.id);
    assert.ok(offers.every((o) => o.ring === 1 && o.response === "SUPERSEDED"), "sin anillo nuevo");
    assert.equal(d.sent.length, pushes, "sin push");
    assert.equal(d.admin.length, 0, "sin «Turbo sin chofer»");
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 62)), (e) => e.statusCode === 409);
  })
);

test("barrido: Turbo en la calle entregado por fuera de la app → recorrido completado, paradas cerradas y el chofer libre", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    await routes.transitionRoute(db, out.route.id, "IN_PROGRESS", { actor: "chofer", driverId: f.A.id });
    assert.equal(await isEligible(db, f.A.id), false, "con un Turbo en la calle no recibe otro");
    await ops.reconcileFromProvider(db, deliveryId, "delivered");
    await closedAgo(db, deliveryId, 120); // pasado el margen del chofer
    const pushes = d.sent.length;
    const t = await tickOn(db, d, 30, [out.route.id]);
    assert.equal(t.closed, 1);
    assert.equal((await routeOf(db, out.route.id)).status, "COMPLETED");
    const stops = (await db.query(`SELECT status, notes FROM public.route_stops WHERE route_id = $1 ORDER BY sequence`, [out.route.id])).rows;
    assert.deepEqual(stops.map((x) => x.status), ["DONE", "DONE"]);
    assert.match(stops[1].notes, /cerrada sola: el envío figura entregado/);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");
    assert.deepEqual(await warningsOf(db, out.route.id), ["DELIVERY_DELIVERED"]);
    assert.equal(await isEligible(db, f.A.id), true, "el chofer vuelve a recibir Turbos");
    assert.equal(d.sent.length, pushes, "una entrega no avisa");
    assert.equal(d.admin.length, 0);
    assert.equal((await tickOn(db, d, 45, [out.route.id])).checked, 0, "ya cerrado, no vuelve a entrar");
  })
);

test("barrido: Turbo en la calle recién entregado lo termina el chofer; el barrido lo completa recién pasados 30 min del cierre", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    await routes.transitionRoute(db, out.route.id, "IN_PROGRESS", { actor: "chofer", driverId: f.A.id });
    await ops.reconcileFromProvider(db, deliveryId, "delivered");
    const stopsOf = async () => (await db.query(`SELECT status FROM public.route_stops WHERE route_id = $1 ORDER BY sequence`, [out.route.id])).rows.map((x) => x.status);

    await closedAgo(db, deliveryId, 5);
    const t = await tickOn(db, d, 0, [out.route.id]);
    assert.equal(t.closed, 0);
    assert.equal((await routeOf(db, out.route.id)).status, "IN_PROGRESS", "entregado hace 5 min: lo termina el chofer");
    assert.deepEqual(await stopsOf(), ["PENDING", "PENDING"], "las paradas no se tocan");
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");

    await closedAgo(db, deliveryId, 120);
    await tickOn(db, d, 0, [out.route.id]);
    assert.equal((await routeOf(db, out.route.id)).status, "COMPLETED", "entregado hace 2 h: lo completa el barrido");
    assert.deepEqual(await stopsOf(), ["DONE", "DONE"]);
  })
);

test("barrido: Turbo aceptado que no salió y se entregó por fuera → recorrido cancelado y el chofer libre", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    await ops.reconcileFromProvider(db, deliveryId, "delivered");
    const pushes = d.sent.length;
    await tickOn(db, d, 30, [out.route.id]);
    assert.equal((await routeOf(db, out.route.id)).status, "CANCELLED");
    assert.equal((await dispatchOf(db, out.route.id)).status, "CANCELLED");
    assert.deepEqual(await warningsOf(db, out.route.id), ["DELIVERY_DELIVERED"]);
    assert.equal(await isEligible(db, f.A.id), true);
    assert.equal(d.sent.length, pushes);
    assert.equal(d.admin.length, 0);
  })
);

test("barrido: Turbo cancelado con chofer → si es reciente le avisa (y a los coordinadores si ya tenía el paquete); si es viejo, en silencio", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    // 1) Aceptado y sin retirar: aviso al chofer, sin alerta.
    const del1 = await mkDelivery(db, f.store);
    const r1 = (await svc.dispatchTurbo(db, { deliveryId: del1 }, d)).route.id;
    await svc.acceptOffer(db, r1, f.A.id, depsAt(d, 5));
    await ops.reconcileFromProvider(db, del1, "cancelled");
    let pushes = d.sent.length;
    await tickOn(db, d, 10, [r1]);
    assert.equal((await routeOf(db, r1)).status, "CANCELLED");
    assert.equal(d.sent.length, pushes + 1);
    assert.equal(d.sent.at(-1).userId, f.A.user_id);
    assert.equal(d.sent.at(-1).title, "Turbo cancelado");
    assert.match(d.sent.at(-1).body, /ya no hay que retirarlo/);
    assert.equal(d.admin.length, 0);

    // 2) Retirado de la tienda (en la calle): aviso al chofer y a los coordinadores.
    const del2 = await mkDelivery(db, f.store);
    const r2 = (await svc.dispatchTurbo(db, { deliveryId: del2 }, depsAt(d, 20))).route.id;
    await svc.acceptOffer(db, r2, f.B.id, depsAt(d, 25));
    await routes.transitionRoute(db, r2, "IN_PROGRESS", { actor: "chofer", driverId: f.B.id });
    const pickup = (await db.query(`SELECT id::int AS id FROM public.route_stops WHERE route_id = $1 AND type = 'PICKUP'`, [r2])).rows[0].id;
    await routes.transitionStop(db, pickup, "ARRIVED", { actor: "chofer", driverId: f.B.id });
    await routes.recordOutcome(db, pickup, del2, "COLLECTED", { actor: "chofer", driverId: f.B.id });
    await ops.reconcileFromProvider(db, del2, "cancelled");
    pushes = d.sent.length;
    await tickOn(db, d, 30, [r2]);
    assert.equal((await routeOf(db, r2)).status, "CANCELLED");
    assert.equal(d.sent.length, pushes + 1);
    assert.equal(d.sent.at(-1).userId, f.B.user_id);
    assert.match(d.sent.at(-1).body, /devolvé el paquete a la tienda/);
    assert.equal(d.admin.length, 1);
    assert.equal(d.admin[0].title, "Turbo cancelado con el paquete en la calle");
    assert.equal(d.admin[0].data.routeId, r2);
    assert.equal(d.admin[0].data.driver_id, f.B.id);

    // 3) Cancelado hace dos días: se cierra en silencio.
    const del3 = await mkDelivery(db, f.store);
    const r3 = (await svc.dispatchTurbo(db, { deliveryId: del3 }, depsAt(d, 40))).route.id;
    await svc.acceptOffer(db, r3, f.C.id, depsAt(d, 45));
    await ops.reconcileFromProvider(db, del3, "cancelled");
    await closedAgo(db, del3, 2 * 24 * 60);
    pushes = d.sent.length;
    await tickOn(db, d, 50, [r3]);
    assert.equal((await routeOf(db, r3)).status, "CANCELLED");
    assert.equal(d.sent.length, pushes, "lo viejo no avisa");
    assert.equal(d.admin.length, 1);
  })
);

test("barrido: un Turbo con dos envíos se cierra recién cuando se cierra el último", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const del1 = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId: del1 }, d);
    const del2 = await mkDelivery(db, f.store);
    await routes.addStop(db, out.route.id, { type: "DELIVERY", delivery_ids: [del2] }, { actor: "coordinador" });
    await ops.reconcileFromProvider(db, del1, "delivered");
    await tickOn(db, d, 5, [out.route.id]);
    assert.equal((await routeOf(db, out.route.id)).status, "PLANNED", "queda un envío vivo");
    assert.equal((await dispatchOf(db, out.route.id)).status, "OFFERING");
    await ops.reconcileFromProvider(db, del2, "cancelled");
    await tickOn(db, d, 6, [out.route.id]);
    assert.equal((await routeOf(db, out.route.id)).status, "CANCELLED");
    assert.equal((await dispatchOf(db, out.route.id)).status, "CANCELLED");
    assert.deepEqual(await warningsOf(db, out.route.id), ["DELIVERY_DELIVERED"], "el motivo es el del envío del despacho");
  })
);

test("barrido (caso de prod): escalado sin chofer con el envío entregado hace días → se cancela en silencio", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`); // nadie disponible
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.equal(out.escalated, true);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED");
    const avisos = d.admin.length;
    await ops.reconcileFromProvider(db, deliveryId, "delivered");
    await closedAgo(db, deliveryId, 2 * 24 * 60);
    const t = await tickOn(db, d, 30, [out.route.id]);
    assert.equal(t.closed, 1);
    assert.equal((await routeOf(db, out.route.id)).status, "CANCELLED");
    assert.equal((await dispatchOf(db, out.route.id)).status, "CANCELLED");
    assert.deepEqual(await warningsOf(db, out.route.id), ["NO_CANDIDATES", "DELIVERY_DELIVERED"]);
    const notes = (await db.query(`SELECT notes FROM public.routes WHERE id = $1`, [out.route.id])).rows[0].notes;
    assert.match(notes, /cerrado solo: el envío figura entregado/);
    assert.equal(d.sent.length, 0, "0 push");
    assert.equal(d.admin.length, avisos, "0 avisos nuevos");
  })
);

test("despacho alineado con el recorrido: aceptado y cancelado → CANCELLED (y se puede volver a despachar); desasignado → ESCALATED sin avisos", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const del1 = await mkDelivery(db, f.store);
    const r1 = (await svc.dispatchTurbo(db, { deliveryId: del1 }, d)).route.id;
    await svc.acceptOffer(db, r1, f.A.id, depsAt(d, 5));
    await routes.transitionRoute(db, r1, "CANCELLED", { actor: "coordinador" });
    const del2 = await mkDelivery(db, f.store);
    const r2 = (await svc.dispatchTurbo(db, { deliveryId: del2 }, depsAt(d, 10))).route.id;
    await svc.acceptOffer(db, r2, f.B.id, depsAt(d, 12));
    await routes.assignDriver(db, r2, null, { actor: "coordinador" });
    const pushes = d.sent.length;
    const t = await tickOn(db, d, 20, [r1, r2]);
    assert.equal(t.closed, 2);
    assert.equal((await dispatchOf(db, r1)).status, "CANCELLED");
    assert.equal((await dispatchOf(db, r2)).status, "ESCALATED");
    assert.deepEqual(await warningsOf(db, r2), ["UNASSIGNED"]);
    assert.equal(d.sent.length, pushes, "sin push");
    assert.equal(d.admin.length, 0, "sin avisos: lo hizo el coordinador");
    const again = await svc.dispatchTurbo(db, { deliveryId: del1 }, depsAt(d, 30));
    assert.equal(again.dispatched, true, "con el despacho cancelado, el Turbo se puede volver a despachar");
  })
);

/* =========================
   Barreras entre un tick y el siguiente
   ========================= */

test("barreras: rechazar sobre un recorrido recién cancelado no ofrece a nadie más ni avisa a los coordinadores", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    await svc.declineOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    await svc.declineOffer(db, out.route.id, f.B.id, depsAt(d, 6));
    await routes.transitionRoute(db, out.route.id, "CANCELLED", { actor: "coordinador" });
    const pushes = d.sent.length;
    const r = await svc.declineOffer(db, out.route.id, f.C.id, depsAt(d, 7));
    assert.equal(r.advanced, false);
    assert.ok((await offersOf(db, out.route.id)).every((o) => o.ring === 1), "sin anillo nuevo");
    assert.equal(d.sent.length, pushes, "sin push");
    assert.equal(d.admin.length, 0, "sin «Turbo sin chofer»");
    assert.equal((await dispatchOf(db, out.route.id)).status, "CANCELLED");
  })
);

test("barreras: asignado a mano (PUT) con las ofertas vencidas, el avance no ofrece otro anillo ni escala: queda ASSIGNED", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    await routes.assignDriver(db, out.route.id, f.D.id, { actor: "coordinador" });
    const pushes = d.sent.length;
    // Lo que hacen el job o un rechazo con el despacho todavía en oferta.
    const fresco = await svc.loadDispatch(db, out.route.id, { lock: true });
    const r = await svc.advanceIfRingDone(db, fresco, depsAt(d, 61));
    assert.equal(r.advanced, false);
    assert.ok((await offersOf(db, out.route.id)).every((o) => o.ring === 1 && o.response === "SUPERSEDED"));
    assert.equal(d.sent.length, pushes, "sin push de un anillo nuevo");
    assert.equal(d.admin.length, 0, "sin «Turbo sin chofer» falso");
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");
    assert.equal((await routeOf(db, out.route.id)).driver_id, f.D.id);
  })
);

// Vivo pero ya no está para retirar en la tienda: nadie lo podría aceptar
// (acceptOffer da 409), así que tampoco se ofrece. Antes salía el anillo
// siguiente con push y después un «Turbo sin chofer» con el motivo equivocado.
for (const [caso, cambio] of [
  ["no entregado en Mercado Libre", (db, id) => db.query(`UPDATE public.delivery_status SET status_ml = 'not_delivered' WHERE delivery_id = $1`, [id])],
  ["«No entregado» en Mercado Libre (texto viejo)", (db, id) => db.query(`UPDATE public.delivery_status SET status_ml = 'No entregado' WHERE delivery_id = $1`, [id])],
  ["recibido en un depósito", (db, id) => db.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE', ops_status_at = NOW() WHERE delivery_id = $1`, [id])],
]) {
  test(`barreras: ${caso} mientras se ofrece → no se ofrece a nadie más y escala con el motivo, no como «nadie lo tomó»`, { skip }, () =>
    tx(async (db) => {
      const f = await setup(db);
      const d = fakeDeps();
      const deliveryId = await mkDelivery(db, f.store);
      const out = await svc.dispatchTurbo(db, { deliveryId }, d);
      const pushes = d.sent.length;
      await cambio(db, deliveryId);
      // Con las ofertas del primer anillo todavía vivas: no espera a que venzan.
      const t = await tickOn(db, d, 10, [out.route.id]);
      assert.equal(t.errors, 0);
      assert.ok((await offersOf(db, out.route.id)).every((o) => o.ring === 1 && o.response === "EXPIRED"), "sin anillo nuevo");
      assert.equal(d.sent.length, pushes, "sin push de oferta");
      assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED");
      assert.ok((await warningsOf(db, out.route.id)).includes("NOT_DISPATCHABLE"));
      assert.deepEqual(d.admin.map((a) => a.title), ["Turbo sin despachar"]);
      assert.match(d.admin[0].body, /se dejó de ofrecer porque el envío/);
      assert.equal(d.admin[0].data.reason, "NOT_DISPATCHABLE");
      await tickOn(db, d, 400, [out.route.id]);
      assert.equal(d.admin.length, 1, "un solo aviso");
    })
  );
}

test("barreras: no entregado en Mercado Libre y un chofer rechaza → no se le ofrece al anillo siguiente", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    const pushes = d.sent.length;
    await db.query(`UPDATE public.delivery_status SET status_ml = 'not_delivered' WHERE delivery_id = $1`, [deliveryId]);
    const r = await svc.declineOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    assert.equal(r.escalated, true);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED");
    await assert.rejects(() => svc.declineOffer(db, out.route.id, f.B.id, depsAt(d, 6)), (e) => e.code === "NOT_OFFERED");
    assert.ok((await offersOf(db, out.route.id)).every((o) => o.ring === 1), "sin anillo nuevo");
    assert.equal(d.sent.length, pushes, "sin push de oferta");
    assert.deepEqual(d.admin.map((a) => a.title), ["Turbo sin despachar"]);
  })
);

test("barreras: un Turbo cerrado antes del tick no se acepta, no se vuelve a ofrecer ni se despacha", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await ops.reconcileFromProvider(db, deliveryId, "cancelled");
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5)), (e) => e.code === "NOT_OFFERING" && e.statusCode === 409);
    assert.equal((await routeOf(db, out.route.id)).driver_id, null, "nadie se lo quedó");

    // Escalado sin choferes y entregado después: no se vuelve a ofrecer.
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
    const del2 = await mkDelivery(db, f.store);
    const out2 = await svc.dispatchTurbo(db, { deliveryId: del2 }, depsAt(d, 10));
    assert.equal(out2.escalated, true);
    await ops.reconcileFromProvider(db, del2, "delivered");
    await assert.rejects(() => svc.reoffer(db, out2.route.id, depsAt(d, 20)), (e) => e.code === "CLOSED" && e.statusCode === 409);

    // Ni se despacha uno ya cerrado, ni uno que Mercado Libre ya da por cancelado.
    const del3 = await mkDelivery(db, f.store);
    await ops.reconcileFromProvider(db, del3, "cancelled");
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: del3 }, depsAt(d, 30))).skipped, "CLOSED");
    const del4 = await mkDelivery(db, f.store);
    await db.query(`UPDATE public.delivery_status SET status_ml = 'cancelled' WHERE delivery_id = $1`, [del4]);
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: del4 }, depsAt(d, 31))).skipped, "CLOSED");
  })
);

test("asignación a mano y forzado: un Turbo cerrado (o cancelado solo en Mercado Libre) da 409 CLOSED", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const manual = (deliveryId) => svc.assignManual(db, { deliveryId, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });
    const forced = (deliveryId) => svc.dispatchTurbo(db, { deliveryId, force: true }, { ...depsAt(d, 5), actor: "coordinador" });
    const closed409 = (e) => e.code === "CLOSED" && e.statusCode === 409;

    const enMl = await mkDelivery(db, f.store);
    await db.query(`UPDATE public.delivery_status SET status_ml = 'cancelled' WHERE delivery_id = $1`, [enMl]);
    await assert.rejects(() => manual(enMl), closed409);
    await assert.rejects(() => forced(enMl), closed409);

    const noEntregado = await mkDelivery(db, f.store);
    await db.query(`UPDATE public.delivery_status SET ops_status = 'NOT_DELIVERED' WHERE delivery_id = $1`, [noEntregado]);
    await assert.rejects(() => manual(noEntregado), closed409);
    await assert.rejects(() => forced(noEntregado), closed409);

    const cancelado = await mkDelivery(db, f.store);
    await ops.reconcileFromProvider(db, cancelado, "cancelled");
    await assert.rejects(() => forced(cancelado), closed409);
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: cancelado }, depsAt(d, 6))).skipped, "CLOSED", "el automático sigue salteándolo");
  })
);

test("forzado y asignación a mano dejan rastro: quién lo forzó (también con el módulo apagado) y quién lo asignó", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    await cfg.updateConfig(db, { active: false });
    const forzado = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId: forzado, force: true }, { ...d, actor: "coordinadora" });
    assert.equal(out.dispatched, true, "con el módulo apagado el coordinador igual puede forzar");
    assert.ok(out.warnings.includes("FORCED") && out.warnings.includes("DISABLED"));
    const r = (await db.query(`SELECT created_by, notes FROM public.routes WHERE id = $1`, [out.route.id])).rows[0];
    assert.equal(r.created_by, "coordinadora");
    assert.equal(r.notes, "Turbo forzado por coordinadora");
    const sinMano = (await db.query(`SELECT assigned_by, assigned_at FROM public.turbo_dispatches WHERE route_id = $1`, [out.route.id])).rows[0];
    assert.deepEqual(sinMano, { assigned_by: null, assigned_at: null }, "forzar no es asignar");

    // A mano sobre ese recorrido, y uno nuevo sin despacho.
    await svc.assignManual(db, { deliveryId: forzado, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinadora" });
    const nuevo = await mkDelivery(db, f.store);
    const m = await svc.assignManual(db, { deliveryId: nuevo, driverId: f.B.id, expectedDriverId: null }, { ...depsAt(d, 9), actor: "otra" });
    const rastro = async (routeId) => {
      const x = (await db.query(`SELECT assigned_by, assigned_at FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0];
      return { by: x.assigned_by, at: new Date(x.assigned_at).toISOString() };
    };
    assert.deepEqual(await rastro(out.route.id), { by: "coordinadora", at: secs(5).toISOString() });
    assert.deepEqual(await rastro(m.route.id), { by: "otra", at: secs(9).toISOString() });
  })
);

test("coordenadas del comprador imposibles: forzar y asignar a mano despachan con GEO_INVALID, sin desbordar distance_km", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const distanciaDe = async (routeId) => (await db.query(`SELECT distance_km FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0].distance_km;
    // Cargadas sin el punto: fuera de rango.
    const sinPunto = await mkDelivery(db, f.store, { coords: { latitude: 3460, longitude: -5840 } });
    const forzado = await svc.dispatchTurbo(db, { deliveryId: sinPunto, force: true }, { ...d, actor: "coordinador" });
    assert.equal(forzado.dispatched, true);
    assert.ok(forzado.warnings.includes("GEO_INVALID"));
    assert.equal(await distanciaDe(forzado.route.id), null);
    // En rango pero en la otra punta del mundo: más de 9.999,99 km.
    const antipoda = { latitude: 34.6, longitude: 121.6 };
    const lejos = await mkDelivery(db, f.store, { coords: antipoda });
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: lejos }, depsAt(d, 2))).skipped, "OUT_OF_RADIUS", "el automático lo sigue salteando");
    const m = await svc.assignManual(db, { deliveryId: lejos, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });
    assert.ok(m.warnings.includes("GEO_INVALID") && m.warnings.includes("OUT_OF_RADIUS"));
    assert.equal(await distanciaDe(m.route.id), null);
    const lejos2 = await mkDelivery(db, f.store, { coords: antipoda });
    const forzado2 = await svc.dispatchTurbo(db, { deliveryId: lejos2, force: true }, { ...depsAt(d, 6), actor: "coordinador" });
    assert.ok(forzado2.warnings.includes("GEO_INVALID"));
    assert.equal(await distanciaDe(forzado2.route.id), null);
  })
);

test("forzado: sin choferes escala sin avisarle al que lo forzó; un recorrido terminado no lo traba; compra de ayer avisa OLD_PURCHASE", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    // Un Turbo que ya tuvo un recorrido, terminado, y el envío sigue en la tienda.
    const conTerminado = await mkDelivery(db, f.store);
    const viejo = await svc.assignManual(db, { deliveryId: conTerminado, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 1), actor: "coordinador" });
    await db.query(`UPDATE public.routes SET status = 'COMPLETED', completed_at = NOW() WHERE id = $1`, [viejo.route.id]);

    // Sin choferes habilitados: el forzado escala, sin «Turbo sin chofer».
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
    const out = await svc.dispatchTurbo(db, { deliveryId: conTerminado, force: true }, { ...depsAt(d, 5), actor: "coordinador" });
    assert.equal(out.dispatched, true, "el recorrido terminado no cuenta como despacho vivo");
    assert.notEqual(out.route.id, viejo.route.id);
    assert.equal(out.escalated, true);
    assert.equal(d.admin.length, 0, "el que lo forzó ya lo sabe por la respuesta");
    assert.ok(!out.warnings.includes("OLD_PURCHASE"));

    // Compra de ayer (hora de Buenos Aires): se despacha y se asigna igual, con aviso.
    const ayer = new Date(T0.getTime() - 24 * 3600_000);
    const deAyer = await mkDelivery(db, f.store, { purchaseAt: ayer });
    const forzado = await svc.dispatchTurbo(db, { deliveryId: deAyer, force: true }, { ...depsAt(d, 10), actor: "coordinador" });
    assert.ok(forzado.warnings.includes("OLD_PURCHASE"));
    const deAyer2 = await mkDelivery(db, f.store, { purchaseAt: ayer });
    const m = await svc.assignManual(db, { deliveryId: deAyer2, driverId: f.B.id, expectedDriverId: null }, { ...depsAt(d, 12), actor: "coordinador" });
    assert.ok(m.warnings.includes("OLD_PURCHASE"));
    // A las 00:30 la compra de las 23:50 de ayer también es de un día anterior.
    const casiMedianoche = await mkDelivery(db, f.store, { purchaseAt: new Date("2026-09-23T23:50:00-03:00") });
    const m2 = await svc.assignManual(db, { deliveryId: casiMedianoche, driverId: f.C.id, expectedDriverId: null }, { ...d, now: new Date("2026-09-24T00:30:00-03:00"), actor: "coordinador" });
    assert.ok(m2.warnings.includes("OLD_PURCHASE"));
  })
);

test("asignar a mano avisa al chofer que gana el Turbo y al que lo pierde (ROUTE_UPDATED); con el mismo chofer, a nadie", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 3));
    const avisos = () => d.sent.filter((m) => m.type === "ROUTE_UPDATED");

    // Lo tenía A y el coordinador se lo pasa a D.
    await svc.assignManual(db, { deliveryId, driverId: f.D.id, expectedDriverId: f.A.id }, { ...depsAt(d, 5), actor: "coordinadora" });
    const [gana, pierde] = [avisos().find((m) => m.userId === f.D.user_id), avisos().find((m) => m.userId === f.A.user_id)];
    assert.equal(avisos().length, 2);
    assert.equal(gana.title, "Turbo asignado");
    assert.match(gana.body, /Tienda turbo .* → Calle Falsa 123, entregar antes de 12:00/);
    assert.equal(gana.data.routeId, out.route.id, "el que lo gana abre el recorrido");
    assert.equal(gana.data.assigned_by, "coordinadora");
    assert.equal(pierde.title, `Ya no tenés el Turbo #${out.route.id}`);
    assert.equal(pierde.data.routeId, undefined, "el que lo pierde abre la lista, no un recorrido que ya no es suyo");

    // Otra vez al mismo D: nadie cambió, nadie se entera.
    await svc.assignManual(db, { deliveryId, driverId: f.D.id, expectedDriverId: f.D.id }, { ...depsAt(d, 6), actor: "coordinadora" });
    assert.equal(avisos().length, 2);

    // Un Turbo sin despacho: se arma el recorrido y solo se avisa al elegido.
    const nuevo = await mkDelivery(db, f.store);
    const m = await svc.assignManual(db, { deliveryId: nuevo, driverId: f.B.id, expectedDriverId: null }, { ...depsAt(d, 8), actor: "coordinadora" });
    assert.equal(avisos().length, 3);
    assert.equal(avisos()[2].userId, f.B.user_id);
    assert.equal(avisos()[2].data.routeId, m.route.id);
  })
);

test("asignado a mano y cancelado el recorrido: el tick cancela el despacho y se puede volver a asignar", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const m = await svc.assignManual(db, { deliveryId, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });
    assert.equal(m.created, true);
    await routes.transitionRoute(db, m.route.id, "CANCELLED", { actor: "coordinador" });
    const t = await tickOn(db, d, 10, [m.route.id]);
    assert.equal(t.closed, 1);
    assert.equal((await dispatchOf(db, m.route.id)).status, "CANCELLED");
    assert.equal(await isEligible(db, f.A.id), true);
    const again = await svc.assignManual(db, { deliveryId, driverId: f.B.id, expectedDriverId: null }, { ...depsAt(d, 20), actor: "coordinador" });
    assert.equal(again.created, true);
    assert.notEqual(again.route.id, m.route.id);
    assert.equal(d.admin.length, 0);
  })
);

/* =========================
   Turbos de hoy (GET /v2/turbo/today)
   ========================= */

const DIA = 24 * 3600_000;
const hoyEn = (now) => ({ now: () => now, tz: TZ });

test("Turbos de hoy: los abiertos de días anteriores siguen apareciendo; los cerrados y los muy viejos, no", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const ayer = new Date(T0.getTime() - DIA);
    const hace5 = new Date(T0.getTime() - 5 * DIA);
    const deHoy = await mkDelivery(db, f.store);
    // Escalado ayer (sin choferes): nadie lo resolvió.
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
    const escaladoAyer = await mkDelivery(db, f.store, { purchaseAt: ayer });
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: escaladoAyer, force: true }, { ...d, now: ayer, actor: "coordinador" })).escalated, true);
    const entregadoAyer = await mkDelivery(db, f.store, { purchaseAt: ayer });
    await ops.reconcileFromProvider(db, entregadoAyer, "delivered");
    const canceladoEnMlAyer = await mkDelivery(db, f.store, { purchaseAt: ayer });
    await db.query(`UPDATE public.delivery_status SET status_ml = 'Cancelado' WHERE delivery_id = $1`, [canceladoEnMlAyer]);
    const abiertoHace5 = await mkDelivery(db, f.store, { purchaseAt: hace5 });
    const conChoferHace5 = await mkDelivery(db, f.store, { purchaseAt: hace5 });
    await svc.assignManual(db, { deliveryId: conChoferHace5, driverId: f.A.id, expectedDriverId: null }, { ...d, now: hace5, actor: "coordinador" });

    const r = await today.listToday(db, {}, hoyEn(T0));
    const fila = new Map(r.turbos.map((t) => [t.delivery_id, t]));
    assert.equal(r.date, "2026-09-24");
    assert.equal(fila.get(deHoy)?.de_dias_anteriores, false);
    assert.equal(fila.get(escaladoAyer)?.de_dias_anteriores, true, "escalado ayer y abierto: sigue apareciendo");
    assert.equal(fila.get(escaladoAyer).estado, "SIN_CHOFER");
    assert.ok(!fila.has(entregadoAyer), "entregado: no");
    assert.ok(!fila.has(canceladoEnMlAyer), "cancelado en Mercado Libre: no");
    assert.ok(!fila.has(abiertoHace5), "abierto de hace 5 días sin recorrido: no (se arrastran 3)");
    assert.equal(fila.get(conChoferHace5)?.estado, "CON_CHOFER", "en un recorrido con chofer: sí, de la fecha que sea");
    assert.ok(r.resumen.arrastrados >= 2);

    // Otro día: solo los de ese día, sin arrastrados.
    const r2 = await today.listToday(db, { date: "2026-09-23" }, hoyEn(T0));
    const ids2 = new Set(r2.turbos.map((t) => t.delivery_id));
    assert.ok(ids2.has(escaladoAyer) && ids2.has(entregadoAyer));
    assert.ok(!ids2.has(conChoferHace5) && !ids2.has(deHoy));
  })
);

test("Turbos de hoy: con un Turbo terminado y un reparto abierto, la fila muestra el reparto abierto", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const m = await svc.assignManual(db, { deliveryId, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });
    // El Turbo terminó con «no entregado» y el paquete salió después en un reparto común.
    await db.query(`UPDATE public.routes SET status = 'COMPLETED', completed_at = NOW() WHERE id = $1`, [m.route.id]);
    await db.query(
      `UPDATE public.route_stop_deliveries rsd SET outcome = 'NOT_DELIVERED', outcome_at = NOW()
         FROM public.route_stops rs WHERE rs.id = rsd.route_stop_id AND rs.route_id = $1 AND rs.type = 'DELIVERY'`,
      [m.route.id]
    );
    await db.query(`UPDATE public.delivery_status SET ops_status = 'ASSIGNED_TO_ROUTE' WHERE delivery_id = $1`, [deliveryId]);
    const reparto = (await db.query(
      `INSERT INTO public.routes (type, status, driver_id, scheduled_date, created_by) VALUES ('DELIVERY', 'ASSIGNED', $1, '2026-09-24', 'test') RETURNING id::int AS id`,
      [f.B.id]
    )).rows[0].id;
    const stop = (await db.query(`INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1, 1, 'DELIVERY') RETURNING id`, [reparto])).rows[0].id;
    await db.query(`INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id) VALUES ($1, $2)`, [stop, deliveryId]);

    const t = (await today.listToday(db, {}, hoyEn(T0))).turbos.find((x) => x.delivery_id === deliveryId);
    assert.equal(t.recorrido.route_id, reparto, "el abierto antes que el Turbo terminado");
    assert.equal(t.estado, "CON_CHOFER");
    assert.equal(t.chofer.driver_id, f.B.id);
  })
);

test("En vivo: tienda ESCALADO, chofer A_RETIRAR; la ficha y las posiciones se filtran en la base", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    // Sin choferes habilitados: uno escala; el otro se asigna a mano a A.
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
    const escalado = await mkDelivery(db, f.store);
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: escalado }, d)).escalated, true);
    const deA = await mkDelivery(db, f.store);
    const m = await svc.assignManual(db, { deliveryId: deA, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });

    const v = await liveSvc.live(db, hoyEn(T0));
    const tienda = v.stores.find((s) => s.id === f.store);
    assert.equal(tienda.estado, "ESCALADO");
    assert.equal(tienda.turbos.escalados, 1);
    const a = v.drivers.find((x) => x.driver_id === f.A.id);
    assert.equal(a?.estado, "A_RETIRAR", "lleva un Turbo sin retirar");
    assert.ok(!v.drivers.some((x) => x.driver_id === f.E.id), "ni habilitado ni con un Turbo: no es del mapa");

    // Solo los de Turbo, filtrado en la base.
    const pos = await locations.lastPositions(db, { soloTurbo: true });
    assert.ok(pos.some((x) => x.driver_id === f.A.id));
    assert.ok(!pos.some((x) => x.driver_id === f.E.id));

    // La ficha: solo los Turbos de A, también filtrados en la base.
    const soloA = await today.listToday(db, { driverId: f.A.id }, hoyEn(T0));
    assert.deepEqual(soloA.turbos.map((t) => t.delivery_id), [deA]);
    const ficha = await liveSvc.driverDay(db, f.A.id, hoyEn(T0));
    assert.deepEqual(ficha.turbos.map((t) => t.delivery_id), [deA]);
    assert.deepEqual(ficha.recorridos.map((r) => r.id), [m.route.id]);
  })
);

test("En vivo: solo las tiendas marcadas con Turbo; una sin marcar sale solo si hoy tiene un Turbo, avisada", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const marcada = await mkStore(db);
    const sinMarcar = await mkStore(db);
    const marcadaInactiva = await mkStore(db);
    await db.query(`UPDATE public.store_data SET turbo_enabled = true WHERE id = ANY($1::bigint[])`, [[marcada, marcadaInactiva]]);
    await db.query(`UPDATE public.store_data SET active = false WHERE id = $1`, [marcadaInactiva]);
    await mkDelivery(db, f.store); // f.store: sin marcar
    await mkDelivery(db, marcadaInactiva);

    const v = await liveSvc.live(db, hoyEn(T0));
    const tienda = (id) => v.stores.find((s) => s.id === id);
    assert.equal(tienda(marcada)?.turbo_enabled, true, "marcada: sale aunque hoy no tenga Turbos");
    assert.equal(tienda(marcada).estado, "SIN_TURBO");
    assert.equal(tienda(sinMarcar), undefined, "sin marcar y sin Turbos: no es del mapa");
    assert.equal(tienda(f.store)?.turbo_enabled, false, "sin marcar con un Turbo hoy: sale, para avisarla");
    assert.equal(tienda(f.store).turbos.abiertos, 1);
    assert.equal(tienda(marcadaInactiva)?.turbo_enabled, true, "marcada y desactivada con un Turbo: sale, sin aviso de más");
  })
);

// B17: la selfie la carga el chofer y el servidor acepta cualquier texto. El
// panel solo dibuja las del Storage de la app o una imagen en línea chica, y
// ahora la ficha tampoco manda otra cosa.
test("ficha del chofer: la selfie sale solo si es del Storage de la app o una imagen en línea", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const firebase = "https://firebasestorage.googleapis.com/v0/b/lynx-mobile-7d96b.firebasestorage.app/o/selfie.jpg";
    const enLinea = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await db.query(
      `INSERT INTO public.driver_extra (driver_id, selfie) VALUES ($1, $2), ($3, $4), ($5, $6)`,
      [f.A.id, firebase, f.B.id, enLinea, f.C.id, "https://rastreador.example/pixel.gif"]
    );
    const selfie = async (driverId) => (await liveSvc.driverDay(db, driverId, hoyEn(T0))).driver.selfie;
    assert.equal(await selfie(f.A.id), firebase);
    assert.equal(await selfie(f.B.id), enLinea);
    assert.equal(await selfie(f.C.id), null, "una URL de otro servidor no sale");
    assert.equal(await selfie(f.D.id), null, "sin selfie cargada");
  })
);

test("no se despacha: fuera de franja, fuera de radio, apagado, tienda sin ubicación, no-turbo; GEO_PENDING solo avisa", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    let r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store, { purchaseAt: new Date("2026-09-24T11:30:00-03:00") }) }, d);
    assert.equal(r.skipped, "OUT_OF_WINDOW");
    r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store, { purchaseAt: new Date("2026-09-26T09:30:00-03:00") }) }, d);
    assert.equal(r.skipped, "OUT_OF_WINDOW", "sábado sin franjas");
    r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store, { coords: { latitude: -34.80, longitude: -58.40 } }) }, d);
    assert.equal(r.skipped, "OUT_OF_RADIUS");
    assert.ok(r.distance_km > 20);
    r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store, { turbo: false }) }, d);
    assert.equal(r.skipped, "NOT_TURBO");
    const noLoc = await mkStore(db, null);
    r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, noLoc) }, d);
    assert.equal(r.skipped, "STORE_NO_LOCATION");
    r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store, { coords: null }) }, d);
    assert.equal(r.dispatched, true, "sin coordenadas del comprador igual sale, con aviso");
    assert.deepEqual(r.warnings, ["GEO_PENDING"]);
    await cfg.updateConfig(db, { active: false });
    r = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    assert.equal(r.skipped, "DISABLED");
    assert.equal(d.admin.length, 0, "los saltos no avisan desde acá: avisa quien llama, con el motivo");
  })
);

test("detalle de un despacho: tienda, destino, vencimiento y chofer una vez asignado", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    let det = await svc.dispatchDetail(db, out.route.id, d);
    assert.equal(det.status, "OFFERING");
    assert.equal(det.route_status, "PLANNED");
    assert.equal(det.driver_id, null);
    assert.ok(det.store_name.startsWith("Tienda turbo"));
    assert.equal(det.delivery_address, "Calle Falsa 123");
    assert.ok(det.waiting_seconds >= 0);
    assert.ok(det.seconds_to_deadline > 0);
    await svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 5));
    det = await svc.dispatchDetail(db, out.route.id, depsAt(d, 6));
    assert.equal(det.status, "ASSIGNED");
    assert.equal(det.route_status, "ASSIGNED");
    assert.equal(det.driver_id, f.A.id);
    assert.equal(det.driver_username, f.A.username);
    assert.equal(det.waiting_seconds, null);
    assert.equal(await svc.dispatchDetail(db, 999999999, d), null);
  })
);

test("la lista de aptos para TURBO solo trae envíos con etiqueta turbo", { skip }, () =>
  tx(async (db) => {
    const store = await mkStore(db);
    const yes = await mkDelivery(db, store, { turbo: true });
    const no = await mkDelivery(db, store, { turbo: false });
    const ids = (await routes.attachableDeliveries(db, "TURBO", { limit: 1000 })).map((x) => x.id);
    assert.ok(ids.includes(yes));
    assert.ok(!ids.includes(no));
    const all = (await routes.attachableDeliveries(db, "DELIVERY", { limit: 1000 })).map((x) => x.id);
    assert.ok(!all.includes(yes) && !all.includes(no), "ENTERED no entra a un reparto (eso no cambió)");
  })
);

/* =========================
   Vigilancia de turbos ya asignados
   ========================= */

// Deja un turbo ACEPTADO por un chofer (que es donde arranca la vigilancia)
// y con el vencimiento puesto a mano, para no depender de la hora real.
async function turboAsignado(db, deps, { vencimientoMin = 120 } = {}) {
  const { store, A } = await setup(db);
  const delivery = await mkDelivery(db, store);
  const r = await svc.dispatchTurbo(db, { deliveryId: delivery }, deps);
  const routeId = r.route.id;
  await svc.acceptOffer(db, routeId, A.id, deps);
  await db.query(`UPDATE public.turbo_dispatches SET deadline_at = $2 WHERE route_id = $1`,
    [routeId, new Date(T0.getTime() + vencimientoMin * 60000)]);
  return { routeId, driver: A, delivery };
}

const posicionA = (db, driverId, minutos) =>
  db.query(`UPDATE public.driver_positions SET recorded_at = $2 WHERE driver_id = $1`,
    [driverId, new Date(T0.getTime() + minutos * 60000)]);

test("turbo por vencer: avisa una sola vez y dice cuánto falta", { skip }, () =>
  tx(async (db) => {
    const deps = fakeDeps();
    const { routeId } = await turboAsignado(db, deps, { vencimientoMin: 20 });
    await cfg.updateConfig(db, { deadline_warn_minutes: 30, silence_alert_minutes: 0 });

    await tickOn(db, deps, 0, [routeId]);
    assert.equal(deps.admin.length, 1);
    assert.equal(deps.admin[0].title, "Turbo por vencer");
    assert.match(deps.admin[0].body, /le quedan 20 min/);
    assert.equal(deps.admin[0].data.minutes_left, 20);
    assert.equal(deps.admin[0].data.routeId, routeId);

    // Segunda pasada: la marca ya está puesta, no se reavisa.
    await tickOn(db, deps, 30, [routeId]);
    assert.equal(deps.admin.length, 1);
  })
);

test("turbo vencido: el texto cambia y cuenta el atraso", { skip }, () =>
  tx(async (db) => {
    const deps = fakeDeps();
    const { routeId } = await turboAsignado(db, deps, { vencimientoMin: -10 });
    await cfg.updateConfig(db, { deadline_warn_minutes: 30, silence_alert_minutes: 0 });

    await tickOn(db, deps, 0, [routeId]);
    assert.equal(deps.admin.length, 1);
    assert.equal(deps.admin[0].title, "Turbo vencido");
    assert.match(deps.admin[0].body, /venció hace 10 min/);
    assert.equal(deps.admin[0].data.minutes_left, -10);
  })
);

test("aviso de vencimiento apagado (0) no avisa nunca", { skip }, () =>
  tx(async (db) => {
    const deps = fakeDeps();
    const { routeId } = await turboAsignado(db, deps, { vencimientoMin: -60 });
    await cfg.updateConfig(db, { deadline_warn_minutes: 0, silence_alert_minutes: 0 });

    await tickOn(db, deps, 0, [routeId]);
    assert.equal(deps.admin.length, 0);
  })
);

test("chofer sin reportar: avisa una vez, y vuelve a avisar si se cae de nuevo", { skip }, () =>
  tx(async (db) => {
    const deps = fakeDeps();
    const { routeId, driver } = await turboAsignado(db, deps, { vencimientoMin: 600 });
    await cfg.updateConfig(db, { deadline_warn_minutes: 0, silence_alert_minutes: 10 });

    // Primera caída: su última posición es de hace media hora.
    await posicionA(db, driver.id, -30);
    await tickOn(db, deps, 0, [routeId]);
    assert.equal(deps.admin.length, 1);
    assert.equal(deps.admin[0].title, "Chofer sin reportar con un turbo");
    assert.match(deps.admin[0].body, /hace 30 min que no reporta/);
    assert.equal(deps.admin[0].data.driver_id, driver.id);

    await tickOn(db, deps, 30, [routeId]);
    assert.equal(deps.admin.length, 1, "no se reavisa mientras sigue callado");

    // Vuelve a reportar: se limpia la marca.
    await posicionA(db, driver.id, 1);
    await tickOn(db, deps, 120, [routeId]);
    assert.equal(deps.admin.length, 1);
    const limpio = await db.query(`SELECT silence_alerted_at FROM public.turbo_dispatches WHERE route_id = $1`, [routeId]);
    assert.equal(limpio.rows[0].silence_alerted_at, null);

    // Segunda caída: ahora su última posición quedó vieja otra vez.
    await tickOn(db, deps, 20 * 60, [routeId]);
    assert.equal(deps.admin.length, 2, "una segunda caída vuelve a avisar");
  })
);

test("chofer que nunca reportó cuenta como silencio", { skip }, () =>
  tx(async (db) => {
    const deps = fakeDeps();
    const { routeId, driver } = await turboAsignado(db, deps, { vencimientoMin: 600 });
    await cfg.updateConfig(db, { deadline_warn_minutes: 0, silence_alert_minutes: 10 });
    await db.query(`DELETE FROM public.driver_positions WHERE driver_id = $1`, [driver.id]);

    await tickOn(db, deps, 0, [routeId]);
    assert.equal(deps.admin.length, 1);
    assert.match(deps.admin[0].body, /todavía no reportó/);
    assert.equal(deps.admin[0].data.silent_minutes, null);
  })
);

test("un recorrido terminado no dispara ninguna de las dos alertas", { skip }, () =>
  tx(async (db) => {
    const deps = fakeDeps();
    const { routeId, driver } = await turboAsignado(db, deps, { vencimientoMin: -60 });
    await cfg.updateConfig(db, { deadline_warn_minutes: 30, silence_alert_minutes: 10 });
    await posicionA(db, driver.id, -90);
    await db.query(`UPDATE public.routes SET status = 'COMPLETED' WHERE id = $1`, [routeId]);

    await tickOn(db, deps, 0, [routeId]);
    assert.equal(deps.admin.length, 0);
  })
);

// Pedido de Nico (26-sep): choferes asignados a la tienda. Van antes que los
// más cercanos, de a uno y en su orden, si están dentro de su radio.
async function setupStoreDrivers(db) {
  const f = await setup(db);
  const H = await mkDriver(db, { pos: { latitude: -34.65, longitude: -58.40 } });                // ~5.6 km, asignado 1
  const I = await mkDriver(db, { pos: { latitude: -34.64, longitude: -58.40 } });                // ~4.4 km, asignado 2
  const J = await mkDriver(db, { pos: { latitude: -34.70, longitude: -58.40 } });                // ~11 km, asignado pero fuera de radio
  const K = await mkDriver(db, { active: false, pos: { latitude: -34.606, longitude: -58.40 } }); // asignado con el interruptor apagado
  return { ...f, H, I, J, K };
}

test("tienda con choferes asignados: se le ofrece a cada uno solo y en su orden, después a los 3 más cercanos", { skip }, () =>
  tx(async (db) => {
    const f = await setupStoreDrivers(db);
    await storeDrivers.replaceForStore(db, f.store, [f.K.id, f.J.id, f.H.id, f.I.id], { actor: "test" });
    await cfg.updateConfig(db, { store_offer_timeout_seconds: 30 });
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    assert.deepEqual(out.offers.map((o) => [o.driver_id, o.source]), [[f.H.id, "STORE"]],
      "K tiene el interruptor apagado y J está fuera de radio: el primero que corresponde es H, aunque A/B/C estén más cerca");
    assert.equal(d.sent.length, 1);
    assert.equal(d.sent[0].userId, f.H.user_id);
    assert.equal(d.sent[0].data.source, "STORE");
    assert.equal((await svc.pendingOffersFor(db, f.H.id, d))[0].seconds_left, 30, "plazo propio del asignado");

    // H dice que no → I (el siguiente asignado), solo
    let r = await svc.declineOffer(db, out.route.id, f.H.id, depsAt(d, 5));
    assert.deepEqual(r.offers.map((o) => [o.driver_id, o.source]), [[f.I.id, "STORE"]]);
    // I no contesta: a los 30 s vence y pasa a los 3 más cercanos
    let t = await tickOn(db, d, 20, [out.route.id]);
    assert.equal(t.advanced, 0);
    t = await tickOn(db, d, 36, [out.route.id]);
    assert.equal(t.advanced, 1);
    let offers = await offersOf(db, out.route.id);
    assert.deepEqual(offers.filter((o) => o.source === "NEAREST").map((o) => o.driver_id), [f.A.id, f.B.id, f.C.id]);
    assert.deepEqual(offers.filter((o) => o.source === "STORE").map((o) => o.response), ["DECLINED", "EXPIRED"]);

    // max_rings (2) cuenta solo los anillos por cercanía: vence el primero → D; vence D → escala
    await tickOn(db, d, 97, [out.route.id]);
    offers = await offersOf(db, out.route.id);
    assert.deepEqual(offers.filter((o) => o.response === null).map((o) => o.driver_id), [f.D.id],
      "segundo anillo por cercanía sin repetir a H ni a I; J (11 km) queda afuera del radio de búsqueda");
    assert.equal((await dispatchOf(db, out.route.id)).status, "OFFERING");
    await tickOn(db, d, 158, [out.route.id]);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED");
    assert.equal(d.admin.length, 1);
  })
);

test("chofer asignado que acepta se lo queda; sin asignados en radio va directo a los más cercanos", { skip }, () =>
  tx(async (db) => {
    const f = await setupStoreDrivers(db);
    await storeDrivers.replaceForStore(db, f.store, [f.I.id], { actor: "test" });
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    assert.deepEqual(out.offers.map((o) => o.driver_id), [f.I.id]);
    assert.equal((await svc.pendingOffersFor(db, f.I.id, d))[0].seconds_left, 60, "sin plazo propio usa el de los anillos");
    const acc = await svc.acceptOffer(db, out.route.id, f.I.id, depsAt(d, 10));
    assert.equal(acc.route.driver_id, f.I.id);

    // I ya lleva un turbo; J está fuera de los 8 km → nadie asignado apto
    await storeDrivers.replaceForStore(db, f.store, [f.I.id, f.J.id], { actor: "test" });
    const out2 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 20));
    assert.deepEqual(out2.offers.map((o) => [o.driver_id, o.source]), [[f.A.id, "NEAREST"], [f.B.id, "NEAREST"], [f.C.id, "NEAREST"]]);

    // con el radio ampliado a 12 km, J entra
    await cfg.updateConfig(db, { store_driver_radius_km: 12 });
    const out3 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 30));
    assert.deepEqual(out3.offers.map((o) => [o.driver_id, o.source]), [[f.J.id, "STORE"]]);
  })
);

test("choferes de la tienda: el orden de la lista es la prioridad; repetidos e inexistentes se rechazan", { skip }, () =>
  tx(async (db) => {
    const f = await setupStoreDrivers(db);
    let list = await storeDrivers.replaceForStore(db, f.store, [f.I.id, f.H.id], { actor: "test" });
    assert.deepEqual(list.map((x) => [x.driver_id, x.priority]), [[f.I.id, 1], [f.H.id, 2]]);
    list = await storeDrivers.replaceForStore(db, f.store, [f.H.id], { actor: "test" });
    assert.deepEqual(list.map((x) => x.driver_id), [f.H.id], "reemplaza la lista entera");
    const all = await storeDrivers.listAll(db);
    assert.deepEqual(all.find((s) => s.store_id === f.store).drivers.map((x) => x.driver_id), [f.H.id]);
    await assert.rejects(() => storeDrivers.replaceForStore(db, f.store, [f.H.id, f.H.id]), /repetido/);
    await assert.rejects(() => storeDrivers.replaceForStore(db, f.store, [999999999]), /chofer inexistente/);
    await assert.rejects(() => storeDrivers.replaceForStore(db, 999999999, []), /tienda .* inexistente/);
    await assert.rejects(() => storeDrivers.replaceForStore(db, f.store, "x"), /debe ser una lista/);
    assert.deepEqual(await storeDrivers.replaceForStore(db, f.store, []), [], "lista vacía la deja sin asignados");
    await assert.rejects(() => cfg.updateConfig(db, { store_driver_radius_km: 0 }), /fuera de rango/);
    assert.equal((await cfg.updateConfig(db, { store_offer_timeout_seconds: "" })).store_offer_timeout_seconds, null);
  })
);

test("anillos de búsqueda: del más chico al más grande, salteando los vacíos, y cada uno con su plazo", { skip }, () =>
  tx(async (db) => {
    const f = await setupStoreDrivers(db);
    await cfg.updateConfig(db, { rings: [
      { radius_km: 2, ring_size: 3, offer_timeout_seconds: 30 },   // A (0,6) y B (1,1)
      { radius_km: 4, ring_size: 3, offer_timeout_seconds: 20 },   // C (2,2), D (3,3)
      { radius_km: 6, ring_size: 1, offer_timeout_seconds: 60 },   // I (4,4) — de a uno
    ] });
    const d = fakeDeps();
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, d);
    assert.deepEqual(out.offers.map((o) => [o.driver_id, o.search_ring]), [[f.A.id, 1], [f.B.id, 1]]);
    assert.equal((await svc.pendingOffersFor(db, f.A.id, d))[0].seconds_left, 30);
    await tickOn(db, d, 31, [out.route.id]);
    let offers = await offersOf(db, out.route.id);
    assert.deepEqual(offers.filter((o) => o.response === null).map((o) => o.driver_id), [f.C.id, f.D.id], "anillo 2: los que están entre 2 y 4 km");
    assert.equal((await svc.pendingOffersFor(db, f.C.id, depsAt(d, 31)))[0].seconds_left, 20, "plazo propio del anillo 2");
    await tickOn(db, d, 52, [out.route.id]);
    offers = await offersOf(db, out.route.id);
    assert.deepEqual(offers.filter((o) => o.response === null).map((o) => o.driver_id), [f.I.id], "anillo 3: de a uno, el más cercano que queda (I, 4,4 km)");
    await tickOn(db, d, 113, [out.route.id]);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED", "agotados los 3 anillos, escala");
    assert.equal(d.admin[0].data.reason, "RINGS_EXHAUSTED");

    // anillos sin nadie adentro se saltean en el momento
    await cfg.updateConfig(db, { rings: [
      { radius_km: 0.1, ring_size: 3, offer_timeout_seconds: 60 },
      { radius_km: 0.2, ring_size: 3, offer_timeout_seconds: 60 },
      { radius_km: 1.5, ring_size: 3, offer_timeout_seconds: 60 },
    ] });
    const out2 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 200));
    assert.deepEqual(out2.offers.map((o) => [o.driver_id, o.search_ring]), [[f.A.id, 3], [f.B.id, 3]]);
    // y si ninguno tiene a nadie, escala enseguida
    await cfg.updateConfig(db, { rings: [{ radius_km: 0.1, ring_size: 3, offer_timeout_seconds: 60 }] });
    const out3 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 300));
    assert.equal(out3.escalated, true);

    // el asignado a la tienda usa su propio radio, no el de los anillos
    await storeDrivers.replaceForStore(db, f.store, [f.H.id], { actor: "test" });
    const out4 = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 400));
    assert.deepEqual(out4.offers.map((o) => [o.driver_id, o.source]), [[f.H.id, "STORE"]]);
  })
);

/* ===== Ofrecer a un chofer elegido (ticket 133) ===== */

const offerRows = async (db, routeId) => (await db.query(
  `SELECT driver_id::int AS driver_id, source, response, offered_by FROM public.route_offers WHERE route_id = $1 ORDER BY driver_id`, [routeId]
)).rows;

test("ofrecer a un chofer elegido: una sola oferta MANUAL que cierra las de los anillos; el elegido la acepta y se lo queda", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.deepEqual(out.offers.map((o) => o.driver_id), [f.A.id, f.B.id, f.C.id]);

    const o = await svc.offerToDriver(db, { deliveryId, driverId: f.D.id }, { ...depsAt(d, 10), actor: "coordinadora" });
    assert.equal(o.created, false);
    assert.equal(o.route_id, out.route.id);
    assert.equal(o.seconds, 60, "el plazo del chofer de la tienda (sin configurar: el del anillo 1)");
    assert.deepEqual(o.offers.map((x) => [x.driver_id, x.source]), [[f.D.id, "MANUAL"]]);
    assert.equal((await dispatchOf(db, out.route.id)).status, "OFFERING");
    assert.equal((await routeOf(db, out.route.id)).driver_id, null, "ofrecer no asigna");
    const rows = await offerRows(db, out.route.id);
    assert.deepEqual(rows.filter((r) => r.driver_id !== f.D.id).map((r) => r.response), ["SUPERSEDED", "SUPERSEDED", "SUPERSEDED"]);
    assert.deepEqual(rows.find((r) => r.driver_id === f.D.id), { driver_id: f.D.id, source: "MANUAL", response: null, offered_by: "coordinadora" });

    // Al elegido le llega la oferta (el mismo tipo que ya entiende la app); a los del anillo ya no.
    const aviso = d.sent.at(-1);
    assert.equal(aviso.userId, f.D.user_id);
    assert.equal(aviso.type, "TURBO_OFFER");
    assert.equal(aviso.title, "Turbo para vos");
    assert.equal(aviso.data.routeId, out.route.id);
    assert.equal(aviso.data.kind, undefined, "sin `kind`: la app lo toma como oferta de Turbo");
    assert.equal((await svc.pendingOffersFor(db, f.D.id, depsAt(d, 11))).length, 1);
    assert.equal((await svc.pendingOffersFor(db, f.A.id, depsAt(d, 11))).length, 0);

    // Turbos de hoy dice a quién se le ofreció.
    const r = await today.listToday(db, {}, hoyEn(secs(12)));
    assert.match(r.turbos.find((t) => t.delivery_id === deliveryId).detalle, /^ofrecido a T turbo_\w+, esperando que lo acepte$/);

    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 15)), (e) => e.code === "TAKEN");
    const acc = await svc.acceptOffer(db, out.route.id, f.D.id, depsAt(d, 20));
    assert.equal(acc.route.driver_id, f.D.id);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ASSIGNED");

    // Ya con chofer, ofrecérselo a otro es un 409 que dice quién lo tiene.
    await assert.rejects(
      () => svc.offerToDriver(db, { deliveryId, driverId: f.A.id }, { ...depsAt(d, 25), actor: "coordinadora" }),
      (e) => e.code === "TAKEN" && e.statusCode === 409 && /mientras elegías, lo tomó T turbo_/.test(e.message)
    );
  })
);

test("oferta a mano rechazada o vencida: vuelve a escalado con aviso al coordinador y no sigue con los anillos", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.offerToDriver(db, { deliveryId, driverId: f.D.id }, { ...depsAt(d, 5), actor: "coordinadora" });

    // Rechaza: escalado, con el motivo y sin ofrecerle a nadie más.
    await svc.declineOffer(db, out.route.id, f.D.id, depsAt(d, 10));
    assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED");
    assert.ok((await warningsOf(db, out.route.id)).includes("MANUAL_DECLINED"));
    assert.equal(d.admin.length, 1);
    assert.equal(d.admin[0].title, "Turbo sin chofer");
    assert.match(d.admin[0].body, /: T turbo_\w+ no lo aceptó \(entregar antes de 12:00\)$/);
    assert.equal((await offerRows(db, out.route.id)).filter((r) => r.response === null).length, 0, "nadie más con oferta abierta");

    // Se lo vuelve a ofrecer al mismo (reusa su fila) y esta vez no contesta.
    const o2 = await svc.offerToDriver(db, { deliveryId, driverId: f.D.id }, { ...depsAt(d, 20), actor: "coordinadora" });
    assert.equal(o2.dispatch.status, "OFFERING");
    let t = await tickOn(db, d, 50, [out.route.id]);
    assert.equal((await dispatchOf(db, out.route.id)).status, "OFFERING", "a los 30 s sigue esperando");
    t = await tickOn(db, d, 81, [out.route.id]);
    assert.equal(t.advanced, 1);
    assert.equal((await dispatchOf(db, out.route.id)).status, "ESCALATED");
    assert.ok((await warningsOf(db, out.route.id)).includes("MANUAL_EXPIRED"));
    assert.equal(d.admin.length, 2);
    assert.match(d.admin[1].body, /: a T turbo_\w+ se le venció la oferta sin contestar/);
    assert.equal((await offerRows(db, out.route.id)).filter((r) => r.response === null).length, 0, "no arrancó los anillos solo");

    // «Reofrecer a todos» vuelve a las reglas: los anillos de siempre.
    const re = await svc.reoffer(db, out.route.id, depsAt(d, 90));
    assert.deepEqual(re.offers.map((x) => x.driver_id), [f.A.id, f.B.id, f.C.id]);
  })
);

test("ofrecer sin despacho vivo lo crea y se lo ofrece solo al elegido; un chofer sin habilitar o inactivo, no", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    // Comprado a las 15: fuera de franja, el automático lo saltea.
    const deliveryId = await mkDelivery(db, f.store, { purchaseAt: new Date("2026-09-24T15:00:00-03:00") });
    assert.equal((await svc.dispatchTurbo(db, { deliveryId }, d)).skipped, "OUT_OF_WINDOW");

    await assert.rejects(
      () => svc.offerToDriver(db, { deliveryId, driverId: f.E.id }, { ...depsAt(d, 5), actor: "coordinadora" }),
      (e) => e.code === "NOT_ENABLED" && e.statusCode === 409 && /no está habilitado para Turbo/.test(e.message)
    );
    await db.query(`UPDATE public.driver_data SET active = false WHERE id = $1`, [f.C.id]);
    await assert.rejects(
      () => svc.offerToDriver(db, { deliveryId, driverId: f.C.id }, { ...depsAt(d, 5), actor: "coordinadora" }),
      (e) => e.code === "DRIVER_NOT_FOUND" && e.statusCode === 404
    );
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.turbo_dispatches WHERE delivery_id = $1`, [deliveryId])).rows[0].n, 0, "los rechazos no dejan despacho");

    const o = await svc.offerToDriver(db, { deliveryId, driverId: f.B.id }, { ...depsAt(d, 6), actor: "coordinadora" });
    assert.equal(o.created, true);
    assert.ok(o.warnings.includes("FORCED") && o.warnings.includes("OUT_OF_WINDOW"));
    assert.deepEqual(await offerRows(db, o.route_id), [{ driver_id: f.B.id, source: "MANUAL", response: null, offered_by: "coordinadora" }]);
    assert.equal((await dispatchOf(db, o.route_id)).status, "OFFERING");
    assert.equal(d.sent.length, 1, "solo el elegido recibe la oferta");
    assert.equal(d.sent[0].userId, f.B.user_id);

    // Cerrado entre el sondeo y el clic: no se ofrece.
    await ops.reconcileFromProvider(db, deliveryId, "delivered");
    await assert.rejects(
      () => svc.offerToDriver(db, { deliveryId, driverId: f.A.id }, { ...depsAt(d, 8), actor: "coordinadora" }),
      (e) => e.code === "CLOSED" && e.statusCode === 409
    );
  })
);

/* ===== Promesa de entrega de Mercado Libre: programados (etapa 1) ===== */

// La promesa como la guarda el poller: el inicio en su columna y el fin solo
// en el crudo (shipping_option.estimated_delivery_time.offset.date).
async function setPromise(db, deliveryId, start, end = null) {
  const eta = { type: "known_frame", date: start, ...(end ? { offset: { date: end } } : {}) };
  await db.query(
    `INSERT INTO public.delivery_ml_data (delivery_id, estimated_delivery_date, raw_shipment) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (delivery_id) DO UPDATE SET estimated_delivery_date = EXCLUDED.estimated_delivery_date, raw_shipment = EXCLUDED.raw_shipment`,
    [deliveryId, start, JSON.stringify({ shipping_option: { estimated_delivery_time: eta } })]
  );
}
const MANANA_10 = "2026-09-25T10:00:00-03:00", MANANA_12 = "2026-09-25T12:00:00-03:00";
const routeDay = async (db, routeId) => (await db.query(`SELECT to_char(scheduled_date, 'YYYY-MM-DD') AS d FROM public.routes WHERE id = $1`, [routeId])).rows[0].d;
const dispatchRow = async (db, routeId) => (await db.query(`SELECT status, deadline_at, window_start_at, warnings FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0];

test("promesa para otro día: queda programado, sin ofertas ni avisos, con la fecha prometida y el fin de la franja de ML", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.equal(out.scheduled, true);
    assert.equal(out.scheduled_for, "2026-09-25");
    assert.deepEqual(out.offers, []);
    assert.equal(await routeDay(db, out.route.id), "2026-09-25");
    const td = await dispatchRow(db, out.route.id);
    assert.equal(td.status, "SCHEDULED");
    assert.equal(new Date(td.deadline_at).toISOString(), new Date(MANANA_12).toISOString(), "vence al fin de la franja de ML, no con la de Lynx (12:00 de hoy)");
    assert.equal(new Date(td.window_start_at).toISOString(), new Date(MANANA_10).toISOString());
    assert.equal((await offersOf(db, out.route.id)).length, 0);
    assert.equal(d.sent.length + d.admin.length, 0, "ni ofertas ni alarmas");

    // Hoy el tick no lo ofrece; mañana 08:29 tampoco; a las 08:30 sale por los anillos.
    let t = await tickOn(db, d, 60, [out.route.id]);
    assert.equal(t.scheduledActivated, 0);
    t = await svc.tick(db, { ...d, now: new Date("2026-09-25T08:29:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal((await dispatchRow(db, out.route.id)).status, "SCHEDULED");
    t = await svc.tick(db, { ...d, now: new Date("2026-09-25T08:30:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal(t.scheduledActivated, 1);
    assert.equal((await dispatchRow(db, out.route.id)).status, "OFFERING");
    assert.deepEqual((await offersOf(db, out.route.id)).map((o) => o.driver_id), [f.A.id, f.B.id, f.C.id]);
    assert.equal(d.sent.at(-1).type, "TURBO_OFFER");
  })
);

test("promesa para hoy: vence al fin de la franja de ML; sin promesa o sin su fin, con la franja de Lynx", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    // Compra 09:31 (franja 09-10 de Lynx, vence 12): ML la prometió de 12 a 14.
    const hoy = await mkDelivery(db, f.store);
    await setPromise(db, hoy, "2026-09-24T12:00:00-03:00", "2026-09-24T14:00:00-03:00");
    const out = await svc.dispatchTurbo(db, { deliveryId: hoy }, d);
    assert.equal(out.scheduled, undefined);
    assert.equal(out.offers.length, 3);
    const td = await dispatchRow(db, out.route.id);
    assert.equal(td.status, "OFFERING");
    assert.equal(new Date(td.deadline_at).toISOString(), new Date("2026-09-24T14:00:00-03:00").toISOString(), "vence cuando termina la promesa de ML, no a las 12 de Lynx");
    assert.equal(new Date(td.window_start_at).toISOString(), new Date("2026-09-24T12:00:00-03:00").toISOString());
    // Sin el fin de la franja en el crudo: la de Lynx, sin mezclarla con el inicio de ML.
    const sinFin = await mkDelivery(db, f.store);
    await setPromise(db, sinFin, "2026-09-24T12:00:00-03:00");
    const sf = await svc.dispatchTurbo(db, { deliveryId: sinFin }, depsAt(d, 3));
    const tdSf = await dispatchRow(db, sf.route.id);
    assert.equal(new Date(tdSf.deadline_at).toISOString(), new Date("2026-09-24T12:00:00-03:00").toISOString());
    assert.equal(tdSf.window_start_at, null);
    const sin = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 5));
    assert.equal(sin.dispatched, true);
    assert.equal(new Date((await dispatchRow(db, sin.route.id)).deadline_at).toISOString(), new Date("2026-09-24T12:00:00-03:00").toISOString());
    assert.equal((await dispatchRow(db, sin.route.id)).window_start_at, null);
    // Fuera de franja y con promesa de hoy: sigue sin despacho automático.
    const temprano = await mkDelivery(db, f.store, { purchaseAt: new Date("2026-09-24T07:41:00-03:00") });
    await setPromise(db, temprano, "2026-09-24T10:00:00-03:00", "2026-09-24T12:00:00-03:00");
    assert.equal((await svc.dispatchTurbo(db, { deliveryId: temprano }, depsAt(d, 6))).skipped, "OUT_OF_WINDOW");
    // Forzado por el coordinador: es para ahora aunque ML prometa mañana.
    const forzado = await mkDelivery(db, f.store);
    await setPromise(db, forzado, MANANA_10, MANANA_12);
    const fz = await svc.dispatchTurbo(db, { deliveryId: forzado, force: true }, { ...depsAt(d, 7), actor: "coordinador" });
    assert.equal((await dispatchRow(db, fz.route.id)).status, "OFFERING");
    assert.equal(await routeDay(db, fz.route.id), "2026-09-24");
    assert.equal(new Date((await dispatchRow(db, fz.route.id)).deadline_at).toISOString(), new Date("2026-09-24T12:00:00-03:00").toISOString(), "para ahora: la franja de hoy");
  })
);

test("asignación a mano: también vence con la promesa de ML de hoy", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, "2026-09-24T11:00:00-03:00", "2026-09-24T13:00:00-03:00");
    const m = await svc.assignManual(db, { deliveryId, driverId: f.A.id, expectedDriverId: null }, { ...depsAt(d, 5), actor: "coordinador" });
    assert.equal(m.created, true);
    const td = await dispatchRow(db, m.route.id);
    assert.equal(new Date(td.deadline_at).toISOString(), new Date("2026-09-24T13:00:00-03:00").toISOString());
    assert.equal(new Date(td.window_start_at).toISOString(), new Date("2026-09-24T11:00:00-03:00").toISOString());
    assert.match(d.sent.at(-1).body, /entregar antes de 13:00/);
  })
);

test("programado aceptado antes: el chofer sigue recibiendo los de hoy y no salta el aviso de «sin reportar»; si lo rechaza, vuelve a programado", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    await cfg.updateConfig(db, { deadline_warn_minutes: 0, silence_alert_minutes: 10 });
    const deManana = await mkDelivery(db, f.store);
    await setPromise(db, deManana, MANANA_10, MANANA_12);
    const prog = await svc.dispatchTurbo(db, { deliveryId: deManana }, d);
    await svc.offerToDriver(db, { deliveryId: deManana, driverId: f.A.id }, { ...depsAt(d, 5), actor: "coordinadora" });
    await svc.acceptOffer(db, prog.route.id, f.A.id, depsAt(d, 8));
    assert.equal((await dispatchRow(db, prog.route.id)).status, "ASSIGNED");
    assert.equal((await routeOf(db, prog.route.id)).driver_id, f.A.id);

    // A tiene un Turbo de mañana: igual le llegan los de hoy.
    assert.ok(await isEligible(db, f.A.id, "2026-09-24"));
    const deHoy = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 10));
    assert.ok(deHoy.offers.some((o) => o.driver_id === f.A.id));
    // Mañana ya es su día: ahí sí cuenta.
    assert.ok(!(await isEligible(db, f.A.id, "2026-09-25")));

    // Un chofer sin posiciones con un Turbo de hoy avisa «sin reportar»; con uno de mañana, no.
    const H = await mkDriver(db);
    const hoyH = await svc.assignManual(db, { deliveryId: await mkDelivery(db, f.store), driverId: H.id, expectedDriverId: null }, { ...depsAt(d, 12), actor: "coordinadora" });
    const K = await mkDriver(db);
    const mananaK = await mkDelivery(db, f.store);
    await setPromise(db, mananaK, MANANA_10, MANANA_12);
    const progK = await svc.dispatchTurbo(db, { deliveryId: mananaK }, depsAt(d, 13));
    await svc.assignManual(db, { deliveryId: mananaK, driverId: K.id, expectedDriverId: null }, { ...depsAt(d, 14), actor: "coordinadora" });
    const w = await svc.watchAssigned(db, { ...depsAt(d, 20), onlyRouteIds: [hoyH.route.id, progK.route.id] });
    assert.equal(w.silence, 1, "solo el de hoy");
    assert.equal(d.admin.at(-1).data.routeId, hoyH.route.id);

    // Ofrecido a mano antes de su día y rechazado: vuelve a programado, sin la alarma de «Turbo sin chofer».
    const otro = await mkDelivery(db, f.store);
    await setPromise(db, otro, MANANA_10, MANANA_12);
    const prog2 = await svc.dispatchTurbo(db, { deliveryId: otro }, depsAt(d, 30));
    await svc.offerToDriver(db, { deliveryId: otro, driverId: f.B.id }, { ...depsAt(d, 31), actor: "coordinadora" });
    const antes = d.admin.length;
    await svc.declineOffer(db, prog2.route.id, f.B.id, depsAt(d, 35));
    const td2 = await dispatchRow(db, prog2.route.id);
    assert.equal(td2.status, "SCHEDULED");
    assert.ok(td2.warnings.includes("MANUAL_DECLINED"));
    assert.equal(d.admin.length, antes + 1);
    assert.equal(d.admin.at(-1).title, "Turbo programado sin chofer");
    assert.match(d.admin.at(-1).body, /: T turbo_\w+ no lo aceptó\. Sigue programado y sale a ofrecerse el 25\/09 a las 08:30$/);
    // Y al día siguiente sale como cualquier programado.
    const t = await svc.tick(db, { ...d, now: new Date("2026-09-25T08:31:00-03:00"), onlyRouteIds: [prog2.route.id] });
    assert.equal(t.scheduledActivated, 1);
  })
);

test("programado: si ML mueve la promesa, se mueven la fecha y el vencimiento; cancelado en ML, no se ofrece y el barrido lo cierra", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await setPromise(db, deliveryId, "2026-09-26T12:00:00-03:00", "2026-09-26T14:00:00-03:00");
    const t = await tickOn(db, d, 30, [out.route.id]);
    assert.equal(t.scheduledMoved, 1);
    assert.equal(await routeDay(db, out.route.id), "2026-09-26");
    const td = await dispatchRow(db, out.route.id);
    assert.equal(new Date(td.deadline_at).toISOString(), new Date("2026-09-26T14:00:00-03:00").toISOString());
    assert.ok(td.warnings.includes("RESCHEDULED"));
    // El 25 a las 08:30 ya no es su día.
    await svc.tick(db, { ...d, now: new Date("2026-09-25T08:31:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal(td.status, "SCHEDULED");
    assert.equal((await dispatchRow(db, out.route.id)).status, "SCHEDULED");

    await ops.reconcileFromProvider(db, deliveryId, "cancelled");
    const t2 = await svc.tick(db, { ...d, now: new Date("2026-09-26T08:31:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal(t2.scheduledActivated, 0, "cancelado: no se ofrece");
    assert.equal((await routeOf(db, out.route.id)).status, "CANCELLED");
    assert.equal((await dispatchRow(db, out.route.id)).status, "CANCELLED");
    assert.equal((await offersOf(db, out.route.id)).length, 0);
  })
);

test("Turbos de hoy: un programado se ve PROGRAMADO, con día y franja, no cuenta como sin chofer; el día prometido es de ese día", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    await svc.dispatchTurbo(db, { deliveryId }, d);
    const r = await today.listToday(db, {}, hoyEn(secs(10)));
    const fila = r.turbos.find((x) => x.delivery_id === deliveryId);
    assert.equal(fila.estado, "PROGRAMADO");
    assert.equal(fila.detalle, "para mañana de 10:00 a 12:00 · sale a ofrecerse a las 08:30");
    assert.equal(fila.despacho.scheduled_date, "2026-09-25");
    assert.ok(r.resumen.programados >= 1 && r.resumen.para_otro_dia >= 1);
    const live = await liveSvc.live(db, hoyEn(secs(10)));
    const tienda = live.stores.find((s) => s.id === f.store);
    if (tienda) assert.equal(tienda.turbos.programados, 1);

    const r2 = await today.listToday(db, { date: "2026-09-25" }, hoyEn(new Date("2026-09-25T08:00:00-03:00")));
    const fila2 = r2.turbos.find((x) => x.delivery_id === deliveryId);
    assert.equal(fila2.de_dias_anteriores, false, "comprado ayer, pero es de hoy");
    assert.equal(fila2.detalle, "para hoy de 10:00 a 12:00 · sale a ofrecerse a las 08:30");
  })
);

test("configuración: la hora de salida de los programados se guarda como HH:MM y se rechaza una hora inválida", { skip }, () =>
  tx(async (db) => {
    assert.equal((await cfg.updateConfig(db, { scheduled_offer_at: "9:05" })).scheduled_offer_at, "09:05");
    assert.equal((await cfg.updateConfig(db, { quiet_from: "22:15" })).quiet_from, "22:15");
    await assert.rejects(() => cfg.updateConfig(db, { quiet_from: "x" }), (e) => e.code === "BAD_VALUE");
    await assert.rejects(() => cfg.updateConfig(db, { scheduled_offer_at: "25:00" }), (e) => e.code === "BAD_VALUE" && e.statusCode === 400);
  })
);

test("tienda: ve sus Turbos programados para otro día, con día y franja; los de otra tienda, no", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const mkSeller = async (storeId) => {
      const u = uniq();
      const user = (await db.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'SELLER') RETURNING id::int AS id`, [`vend_${u}`, `vend_${u}@test.local`])).rows[0].id;
      const seller = (await db.query(`INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [user])).rows[0].id;
      if (storeId) await db.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [seller, storeId]);
      return user;
    };
    const suyo = await mkSeller(f.store);
    const otro = await mkSeller(await mkStore(db));
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    await svc.dispatchTurbo(db, { deliveryId }, d);
    await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 5)); // uno de hoy: no va
    const mios = await today.scheduledForSeller(db, suyo, hoyEn(secs(10)));
    assert.equal(mios.length, 1);
    assert.deepEqual({ dia: mios[0].dia, desde: mios[0].desde, hasta: mios[0].hasta }, { dia: "2026-09-25", desde: "10:00", hasta: "12:00" });
    assert.deepEqual(await today.scheduledForSeller(db, otro, hoyEn(secs(10))), []);
    // El día prometido ya no es «para otro día».
    assert.deepEqual(await today.scheduledForSeller(db, suyo, hoyEn(new Date("2026-09-25T08:00:00-03:00"))), []);
  })
);

test("programado: «Ofrecer ahora» sin choferes disponibles no escala, sigue programado y lo avisa como programado", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    await db.query(`UPDATE public.driver_data SET turbo_enabled = false WHERE turbo_enabled`);
    const r = await svc.reoffer(db, out.route.id, depsAt(d, 20));
    assert.equal(r.scheduled, true);
    assert.equal(r.escalated, false);
    assert.equal((await dispatchRow(db, out.route.id)).status, "SCHEDULED");
    assert.ok((await dispatchRow(db, out.route.id)).warnings.includes("NO_CANDIDATES"));
    assert.equal(d.admin.at(-1).title, "Turbo programado sin chofer");
    assert.match(d.admin.at(-1).body, /: nadie lo tomó\. Sigue programado y sale a ofrecerse el 25\/09 a las 08:30$/);
  })
);

/* ===== Aceptación anticipada de un programado (etapa 1b) ===== */

test("aceptación anticipada: al entrar un programado se les ofrece a los choferes de la tienda, sin GPS y con «Turbo para mañana»; el primero que acepta se lo queda para ese día", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const K = await mkDriver(db); // sin posición: para mañana no hace falta
    await storeDrivers.replaceForStore(db, f.store, [K.id, f.D.id], { actor: "test" });
    const deliveryId = await mkDelivery(db, f.store);
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.equal(out.scheduled, true);
    assert.deepEqual(out.offers.map((o) => [o.driver_id, o.source, o.ring]), [[K.id, "STORE", 0], [f.D.id, "STORE", 0]]);
    assert.equal((await dispatchRow(db, out.route.id)).status, "SCHEDULED", "sigue programado mientras tanto");
    assert.equal(d.sent.length, 2);
    assert.equal(d.sent[0].title, "Turbo para mañana");
    assert.match(d.sent[0].body, /, mañana de 10:00 a 12:00\. No lo retires antes de ese día\.$/);
    assert.equal(d.sent[0].data.scheduled_date, "2026-09-25");
    assert.equal(d.admin.length, 0);

    const mias = await svc.pendingOffersFor(db, K.id, depsAt(d, 60));
    assert.equal(mias.length, 1);
    assert.equal(mias[0].scheduled_date, "2026-09-25");
    assert.equal(new Date(mias[0].window_start_at).toISOString(), new Date(MANANA_10).toISOString());
    // Tienda con choferes asignados: la oferta vale hasta que termina su prioridad (09:00 de mañana).
    assert.equal(new Date(mias[0].expires_at).toISOString(), new Date("2026-09-25T09:00:00-03:00").toISOString());
    const r = await today.listToday(db, {}, hoyEn(secs(60)));
    assert.equal(r.turbos.find((x) => x.delivery_id === deliveryId).detalle, "para mañana de 10:00 a 12:00 · ofrecido a 2 choferes de la tienda · sale a ofrecerse a las 09:00");

    const acc = await svc.acceptOffer(db, out.route.id, K.id, depsAt(d, 120));
    assert.equal(acc.route.driver_id, K.id);
    assert.equal((await dispatchRow(db, out.route.id)).status, "ASSIGNED");
    assert.equal(await routeDay(db, out.route.id), "2026-09-25", "es para ese día");
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.D.id, depsAt(d, 130)), (e) => e.code === "TAKEN");
    // Al día siguiente no se vuelve a ofrecer: ya tiene chofer.
    const t = await svc.tick(db, { ...d, now: new Date("2026-09-25T08:31:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal(t.scheduledActivated, 0);
    assert.equal((await routeOf(db, out.route.id)).driver_id, K.id);
  })
);

test("aceptación anticipada fuera de hora: desde las 21:00 la oferta se crea sin aviso; si nadie la toma, a las 09:00 (fin de la prioridad de la tienda) sale de nuevo, primero al chofer de la tienda", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const noche = new Date("2026-09-24T22:00:00-03:00");
    const d = fakeDeps(noche);
    const K = await mkDriver(db, { pos: { latitude: -34.601, longitude: -58.401 } });
    await storeDrivers.replaceForStore(db, f.store, [K.id], { actor: "test" });
    const deliveryId = await mkDelivery(db, f.store, { purchaseAt: noche });
    await setPromise(db, deliveryId, MANANA_10, MANANA_12);
    const out = await svc.dispatchTurbo(db, { deliveryId }, d);
    assert.equal(out.offers.length, 1, "la oferta se crea igual");
    assert.equal(d.sent.length, 0, "pero sin aviso");
    assert.equal((await svc.pendingOffersFor(db, K.id, { ...d, now: new Date("2026-09-24T23:00:00-03:00") })).length, 1, "el chofer la ve en sus ofertas");
    // Rechazarla no la escala: sigue programado.
    await svc.declineOffer(db, out.route.id, K.id, { ...d, now: new Date("2026-09-24T23:30:00-03:00") });
    assert.equal((await dispatchRow(db, out.route.id)).status, "SCHEDULED");
    assert.equal(d.admin.length, 0);
    // A las 08:30 todavía es de la tienda: no sale.
    const antes = await svc.tick(db, { ...d, now: new Date("2026-09-25T08:30:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal(antes.scheduledActivated, 0);
    assert.equal((await dispatchRow(db, out.route.id)).status, "SCHEDULED");
    // A las 09:00, un ciclo nuevo: el chofer de la tienda primero, aunque haya dicho que no a la noche.
    const t = await svc.tick(db, { ...d, now: new Date("2026-09-25T09:00:00-03:00"), onlyRouteIds: [out.route.id] });
    assert.equal(t.scheduledActivated, 1);
    const ofertas = await offersOf(db, out.route.id);
    assert.deepEqual(ofertas.map((o) => [o.driver_id, o.source, o.response]), [[K.id, "STORE", null]]);
    assert.equal(d.sent.at(-1).type, "TURBO_OFFER");
    assert.equal(d.sent.at(-1).userId, K.user_id);
  })
);
