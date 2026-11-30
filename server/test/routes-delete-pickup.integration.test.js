// Eliminar una colecta contra el Postgres del ambiente (BEGIN … ROLLBACK). Se saltea sin TEST_PG_HOST.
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
  await db.query(`UPDATE public.route_templates SET active = false`);
  return { stores, drivers };
}
// Una ronda con salida todos los días y su colecta generada para dentro de 3 días.
async function colectaDeRonda(db, { stores, drivers }) {
  const t = await tpl.createTemplate(db, {
    name: "Borrar 1", stores: [stores[0], stores[1]], created_by: "prueba",
    departures: [{ departure_time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: drivers[0].id }],
  });
  const date = tpl.addDays(tpl.todayLocal(), 3);
  const g = await tpl.generateForDate(db, date, { actor: "prueba" });
  const routeId = g.created.find((c) => c.template_id === t.id).route_id;
  return { t, date, routeId, depId: t.departures[0].id };
}
const existe = async (db, id) => (await db.query(`SELECT 1 FROM public.routes WHERE id = $1`, [id])).rows.length === 1;

test("eliminar una colecta de ronda sin actividad: se borra con sus paradas y el job no la recrea", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { t, date, routeId, depId } = await colectaDeRonda(db, fx);
    assert.ok(await existe(db, routeId));

    const del = await svc.deleteRoute(db, routeId, { actor: "prueba" });
    assert.equal(del.id, routeId);
    assert.equal(del.driver_id, fx.drivers[0].id, "devuelve el chofer para avisarle");
    assert.equal(await existe(db, routeId), false);
    const stops = await db.query(`SELECT 1 FROM public.route_stops WHERE route_id = $1`, [routeId]);
    assert.equal(stops.rows.length, 0, "las paradas se van en cascada");
    const skipRow = await db.query(`SELECT 1 FROM public.route_template_skips WHERE template_departure_id = $1 AND scheduled_date = $2::date`, [depId, date]);
    assert.equal(skipRow.rows.length, 1, "queda anotada la fecha salteada");

    const again = await tpl.generateForDate(db, date, { actor: "prueba" });
    assert.equal(again.created.filter((c) => c.template_id === t.id).length, 0, "la generación no la recrea");
    const otro = await tpl.generateForDate(db, tpl.addDays(date, 1), { actor: "prueba" });
    assert.equal(otro.created.filter((c) => c.template_id === t.id).length, 1, "los otros días siguen generándose");
  })
);

test("eliminar una colecta suelta (sin ronda) no anota nada", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId } = await colectaDeRonda(db, fx);
    await db.query(`UPDATE public.routes SET template_id = NULL, template_departure_id = NULL WHERE id = $1`, [routeId]);
    await svc.deleteRoute(db, routeId, { actor: "prueba" });
    assert.equal(await existe(db, routeId), false);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.route_template_skips`)).rows[0].n, 0);
  })
);

test("no se elimina una colecta con actividad: 409 con los motivos y no se toca nada", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, depId } = await colectaDeRonda(db, fx);

    // retiro contado en una tienda
    await db.query(`UPDATE public.route_stop_pickups SET collected_count = 2 WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = $1 ORDER BY sequence LIMIT 1)`, [routeId]);
    await assert.rejects(() => svc.deleteRoute(db, routeId), (e) => e.statusCode === 409 && e.code === "ROUTE_HAS_ACTIVITY" && e.reasons.some((r) => /retiros contados/.test(r)));
    await db.query(`UPDATE public.route_stop_pickups SET collected_count = 0`);

    // el chofer declaró una cantidad
    await db.query(`INSERT INTO public.route_stop_pickup_declarations (route_stop_id, driver_id, declared_count) SELECT id, $2, 3 FROM public.route_stops WHERE route_id = $1 LIMIT 1`, [routeId, fx.drivers[0].id]);
    await assert.rejects(() => svc.deleteRoute(db, routeId), (e) => e.code === "ROUTE_HAS_ACTIVITY" && e.reasons.some((r) => /declaró/.test(r)));
    await db.query(`DELETE FROM public.route_stop_pickup_declarations`);

    // parada ya iniciada
    await db.query(`UPDATE public.route_stops SET status = 'ARRIVED', arrived_at = NOW() WHERE route_id = $1 AND sequence = 1`, [routeId]);
    await assert.rejects(() => svc.deleteRoute(db, routeId), (e) => e.code === "ROUTE_HAS_ACTIVITY");

    assert.ok(await existe(db, routeId), "nada se borró");
    const skipRow = await db.query(`SELECT 1 FROM public.route_template_skips WHERE template_departure_id = $1`, [depId]);
    assert.equal(skipRow.rows.length, 0, "tampoco se anotó una fecha salteada");
  })
);

test("solo se eliminan colectas que no salieron; el resto se cancela", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId } = await colectaDeRonda(db, fx);
    for (const status of ["IN_PROGRESS", "COMPLETED", "CANCELLED"]) {
      await db.query(`UPDATE public.routes SET status = $2 WHERE id = $1`, [routeId, status]);
      await assert.rejects(() => svc.deleteRoute(db, routeId), (e) => e.statusCode === 409 && e.code === "ROUTE_NOT_DELETABLE" && e.message.includes(status));
    }
    await db.query(`UPDATE public.routes SET status = 'ASSIGNED', type = 'DELIVERY' WHERE id = $1`, [routeId]);
    await assert.rejects(() => svc.deleteRoute(db, routeId), (e) => e.code === "ROUTE_NOT_DELETABLE" && /colectas/.test(e.message));
    await assert.rejects(() => svc.deleteRoute(db, 999999999), (e) => e.statusCode === 404);
    assert.ok(await existe(db, routeId));
  })
);

test("al eliminar una colecta se marcan como vistos sus avisos pendientes del chofer, y solo los de esa colecta", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId } = await colectaDeRonda(db, fx);
    const userId = fx.drivers[0].user_id;
    const aviso = (type, rid) => db.query(
      `INSERT INTO public.notification_log (type, recipient, recipient_user_id, title, data) VALUES ($1, 'USER', $2, 't', $3::jsonb)`,
      [type, userId, JSON.stringify({ routeId: rid })]
    );
    await aviso("ROUTE_CONFIRMATION", routeId);
    await aviso("ROUTE_CONFIRMATION", routeId);
    await aviso("ROUTE_CONFIRMATION", routeId + 1000); // otra colecta
    await aviso("SOMETHING_ELSE", routeId);            // otro tipo de aviso

    const del = await svc.deleteRoute(db, routeId, { actor: "prueba" });
    assert.equal(del.notifications_cleared, 2);
    const left = (await db.query(`SELECT type, data->>'routeId' AS rid FROM public.notification_log WHERE recipient_user_id = $1 AND seen = FALSE ORDER BY id`, [userId])).rows;
    assert.deepEqual(left, [{ type: "ROUTE_CONFIRMATION", rid: String(routeId + 1000) }, { type: "SOMETHING_ELSE", rid: String(routeId) }]);
  })
);
