// Grupos Turbo contra un Postgres REAL (el del ambiente de prueba, con la
// migración aplicada): el chofer acepta Turbos de a uno, los de una misma
// tienda quedan en un grupo con un solo retiro, el tope de su turno y el plan
// deciden si se le ofrece otro, y el grupo se trabaja como un recorrido. Cada
// prueba corre en una transacción que se deshace al final. Valhalla se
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
const uniq = () => `${Date.now().toString(36)}g${(seq++).toString(36)}`;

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

test("grupos: el chofer que ya lleva un Turbo recibe otro de la misma tienda y queda en el mismo grupo, con un solo retiro; otra tienda, otro grupo", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    const g1 = t1.acc.group_id;
    assert.ok(g1, "aceptar lo suma a un grupo");
    assert.equal(await groupOf(db, t1.routeId), g1);
    assert.ok((await groups.groupDetail(db, g1)).turbos[0].eta, "el primero ya tiene hora estimada");

    const t2 = await dispatchAndAccept(db, d, f.store, f.A, 10);
    assert.equal(t2.acc.group_id, g1, "misma tienda con el retiro abierto: el mismo grupo");
    const t3 = await dispatchAndAccept(db, d, f.store2, f.A, 20);
    assert.notEqual(t3.acc.group_id, g1, "otra tienda: otro grupo");

    const det = await groups.groupDetail(db, g1, { driverId: f.A.id });
    assert.equal(det.status, "ASSIGNED");
    assert.equal(det.stores.length, 1);
    assert.equal(det.stores[0].turbos, 2);
    assert.deepEqual(det.turbos.map((t) => t.route_id).sort(), [t1.routeId, t2.routeId].sort());
    assert.ok(det.turbos.every((t) => t.eta), "cada entrega con su hora estimada");
    assert.ok(det.stores[0].eta, "y el retiro también");
    await assert.rejects(() => groups.groupDetail(db, g1, { driverId: f.B.id }), (e) => e.code === "NOT_YOURS");

    const mine = await groups.groupsForDriver(db, f.A.id, "2026-09-24", d);
    assert.equal(mine.groups.length, 2);
    assert.deepEqual([mine.load.morning, mine.load.cap_morning, mine.load.other, mine.load.cap_other], [3, 10, 0, 5]);
    // La lista de recorridos de la app trae el grupo de cada Turbo.
    const list = await routes.listRoutes(db, { driverId: f.A.id, date: "2026-09-24" });
    assert.deepEqual(new Set(list.map((r) => r.turbo_group_id)), new Set([g1, t3.acc.group_id]));
  })
);

test("tope: con el turno lleno no se le ofrece; su «Acepto» da 409 CAP_REACHED; lo ofrecido o asignado a mano entra igual, con el aviso", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await db.query(`UPDATE public.driver_data SET turbo_max_morning = 1 WHERE id = $1`, [f.A.id]);
    const d = fakeDeps();
    await dispatchAndAccept(db, d, f.store, f.A, 0);
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store) }, depsAt(d, 10));
    assert.ok(!out.offers.some((o) => o.driver_id === f.A.id), "con su tope propio (1) lleno, A no entra en el anillo");
    assert.ok(out.offers.some((o) => o.driver_id === f.B.id));
    await forceOffer(db, out.route.id, f.A.id, 11);
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 12)), (e) => e.code === "CAP_REACHED" && e.statusCode === 409 && /el tope es 1/.test(e.message));
    // A mano, el coordinador decide: se asigna, con el aviso, y va al mismo grupo (misma tienda).
    const man = await svc.assignManual(db, { deliveryId: out.dispatch.delivery_id, driverId: f.A.id, expectedDriverId: null }, depsAt(d, 20));
    assert.equal(man.route.driver_id, f.A.id);
    assert.ok(man.warnings.includes("CAP_REACHED"));
    assert.ok(man.group_id);
    // Uno de la tarde no cuenta contra el tope de la mañana.
    const tarde = await mkDelivery(db, f.store, new Date("2026-09-24T10:31:00-03:00"));
    await db.query(`UPDATE public.turbo_delivery_windows SET deliver_by = '15:00' WHERE weekday = 4 AND starts_at = '10:00'`);
    const out2 = await svc.dispatchTurbo(db, { deliveryId: tarde }, { ...d, now: new Date("2026-09-24T10:31:00-03:00") });
    assert.ok(out2.offers.some((o) => o.driver_id === f.A.id), "vence 15:00: turno resto, con lugar");
  })
);

test("plan: si con el Turbo nuevo una entrega aceptada llega tarde, no se le ofrece y su «Acepto» da 409 NOT_FEASIBLE", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    // 40 min entre cada punto: el primero (vence 12:00) llega 11:01; uno de
    // otra tienda lo atrasaría o llegaría tarde él.
    const d = fakeDeps({ minutes: 40 });
    await dispatchAndAccept(db, d, f.store, f.A, 0);
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store2) }, depsAt(d, 10));
    assert.ok(!out.offers.some((o) => o.driver_id === f.A.id), "no le entra: no se le ofrece");
    await forceOffer(db, out.route.id, f.A.id, 11);
    await assert.rejects(() => svc.acceptOffer(db, out.route.id, f.A.id, depsAt(d, 12)), (e) => e.code === "NOT_FEASIBLE" && e.statusCode === 409);
    // Con 5 min entre puntos, entra.
    const fit = await groups.checkFit(db, { driverId: f.A.id, routeId: out.route.id }, { ...fakeDeps({ minutes: 5 }), now: secs(13) });
    assert.equal(fit.ok, true);
    // Valhalla caído: estima en línea recta y lo dice.
    const caido = await groups.checkFit(db, { driverId: f.A.id, routeId: out.route.id }, { ...d, now: secs(14), streetMatrix: async () => { throw new Error("timeout"); } });
    assert.equal(caido.estimated, true);
  })
);

test("grupo en la calle: Comenzar inicia sus Turbos, Llegué y Cerrar retiro una vez por tienda, cada paquete contra su Turbo; uno que se suma en la tienda sale con el grupo", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    const t2 = await dispatchAndAccept(db, d, f.store, f.A, 10);
    const g = t1.acc.group_id;
    await assert.rejects(() => groups.storeAction(db, g, f.store, "ARRIVED", f.A.id, depsAt(d, 15)), (e) => e.code === "NOT_STARTED");
    const st = await groups.startGroup(db, g, f.A.id, depsAt(d, 20));
    assert.equal(st.started, 2);
    assert.equal(st.group.status, "IN_PROGRESS");
    await assert.rejects(() => groups.startGroup(db, g, f.B.id, depsAt(d, 21)), (e) => e.code === "NOT_YOURS");
    await assert.rejects(() => groups.storeAction(db, g, f.store, "DONE", f.A.id, depsAt(d, 22)), (e) => e.code === "BAD_STATE", "cerrar sin llegar, no");
    const arr = await groups.storeAction(db, g, f.store, "ARRIVED", f.A.id, depsAt(d, 30));
    assert.equal(arr.stops, 2);
    assert.equal(arr.group.stores[0].pickup_status, "ARRIVED");

    // Entra otro Turbo de la misma tienda con A adentro: se suma al mismo retiro.
    const t3 = await dispatchAndAccept(db, d, f.store, f.A, 40);
    assert.equal(t3.acc.group_id, g);
    for (const t of [t1, t2, t3]) await groups.collect(db, g, t.routeId, f.A.id, depsAt(d, 50));
    const det = await groups.groupDetail(db, g);
    assert.ok(det.turbos.every((t) => t.collected && t.ops_status === "OUT_FOR_DELIVERY"), JSON.stringify(det.turbos.map((t) => [t.route_id, t.collected, t.ops_status])));
    assert.ok(det.turbos.every((t) => t.route_status === "IN_PROGRESS"), "el que se sumó salió con el grupo");
    const done = await groups.storeAction(db, g, f.store, "DONE", f.A.id, depsAt(d, 60));
    assert.equal(done.stops, 3);
    assert.equal(done.group.stores[0].pickup_status, "DONE");
    assert.equal(done.group.stores[0].collected, 3);

    // Con el retiro cerrado, uno nuevo de la misma tienda es otra visita: otro grupo.
    const t4 = await dispatchAndAccept(db, d, f.store, f.A, 70);
    assert.notEqual(t4.acc.group_id, g);

    // Terminar: solo los que tienen todas sus paradas cerradas.
    const dl = (await db.query(`SELECT delivery_id::int AS id FROM public.turbo_dispatches WHERE route_id = $1`, [t1.routeId])).rows[0].id;
    await ops.transition(db, dl, ops.OPS.DELIVERED, { source: "system", actor: "test", routeId: t1.routeId });
    await routes.transitionStop(db, det.turbos.find((t) => t.route_id === t1.routeId).dropoff_stop_id, "DONE", { driverId: f.A.id });
    const fin = await groups.completeGroup(db, g, f.A.id, depsAt(d, 80));
    assert.deepEqual(fin.completed, [t1.routeId]);
    assert.deepEqual(fin.pending.sort(), [t2.routeId, t3.routeId].sort());
  })
);

test("terminar: una entrega que Mercado Libre ya dio por entregada se cierra sola; la que no, deja el Turbo pendiente", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    const t2 = await dispatchAndAccept(db, d, f.store, f.A, 10);
    const t3 = await dispatchAndAccept(db, d, f.store, f.A, 20);
    const g = t1.acc.group_id;
    await groups.startGroup(db, g, f.A.id, depsAt(d, 30));
    await groups.storeAction(db, g, f.store, "ARRIVED", f.A.id, depsAt(d, 40));
    for (const t of [t1, t2, t3]) await groups.collect(db, g, t.routeId, f.A.id, depsAt(d, 50));
    await groups.storeAction(db, g, f.store, "DONE", f.A.id, depsAt(d, 60));
    const det = await groups.groupDetail(db, g);
    const deliveryOf = async (routeId) => (await db.query(`SELECT delivery_id::int AS id FROM public.turbo_dispatches WHERE route_id = $1`, [routeId])).rows[0].id;
    // t1: entregado en Envíos Flex, sin «Cerrar parada». t2: además cerró la parada a mano. t3: sin entregar.
    for (const t of [t1, t2]) await ops.transition(db, await deliveryOf(t.routeId), ops.OPS.DELIVERED, { source: "system", actor: "test", routeId: t.routeId });
    await routes.transitionStop(db, det.turbos.find((t) => t.route_id === t2.routeId).dropoff_stop_id, "DONE", { driverId: f.A.id });
    const fin = await groups.completeGroup(db, g, f.A.id, depsAt(d, 80));
    assert.deepEqual(fin.completed.sort(), [t1.routeId, t2.routeId].sort());
    assert.deepEqual(fin.pending, [t3.routeId]);
    const stop = (await db.query(`SELECT status, notes FROM public.route_stops WHERE route_id = $1 AND type = 'DELIVERY'`, [t1.routeId])).rows[0];
    assert.equal(stop.status, "DONE");
    assert.match(stop.notes, /cerrada al terminar/);
    const abierta = (await db.query(`SELECT status FROM public.route_stops WHERE route_id = $1 AND type = 'DELIVERY'`, [t3.routeId])).rows[0];
    assert.equal(abierta.status, "PENDING", "la que no se entregó sigue abierta");
  })
);

test("desasignar o reasignar: el Turbo sale del grupo del chofer anterior y entra al del nuevo", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    const t2 = await dispatchAndAccept(db, d, f.store, f.A, 10);
    // Reasignado a B a mano: va a un grupo de B.
    const man = await svc.assignManual(db, { deliveryId: (await db.query(`SELECT delivery_id::int AS id FROM public.turbo_dispatches WHERE route_id = $1`, [t2.routeId])).rows[0].id, driverId: f.B.id, expectedDriverId: f.A.id }, depsAt(d, 20));
    assert.ok(man.group_id && man.group_id !== t1.acc.group_id);
    assert.equal((await groups.groupDetail(db, t1.acc.group_id)).turbos.length, 1, "en el de A queda uno");
    // Desasignado (PUT del chofer en null): el barrido lo saca del grupo.
    await routes.assignDriver(db, t1.routeId, null, { actor: "test" });
    await svc.tick(db, { ...depsAt(d, 30), onlyRouteIds: [t1.routeId] });
    assert.equal(await groupOf(db, t1.routeId), null);
  })
);

test("en la calle: el plan se recalcula y avisa «Turbo en riesgo» una sola vez", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    await groups.startGroup(db, t1.acc.group_id, f.A.id, depsAt(d, 10));
    // Una hora y media entre puntos: el de las 12:00 no llega.
    const lento = { ...d, streetMatrix: matrixOf(90), onlyRouteIds: [t1.routeId] };
    await db.query(`UPDATE public.turbo_groups SET plan_at = NULL WHERE id = $1`, [t1.acc.group_id]);
    const r1 = await groups.refreshPlans(db, depsAt(lento, 600));
    assert.deepEqual([r1.refreshed, r1.risk], [1, 1]);
    assert.equal(d.admin.at(-1).title, "Turbo en riesgo");
    assert.equal(d.admin.at(-1).data.routeId, t1.routeId);
    const det = await groups.groupDetail(db, t1.acc.group_id);
    assert.ok(det.turbos[0].slack_minutes < 0, "el plan guardado lo muestra atrasado");
    await db.query(`UPDATE public.turbo_groups SET plan_at = NULL WHERE id = $1`, [t1.acc.group_id]);
    const r2 = await groups.refreshPlans(db, depsAt(lento, 900));
    assert.deepEqual([r2.refreshed, r2.risk], [1, 0], "el aviso sale una vez");
  })
);

test("varias tiendas (group_mode free): un Turbo de otra tienda se suma al grupo del chofer si el plan entra", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    await cfg.updateConfig(db, { group_mode: "free" });
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    const t2 = await dispatchAndAccept(db, d, f.store2, f.A, 10);
    assert.equal(t2.acc.group_id, t1.acc.group_id, "otra tienda, el mismo grupo");
    const det = await groups.groupDetail(db, t1.acc.group_id);
    assert.equal(det.stores.length, 2, "dos retiros, uno por tienda");
    assert.equal(det.turbos.length, 2);
    // Con 40 min entre puntos no entra: no se le ofrece (como siempre).
    const lento = fakeDeps({ minutes: 40 });
    const out = await svc.dispatchTurbo(db, { deliveryId: await mkDelivery(db, f.store2) }, depsAt(lento, 20));
    assert.ok(!out.offers.some((o) => o.driver_id === f.A.id));
  })
);

test("mover: el chofer separa un Turbo en un grupo nuevo y lo vuelve a juntar; por tienda no junta tiendas distintas", { skip }, () =>
  tx(async (db) => {
    const f = await setup(db);
    const d = fakeDeps();
    const t1 = await dispatchAndAccept(db, d, f.store, f.A, 0);
    const t2 = await dispatchAndAccept(db, d, f.store, f.A, 10);
    const t3 = await dispatchAndAccept(db, d, f.store2, f.A, 20);
    const g1 = t1.acc.group_id, g2 = t3.acc.group_id;
    assert.equal(t2.acc.group_id, g1);
    const sep = await groups.moveTurbo(db, g1, t2.routeId, null, f.A.id, depsAt(d, 30));
    assert.deepEqual(sep.from.turbos.map((t) => t.route_id), [t1.routeId]);
    assert.deepEqual(sep.to.turbos.map((t) => t.route_id), [t2.routeId]);
    assert.notEqual(sep.to.id, g1);
    assert.ok(Array.isArray(sep.late));
    const back = await groups.moveTurbo(db, sep.to.id, t2.routeId, g1, f.A.id, depsAt(d, 40));
    assert.equal(back.to.turbos.length, 2);
    assert.equal(back.from.turbos.length, 0, "el grupo que quedó vacío");
    assert.ok(!(await groups.groupsForDriver(db, f.A.id, "2026-09-24", d)).groups.some((g) => g.id === sep.to.id), "y ya no sale en la lista");
    await assert.rejects(() => groups.moveTurbo(db, g1, t1.routeId, g2, f.A.id, depsAt(d, 50)), (e) => e.code === "OTHER_STORE");
    await assert.rejects(() => groups.moveTurbo(db, g1, t1.routeId, g2, f.B.id, depsAt(d, 50)), (e) => e.code === "NOT_YOURS");
    await assert.rejects(() => groups.moveTurbo(db, g1, t3.routeId, null, f.A.id, depsAt(d, 50)), (e) => e.code === "NOT_IN_GROUP");
    await cfg.updateConfig(db, { group_mode: "free" });
    const junto = await groups.moveTurbo(db, g1, t1.routeId, g2, f.A.id, depsAt(d, 60));
    assert.equal(junto.to.stores.length, 2, "con varias tiendas, sí");
  })
);

test.after(async () => { await pool?.end(); });
