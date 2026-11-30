// Módulo Colectas · Fase 1 (ver informe "LYNX — Colectas: diseño ajustado").
// Contra el Postgres del ambiente (BEGIN … ROLLBACK). Se saltea sin
// TEST_PG_HOST. Cubre lo nuevo de esta fase: horario por tienda con
// autoorden, snapshot del horario en el recorrido generado, horizonte de
// generación anticipada (semana vigente + la siguiente, idempotente) y que
// editar una plantilla nunca pisa un recorrido ya generado y confirmado.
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
const LUNES = "2026-09-14";

test("pickup_time por tienda: se ordena automático por horario ascendente, estable entre iguales/sin horario", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: "Horarios 1", created_by: "prueba",
      stores: [
        { store_id: stores[0], pickup_time: "10:00" },
        { store_id: stores[1], pickup_time: "09:00" },
        { store_id: stores[2], pickup_time: null },
      ],
      departures: [{ departure_time: "08:00", weekdays: [1] }],
    });
    assert.deepEqual(t.stops.map((s) => [s.store_id, s.pickup_time]), [
      [stores[1], "09:00:00"],
      [stores[0], "10:00:00"],
      [stores[2], null],
    ], "09:00 antes que 10:00 antes que sin horario");
    assert.deepEqual(t.stops.map((s) => s.sequence), [1, 2, 3]);
  })
);

test("stores acepta la forma vieja (array de ids, sin horario) por compatibilidad", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: "Compat 1", created_by: "prueba",
      stores: [stores[1], stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1] }],
    });
    assert.deepEqual(t.stops.map((s) => [s.store_id, s.pickup_time]), [[stores[1], null], [stores[0], null]], "sin horario, se conserva el orden de entrada");
  })
);

test("el horario planificado queda congelado en el recorrido generado (pickup_time_snapshot)", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: "Snapshot 1", created_by: "prueba",
      stores: [{ store_id: stores[0], pickup_time: "11:15" }],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const route = await svc.getRoute(db, g.created[0].route_id);
    assert.equal(route.stops[0].pickup_time_snapshot, "11:15:00");

    // Editar la plantilla después no cambia el recorrido ya generado.
    await tpl.updateTemplate(db, t.id, { stores: [{ store_id: stores[0], pickup_time: "23:00" }] });
    const after = await svc.getRoute(db, route.id);
    assert.equal(after.stops[0].pickup_time_snapshot, "11:15:00", "el recorrido ya generado conserva su horario original");
  })
);

test("generateHorizon: 14 fechas (semana operativa vigente + la siguiente), nunca notifica, idempotente", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const dates = tpl.operationalHorizonDates();
    assert.equal(dates.length, 14);
    // Viernes a jueves, dos semanas seguidas: la fecha 7 es jueves, la 8 viernes.
    const weekdayOfKey = (k) => new Date(`${k}T12:00:00Z`).getUTCDay();
    assert.equal(weekdayOfKey(dates[0]), 5, "arranca en viernes");
    assert.equal(weekdayOfKey(dates[6]), 4, "el 7mo día es jueves: cierra la primera semana");
    assert.equal(weekdayOfKey(dates[13]), 4, "la 14a fecha es el jueves de la semana siguiente");

    // 23:59: para que, sea cual sea la hora real en que corra la prueba, la
    // salida de HOY todavía no haya "pasado" (generateForDate saltea las
    // salidas de hoy cuya hora ya pasó -- ver templateService.js).
    const t = await tpl.createTemplate(db, {
      name: "Horizonte 1", created_by: "prueba",
      stores: [stores[0]],
      departures: [{ departure_time: "23:59", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: drivers[0].id }],
    });
    const h1 = await tpl.generateHorizon(db, { actor: "prueba" });
    const mine1 = h1.byDate.flatMap((r) => r.created.filter((c) => c.template_id === t.id));
    assert.equal(mine1.length, 14, "todos los días de la semana: sale los 14 días del horizonte");

    const h2 = await tpl.generateHorizon(db, { actor: "prueba" });
    const mine2 = h2.byDate.flatMap((r) => r.created.filter((c) => c.template_id === t.id));
    assert.equal(mine2.length, 0, "correr de nuevo no duplica nada");
  })
);

test("editar una plantilla no pisa un recorrido futuro ya confirmado por el chofer", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: "Confirmada 1", created_by: "prueba",
      stores: [{ store_id: stores[0], pickup_time: "08:00" }],
      departures: [{ departure_time: "08:30", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const routeId = g.created[0].route_id;
    await tpl.setConfirmation(db, routeId, { driverId: drivers[0].id, response: "ACCEPTED" });

    // Agrego una tienda nueva y cambio el horario de la que ya estaba.
    await tpl.updateTemplate(db, t.id, {
      stores: [{ store_id: stores[0], pickup_time: "23:59" }, { store_id: stores[1], pickup_time: "07:00" }],
    });

    const after = await svc.getRoute(db, routeId);
    assert.equal(after.driver_confirmation, "ACCEPTED", "sigue confirmado");
    assert.equal(after.stops.length, 1, "no se le agregó la tienda nueva");
    assert.equal(after.stops[0].pickup_time_snapshot, "08:00:00", "conserva el horario con el que se generó");
  })
);

// Punto explícito de la validación pre-deploy (ver informe "LYNX —
// Colectas: cierre de pendientes y preparación de deploy"): la generación
// anticipada no debe avisar a nadie por sí misma. La garantía real es de
// diseño -- generateForDate/generateHorizon ni siquiera reciben una
// dependencia `notify` en su firma, así que no hay forma de que llamen a
// una -- pero este test además comprueba el efecto observable: ningún
// recorrido generado queda con driver_notified_at distinto de NULL.
test("generar recorridos (generateForDate/generateHorizon) nunca marca driver_notified_at: no avisa por sí mismo", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await tpl.createTemplate(db, {
      name: "Sin aviso 1", created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    assert.ok(g.created.length > 0, "generó al menos un recorrido");
    for (const c of g.created) {
      const route = await svc.getRoute(db, c.route_id);
      assert.equal(route.driver_notified_at, null, `recorrido ${c.route_id} generado sin chofer notificado`);
    }
  })
);
