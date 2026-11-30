// Colectas en vivo · tres controles: declaración (Mobile y Web), conciliación
// (reutiliza conciliacionService) y recepción física atribuida con evidencia.
// Contra el Postgres del ambiente (BEGIN … ROLLBACK). Se saltea sin TEST_PG_HOST.
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 4 });
}
const svc = require("../current/routes/routeService");
const conc = require("../current/routes/conciliacionService");
const recep = require("../current/routes/receptionService");

const FECHA = "2026-09-14";

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

async function fixtures(db) {
  const stores = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 2`)).rows.map((r) => r.id);
  const driver = (await db.query(
    `SELECT d.id::int AS id, u.id::int AS user_id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`
  )).rows[0];
  const admin = (await db.query(`SELECT id::int AS id FROM public.users WHERE rol = 'ADMIN' ORDER BY id LIMIT 1`)).rows[0];
  assert.ok(stores.length === 2 && driver && admin, "la base de prueba necesita 2 tiendas, un chofer y un admin");
  return { storeA: stores[0], storeB: stores[1], driver, adminUserId: admin.id };
}

// Colecta de una o más tiendas, ya en curso y con chofer (atajo de fixture:
// la transición real está cubierta por las pruebas de colectas).
async function colecta(db, fx, storeIds, { status = "IN_PROGRESS", fecha = FECHA } = {}) {
  const route = await svc.createRoute(db, {
    type: "PICKUP", scheduled_date: fecha, created_by: "prueba", notes: `Tres controles ${Date.now()}-${Math.random()}`,
    stops: storeIds.map((s) => ({ type: "PICKUP", store_id: s })),
  });
  await db.query(`UPDATE public.routes SET status = $2, driver_id = $3 WHERE id = $1`, [route.id, status, fx.driver.id]);
  return { routeId: route.id, stopIds: route.stops.map((s) => s.id) };
}

async function envio(db, storeId, { fecha = FECHA, arrived = false } = {}) {
  const d = await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
  const id = d.rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1, $2::timestamp, $2::timestamp, 'lynx_scan', 'COLLECTED')`, [id, `${fecha}T10:00:00`]);
  if (arrived) {
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, at) VALUES ($1, 'COLLECTED', 'ARRIVED_WAREHOUSE', 'scanner', 'picker', $2::timestamp)`,
      [id, `${fecha}T18:00:00`]
    );
  }
  return id;
}

const rejects409 = (code) => (err) => err.statusCode === 409 && (code ? err.code === code : true);

/* ---------------- Control 1 · Declaración ---------------- */

test("Web: coordinación declara, queda origen WEB, usuario e historial; corregir exige motivo y registra el valor anterior", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopId] } = await colecta(db, fx, [fx.storeA]);

    const s1 = await svc.declareStopCount(db, stopId, 11, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", expectedCount: null });
    assert.equal(s1.declared_count, 11);
    assert.equal(s1.declared_source, "WEB");
    assert.equal(s1.declared_by_user_id, fx.adminUserId);
    assert.equal(s1.declared_by, null, "una declaración Web no la hizo un chofer");

    await assert.rejects(
      svc.declareStopCount(db, stopId, 10, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", expectedCount: 11 }),
      (e) => e.statusCode === 400 && e.code === "MOTIVO_REQUIRED"
    );
    await svc.declareStopCount(db, stopId, 10, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", expectedCount: 11, motivo: "recuento en depósito" });

    const h = await svc.declarationHistory(db, stopId);
    assert.equal(h.length, 2);
    assert.deepEqual([h[0].declared_count, h[0].previous_count, h[0].source, h[0].motivo], [10, 11, "WEB", "recuento en depósito"]);
    assert.deepEqual([h[1].declared_count, h[1].previous_count, h[1].source], [11, null, "WEB"]);
  })
);

test("nunca se pisa en silencio: expected_count desactualizado da 409 con el valor vigente; reintentar lo mismo no escribe historial", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopId] } = await colecta(db, fx, [fx.storeA]);
    await svc.declareStopCount(db, stopId, 7, { routeId, driverId: fx.driver.id, source: "MOBILE", actor: "chofer" });

    await assert.rejects(
      svc.declareStopCount(db, stopId, 9, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", expectedCount: null, motivo: "x" }),
      (e) => rejects409("DECLARATION_CHANGED")(e) && e.current === 7
    );
    await svc.declareStopCount(db, stopId, 7, { routeId, driverId: fx.driver.id, source: "MOBILE", actor: "chofer" });
    assert.equal((await svc.declarationHistory(db, stopId)).length, 1, "el reintento idéntico no agrega fila");
  })
);

test("el chofer no pisa una corrección de coordinación (Mobile y Web coherentes)", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopId] } = await colecta(db, fx, [fx.storeA]);
    await svc.declareStopCount(db, stopId, 5, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" });
    await assert.rejects(
      svc.declareStopCount(db, stopId, 6, { routeId, driverId: fx.driver.id, source: "MOBILE", actor: "chofer" }),
      (e) => rejects409("DECLARED_BY_COORDINATION")(e) && e.current === 5
    );
    const same = await svc.declareStopCount(db, stopId, 5, { routeId, driverId: fx.driver.id, source: "MOBILE", actor: "chofer" });
    assert.equal(same.declared_source, "WEB", "confirmar el mismo valor no cambia quién declaró");
  })
);

test("con la conciliación decidida la cantidad no cambia hasta anular; Web no declara colectas futuras ni canceladas", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopId] } = await colecta(db, fx, [fx.storeA]);
    for (let i = 0; i < 3; i++) await envio(db, fx.storeA);
    await svc.declareStopCount(db, stopId, 3, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" });
    await conc.aprobar(db, stopId, { actor: "coord" });
    await assert.rejects(
      svc.declareStopCount(db, stopId, 2, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", motivo: "x" }),
      rejects409("RECONCILED")
    );
    await conc.anular(db, stopId, { actor: "coord", motivo: "recontar" });
    const s = await svc.declareStopCount(db, stopId, 2, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", motivo: "recontado" });
    assert.equal(s.declared_count, 2);

    const futura = await colecta(db, fx, [fx.storeA], { fecha: "2099-01-01" });
    await assert.rejects(svc.declareStopCount(db, futura.stopIds[0], 1, { routeId: futura.routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" }), rejects409());
    const cancelada = await colecta(db, fx, [fx.storeA], { status: "CANCELLED" });
    await assert.rejects(svc.declareStopCount(db, cancelada.stopIds[0], 1, { routeId: cancelada.routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" }), rejects409());
  })
);

/* ---------------- Control 3 · Recepción ---------------- */

test("escaneo con colecta abierta: atribuye a la parada de su tienda, el reescaneo no cuenta dos veces, otra tienda queda registrada sin atribuir", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopA] } = await colecta(db, fx, [fx.storeA]);
    const d1 = await envio(db, fx.storeA);
    const otra = await envio(db, fx.storeB);

    const r1 = await recep.attributeScan(db, { routeId, deliveryId: d1, actor: "picker" });
    assert.equal(r1.status, "ATRIBUIDO");
    assert.equal(r1.route_stop_id, stopA);
    assert.equal(r1.recibido, 1);
    const r2 = await recep.attributeScan(db, { routeId, deliveryId: d1, actor: "picker" });
    assert.equal(r2.status, "YA_CONTADO");
    assert.equal(r2.recibido, 1);

    const r3 = await recep.attributeScan(db, { routeId, deliveryId: otra, actor: "picker" });
    assert.equal(r3.status, "RECHAZADO");
    assert.equal(r3.reason, recep.REJECT.OTRA_TIENDA);
    const h = await db.query(`SELECT decision, route_stop_id FROM public.route_stop_pickup_reception_history WHERE route_id = $1 AND delivery_id = $2`, [routeId, otra]);
    assert.deepEqual(h.rows, [{ decision: "RECHAZO_ESCANEO", route_stop_id: null }]);
  })
);

test("dos colectas de la misma tienda y día: un paquete atribuido a una nunca se mueve solo a la otra", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const a = await colecta(db, fx, [fx.storeA]);
    const b = await colecta(db, fx, [fx.storeA]);
    const d = await envio(db, fx.storeA);
    assert.equal((await recep.attributeScan(db, { routeId: a.routeId, deliveryId: d, actor: "picker" })).status, "ATRIBUIDO");
    const r = await recep.attributeScan(db, { routeId: b.routeId, deliveryId: d, actor: "picker" });
    assert.equal(r.status, "RECHAZADO");
    assert.equal(r.reason, recep.REJECT.YA_ATRIBUIDO);
    assert.equal(r.attributed_route_id, a.routeId);
    assert.equal((await recep.getReception(db, b.stopIds[0])).recibido, 0);
    assert.equal((await recep.getReception(db, a.stopIds[0])).recibido, 1);
  })
);

test("sin colecta abierta solo atribuye con evidencia de escaneo en tienda (ESCANEO_TIENDA); sin evidencia no hace nada", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { stopIds: [stopA] } = await colecta(db, fx, [fx.storeA]);
    const conEvidencia = await envio(db, fx.storeA);
    const sinEvidencia = await envio(db, fx.storeA);
    await db.query(`INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id, outcome, outcome_at, outcome_by) VALUES ($1, $2, 'COLLECTED', NOW(), 'chofer')`, [stopA, conEvidencia]);

    const r = await recep.attributeFromStoreScan(db, { deliveryId: conEvidencia, actor: "picker" });
    assert.equal(r.status, "ATRIBUIDO");
    assert.equal(r.evidence, recep.EVIDENCE.TIENDA);
    assert.equal(r.route_stop_id, stopA);
    assert.equal(await recep.attributeFromStoreScan(db, { deliveryId: sinEvidencia, actor: "picker" }), null);
    assert.equal(await recep.attributeFromStoreScan(db, { deliveryId: conEvidencia, actor: "picker" }), null, "ya atribuido: no hace nada");
  })
);

test("cierre explícito: faltante exige observación y queda DIFERENCIA congelada; cerrada no admite escaneos ni cambios de declaración; reabrir con motivo", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopA] } = await colecta(db, fx, [fx.storeA]);
    const ds = [await envio(db, fx.storeA), await envio(db, fx.storeA), await envio(db, fx.storeA)];
    await svc.declareStopCount(db, stopA, 3, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" });
    await recep.attributeScan(db, { routeId, deliveryId: ds[0], actor: "picker" });
    await recep.attributeScan(db, { routeId, deliveryId: ds[1], actor: "picker" });

    const parcial = await recep.getReception(db, stopA);
    assert.equal(parcial.reception_status, "PENDIENTE", "recepción parcial = pendiente, nunca falla");
    assert.equal(parcial.recibido, 2);
    assert.equal(parcial.diferencias.vs_declarado, -1);

    await assert.rejects(recep.closeReception(db, stopA, { actor: "picker" }), (e) => e.statusCode === 400 && e.code === "OBSERVACION_REQUIRED");
    const c = await recep.closeReception(db, stopA, { actor: "picker", observacion: "falta 1 bulto" });
    assert.equal(c.reception_status, "DIFERENCIA");
    assert.equal(c.recibido, 2);

    const tarde = await recep.attributeScan(db, { routeId, deliveryId: ds[2], actor: "picker" });
    assert.equal(tarde.status, "RECHAZADO");
    assert.equal(tarde.reason, recep.REJECT.RECEPCION_CERRADA);
    await assert.rejects(
      svc.declareStopCount(db, stopA, 2, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord", motivo: "x" }),
      rejects409("RECEPTION_CLOSED")
    );

    await assert.rejects(recep.reopenReception(db, stopA, { actor: "coord" }), (e) => e.statusCode === 400);
    await recep.reopenReception(db, stopA, { actor: "coord", motivo: "apareció el bulto" });
    assert.equal((await recep.attributeScan(db, { routeId, deliveryId: ds[2], actor: "picker" })).status, "ATRIBUIDO");
    const ok = await recep.closeReception(db, stopA, { actor: "picker" });
    assert.equal(ok.reception_status, "CORRECTA");
    assert.equal(ok.recibido, 3);

    const decisions = (await recep.getReception(db, stopA)).history.map((h) => h.decision);
    assert.deepEqual(decisions, ["CERRADA", "REABIERTA", "RECHAZO_ESCANEO", "CERRADA"]);
  })
);

test("atribución manual: motivo obligatorio, solo con ingreso a depósito registrado y de la misma tienda; desatribuir con motivo", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { stopIds: [stopA] } = await colecta(db, fx, [fx.storeA]);
    const llego = await envio(db, fx.storeA, { arrived: true });
    const noLlego = await envio(db, fx.storeA);
    const otraTienda = await envio(db, fx.storeB, { arrived: true });

    const antes = await recep.getReception(db, stopA);
    assert.ok(antes.sin_atribuir.some((x) => x.delivery_id === llego), "lo que ingresó sin atribuir se ve en la parada de su tienda");
    assert.ok(!antes.sin_atribuir.some((x) => x.delivery_id === otraTienda));

    await assert.rejects(recep.attributeManual(db, stopA, { deliveryIds: [llego], actor: "coord" }), (e) => e.statusCode === 400);
    const r = await recep.attributeManual(db, stopA, { deliveryIds: [llego, noLlego, otraTienda], motivo: "llegó sin escanear colecta", actor: "coord" });
    assert.deepEqual(r.atribuidos, [llego]);
    assert.deepEqual(r.rechazados.map((x) => x.delivery_id).sort(), [noLlego, otraTienda].sort());
    assert.equal(r.recibido, 1);

    await assert.rejects(recep.unattribute(db, stopA, { deliveryId: llego, actor: "coord" }), (e) => e.statusCode === 400);
    assert.equal((await recep.unattribute(db, stopA, { deliveryId: llego, motivo: "era de otra colecta", actor: "coord" })).recibido, 0);
    const decisions = (await recep.getReception(db, stopA)).history.map((h) => h.decision);
    assert.deepEqual(decisions, ["DESATRIBUIDO", "ATRIBUIDO_MANUAL"]);
  })
);

test("En vivo: los tres controles por parada, con lo recibido y el total en Current de la tienda; cerrada solo con los tres correctos", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopA] } = await colecta(db, fx, [fx.storeA]);
    const ds = [await envio(db, fx.storeA), await envio(db, fx.storeA)];

    const pick = async () => (await svc.enVivoSummary(db, FECHA)).find((r) => r.route_id === routeId).stops.find((s) => s.stop_id === stopA);
    let s = await pick();
    assert.deepEqual(s.controles, { declaracion: "PENDIENTE", conciliacion: "PENDIENTE", conciliacion_fase: "PENDIENTE", recepcion: "PENDIENTE", recepcion_fase: "SIN_RECEPCION", con_diferencia: false, cerrada: false, finalizada: false, cierre: "ABIERTA" });
    assert.ok(s.current_total_tienda >= 2);

    await svc.declareStopCount(db, stopA, 2, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" });
    await conc.aprobar(db, stopA, { actor: "coord" });
    for (const d of ds) await recep.attributeScan(db, { routeId, deliveryId: d, actor: "picker" });
    s = await pick();
    assert.equal(s.declared_source, "WEB");
    assert.equal(s.received_count, 2);
    assert.deepEqual(s.controles, { declaracion: "CORRECTA", conciliacion: "CORRECTA", conciliacion_fase: "APROBADA", recepcion: "PENDIENTE", recepcion_fase: "COINCIDE_SIN_CERRAR", con_diferencia: false, cerrada: false, finalizada: false, cierre: "ABIERTA" }, "recibido = declarado no cierra solo");

    await recep.closeReception(db, stopA, { actor: "picker" });
    s = await pick();
    assert.deepEqual(s.controles, { declaracion: "CORRECTA", conciliacion: "CORRECTA", conciliacion_fase: "APROBADA", recepcion: "CORRECTA", recepcion_fase: "CERRADA_CORRECTA", con_diferencia: false, cerrada: true, finalizada: true, cierre: "CERRADA" });
  })
);

test("finalizar con diferencias justificadas: CERRADA_CON_DIFERENCIAS, nunca los tres correctos; sin justificación no se puede", { skip }, () =>
  tx(async (db) => {
    const fx = await fixtures(db);
    const { routeId, stopIds: [stopA] } = await colecta(db, fx, [fx.storeA]);
    const d = await envio(db, fx.storeA);
    await svc.declareStopCount(db, stopA, 11, { routeId, source: "WEB", userId: fx.adminUserId, actor: "coord" });
    // Current tiene menos de lo declarado: aprobar no se puede, la diferencia exige observación.
    await assert.rejects(conc.aprobar(db, stopA, { actor: "coord" }), rejects409());
    await assert.rejects(conc.marcarDiferencia(db, stopA, { actor: "coord" }), (e) => e.statusCode === 400);
    await conc.marcarDiferencia(db, stopA, { actor: "coord", observacion: "6 envíos en otra cuenta, ver ticket A1" });
    await recep.attributeScan(db, { routeId, deliveryId: d, actor: "picker" });
    await assert.rejects(recep.closeReception(db, stopA, { actor: "picker" }), (e) => e.statusCode === 400);
    await recep.closeReception(db, stopA, { actor: "picker", observacion: "llegó 1 de 11" });

    const s = (await svc.enVivoSummary(db, FECHA)).find((r) => r.route_id === routeId).stops.find((x) => x.stop_id === stopA);
    assert.deepEqual(s.controles, { declaracion: "CORRECTA", conciliacion: "DIFERENCIA", conciliacion_fase: "DIFERENCIA", recepcion: "DIFERENCIA", recepcion_fase: "CERRADA_CON_DIFERENCIA", con_diferencia: true, cerrada: false, finalizada: true, cierre: "CERRADA_CON_DIFERENCIAS" });
    assert.equal(svc.pickupControls({ declared_count: null, reconciliation_status: "DIFERENCIA", reception_status: "DIFERENCIA" }).cierre, "ABIERTA", "sin declaración nunca está finalizada");
  })
);

// Dos pickers escanean el mismo paquete a la vez, en dos transacciones reales:
// queda contado una sola vez. Solo se confirma la colecta de prueba (se borra
// al final, y con ella su atribución); el paquete es uno que ya existe en la
// base, para no alterar los conteos de envíos de otras pruebas que corren en
// paralelo sobre la misma base.
test("concurrencia: el mismo paquete escaneado a la vez por dos pickers queda atribuido una sola vez", { skip }, async () => {
  if (!HAS_DB) return;
  const setup = await pool.connect();
  let routeId = null;
  let deliveryId = null;
  let createdDelivery = false;
  try {
    const fx = await fixtures(setup);
    const existing = await setup.query(
      `SELECT d.id::int AS id FROM public.deliveries d
        WHERE d.store_id = $1
          AND NOT EXISTS (SELECT 1 FROM public.route_stop_pickup_reception_items i WHERE i.delivery_id = d.id AND i.voided_at IS NULL)
        ORDER BY d.id LIMIT 1`,
      [fx.storeA]
    );
    await setup.query("BEGIN");
    ({ routeId } = await colecta(setup, fx, [fx.storeA]));
    if (existing.rows.length) deliveryId = existing.rows[0].id;
    else { deliveryId = await envio(setup, fx.storeA); createdDelivery = true; }
    await setup.query("COMMIT");

    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN"); await b.query("BEGIN");
      const ra = await recep.attributeScan(a, { routeId, deliveryId, actor: "picker-a" });
      const pb = recep.attributeScan(b, { routeId, deliveryId, actor: "picker-b" }); // queda esperando el candado de la parada
      await new Promise((r) => setTimeout(r, 150));
      await a.query("COMMIT");
      const rb = await pb;
      await b.query("COMMIT");
      assert.equal(ra.status, "ATRIBUIDO");
      assert.equal(rb.status, "YA_CONTADO");
      const n = await pool.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reception_items WHERE delivery_id = $1 AND voided_at IS NULL`, [deliveryId]);
      assert.equal(n.rows[0].n, 1);
    } finally {
      try { await a.query("ROLLBACK"); } catch {} a.release();
      try { await b.query("ROLLBACK"); } catch {} b.release();
    }
  } finally {
    // Borrar la colecta borra en cascada su parada, la atribución y el historial.
    if (routeId) await setup.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]).catch(() => {});
    if (createdDelivery && deliveryId) await setup.query(`DELETE FROM public.deliveries WHERE id = $1`, [deliveryId]).catch(() => {});
    if (deliveryId) {
      const left = await setup.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reception_items WHERE delivery_id = $1`, [deliveryId]);
      assert.equal(left.rows[0].n, 0, "la prueba no deja atribuciones en la base");
    }
    setup.release();
  }
});

test.after(async () => { if (pool) await pool.end(); });
