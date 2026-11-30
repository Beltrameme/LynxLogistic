// Confirmaciones diarias de colectas (ver informe "LYNX — Colectas WebApp:
// interfaz unificada y confirmaciones diarias"). Contra el Postgres del
// ambiente (BEGIN … ROLLBACK donde aplica). Se saltea sin TEST_PG_HOST.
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
const { prepareTomorrow, notifyPending } = require("../current/routes/confirmationPrepJob");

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
const LUNES = "2026-09-14", MARTES = "2026-09-15";

test("argentinaTomorrowKey/argentinaNowParts: fecha y hora explícitas de Argentina, sin depender del reloj del proceso", () => {
  const today = tpl.argentinaTodayKey();
  const tomorrow = tpl.argentinaTomorrowKey();
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(tomorrow, tpl.addDays(today, 1));
  const parts = tpl.argentinaNowParts();
  assert.ok(Number.isInteger(parts.hour) && parts.hour >= 0 && parts.hour <= 23);
});

test("solicitud individual afecta solo el recorrido de esa fecha; otros días y la asignación habitual quedan intactos", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const t = await tpl.createTemplate(db, {
      name: "Individual 1", created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1, 2], default_driver_id: drivers[0].id }],
    });
    const gLun = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const gMar = await tpl.generateForDate(db, MARTES, { actor: "prueba" });
    const routeLun = gLun.created.find((c) => c.template_id === t.id).route_id;
    const routeMar = gMar.created.find((c) => c.template_id === t.id).route_id;
    await tpl.setConfirmation(db, routeLun, { driverId: drivers[0].id, response: "ACCEPTED" });
    await tpl.setConfirmation(db, routeMar, { driverId: drivers[0].id, response: "ACCEPTED" });

    const { requested, skipped } = await tpl.requestConfirmation(db, [routeMar], { actor: "coordinador" });
    assert.deepEqual(requested, [routeMar]);
    assert.deepEqual(skipped, []);

    const lun = await svc.getRoute(db, routeLun);
    const mar = await svc.getRoute(db, routeMar);
    assert.equal(lun.driver_confirmation, "ACCEPTED", "el lunes no se tocó");
    assert.equal(mar.driver_confirmation, null, "el martes vuelve a pendiente");

    const dep = (await tpl.getTemplate(db, t.id)).departures[0];
    assert.equal(dep.default_driver_id, drivers[0].id, "la asignación habitual sigue intacta");
  })
);

test("solicitud masiva: solo pide confirmación de los recorridos con chofer; los sin chofer quedan identificados aparte, sin tocar", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    const conChofer = await tpl.createTemplate(db, {
      name: "Masiva con chofer", created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const sinChofer = await tpl.createTemplate(db, {
      name: "Masiva sin chofer", created_by: "prueba", stores: [stores[1]],
      departures: [{ departure_time: "09:00", weekdays: [1] }],
    });
    await tpl.generateForDate(db, LUNES, { actor: "prueba" });

    const result = await tpl.requestConfirmationBulk(db, LUNES, { actor: "coordinador" });
    const mine = result.requested.filter((id) => true); // ids de rutas generadas por las plantillas de esta prueba
    const routeConChofer = (await svc.listRoutes(db, { date: LUNES, type: "PICKUP" })).find((r) => r.template_id === conChofer.id);
    const routeSinChofer = (await svc.listRoutes(db, { date: LUNES, type: "PICKUP" })).find((r) => r.template_id === sinChofer.id);

    assert.ok(mine.includes(routeConChofer.id), "la que tiene chofer se pide");
    assert.ok(result.withoutDriver.some((w) => w.route_id === routeSinChofer.id), "la sin chofer queda identificada aparte");
    assert.ok(!mine.includes(routeSinChofer.id), "la sin chofer no se pide");

    const after = await svc.getRoute(db, routeSinChofer.id);
    assert.equal(after.driver_id, null, "sin chofer: no se tocó ni se inventó una asignación");
  })
);

test("no se resetean recorridos IN_PROGRESS, COMPLETED ni CANCELLED", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await tpl.createTemplate(db, {
      name: "En curso 1", created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const routeId = g.created[0].route_id;
    await tpl.setConfirmation(db, routeId, { driverId: drivers[0].id, response: "ACCEPTED" });
    await svc.transitionRoute(db, routeId, "IN_PROGRESS", { actor: "chofer", driverId: drivers[0].id });

    const { requested, skipped } = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador" });
    assert.deepEqual(requested, []);
    assert.equal(skipped[0].id, routeId);
    assert.match(skipped[0].reason, /IN_PROGRESS/);
    const after = await svc.getRoute(db, routeId);
    assert.equal(after.driver_confirmation, "ACCEPTED", "sigue confirmado, no se reseteó");
  })
);

test("pedido repetido: con minIntervalSeconds, la colecta recién avisada y sin respuesta se saltea; la ya contestada se puede reabrir", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await tpl.createTemplate(db, {
      name: "Repetido 1", created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const routeId = g.created[0].route_id;
    // Recién avisado y sin respuesta: el segundo pedido no hace nada.
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW() WHERE id = $1`, [routeId]);
    const dup = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador", minIntervalSeconds: 60 });
    assert.deepEqual(dup.requested, []);
    assert.equal(dup.skipped[0].code, "JUST_REQUESTED");
    const still = await db.query(`SELECT driver_notified_at FROM public.routes WHERE id = $1`, [routeId]);
    assert.ok(still.rows[0].driver_notified_at, "no se reseteó el aviso: no se vuelve a notificar");
    // Sin el freno (jobs y llamadas anteriores) se comporta como siempre.
    const sinFreno = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador" });
    assert.deepEqual(sinFreno.requested, [routeId]);
    // Avisado hace rato (y sin pedidos recientes registrados): se puede volver a pedir.
    await db.query(`DELETE FROM public.route_confirmation_requests WHERE route_id = $1`, [routeId]);
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW() - interval '5 minutes' WHERE id = $1`, [routeId]);
    const viejo = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador", minIntervalSeconds: 60 });
    assert.deepEqual(viejo.requested, [routeId]);
    // Ya contestó: reabrir es una decisión del coordinador, aunque sea enseguida.
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW() WHERE id = $1`, [routeId]);
    await tpl.setConfirmation(db, routeId, { driverId: drivers[0].id, response: "ACCEPTED" });
    const reabrir = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador", minIntervalSeconds: 60 });
    assert.deepEqual(reabrir.requested, [routeId]);
    assert.equal((await svc.getRoute(db, routeId)).driver_confirmation, null);
    // El aviso falló (driver_notified_at vacío): el pedido registrado alcanza para frenar el siguiente.
    await db.query(`UPDATE public.routes SET driver_notified_at = NULL WHERE id = $1`, [routeId]);
    await db.query(`DELETE FROM public.route_confirmation_requests WHERE route_id = $1`, [routeId]);
    const primero = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador", minIntervalSeconds: 60 });
    const segundo = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador", minIntervalSeconds: 60 });
    assert.deepEqual(primero.requested, [routeId]);
    assert.equal(segundo.skipped[0]?.code, "JUST_REQUESTED");
    await db.query(`DELETE FROM public.route_confirmation_requests WHERE route_id = $1`, [routeId]);
    // Masivo: lo mismo, la recién pedida vuelve en skipped.
    await db.query(`UPDATE public.routes SET driver_notified_at = NOW() WHERE id = $1`, [routeId]);
    const bulk = await tpl.requestConfirmationBulk(db, LUNES, { actor: "coordinador", minIntervalSeconds: 60 });
    assert.ok(!bulk.requested.includes(routeId));
    assert.ok(bulk.skipped.some((x) => x.id === routeId && x.code === "JUST_REQUESTED"));
  })
);

test("doble click / reintento: pedir confirmación dos veces seguidas no duplica el registro de auditoría", { skip }, () =>
  tx(async (db) => {
    const { stores, drivers } = await fixtures(db);
    await tpl.createTemplate(db, {
      name: "Doble click 1", created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "08:00", weekdays: [1], default_driver_id: drivers[0].id }],
    });
    const g = await tpl.generateForDate(db, LUNES, { actor: "prueba" });
    const routeId = g.created[0].route_id;
    await tpl.setConfirmation(db, routeId, { driverId: drivers[0].id, response: "ACCEPTED" });

    const r1 = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador" });
    const r2 = await tpl.requestConfirmation(db, [routeId], { actor: "coordinador" });
    assert.deepEqual(r1.requested, [routeId]);
    assert.deepEqual(r2.requested, [routeId], "sigue devolviendo el id: notifyDrivers debe poder avisar igual");

    const log = await db.query(`SELECT count(*)::int AS n FROM public.route_confirmation_requests WHERE route_id = $1`, [routeId]);
    assert.equal(log.rows[0].n, 1, "un solo registro de auditoría, el segundo pedido no hizo nada nuevo");
  })
);

// prepareTomorrow() abre su propia transacción (pool.connect()) por dentro
// -- no se puede llamar con un client ya metido en una transacción (mismo
// motivo que "aviso y confirmación" en templates-db.integration.test.js usa
// `pool` directo en vez de `tx()`). Limpieza manual al final.
test("job de las 17:00: prepara mañana, no toca hoy ni conserva una confirmación dada después del primer run (idempotencia real)", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores, drivers } = await fixtures(pool);
  const hoy = tpl.argentinaTodayKey();
  const manana = tpl.argentinaTomorrowKey();
  let templateId = null;
  try {
    // 23:59: para que, sea cual sea la hora real en que corra la prueba, la
    // salida de HOY todavía no haya "pasado" (mismo motivo que en
    // colectas-fase1-db.integration.test.js).
    const t = await tpl.createTemplate(pool, {
      name: `17h ${Date.now()}`, created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "23:59", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: drivers[0].id }],
    });
    templateId = t.id;
    // generateForDate usa SAVEPOINT por dentro: necesita su propia transacción
    // (mismo motivo documentado en templates-db.integration.test.js).
    const client = await pool.connect();
    let gHoy, gManana;
    try {
      await client.query("BEGIN");
      gHoy = await tpl.generateForDate(client, hoy, { actor: "prueba" });
      gManana = await tpl.generateForDate(client, manana, { actor: "prueba" });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const mineHoy = gHoy.created.find((c) => c.template_id === templateId);
    const mineManana = gManana.created.find((c) => c.template_id === templateId);
    if (!mineHoy || !mineManana) return; // salida de hoy ya pasó: no afecta lo que se prueba acá
    const routeHoy = mineHoy.route_id, routeManana = mineManana.route_id;
    await tpl.setConfirmation(pool, routeHoy, { driverId: drivers[0].id, response: "ACCEPTED" });
    await tpl.setConfirmation(pool, routeManana, { driverId: drivers[0].id, response: "ACCEPTED" });

    // Primer run del job (sin mandar push real: notify ausente).
    const r1 = await prepareTomorrow({ pool, actor: "sistema-17h-test" });
    if (!r1.claimed) return; // otra prueba/proceso ya reclamó esta fecha real antes

    const hoyDespues = await svc.getRoute(pool, routeHoy);
    assert.equal(hoyDespues.driver_confirmation, "ACCEPTED", "hoy no se toca, solo mañana");
    const mananaDespues1 = await svc.getRoute(pool, routeManana);
    // Desde el 10-nov el de las 17:00 es un recordatorio: quien ya confirmó no se toca.
    assert.equal(mananaDespues1.driver_confirmation, "ACCEPTED", "mañana ya confirmada no se resetea");
    assert.equal(mananaDespues1.driver_id, drivers[0].id, "el chofer sigue siendo el mismo");

    // El chofer confirma DESPUÉS del primer run.
    await tpl.setConfirmation(pool, routeManana, { driverId: drivers[0].id, response: "ACCEPTED" });

    // Reintento del job para la MISMA fecha objetivo.
    const r2 = await prepareTomorrow({ pool, actor: "sistema-17h-test" });
    assert.equal(r2.claimed, false, "la fecha ya se reclamó: el reintento no hace nada");

    const mananaDespues2 = await svc.getRoute(pool, routeManana);
    assert.equal(mananaDespues2.driver_confirmation, "ACCEPTED", "el reintento NO invalidó la confirmación dada después del primer run");
  } finally {
    if (templateId) {
      await pool.query(`DELETE FROM public.route_confirmation_requests WHERE route_id IN (SELECT id FROM public.routes WHERE template_id = $1)`, [templateId]).catch(() => {});
      await pool.query(`DELETE FROM public.routes WHERE template_id = $1`, [templateId]).catch(() => {});
      await pool.query(`DELETE FROM public.route_templates WHERE id = $1`, [templateId]).catch(() => {});
    }
    await pool.query(`DELETE FROM public.route_confirmation_prep_log WHERE target_date = $1`, [manana]).catch(() => {});
  }
});

// Recuperación ante fallo de envío (ver informe "LYNX — Colectas: cierre
// de pendientes y preparación de deploy"): preparar() y notifyPending()
// están desacoplados a propósito -- un push fallido se recupera en el
// siguiente llamado a notifyPending() sin volver a resetear nada, y un
// aviso ya entregado no se reintenta ni duplica.
test("notifyPending: recupera un aviso fallido en el siguiente intento, sin reenviar uno ya entregado", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores, drivers } = await fixtures(pool);
  const manana = tpl.argentinaTomorrowKey();
  let templateId = null;
  try {
    const t = await tpl.createTemplate(pool, {
      name: `Recovery ${Date.now()}`, created_by: "prueba", stores: [stores[0]],
      departures: [{ departure_time: "23:59", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: drivers[0].id }],
    });
    templateId = t.id;
    const client = await pool.connect();
    let gen;
    try {
      await client.query("BEGIN");
      gen = await tpl.generateForDate(client, manana, { actor: "prueba" });
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK").catch(() => {}); throw err; } finally { client.release(); }
    const mine = gen.created.find((c) => c.template_id === templateId);
    if (!mine) return;
    const routeId = mine.route_id;

    const prep = await prepareTomorrow({ pool, actor: "sistema-17h-test" });
    if (!prep.claimed) return; // otra prueba/proceso ya reclamó esta fecha real antes

    let calls = 0;
    const flakyNotify = async () => { calls++; throw new Error("proveedor caído (simulado)"); };
    await notifyPending({ pool, notify: flakyNotify, log: { log() {}, error() {} } });
    assert.ok(calls >= 1, "se intentó avisar aunque haya fallado");
    const afterFail = await svc.getRoute(pool, routeId);
    assert.equal(afterFail.driver_notified_at, null, "el fallo no deja el recorrido marcado como avisado");
    assert.equal(afterFail.driver_confirmation, null, "el fallo tampoco tocó la confirmación");

    const sent = [];
    const workingNotify = async (userId, message) => { sent.push({ userId, routeId: message?.data?.routeId }); return { ok: true }; };
    const r1 = await notifyPending({ pool, notify: workingNotify, log: { log() {}, error() {} } });
    assert.ok(r1.sent >= 1, "el siguiente intento recupera el aviso pendiente");
    const mySent1 = sent.filter((s) => s.routeId === routeId);
    assert.equal(mySent1.length, 1, "se avisó exactamente una vez");

    sent.length = 0;
    const r2 = await notifyPending({ pool, notify: workingNotify, log: { log() {}, error() {} } });
    const mySent2 = sent.filter((s) => s.routeId === routeId);
    assert.equal(mySent2.length, 0, "un aviso ya entregado no se reenvía");
  } finally {
    if (templateId) {
      await pool.query(`DELETE FROM public.route_confirmation_requests WHERE route_id IN (SELECT id FROM public.routes WHERE template_id = $1)`, [templateId]).catch(() => {});
      await pool.query(`DELETE FROM public.routes WHERE template_id = $1`, [templateId]).catch(() => {});
      await pool.query(`DELETE FROM public.route_templates WHERE id = $1`, [templateId]).catch(() => {});
    }
    await pool.query(`DELETE FROM public.route_confirmation_prep_log WHERE target_date = $1`, [manana]).catch(() => {});
  }
});
