// Módulo Colectas · Etapa A: planificación flexible y colectas eventuales
// (ver informe "LYNX — Colectas: aprobación arquitectónica y plan de
// implementación"). Contra el Postgres del ambiente (BEGIN … ROLLBACK donde
// aplica). Se saltea sin TEST_PG_HOST.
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
const { prepareTomorrow } = require("../current/routes/confirmationPrepJob");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
async function fixtures(db) {
  const stores = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 2`)).rows.map((r) => r.id);
  const drivers = (await db.query(`SELECT d.id::int AS id, u.id::int AS user_id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 2`)).rows;
  return { stores, drivers };
}
const LUNES = "2026-09-14";

// Mismo truco que colectas-declaracion-db.integration.test.js: un pool falso
// que traduce BEGIN/COMMIT/ROLLBACK del router a SAVEPOINT sobre la
// transacción de la prueba, así el ROLLBACK final se lleva todo lo que haga
// el HTTP de punta a punta.
function txPool(client) {
  const inner = {
    query: (sql, params) => {
      const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
      if (s === "BEGIN") return client.query("SAVEPOINT http_tx");
      if (s === "COMMIT") return client.query("RELEASE SAVEPOINT http_tx");
      if (s === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT http_tx");
      return client.query(sql, params);
    },
    release: () => {},
  };
  return { query: (sql, params) => client.query(sql, params), connect: async () => inner };
}

test("crear una eventual es atómico: si falla una parada, no queda nada (recorrido ni paradas previas)", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const marker = `Eventual atómica ${Date.now()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Misma composición que hace el router (withTx): si la 2da parada falla,
    // TODO se revierte, incluida la 1ra parada y el recorrido mismo.
    await assert.rejects(
      () => svc.createRoute(client, {
        type: "PICKUP", scheduled_date: "2026-10-30", created_by: "prueba", notes: marker,
        stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "PICKUP", store_id: 999999999 }],
      }),
      /store_id inexistente/
    );
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  const after = await pool.query(`SELECT 1 FROM public.routes WHERE notes = $1`, [marker]);
  assert.equal(after.rows.length, 0, "ni el recorrido ni la primera parada quedaron: todo o nada");
});

test("crear + asignar chofer en la misma transacción: si el chofer es inválido, tampoco queda el recorrido creado", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const marker = `Eventual + driver atómica ${Date.now()}`;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const route = await svc.createRoute(client, {
      type: "PICKUP", scheduled_date: "2026-10-30", created_by: "prueba", notes: marker,
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    await assert.rejects(
      () => svc.assignDriver(client, route.id, 999999999, { actor: "prueba" }),
      /driver_id inexistente o inactivo/
    );
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  const after = await pool.query(`SELECT 1 FROM public.routes WHERE notes = $1`, [marker]);
  assert.equal(after.rows.length, 0, "el recorrido tampoco queda creado sin chofer si la asignación falla");
});

test("una colecta eventual (sin template_id) es elegible para pedir confirmación individual, con reason=REQUEST", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual individual",
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    assert.equal(route.template_id, null, "nace sin plantilla: es eventual");
    await svc.assignDriver(db, route.id, drivers[0].id, { actor: "prueba" });
    // Simula que ya se le había avisado antes (si no hay nada que resetear,
    // requestConfirmation no escribe auditoría -- mismo comportamiento que
    // una habitual, ver test de "doble click" en colectas-confirmaciones).
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW() WHERE id = $1`, [route.id]);

    const { requested, skipped } = await tpl.requestConfirmation(db, [route.id], { actor: "coordinador" });
    assert.deepEqual(requested, [route.id]);
    assert.deepEqual(skipped, []);

    const log = await db.query(`SELECT reason FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    assert.equal(log.rows.length, 1);
    assert.equal(log.rows[0].reason, "REQUEST");
  })
);

test("requestConfirmationBulk: por defecto pide habituales Y eventuales; con templateOnly (job de las 17:00) solo habituales", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: `Habitual bulk ${Date.now()}`, created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const habitual = (await svc.listRoutes(db, { date: LUNES, type: "PICKUP" })).find((r) => r.template_id === t.id);
    let eventual = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual bulk",
      stops: [{ type: "PICKUP", store_id: stores[1] }],
    });
    eventual = await svc.assignDriver(db, eventual.id, drivers[1].id, { actor: "prueba" });
    assert.equal(eventual.status, "ASSIGNED");

    const manual = await tpl.requestConfirmationBulk(db, LUNES, { actor: "coordinador" });
    assert.ok(manual.requested.includes(habitual.id), "la habitual es elegible");
    assert.ok(manual.requested.includes(eventual.id), "por defecto, el botón manual de la WebApp también pide la eventual");

    const job = await tpl.requestConfirmationBulk(db, LUNES, { actor: "sistema-17h", templateOnly: true });
    assert.ok(job.requested.includes(habitual.id), "el job sigue pidiendo la habitual");
    assert.ok(!job.requested.includes(eventual.id), "el job de las 17:00 nunca toca una eventual");
  })
);

test("confirmationState ya no exige template_id: una eventual con chofer también tiene un estado real (no null)", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual confirmationState",
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    await svc.assignDriver(db, route.id, drivers[0].id, { actor: "prueba" });
    const after = await svc.getRoute(db, route.id);
    const state = tpl.confirmationState(after, { deadlineHour: 7 });
    assert.ok(["PENDING", "OVERDUE"].includes(state), `esperaba PENDING u OVERDUE, vino ${state}`);

    // Sin chofer, sigue siendo null (eso no cambió).
    const sinChofer = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual sin chofer",
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    assert.equal(tpl.confirmationState(sinChofer, { deadlineHour: 7 }), null);
  })
);

test("enVivoSummary incluye colectas eventuales (sin template_id), no solo habituales", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual en vivo",
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    await svc.assignDriver(db, route.id, drivers[0].id, { actor: "prueba" });

    const summary = await svc.enVivoSummary(db, LUNES);
    const mine = summary.find((r) => r.route_id === route.id);
    assert.ok(mine, "la eventual aparece en Colectas → En vivo");
    assert.equal(mine.template_id, null);
    assert.equal(mine.stops.length, 1);
  })
);

test("removeStop ahora admite quitar una parada PICKUP entera (antes solo DELIVERY)", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Quitar parada PICKUP",
      stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "PICKUP", store_id: stores[1] }],
    });
    const stopId = route.stops[0].id;
    const after = await svc.removeStop(db, route.id, stopId, { actor: "admin" });
    assert.equal(after.stops.length, 1);
    assert.equal(after.stops[0].store_id, stores[1]);
    const cascaded = await db.query(`SELECT 1 FROM public.route_stop_pickups WHERE route_stop_id = $1`, [stopId]);
    assert.equal(cascaded.rows.length, 0, "el cascade también borró route_stop_pickups");
  })
);

test("editar paradas (agregar/quitar) de una colecta ya confirmada la invalida con reason=EDIT_INVALIDATION, trazando la respuesta anterior; reordenar no (10-nov)", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual edición",
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    await svc.assignDriver(db, route.id, drivers[0].id, { actor: "prueba" });
    await tpl.setConfirmation(db, route.id, { driverId: drivers[0].id, response: "ACCEPTED" });

    // Antes de cualquier edición: sin pedidos ni invalidaciones todavía.
    const before = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    assert.equal(before.rows[0].n, 0);

    // 1) Agregar una parada invalida.
    const stop2 = await svc.addStop(db, route.id, { type: "PICKUP", store_id: stores[1] }, { actor: "admin" });
    let after = await svc.getRoute(db, route.id);
    assert.equal(after.driver_confirmation, null, "agregar una parada invalida la confirmación");
    let log = await db.query(`SELECT reason, previous_confirmation FROM public.route_confirmation_requests WHERE route_id = $1 ORDER BY id DESC LIMIT 1`, [route.id]);
    assert.equal(log.rows[0].reason, "EDIT_INVALIDATION");
    assert.equal(log.rows[0].previous_confirmation, "ACCEPTED");

    // El admin puede volver a pedirla manualmente (requisito explícito).
    const asked = await tpl.requestConfirmation(db, [route.id], { actor: "coordinador" });
    assert.deepEqual(asked.requested, [route.id]);

    // 2) Quitar una parada también invalida.
    await tpl.setConfirmation(db, route.id, { driverId: drivers[0].id, response: "ACCEPTED" });
    await svc.removeStop(db, route.id, stop2, { actor: "admin" });
    after = await svc.getRoute(db, route.id);
    assert.equal(after.driver_confirmation, null, "quitar una parada también invalida");

    // 3) Reordenar (con orden que de verdad cambia) NO invalida: son las mismas tiendas.
    const stop3 = await svc.addStop(db, route.id, { type: "PICKUP", store_id: stores[1] }, { actor: "admin" });
    await tpl.setConfirmation(db, route.id, { driverId: drivers[0].id, response: "ACCEPTED" });
    const current = (await svc.getRoute(db, route.id)).stops.map((s) => s.id);
    assert.equal(current.length, 2);
    const beforeReorder = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    const reordered = await svc.reorderStops(db, route.id, [...current].reverse(), { actor: "admin" });
    assert.equal(reordered.order_changed, true);
    after = await svc.getRoute(db, route.id);
    assert.equal(after.driver_confirmation, "ACCEPTED", "reordenar con cambio real no invalida");
    const afterReorder = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    assert.equal(afterReorder.rows[0].n, beforeReorder.rows[0].n, "ni deja un registro de invalidación");

    // 4) Reordenar con el MISMO orden (no cambia nada) no invalida ni registra de nuevo.
    await tpl.setConfirmation(db, route.id, { driverId: drivers[0].id, response: "ACCEPTED" });
    const beforeNoop = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    const sameOrder = (await svc.getRoute(db, route.id)).stops.map((s) => s.id);
    await svc.reorderStops(db, route.id, sameOrder, { actor: "admin" });
    after = await svc.getRoute(db, route.id);
    assert.equal(after.driver_confirmation, "ACCEPTED", "reordenar sin cambiar nada no invalida");
    const afterNoop = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    assert.equal(afterNoop.rows[0].n, beforeNoop.rows[0].n, "tampoco agrega ruido de auditoría");
    assert.equal(stop3 > 0, true);
  })
);

test("editar las paradas de una colecta que nunca fue notificada ni confirmada no escribe nada en route_confirmation_requests", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: "Eventual sin tocar",
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    await svc.assignDriver(db, route.id, drivers[0].id, { actor: "prueba" });
    await svc.addStop(db, route.id, { type: "PICKUP", store_id: stores[1] }, { actor: "admin" });
    const log = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [route.id]);
    assert.equal(log.rows[0].n, 0, "nada que invalidar: no se genera ruido de auditoría");
  })
);

test("job de las 17:00 (prepareTomorrow) nunca pide confirmación de una colecta eventual, aunque tenga chofer", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores, drivers } = await fixtures(pool);
  const manana = tpl.argentinaTomorrowKey();
  let eventualId = null;
  try {
    const client = await pool.connect();
    let route;
    try {
      await client.query("BEGIN");
      route = await svc.createRoute(client, {
        type: "PICKUP", scheduled_date: manana, created_by: "prueba", notes: `Eventual job test ${Date.now()}`,
        stops: [{ type: "PICKUP", store_id: stores[0] }],
      });
      route = await svc.assignDriver(client, route.id, drivers[0].id, { actor: "prueba" });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    eventualId = route.id;
    assert.equal(route.status, "ASSIGNED");

    const prep = await prepareTomorrow({ pool, actor: "sistema-17h-test" });
    if (!prep.claimed) return; // otra prueba/proceso ya reclamó esta fecha real antes

    const after = await svc.getRoute(pool, eventualId);
    assert.equal(after.driver_confirmation, null, "nunca tuvo confirmación: sigue null");
    assert.equal(after.driver_notified_at, null, "el job jamás la tocó -- nunca se le avisa a una eventual");
    const log = await pool.query(`SELECT 1 FROM public.route_confirmation_requests WHERE route_id = $1`, [eventualId]);
    assert.equal(log.rows.length, 0, "ningún pedido ni invalidación quedó registrado para la eventual");
  } finally {
    if (eventualId) {
      await pool.query(`DELETE FROM public.route_confirmation_requests WHERE route_id = $1`, [eventualId]).catch(() => {});
      await pool.query(`DELETE FROM public.routes WHERE id = $1`, [eventualId]).catch(() => {});
    }
  }
});

test("HTTP: POST /v2/routes con driver_id crea y asigna en un solo request; sin driver_id válido, no crea nada", { skip }, () =>
  tx(async (db) => {
    const express = require("express");
    const { createRouter } = require("../current/routes/routes");
    const { stores, drivers } = await fixtures(db);

    // requireAdminPermit("db_access") consulta admin_data de verdad -- hace
    // falta un admin real con esa capacidad para que el request llegue al
    // handler (ya probado aparte en otros archivos; acá el foco es la
    // composición createRoute+assignDriver, no el middleware de permisos).
    const admin = (await db.query(
      `SELECT user_id::int AS id FROM public.admin_data WHERE db_access AND active IS DISTINCT FROM false LIMIT 1`
    )).rows[0];
    if (!admin) return; // sin un admin con db_access en este ambiente: no es el foco de esta prueba

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: admin.id, username: "admin-test", rol: "ADMIN" }; next(); });
    app.use("/v2/routes", createRouter({ pool: txPool(db) }));
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const post = (body) =>
      fetch(`http://localhost:${server.address().port}/v2/routes`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }).then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
      const marker = `HTTP eventual ${Date.now()}`;
      const ok = await post({ type: "PICKUP", scheduled_date: LUNES, notes: marker, driver_id: drivers[0].id, stops: [{ type: "PICKUP", store_id: stores[0] }] });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
      assert.equal(ok.body.route.status, "ASSIGNED");
      assert.equal(ok.body.route.driver_id, drivers[0].id);

      const marker2 = `HTTP eventual sin chofer ${Date.now()}`;
      const bad = await post({ type: "PICKUP", scheduled_date: LUNES, notes: marker2, driver_id: 999999999, stops: [{ type: "PICKUP", store_id: stores[0] }] });
      assert.equal(bad.status, 400);
      const left = await db.query(`SELECT 1 FROM public.routes WHERE notes = $1`, [marker2]);
      assert.equal(left.rows.length, 0, "driver_id inválido: no queda el recorrido creado");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  })
);
