// Colectas habituales (10-nov) contra un Postgres REAL: el recordatorio de las
// 17:00 es solo para quien no contestó, la asignación manual de una habitual de
// hoy o de mañana da un solo aviso, reordenar no invalida la confirmación y la
// lista trae el horario y sus días. Cada prueba corre en BEGIN … ROLLBACK.
//
// Se saltea sin TEST_PG_HOST:
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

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

// El permiso del panel se reemplaza antes de cargar el router (como routeDriverAssignNotify.test.js).
const roles = require("../auth/roles");
roles.requireAdminPermit = () => (req, _res, next) => { req.user = { id: 1, username: "coordinador", rol: "ADMIN" }; next(); };
const svc = require("../current/routes/routeService");
const tpl = require("../current/routes/templateService");
const { createRouter } = require("../current/routes/routes");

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

// Un pool que traduce BEGIN/COMMIT/ROLLBACK a SAVEPOINT sobre la transacción
// de la prueba (mismo truco que colectas-eventuales-db.integration.test.js).
function txPool(client) {
  const inner = {
    query: (sql, params) => {
      const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
      if (s === "BEGIN") return client.query("SAVEPOINT prueba_tx");
      if (s === "COMMIT") return client.query("RELEASE SAVEPOINT prueba_tx");
      if (s === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT prueba_tx");
      return client.query(sql, params);
    },
    release: () => {},
  };
  return { query: (sql, params) => client.query(sql, params), connect: async () => inner };
}

// Tres tiendas y tres choferes propios de la prueba (la base de prueba puede no tenerlos).
let seq = 0;
async function fixtures(db) {
  const tag = () => `${Date.now().toString(36)}r${(seq++).toString(36)}`;
  const stores = [], drivers = [];
  for (let i = 0; i < 3; i++) {
    stores.push((await db.query(
      `INSERT INTO public.store_data (nombre_fantasia, direccion, latitude, longitude, active) VALUES ($1, 'Calle 1', -34.6, -58.4, true) RETURNING id::int AS id`, [`Tienda rec ${tag()}`]
    )).rows[0].id);
    const u = tag();
    const user = (await db.query(
      `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`, [`rec_${u}`, `rec_${u}@test.local`]
    )).rows[0].id;
    const driver = (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user])).rows[0].id;
    drivers.push({ id: driver, user_id: user });
  }
  return { stores, drivers };
}

// Una plantilla con un horario de todos los días a las 23:59 (para que la de
// hoy no «haya pasado»), sin chofer por defecto, y su ejecución de `date`.
async function habitual(db, stores, date, { weekdays = [0, 1, 2, 3, 4, 5, 6], time = "23:59" } = {}) {
  const t = await tpl.createTemplate(db, {
    name: `Recordatorio ${Date.now()}${Math.random().toString(36).slice(2, 6)}`, created_by: "prueba", stores,
    departures: [{ departure_time: time, weekdays }],
  });
  await tpl.generateForDate(db, date, { actor: "prueba" });
  const { rows } = await db.query(
    `SELECT id::int AS id, template_departure_id::int AS departure_id FROM public.routes WHERE template_id = $1 AND scheduled_date = $2::date`, [t.id, date]
  );
  assert.equal(rows.length, 1, `se generó la ejecución del ${date}`);
  return { templateId: t.id, routeId: rows[0].id, departureId: rows[0].departure_id };
}

const confOf = async (db, routeId) => (await db.query(
  `SELECT driver_confirmation, driver_notified_at FROM public.routes WHERE id = $1`, [routeId]
)).rows[0];

test("recordatorio de las 17:00: solo a quien no contestó; a quien confirmó o rechazó no se le resetea ni se le avisa; y no se duplica", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const D = "2026-12-01";
    const a = await habitual(db, [stores[0]], D);
    const b = await habitual(db, [stores[1]], D);
    const c = await habitual(db, [stores[2]], D);
    for (const [r, drv] of [[a, drivers[0]], [b, drivers[1]], [c, drivers[2]]]) await svc.assignDriver(db, r.routeId, drv.id, { actor: "prueba" });
    await tpl.setConfirmation(db, a.routeId, { driverId: drivers[0].id, response: "ACCEPTED" });
    await tpl.setConfirmation(db, b.routeId, { driverId: drivers[1].id, response: "DECLINED" });
    // c no contestó, pero ya tuvo un aviso antes (por ejemplo, al asignarla).
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW() - interval '3 hours' WHERE id = ANY($1::int[])`, [[a.routeId, b.routeId, c.routeId]]);

    const r = await tpl.requestConfirmationBulk(db, D, { actor: "sistema-17h", templateOnly: true, skipAnswered: true });
    const mine = (ids) => ids.filter((id) => [a.routeId, b.routeId, c.routeId].includes(id));
    assert.deepEqual(mine(r.requested), [c.routeId], "solo se le pide a quien no contestó");
    assert.deepEqual(r.skipped.filter((s) => [a.routeId, b.routeId].includes(s.id)).map((s) => s.reason).sort(), ["ya contestó (ACCEPTED)", "ya contestó (DECLINED)"]);
    assert.equal((await confOf(db, a.routeId)).driver_confirmation, "ACCEPTED");
    assert.ok((await confOf(db, a.routeId)).driver_notified_at, "a quien confirmó no se le reabre el aviso");
    assert.equal((await confOf(db, b.routeId)).driver_confirmation, "DECLINED");
    assert.equal((await confOf(db, c.routeId)).driver_notified_at, null, "a c se le vuelve a avisar");

    const sent = [];
    const notify = async (userId, message) => { sent.push({ userId, routeId: message?.data?.routeId, type: message?.type }); return { ok: true }; };
    await tpl.notifyDrivers(txPool(db), D, { notify });
    const ours = sent.filter((s) => [a.routeId, b.routeId, c.routeId].includes(s.routeId));
    assert.deepEqual(ours.map((s) => s.routeId), [c.routeId], "un solo recordatorio, al que no contestó");
    // El job corre cada minuto: el siguiente tick no lo repite.
    sent.length = 0;
    await tpl.notifyDrivers(txPool(db), D, { notify });
    assert.equal(sent.filter((s) => s.routeId === c.routeId).length, 0, "no se duplica");

    // El pedido manual de la WebApp (sin skipAnswered) sigue reabriendo todo, como antes.
    const manual = await tpl.requestConfirmationBulk(db, D, { actor: "coordinador", templateOnly: true });
    assert.ok([a.routeId, b.routeId].every((id) => manual.requested.includes(id)));
    assert.equal((await confOf(db, a.routeId)).driver_confirmation, null);
  })
);

test("la lista trae el horario y sus días; dos horarios de una plantilla son dos identidades", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const D = "2026-12-01"; // martes
    const t = await tpl.createTemplate(db, {
      name: `Dos horarios ${Date.now()}`, created_by: "prueba", stores: [stores[0], stores[1]],
      departures: [{ departure_time: "09:00", weekdays: [1, 2, 3, 4, 5] }, { departure_time: "15:00", weekdays: [2, 4] }],
    });
    await tpl.generateForDate(db, D, { actor: "prueba" });
    const rows = (await svc.listRoutes(db, { date: D, type: "PICKUP" })).filter((r) => r.template_id === t.id)
      .sort((x, y) => x.departure_time.localeCompare(y.departure_time));
    assert.equal(rows.length, 2);
    assert.notEqual(rows[0].template_departure_id, rows[1].template_departure_id, "un template_departure_id por horario");
    assert.deepEqual(rows[0].template_weekdays, [1, 2, 3, 4, 5]);
    assert.deepEqual(rows[1].template_weekdays, [2, 4]);
    assert.equal(rows[0].stops_count, 2);
    // Una eventual no tiene horario de plantilla.
    const ev = await svc.createRoute(db, { type: "PICKUP", scheduled_date: D, created_by: "prueba", stops: [{ type: "PICKUP", store_id: stores[2] }] });
    const evRow = (await svc.listRoutes(db, { date: D, type: "PICKUP" })).find((r) => r.id === ev.id);
    assert.equal(evRow.template_departure_id, null);
    assert.equal(evRow.template_weekdays, null);
  })
);

test("reordenar paradas no invalida la confirmación; agregar o quitar una tienda sí", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const r = await habitual(db, [stores[0], stores[1]], "2026-12-01");
    await svc.assignDriver(db, r.routeId, drivers[0].id, { actor: "prueba" });
    await tpl.setConfirmation(db, r.routeId, { driverId: drivers[0].id, response: "ACCEPTED" });
    const ids = (await svc.getRoute(db, r.routeId)).stops.map((s) => s.id);
    const out = await svc.reorderStops(db, r.routeId, [...ids].reverse(), { actor: "coordinador" });
    assert.equal(out.order_changed, true);
    assert.equal((await confOf(db, r.routeId)).driver_confirmation, "ACCEPTED", "reordenar no invalida");
    const added = await svc.addStop(db, r.routeId, { type: "PICKUP", store_id: stores[2] }, { actor: "coordinador" });
    assert.equal((await confOf(db, r.routeId)).driver_confirmation, null, "agregar una tienda pide reconfirmar");
    await tpl.setConfirmation(db, r.routeId, { driverId: drivers[0].id, response: "ACCEPTED" });
    await svc.removeStop(db, r.routeId, added, { actor: "coordinador" });
    assert.equal((await confOf(db, r.routeId)).driver_confirmation, null, "quitar una tienda pide reconfirmar");
  })
);

// PUT /v2/routes/:id/driver de punta a punta, con el aviso de verdad (notify espía).
async function assignByHttp(db, routeId, driverId) {
  const sent = [];
  const app = express();
  app.use(express.json());
  app.use("/v2/routes", createRouter({ pool: txPool(db), notify: async (userId, message) => { sent.push({ userId, type: message?.type, routeId: message?.data?.routeId }); return { ok: true }; } }));
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v2/routes/${routeId}/driver`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: driverId }),
    });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    await new Promise((r) => setTimeout(r, 30));
    return sent;
  } finally {
    server.close();
  }
}

test("asignar a mano una habitual de mañana: un solo aviso (la confirmación); el job después no repite", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const manana = tpl.argentinaTomorrowKey();
    const r = await habitual(db, [stores[0]], manana);
    const sent = await assignByHttp(db, r.routeId, drivers[0].id);
    const ours = sent.filter((s) => s.routeId === r.routeId);
    assert.deepEqual(ours.map((s) => [s.userId, s.type]), [[drivers[0].user_id, "ROUTE_CONFIRMATION"]], "una sola notificación, sin PICKUP_ASSIGNED");
    assert.ok((await confOf(db, r.routeId)).driver_notified_at, "queda marcada como avisada");
    const again = [];
    await tpl.notifyDrivers(txPool(db), manana, { notify: async (u, m) => { again.push(m?.data?.routeId); return { ok: true }; } });
    assert.equal(again.filter((id) => id === r.routeId).length, 0, "el job no la vuelve a avisar");
  })
);

test("asignar a mano: si el proveedor rechaza el aviso, queda pendiente y el job lo reintenta", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const manana = tpl.argentinaTomorrowKey();
    const r = await habitual(db, [stores[0]], manana);
    const app = express();
    app.use(express.json());
    app.use("/v2/routes", createRouter({ pool: txPool(db), notify: async () => ({ ok: false, reason: "provider_down" }) }));
    const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v2/routes/${r.routeId}/driver`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: drivers[0].id }),
      });
      assert.equal(res.status, 200);
      await new Promise((ok) => setTimeout(ok, 30));
    } finally { server.close(); }
    assert.equal((await confOf(db, r.routeId)).driver_notified_at, null, "sin aviso aceptado, sigue pendiente");
    const retry = [];
    await tpl.notifyDrivers(txPool(db), manana, { notify: async (u, m) => { retry.push(m?.data?.routeId); return { ok: true }; } });
    assert.equal(retry.filter((id) => id === r.routeId).length, 1, "el job la reintenta una vez");
  })
);

test("asignar a mano una eventual o una habitual de más adelante: sigue PICKUP_ASSIGNED, sin confirmación inmediata", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const ev = await svc.createRoute(db, { type: "PICKUP", scheduled_date: tpl.argentinaTomorrowKey(), created_by: "prueba", stops: [{ type: "PICKUP", store_id: stores[0] }] });
    const s1 = (await assignByHttp(db, ev.id, drivers[0].id)).filter((s) => s.routeId === ev.id);
    assert.deepEqual(s1.map((s) => s.type), ["PICKUP_ASSIGNED"]);
    const lejos = await habitual(db, [stores[1]], "2026-12-20");
    const s2 = (await assignByHttp(db, lejos.routeId, drivers[1].id)).filter((s) => s.routeId === lejos.routeId);
    assert.deepEqual(s2.map((s) => s.type), ["PICKUP_ASSIGNED"]);
  })
);
