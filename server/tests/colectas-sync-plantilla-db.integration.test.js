// Sincronización de los recorridos futuros con su plantilla (26-nov-2026):
// editar, apagar una salida o dar de baja la colecta llega a los recorridos
// que todavía no salieron. Contra el Postgres del ambiente (BEGIN … ROLLBACK).
// Se saltea sin TEST_PG_HOST.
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
  const drivers = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows;
  await db.query(`UPDATE public.route_templates SET active = false`); // solo las rondas de esta prueba
  return { stores, driver: drivers[0].id };
}
// Lunes 14-sep-2026; "ahora" es el domingo al mediodía de Argentina, así
// que el lunes es futuro.
const LUNES = "2026-09-14";
const DOMINGO_MEDIODIA = new Date("2026-09-13T15:00:00Z");

async function ronda(db, { stores, driver }, extra = {}) {
  const t = await tpl.createTemplate(db, {
    name: "Sync 1", created_by: "prueba",
    stores: [{ store_id: stores[0], pickup_time: "10:00" }, { store_id: stores[1], pickup_time: "10:30" }],
    departures: [{ departure_time: "10:00", weekdays: [1, 3], default_driver_id: driver }],
    ...extra,
  });
  const g = await tpl.generateForDate(db, LUNES, { actor: "prueba", now: DOMINGO_MEDIODIA });
  assert.equal(g.created.length, 1);
  return { t, dep: t.departures[0], routeId: g.created[0].route_id };
}
const stopsOf = async (db, routeId) => (await db.query(
  `SELECT p.store_id::int AS store_id, to_char(p.pickup_time_snapshot, 'HH24:MI') AS pickup_time
     FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
    WHERE rs.route_id = $1 ORDER BY rs.sequence`, [routeId])).rows;
const routeRow = async (db, routeId) => (await db.query(
  `SELECT id, departure_time, notes, driver_confirmation, driver_notified_at, manually_edited_at FROM public.routes WHERE id = $1`, [routeId])).rows[0];

test("editar tiendas, horario de retiro y hora: el recorrido futuro queda igual a la plantilla y el chofer vuelve a confirmar", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t, dep, routeId } = await ronda(db, f);
    // El chofer ya tenía el aviso y había confirmado.
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW(), driver_confirmation = 'ACCEPTED', driver_confirmation_at = NOW() WHERE id = $1`, [routeId]);

    await tpl.updateTemplate(db, t.id, {
      stores: [{ store_id: f.stores[2], pickup_time: "11:00" }, { store_id: f.stores[1], pickup_time: "11:30" }],
      departures: [{ id: dep.id, departure_time: "11:00", weekdays: [1, 3], default_driver_id: f.driver }],
    });
    const r = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });

    assert.equal(r.updated.length, 1);
    assert.deepEqual(r.updated[0].changes, ["tiendas", "horarios de retiro", "hora de salida"]);
    assert.deepEqual(r.renotify, [routeId], "ya tenía el aviso: se le vuelve a avisar");
    assert.deepEqual(await stopsOf(db, routeId), [{ store_id: f.stores[2], pickup_time: "11:00" }, { store_id: f.stores[1], pickup_time: "11:30" }]);
    const row = await routeRow(db, routeId);
    assert.equal(row.departure_time, "11:00:00");
    assert.equal(row.notes, "Ronda fija «Sync 1» · salida 11:00");
    assert.equal(row.driver_confirmation, null, "la confirmación vuelve a pendiente");
    assert.equal(row.driver_notified_at, null);

    // Volver a sincronizar sin cambios no hace nada.
    const again = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual([again.updated.length, again.removed.length, again.skipped.length], [0, 0, 0]);
  })
);

test("solo cambia el orden: se reordena, sin tocar la confirmación ni volver a avisar", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t, dep, routeId } = await ronda(db, f, { stores: [{ store_id: f.stores[0] }, { store_id: f.stores[1] }] });
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW(), driver_confirmation = 'ACCEPTED' WHERE id = $1`, [routeId]);
    await tpl.updateTemplate(db, t.id, { stores: [{ store_id: f.stores[1] }, { store_id: f.stores[0] }] });
    const r = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual(r.updated.map((u) => u.changes), [["orden"]]);
    assert.deepEqual(r.renotify, []);
    assert.deepEqual((await stopsOf(db, routeId)).map((s) => s.store_id), [f.stores[1], f.stores[0]]);
    assert.equal((await routeRow(db, routeId)).driver_confirmation, "ACCEPTED");
    void dep;
  })
);

test("salida apagada, día quitado o colecta dada de baja: se elimina sin marcar el día como salteado; al reactivar vuelve", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t, dep, routeId } = await ronda(db, f);

    await tpl.updateTemplate(db, t.id, { departures: [{ id: dep.id, departure_time: "10:00", weekdays: [1, 3], default_driver_id: f.driver, active: false }] });
    const r = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual(r.removed.map((x) => [x.id, x.reason]), [[routeId, "salida apagada"]]);
    assert.equal((await db.query(`SELECT 1 FROM public.routes WHERE id = $1`, [routeId])).rows.length, 0);
    assert.equal((await db.query(`SELECT 1 FROM public.route_template_skips WHERE template_departure_id = $1`, [dep.id])).rows.length, 0);

    // Se vuelve a encender: el job la genera de nuevo.
    await tpl.updateTemplate(db, t.id, { departures: [{ id: dep.id, departure_time: "10:00", weekdays: [1, 3], default_driver_id: f.driver, active: true }] });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.equal(g.created.length, 1);
    const otra = g.created[0].route_id;

    // Ya no sale los lunes.
    await tpl.updateTemplate(db, t.id, { departures: [{ id: dep.id, departure_time: "10:00", weekdays: [3], default_driver_id: f.driver }] });
    const r2 = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual(r2.removed.map((x) => [x.id, x.reason]), [[otra, "ya no sale ese día"]]);

    // Dada de baja.
    await tpl.updateTemplate(db, t.id, { departures: [{ id: dep.id, departure_time: "10:00", weekdays: [1, 3], default_driver_id: f.driver }] });
    const g3 = await tpl.generateForDate(db, LUNES, { actor: "prueba", now: DOMINGO_MEDIODIA });
    await tpl.updateTemplate(db, t.id, { active: false });
    const r3 = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual(r3.removed.map((x) => [x.id, x.reason]), [[g3.created[0].route_id, "colecta dada de baja"]]);
  })
);

test("salida borrada con la «×»: sus recorridos futuros se eliminan", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t, routeId } = await ronda(db, f);
    await tpl.updateTemplate(db, t.id, { departures: [{ departure_time: "15:00", weekdays: [2] }] });
    const r = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual(r.removed.map((x) => [x.id, x.reason]), [[routeId, "salida borrada"]]);
  })
);

test("no se toca: editada a mano (salvo Resincronizar), con actividad, o la salida de hoy ya pasó", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t, dep, routeId } = await ronda(db, f);
    const nueva = { departures: [{ id: dep.id, departure_time: "10:15", weekdays: [1, 3], default_driver_id: f.driver }] };

    // Editada a mano para ese día.
    await svc.markManualEdit(db, routeId);
    assert.ok((await routeRow(db, routeId)).manually_edited_at, "la columna existe y se marcó");
    await tpl.updateTemplate(db, t.id, nueva);
    const r = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.deepEqual(r.skipped.map((x) => [x.id, x.reason]), [[routeId, "editada a mano para ese día"]]);
    assert.equal((await routeRow(db, routeId)).departure_time, "10:00:00");
    // Resincronizar la pisa y le saca la marca.
    const rf = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA, force: true });
    assert.equal(rf.updated.length, 1);
    const row = await routeRow(db, routeId);
    assert.equal(row.departure_time, "10:15:00");
    assert.equal(row.manually_edited_at, null);

    // Con actividad: una tienda ya marcada como lista.
    await db.query(
      `UPDATE public.route_stop_pickups SET store_ready_at = NOW()
        WHERE route_stop_id = (SELECT id FROM public.route_stops WHERE route_id = $1 ORDER BY sequence LIMIT 1)`, [routeId]);
    await tpl.updateTemplate(db, t.id, { departures: [{ id: dep.id, departure_time: "10:30", weekdays: [1, 3], default_driver_id: f.driver }] });
    const ra = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA, force: true });
    assert.equal(ra.skipped.length, 1);
    assert.match(ra.skipped[0].reason, /ya tuvo actividad/);
    await db.query(`UPDATE public.route_stop_pickups SET store_ready_at = NULL WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = $1)`, [routeId]);

    // Hoy (lunes) a las 11:00 de Argentina, con salida 10:15: ya pasó.
    const rh = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: new Date("2026-09-14T14:00:00Z") });
    assert.deepEqual(rh.skipped.map((x) => [x.id, x.reason]), [[routeId, "la salida de hoy ya pasó"]]);
  })
);

test("las paradas agregadas o quitadas a mano marcan el recorrido como editado", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { routeId } = await ronda(db, f);
    const before = await routeRow(db, routeId);
    assert.equal(before.manually_edited_at, null, "lo que genera la plantilla no está marcado");
    await svc.markManualEdit(db, routeId);
    assert.ok((await routeRow(db, routeId)).manually_edited_at);
    // Una colecta eventual (sin plantilla) no se marca.
    const ev = await svc.createRoute(db, { type: "PICKUP", scheduled_date: LUNES, stops: [{ type: "PICKUP", store_id: f.stores[0] }] });
    await svc.markManualEdit(db, ev.id);
    assert.equal((await routeRow(db, ev.id)).manually_edited_at, null);
  })
);

test("app del chofer: no lista colectas de plantillas o salidas inactivas que todavía no salieron", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t, dep, routeId } = await ronda(db, f);
    const mine = async () => (await svc.listRoutes(db, { driverId: f.driver, date: LUNES, hideRetired: true })).map((r) => r.id);
    assert.ok((await mine()).includes(routeId));
    await db.query(`UPDATE public.route_template_departures SET active = false WHERE id = $1`, [dep.id]);
    assert.ok(!(await mine()).includes(routeId), "salida apagada");
    assert.ok((await svc.listRoutes(db, { driverId: f.driver, date: LUNES })).some((r) => r.id === routeId), "la WebApp la sigue viendo");
    await db.query(`UPDATE public.route_template_departures SET active = true WHERE id = $1`, [dep.id]);
    await db.query(`UPDATE public.route_templates SET active = false WHERE id = $1`, [t.id]);
    assert.ok(!(await mine()).includes(routeId), "plantilla inactiva");
    // Ya arrancada: se sigue viendo aunque la plantilla esté inactiva.
    await db.query(`UPDATE public.routes SET status = 'IN_PROGRESS' WHERE id = $1`, [routeId]);
    assert.ok((await mine()).includes(routeId));
  })
);

test("dar de baja: un solo aviso por chofer con los días que pierde", { skip }, () =>
  tx(async (db) => {
    const f = await fixtures(db);
    const { t } = await ronda(db, f);
    const MIERCOLES = "2026-09-16";
    const g = await tpl.generateForDate(db, MIERCOLES, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.equal(g.created.length, 1);
    await tpl.updateTemplate(db, t.id, { active: false });
    const r = await tpl.syncFutureRoutes(db, t.id, { actor: "prueba", now: DOMINGO_MEDIODIA });
    assert.equal(r.removed.length, 2);
    const n = await tpl.removalNotifications(db, "Sync 1", r.removed);
    assert.equal(n.length, 1, "uno por chofer");
    assert.equal(n[0].message.type, "PICKUP_REASSIGNED");
    assert.equal(n[0].message.title, "Ya no tenés esta colecta");
    assert.match(n[0].message.body, /^«Sync 1»: se cancelaron las del .*14\/9 10:00, .*16\/9 10:00\.$/);
    assert.deepEqual(n[0].message.data.routeIds.length, 2);
    // Sin chofer no hay a quién avisar.
    assert.deepEqual(await tpl.removalNotifications(db, "x", [{ id: 1, scheduled_date: LUNES, departure_time: "10:00", driver_id: null }]), []);
  })
);

test.after(async () => { await pool?.end(); });
