// Declaración de cantidades por el chofer y Colectas → En vivo (ver informe
// "LYNX — Colectas: declaración de cantidades y En vivo"). Contra el
// Postgres del ambiente (BEGIN … ROLLBACK). Se saltea sin TEST_PG_HOST.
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
const LUNES = "2026-09-14", MARTES = "2026-09-15";

// Arma una colecta en curso (ACCEPTED + IN_PROGRESS), lista para declarar.
// `weekdays` acotado al día de `date` únicamente (y no, por ejemplo, [1,2])
// para que dos colectas de prueba en fechas distintas nunca se generen la
// una a la otra como efecto colateral de compartir un día de la semana.
async function colectaEnCurso(db, { stores, drivers }, date = LUNES, weekdays = [tpl.weekdayOf(date)]) {
  const t = await tpl.createTemplate(db, {
    name: `Declaración ${Date.now()}-${Math.random()}`, created_by: "prueba",
    stores: stores.map((s) => ({ store_id: s, pickup_time: null })),
    departures: [{ departure_time: "08:00", weekdays, default_driver_id: drivers[0].id }],
  });
  const g = await tpl.generateForDate(db, date, { actor: "prueba" });
  const mine = g.created.find((c) => c.template_id === t.id);
  const routeId = mine.route_id;
  await tpl.setConfirmation(db, routeId, { driverId: drivers[0].id, response: "ACCEPTED" });
  await svc.transitionRoute(db, routeId, "IN_PROGRESS", { actor: "chofer", source: "driver_app", driverId: drivers[0].id });
  const route = await svc.getRoute(db, routeId);
  return { templateId: t.id, routeId, driverId: drivers[0].id, stopIds: route.stops.map((s) => s.id), route };
}

test("circuito completo: declarar cantidades en curso, consultarlas por En vivo, los valores coinciden exactamente con lo persistido", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, driverId, stopIds } = await colectaEnCurso(db, fx);
    assert.equal(stopIds.length, 3);

    await svc.declareStopCount(db, stopIds[0], 12, { driverId, actor: "chofer" });
    await svc.declareStopCount(db, stopIds[1], 0, { driverId, actor: "chofer" });
    // stopIds[2] queda sin informar a propósito.

    // Filtrado explícito por route_id: la base compartida puede tener otras
    // colectas reales activas que también generan el lunes.
    const summary = (await svc.enVivoSummary(db, LUNES)).find((r) => r.route_id === routeId);
    assert.ok(summary, "la colecta de esta prueba aparece en el resumen");
    assert.equal(summary.driver_id, driverId);
    assert.equal(summary.stops_total, 3);
    assert.equal(summary.stops_pending, 1, "una parada sigue sin informar");
    assert.equal(summary.total_declared, 12, "12 + 0, la sin informar no suma ni resta");
    assert.equal(summary.declaration_status, "PARCIAL");
    assert.ok(summary.last_declared_at);

    const byId = new Map(summary.stops.map((s) => [s.stop_id, s]));
    assert.equal(byId.get(stopIds[0]).declared_count, 12);
    assert.equal(byId.get(stopIds[1]).declared_count, 0, "0 declarado se persiste como 0, no como null");
    assert.equal(byId.get(stopIds[2]).declared_count, null, "sin informar sigue NULL, nunca 0 por defecto");
  })
);

test("declarar las paradas que faltan completa el estado: PARCIAL -> INFORMADO; sin ninguna declaración es SIN_INFORMAR", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, driverId, stopIds } = await colectaEnCurso(db, fx);

    const antes = (await svc.enVivoSummary(db, LUNES)).find((r) => r.route_id === routeId);
    assert.equal(antes.declaration_status, "SIN_INFORMAR");
    assert.equal(antes.total_declared, null, "sin ninguna declaración el total es null, no 0");

    for (const stopId of stopIds) await svc.declareStopCount(db, stopId, 5, { driverId, actor: "chofer" });
    const despues = (await svc.enVivoSummary(db, LUNES)).find((r) => r.route_id === routeId);
    assert.equal(despues.declaration_status, "INFORMADO");
    assert.equal(despues.stops_pending, 0);
    assert.equal(despues.total_declared, 15);
  })
);

test("reintento con el mismo valor no duplica el historial; un valor distinto sí queda como corrección trazable", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { driverId, stopIds } = await colectaEnCurso(db, fx);
    const stopId = stopIds[0];

    await svc.declareStopCount(db, stopId, 8, { driverId, actor: "chofer" });
    await svc.declareStopCount(db, stopId, 8, { driverId, actor: "chofer" }); // reintento, mismo valor
    let hist = await db.query(`SELECT declared_count FROM public.route_stop_pickup_declarations WHERE route_stop_id = $1 ORDER BY id`, [stopId]);
    assert.deepEqual(hist.rows.map((r) => r.declared_count), [8], "el reintento no agregó una fila nueva");

    await svc.declareStopCount(db, stopId, 10, { driverId, actor: "chofer" }); // corrección real
    hist = await db.query(`SELECT declared_count FROM public.route_stop_pickup_declarations WHERE route_stop_id = $1 ORDER BY id`, [stopId]);
    assert.deepEqual(hist.rows.map((r) => r.declared_count), [8, 10], "la corrección sí queda registrada");

    const stop = await svc.getStop(db, stopId);
    assert.equal(stop.declared_count, 10, "el valor vigente es el último declarado");
  })
);

test("un chofer no puede declarar la parada de un recorrido ajeno", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { stopIds } = await colectaEnCurso(db, fx);
    await assert.rejects(
      () => svc.declareStopCount(db, stopIds[0], 5, { driverId: fx.drivers[1].id, actor: "otro chofer" }),
      /no es de un recorrido de este chofer/
    );
  })
);

test("no se declara antes de que el recorrido esté en curso, ni si está cancelado", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: `Sin iniciar ${Date.now()}`, created_by: "prueba",
      stores: fx.stores.map((s) => ({ store_id: s, pickup_time: null })),
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: fx.drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const mine = g.created.find((c) => c.template_id === t.id);
    const route = await svc.getRoute(db, mine.route_id);
    const stopId = route.stops[0].id;

    // ASSIGNED todavía, nunca se confirmó ni arrancó.
    await assert.rejects(
      () => svc.declareStopCount(db, stopId, 3, { driverId: fx.drivers[0].id, actor: "chofer" }),
      /ASSIGNED.*en curso o finalizada/
    );

    await svc.transitionRoute(db, mine.route_id, "CANCELLED", { actor: "admin" });
    await assert.rejects(
      () => svc.declareStopCount(db, stopId, 3, { driverId: fx.drivers[0].id, actor: "chofer" }),
      /CANCELLED.*en curso o finalizada/
    );
  })
);

test("declarar cantidades no altera otras fechas ni otros recorridos", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const a = await colectaEnCurso(db, fx, LUNES);
    const b = await colectaEnCurso(db, fx, MARTES);

    await svc.declareStopCount(db, a.stopIds[0], 7, { driverId: a.driverId, actor: "chofer" });

    const martesSummary = (await svc.enVivoSummary(db, MARTES)).find((r) => r.route_id === b.routeId);
    assert.equal(martesSummary.declaration_status, "SIN_INFORMAR", "el martes no se tocó");
    const bStop = await svc.getStop(db, b.stopIds[0]);
    assert.equal(bStop.declared_count, null);

    // La plantilla habitual (días, chofer por defecto) tampoco cambió.
    const tpl1 = await tpl.getTemplate(db, a.templateId);
    assert.deepEqual(tpl1.departures[0].weekdays, [tpl.weekdayOf(LUNES)]);
    assert.equal(tpl1.departures[0].default_driver_id, a.driverId);
  })
);

// PUT /:id/stops/:stopId/declare-count verificaba que la parada fuera del
// chofer, pero no que fuera del recorrido :id. Las dos colectas son del MISMO
// chofer: solo el chequeo de recorrido frena la combinación cruzada.
test("la parada tiene que ser del recorrido indicado: una combinación cruzada se rechaza (404) y no escribe nada", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const a = await colectaEnCurso(db, fx, LUNES);
    const b = await colectaEnCurso(db, fx, MARTES);

    await assert.rejects(
      () => svc.declareStopCount(db, a.stopIds[0], 5, { routeId: b.routeId, driverId: a.driverId, actor: "chofer" }),
      (err) => err.statusCode === 404 && /no pertenece a este recorrido/.test(err.message)
    );
    assert.equal((await svc.getStop(db, a.stopIds[0])).declared_count, null, "no se declaró nada");
    const hist = await db.query(`SELECT 1 FROM public.route_stop_pickup_declarations WHERE route_stop_id = $1`, [a.stopIds[0]]);
    assert.equal(hist.rows.length, 0, "ni quedó historial");

    const ok = await svc.declareStopCount(db, a.stopIds[0], 5, { routeId: a.routeId, driverId: a.driverId, actor: "chofer" });
    assert.equal(ok.declared_count, 5, "con el recorrido correcto se declara igual que antes");
  })
);

// Lo mismo por HTTP, contra el router real: confirma que el endpoint pasa el
// :id de la URL. La transacción del router corre como SAVEPOINT dentro de la
// de la prueba, así el ROLLBACK final se lleva todo.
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

test("HTTP: PUT /v2/routes/:id/stops/:stopId/declare-count rechaza una parada de otro recorrido", { skip }, () =>
  tx(async (db) => {
    const express = require("express");
    const { createRouter } = require("../current/routes/routes");
    const fx = await fixtures(db);
    const a = await colectaEnCurso(db, fx, LUNES);
    const b = await colectaEnCurso(db, fx, MARTES);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: fx.drivers[0].user_id, username: "chofer", rol: "DRIVER" }; next(); });
    app.use("/v2/routes", createRouter({ pool: txPool(db) }));
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const put = (routeId, stopId, count) =>
      fetch(`http://localhost:${server.address().port}/v2/routes/${routeId}/stops/${stopId}/declare-count`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ count }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }));
    try {
      const cruzada = await put(b.routeId, a.stopIds[0], 5);
      assert.equal(cruzada.status, 404);
      assert.equal(cruzada.body.ok, false);
      assert.match(cruzada.body.error, /no pertenece a este recorrido/);
      assert.equal((await svc.getStop(db, a.stopIds[0])).declared_count, null);

      const correcta = await put(a.routeId, a.stopIds[0], 5);
      assert.equal(correcta.status, 200);
      assert.equal(correcta.body.stop.declared_count, 5);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  })
);
