// Rondas fijas contra el Postgres del ambiente (BEGIN … ROLLBACK). Se saltea sin TEST_PG_HOST.
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
const tpl = require("../current/routes/templateService");
const svc = require("../current/routes/routeService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
async function fixtures(db) {
  const stores = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 3`)).rows.map((r) => r.id);
  const drivers = (await db.query(`SELECT d.id::int AS id, u.id::int AS user_id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 2`)).rows;
  return { stores, drivers };
}
const LUNES = "2026-09-14", DOMINGO = "2026-09-13";

// Las pruebas cuentan lo que se genera y a quién se avisa: si la base tiene
// rondas reales activas, salen mezcladas y los números no cierran. Se apagan
// dentro de la transacción (se deshace al final, no toca las rondas reales).
async function soloEstaPrueba(db) {
  await db.query(`UPDATE public.route_templates SET active = false`);
}

test("crear una ronda: tiendas en orden, salidas con días y chofer habitual; validaciones", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await soloEstaPrueba(db);
    const t = await tpl.createTemplate(db, {
      name: "Norte 1", stores: [stores[1], stores[0]], created_by: "prueba",
      departures: [{ departure_time: "9:00", weekdays: [1, 2, 3, 4, 5, 6], default_driver_id: drivers[0].id }, { departure_time: "17:00", weekdays: [1, 3, 5], window_seq: 2 }],
    });
    assert.equal(t.stops.map((s) => s.store_id).join(","), `${stores[1]},${stores[0]}`, "el orden es el que se mandó");
    assert.equal(t.departures.length, 2);
    assert.equal(t.departures[0].departure_time, "09:00:00");
    assert.deepEqual(t.departures[0].weekdays, [1, 2, 3, 4, 5, 6]);
    assert.equal(t.departures[0].default_driver_id, drivers[0].id);
    assert.equal(t.departures[1].window_seq, 2);

    await assert.rejects(() => tpl.createTemplate(db, { name: "", stores: [stores[0]], departures: [{ departure_time: "9:00", weekdays: [1] }] }), /name requerido/);
    await assert.rejects(() => tpl.createTemplate(db, { name: "x", stores: [stores[0], stores[0]], departures: [{ departure_time: "9:00", weekdays: [1] }] }), /dos veces/);
    await assert.rejects(() => tpl.createTemplate(db, { name: "x", stores: [stores[0]], departures: [] }), /al menos una salida/);
    await assert.rejects(() => tpl.createTemplate(db, { name: "x", stores: [stores[0]], departures: [{ departure_time: "9:00", weekdays: [1] }, { departure_time: "09:00", weekdays: [2] }] }), /misma hora/);
    await assert.rejects(() => tpl.createTemplate(db, { name: "x", stores: [stores[0]], departures: [{ departure_time: "9:00", weekdays: [1], default_driver_id: 999999 }] }), /inexistente o inactivo/);

    // editar: la salida existente conserva su id, la nueva se agrega, la que no viene se borra
    const dep9 = t.departures[0].id;
    const t2 = await tpl.updateTemplate(db, t.id, { name: "Norte 1 bis", departures: [{ id: dep9, departure_time: "9:30", weekdays: [1, 2] }, { departure_time: "13:00", weekdays: [6] }] });
    assert.equal(t2.name, "Norte 1 bis");
    assert.deepEqual(t2.departures.map((d) => [d.id === dep9, d.departure_time]), [[true, "09:30:00"], [false, "13:00:00"]]);
    const list = await tpl.listTemplates(db);
    assert.ok(list.some((x) => x.id === t.id));
    await tpl.updateTemplate(db, t.id, { active: false });
    assert.ok(!(await tpl.listTemplates(db)).some((x) => x.id === t.id), "inactiva no se lista");
    assert.ok((await tpl.listTemplates(db, { includeInactive: true })).some((x) => x.id === t.id));
  })
);

test("generar un día: recorrido con paradas, chofer habitual asignado, hora de salida; idempotente; nada el día que no sale", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await soloEstaPrueba(db);
    const t = await tpl.createTemplate(db, {
      name: "Oeste 2", stores: [stores[0], stores[1], stores[2]], created_by: "prueba",
      departures: [{ departure_time: "09:00", weekdays: [1, 2, 3, 4, 5], default_driver_id: drivers[0].id }, { departure_time: "17:00", weekdays: [1], window_seq: 2 }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    assert.equal(g.created.length, 2, "lunes salen las dos");
    const [r1, r2] = await Promise.all(g.created.map((c) => svc.getRoute(db, c.route_id)));
    assert.equal(r1.type, "PICKUP");
    assert.equal(r1.stops.length, 3);
    assert.equal(r1.stops.map((s) => s.store_id).join(","), `${stores[0]},${stores[1]},${stores[2]}`);
    assert.equal(r1.status, "ASSIGNED"); assert.equal(r1.driver_id, drivers[0].id);
    assert.equal(r1.template_id, t.id); assert.equal(r1.departure_time, "09:00:00");
    assert.equal(r2.status, "PLANNED", "la salida sin chofer habitual queda planificada");
    assert.equal(r2.stops[0].window_snapshot, 2, "la segunda pasada lleva su número");

    const again = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    assert.equal(again.created.length, 0); assert.equal(again.skipped, 2, "correr dos veces no duplica");
    const dom = await tpl.generateForDate(db, DOMINGO, { actor: "prueba" });
    assert.equal(dom.created.length, 0, "el domingo no sale");

    const listed = await svc.listRoutes(db, { date: LUNES, type: "PICKUP" });
    const mine = listed.find((r) => r.id === r1.id);
    assert.equal(mine.template_name, "Oeste 2"); assert.equal(mine.departure_time, "09:00:00");
  })
);

test("aviso: no se le avisa al chofer un recorrido de una ronda o una salida dada de baja", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await soloEstaPrueba(db);
    const t = await tpl.createTemplate(db, {
      name: "Baja 1", stores: [stores[0]], created_by: "prueba",
      departures: [{ departure_time: "09:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const routeId = g.created[0].route_id;
    const avisa = async () => (await tpl.routesToNotify(db, LUNES)).some((r) => r.id === routeId);
    assert.equal(await avisa(), true, "ronda activa: se avisa");
    await tpl.updateTemplate(db, t.id, { active: false });
    assert.equal(await avisa(), false, "ronda desactivada");
    const dep = t.departures[0];
    await tpl.updateTemplate(db, t.id, {
      active: true,
      departures: [{ id: dep.id, departure_time: "09:00", weekdays: [1], default_driver_id: drivers[0].id, active: false }],
    });
    assert.equal(await avisa(), false, "salida desactivada");
    await tpl.updateTemplate(db, t.id, { departures: [{ departure_time: "10:00", weekdays: [1] }] }); // la de las 9 se borra
    assert.equal(await avisa(), false, "salida borrada");
    assert.equal((await svc.getRoute(db, routeId)).status, "ASSIGNED", "el recorrido ya generado no se toca (Fase 2)");
  })
);

// Etapa 2 (confiabilidad de notificaciones): notifyDrivers() ahora reclama
// cada ronda en su propia transacción (FOR UPDATE SKIP LOCKED) para ser
// seguro entre procesos — por eso necesita el `pool` real, no un `client` ya
// metido en una transacción (el BEGIN/ROLLBACK de `tx()` de este archivo no
// sirve para probarlo: una conexión aparte no vería filas sin comitear). Este
// test se adaptó para usar `pool` directamente con su propia limpieza. Para no
// tocar `route_templates` de forma global (inseguro: otros archivos de test
// corren en paralelo contra la misma base) ya NO se desactivan las demás
// rondas — en cambio, cada aserción de "se avisó"/"no se avisó" mira
// puntualmente la ronda que crea este test, no el total de la fecha.
test("aviso y confirmación: se avisa una vez por asignación, solo contesta el asignado, reasignar reinicia", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores, drivers } = await fixtures(pool);
  let templateId = null, routeId = null;
  try {
    const t = await tpl.createTemplate(pool, { name: `Sur 3 (${Date.now()})`, stores: [stores[0]], departures: [{ departure_time: "09:00", weekdays: [1], default_driver_id: drivers[0].id }] });
    templateId = t.id;

    // generateForDate usa SAVEPOINT por dentro: necesita su propia transacción.
    const client = await pool.connect();
    let gen;
    try {
      await client.query("BEGIN");
      gen = await tpl.generateForDate(client, LUNES);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const c = gen.created.find((x) => x.template_id === t.id);
    routeId = c.route_id;

    const enviados = [];
    const notify = async (userId, message) => { enviados.push({ userId, message }); return { ok: true }; };
    const propia = (envs) => envs.filter((e) => e.message?.data?.routeId === routeId);
    const n1 = await tpl.notifyDrivers(pool, LUNES, { notify, now: new Date("2026-09-13T20:05:00") });
    assert.equal(propia(enviados).length, 1);
    assert.equal(propia(enviados)[0].userId, drivers[0].user_id);
    assert.equal(propia(enviados)[0].message.type, "ROUTE_CONFIRMATION");
    assert.match(propia(enviados)[0].message.title, /Sur 3.*mañana a las 09:00/);
    await tpl.notifyDrivers(pool, LUNES, { notify });
    assert.equal(propia(enviados).length, 1, "no se avisa dos veces");

    await assert.rejects(() => tpl.setConfirmation(pool, c.route_id, { driverId: drivers[1].id, response: "ACCEPTED" }), /no está asignado a este chofer/);
    await assert.rejects(() => tpl.setConfirmation(pool, c.route_id, { driverId: drivers[0].id, response: "tal vez" }), /ACCEPTED o DECLINED/);
    const avisos = [];
    const ok = await tpl.setConfirmation(pool, c.route_id, { driverId: drivers[0].id, response: "declined", actor: "chofer1", notifyAdmins: async (m) => avisos.push(m) });
    assert.equal(ok.driver_confirmation, "DECLINED");
    assert.equal(avisos.length, 1, "si dice que no, se avisa a los admins");
    assert.match(avisos[0].body, /Sur 3/);
    assert.equal(tpl.confirmationState(ok), "DECLINED");

    // el operador reasigna: la respuesta y el aviso se reinician, y al nuevo se le avisa
    const re = await svc.assignDriver(pool, c.route_id, drivers[1].id, { actor: "operador" });
    assert.equal(re.driver_confirmation, null); assert.equal(re.driver_notified_at, null);
    await tpl.notifyDrivers(pool, LUNES, { notify });
    assert.equal(propia(enviados).length, 2);
    assert.equal(propia(enviados)[1].userId, drivers[1].user_id);
    const acc = await tpl.setConfirmation(pool, c.route_id, { driverId: drivers[1].id, response: "ACCEPTED" });
    assert.equal(acc.driver_confirmation, "ACCEPTED");
    assert.equal(tpl.confirmationState(acc, { now: new Date("2026-09-14T12:00:00") }), "ACCEPTED");

    // ya salió: no se confirma más
    await svc.transitionRoute(pool, c.route_id, "IN_PROGRESS", { actor: "chofer2", source: "driver_app", driverId: drivers[1].id });
    await assert.rejects(() => tpl.setConfirmation(pool, c.route_id, { driverId: drivers[1].id, response: "DECLINED" }), /ya no se confirma/);
  } finally {
    if (routeId) await pool.query(`DELETE FROM public.routes WHERE id=$1`, [routeId]).catch(() => {});
    if (templateId) await pool.query(`DELETE FROM public.route_templates WHERE id=$1`, [templateId]).catch(() => {});
  }
});

test("hoy no se generan las salidas cuya hora ya pasó; para otra fecha salen todas", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await soloEstaPrueba(db);
    await tpl.createTemplate(db, {
      name: "Tarde 4", stores: [stores[0]],
      departures: [{ departure_time: "09:00", weekdays: [1], default_driver_id: drivers[0].id }, { departure_time: "17:00", weekdays: [1], window_seq: 2 }],
    });
    // Es lunes al mediodía (hora local del proceso): la de las 9 ya pasó.
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba", now: new Date("2026-09-14T12:00:00") });
    assert.equal(g.created.length, 1, "solo sale la de las 17");
    assert.equal(g.created[0].departure_time, "17:00:00");
    assert.equal(g.skipped, 1, "la de las 9 cuenta como omitida");
    // Generada la noche anterior (como hace el job a las 20), la de las 9 sí sale.
    const noche = await tpl.generateForDate(db, LUNES, { actor: "prueba", now: new Date("2026-09-13T21:00:00") });
    assert.equal(noche.created.length, 1);
    assert.equal(noche.created[0].departure_time, "09:00:00");
  })
);

// Colectas vencidas (job diario): se cierran solas las PICKUP que nunca
// arrancaron, de anteayer para atrás en hora de Buenos Aires. Cada recorrido
// va en su propia transacción del pool (como el aviso de arriba), así que los
// datos se confirman y se borran al final. Las fechas son de 2020: ningún
// recorrido real de la base de prueba cae en ese corte.
test("colectas vencidas: se cierra la PICKUP sin iniciar de anteayer; la de ayer, la que está en curso y el reparto no; sin avisos", { skip }, async () => {
  if (!HAS_DB) return;
  const { cancelStalePickups, STALE_PICKUP_NOTE } = require("../current/routes/templateJob");
  const { stores, drivers } = await fixtures(pool);
  // 11-mar-2020 a las 23:30 en Buenos Aires; en UTC ya es el 12. Ayer = 10,
  // anteayer = 9: con la fecha UTC, la del 10 se cerraría un día antes.
  const now = new Date("2020-03-12T02:30:00Z");
  const ids = {};
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const make = async (type, date, { driverId = null, status = null } = {}) => {
      const stops = type === "PICKUP" ? [{ type: "PICKUP", store_id: stores[0] }] : [];
      const r = await svc.createRoute(client, { type, scheduled_date: date, created_by: "prueba", stops });
      if (driverId) await svc.assignDriver(client, r.id, driverId, { actor: "prueba" });
      if (status) await client.query(`UPDATE public.routes SET status = $2 WHERE id = $1`, [r.id, status]);
      return r.id;
    };
    ids.anteayer = await make("PICKUP", "2020-03-09", { driverId: drivers[0].id });
    ids.vieja = await make("PICKUP", "2020-03-01");
    ids.ayer = await make("PICKUP", "2020-03-10", { driverId: drivers[0].id });
    ids.enCurso = await make("PICKUP", "2020-03-09", { driverId: drivers[0].id, status: "IN_PROGRESS" });
    ids.reparto = await make("DELIVERY", "2020-03-09");
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const all = Object.values(ids);
  try {
    // Dos procesos a la vez: cada recorrido se cierra una sola vez.
    const errores = [];
    const log = { log() {}, error: (...a) => errores.push(a.join(" ")) };
    const [a, b] = await Promise.all([cancelStalePickups(pool, { now, log }), cancelStalePickups(pool, { now, log })]);
    assert.equal(a.before, "2020-03-10");
    assert.deepEqual(errores, []);
    const mias = (r) => r.cancelled.filter((id) => all.includes(id));
    assert.deepEqual([...mias(a), ...mias(b)].sort(), [ids.anteayer, ids.vieja].sort(), "cada una la cierra un solo proceso");

    const { rows } = await pool.query(`SELECT id::int AS id, status, notes FROM public.routes WHERE id = ANY($1)`, [all]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.equal(by[ids.anteayer].status, "CANCELLED");
    assert.equal(by[ids.anteayer].notes, STALE_PICKUP_NOTE, "con la nota, una sola vez");
    assert.equal(by[ids.vieja].status, "CANCELLED");
    assert.equal(by[ids.ayer].status, "ASSIGNED", "la de ayer todavía puede salir");
    assert.equal(by[ids.enCurso].status, "IN_PROGRESS");
    assert.equal(by[ids.reparto].status, "PLANNED", "los repartos no se tocan");
    const paradas = await pool.query(`SELECT status FROM public.route_stops WHERE route_id = $1`, [ids.anteayer]);
    assert.deepEqual(paradas.rows.map((r) => r.status), ["SKIPPED"]);

    // Ningún aviso: todo push queda en notification_log con el recorrido.
    const avisos = await pool.query(`SELECT count(*)::int AS n FROM public.notification_log WHERE data->>'routeId' = ANY($1::text[])`, [all.map(String)]);
    assert.equal(avisos.rows[0].n, 0);

    // Otra pasada no hace nada.
    const again = await cancelStalePickups(pool, { now, log });
    assert.deepEqual(mias(again), []);
  } finally {
    await pool.query(`DELETE FROM public.routes WHERE id = ANY($1)`, [all]).catch(() => {});
  }
});

test("cambiar el chofer habitual de una salida reasigna los recorridos futuros que todavía lo tienen", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    assert.ok(drivers.length >= 2, "hacen falta 2 choferes activos");
    await soloEstaPrueba(db);
    const [A, B] = drivers;
    const hoy = tpl.todayLocal();
    const d1 = tpl.addDays(hoy, 2), d2 = tpl.addDays(hoy, 3), d3 = tpl.addDays(hoy, 4);
    const t = await tpl.createTemplate(db, {
      name: "Reasignar 1", stores: [stores[0]], created_by: "prueba",
      departures: [{ departure_time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: A.id }],
    });
    const depId = t.departures[0].id;
    const ids = [];
    for (const d of [d1, d2, d3]) {
      const g = await tpl.generateForDate(db, d, { actor: "prueba" });
      ids.push(g.created.find((c) => c.template_id === t.id).route_id);
    }
    // el recorrido del medio lo reasignó alguien a mano a B: no se toca
    await svc.assignDriver(db, ids[1], B.id, { actor: "prueba" });
    // y el primero ya fue avisado/confirmado por A: pasa a B desde cero
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW(), driver_confirmation = 'ACCEPTED', driver_confirmation_at = NOW() WHERE id = $1`, [ids[0]]);

    const t2 = await tpl.updateTemplate(db, t.id, { departures: [{ id: depId, departure_time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: B.id }], actor: "prueba" });
    assert.deepEqual(t2.reassigned_routes, [ids[0], ids[2]]);
    assert.equal(t2.reassign_skipped, undefined);
    const rows = (await db.query(`SELECT id::int AS id, driver_id::int AS driver_id, status, driver_notified_at, driver_confirmation FROM public.routes WHERE id = ANY($1::bigint[]) ORDER BY scheduled_date`, [ids])).rows;
    assert.deepEqual(rows.map((r) => r.driver_id), [B.id, B.id, B.id]);
    assert.ok(rows.every((r) => r.status === "ASSIGNED"));
    assert.equal(rows[0].driver_notified_at, null, "el chofer nuevo empieza de cero");
    assert.equal(rows[0].driver_confirmation, null);

    // sin cambio de chofer no se reasigna nada ni cambia la forma de la respuesta
    const t3 = await tpl.updateTemplate(db, t.id, { departures: [{ id: depId, departure_time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: B.id }] });
    assert.equal(t3.reassigned_routes, undefined);

    // quitar el chofer habitual: los que seguían a B vuelven a PLANNED sin chofer
    const t4 = await tpl.updateTemplate(db, t.id, { departures: [{ id: depId, departure_time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: null }] });
    assert.equal(t4.reassigned_routes.length, 3);
    const after = (await db.query(`SELECT status, driver_id FROM public.routes WHERE id = ANY($1::bigint[])`, [ids])).rows;
    assert.ok(after.every((r) => r.status === "PLANNED" && r.driver_id === null));
  })
);
