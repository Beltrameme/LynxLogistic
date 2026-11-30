// Colectas en vivo · etapa de consolidación del modelo de conciliación:
// ajuste de declaración (248 + 4 = 252) con revalidación auditada, conciliación
// parcial con remanente de Current (260 / 252), dos colectas de una tienda,
// conciliación tardía, comprobación atómica de lo que vio el coordinador,
// recepción contra lo conciliado (nunca contra Current), rollback a mitad de
// operación y consultas constantes en la vista previa masiva.
// Contra el Postgres del ambiente; cada prueba usa su propia tienda.
// Se saltea sin TEST_PG_HOST.
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 6 });
}
const svc = require("../current/routes/routeService");
const conc = require("../current/routes/conciliacionService");
const recep = require("../current/routes/receptionService");
const coord = require("../current/routes/coordinacionService");

const FECHA = "2026-09-14";

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
async function tienda(db, name = "Consolidación") {
  return (await db.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id::int AS id`, [`${name} ${Date.now()}-${Math.random()}`])).rows[0].id;
}
async function driverId(db) {
  const d = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0];
  assert.ok(d, "la base de prueba necesita un chofer activo");
  return d.id;
}
async function colecta(db, storeId, { startedAt = `${FECHA}T12:46:00` } = {}) {
  const route = await svc.createRoute(db, {
    type: "PICKUP", scheduled_date: FECHA, created_by: "prueba", notes: `Consolidación ${Date.now()}-${Math.random()}`,
    stops: [{ type: "PICKUP", store_id: storeId }],
  });
  const drv = await driverId(db);
  await db.query(`UPDATE public.routes SET status = 'IN_PROGRESS', driver_id = $2, started_at = $3::timestamp WHERE id = $1`, [route.id, drv, startedAt]);
  return { routeId: route.id, stopId: route.stops[0].id, driverId: drv };
}
async function envios(db, storeId, n, { arrivedAt = null } = {}) {
  const ids = (await db.query(`INSERT INTO public.deliveries (store_id) SELECT $1 FROM generate_series(1, $2) RETURNING id::int AS id`, [storeId, n])).rows.map((r) => r.id);
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) SELECT unnest($1::int[]), $2::timestamp, $2::timestamp, 'lynx_scan', 'COLLECTED'`, [ids, `${FECHA}T10:00:00`]);
  if (arrivedAt) {
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, at) SELECT unnest($1::int[]), 'COLLECTED', 'ARRIVED_WAREHOUSE', 'scanner', 'picker', $2::timestamp`,
      [ids, arrivedAt]
    );
  }
  return ids;
}
const chofer = (db, c, n) => svc.declareStopCount(db, c.stopId, n, { routeId: c.routeId, driverId: c.driverId, source: "MOBILE", actor: "daniela" });
const stopOf = async (db, stopId, storeId) => (await svc.enVivoSummary(db, FECHA, { storeId })).flatMap((r) => r.stops).find((s) => s.stop_id === stopId);
const is409 = (code) => (e) => e.statusCode === 409 && (!code || e.code === code);

/* ---------------- A. Ajuste de declaración y revalidación ---------------- */

test("Daniela declara 248, se concilia; Nahuel ajusta +4 → 252: la conciliación queda a revalidar y la original no se toca", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 248);
    await chofer(db, c, 248);
    await conc.aprobar(db, c.stopId, { actor: "coord", expectedDeclared: 248 });
    const original = (await db.query(`SELECT id, cantidad_aprobada, current_total_observado FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1`, [c.stopId])).rows;
    assert.deepEqual(original.map((h) => [h.cantidad_aprobada, h.current_total_observado]), [[248, 248]]);

    await envios(db, store, 4); // Current pasa a 252
    const r = await coord.corregirDeclaracion(db, c.stopId, {
      routeId: c.routeId, count: 252, expectedCount: 248, motivo: "4 envíos nuevos de la misma colecta", anularConciliacion: true, actor: "nahuel",
    });
    assert.deepEqual(r.pasos.map((p) => p.paso), ["CONCILIACION_ANULADA", "DECLARACION_CORREGIDA"]);

    // Ajuste visible como diferencia respecto del valor anterior, con autor y motivo.
    const h = await svc.declarationHistory(db, c.stopId);
    assert.deepEqual([h[0].declared_count, h[0].previous_count, h[0].ajuste, h[0].actor, h[0].motivo], [252, 248, 4, "nahuel", "4 envíos nuevos de la misma colecta"]);
    assert.deepEqual([h[1].declared_count, h[1].ajuste, h[1].source], [248, null, "MOBILE"]);

    // Vuelve a requerir validación: REVALIDAR, la colecta no figura cerrada.
    let s = await stopOf(db, c.stopId, store);
    assert.equal(s.controles.conciliacion_fase, "REVALIDAR");
    assert.equal(s.controles.conciliacion, "PENDIENTE");
    assert.equal(s.controles.cierre, "ABIERTA");

    // La anulación se reconoce como «reemplazada por ajuste» sin tocar el historial.
    const rec = await conc.getReconciliation(db, c.stopId);
    assert.equal(rec.history.find((x) => x.decision === "ANULADA").causa, "AJUSTE_DECLARACION");
    const t = await coord.storeDay(db, store, FECHA);
    assert.equal(t.timeline.find((x) => x.control === "CONCILIACION" && x.decision === "ANULADA").causa, "AJUSTE_DECLARACION");
    assert.equal(t.timeline.find((x) => x.control === "DECLARACION" && x.decision === "CORREGIDA").ajuste, 4);

    // Nueva validación, con lo que vio el coordinador.
    await conc.aprobar(db, c.stopId, { actor: "coord", expectedDeclared: 252 });
    const hist = (await db.query(`SELECT id, decision, cantidad_aprobada FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 ORDER BY created_at, id`, [c.stopId])).rows;
    assert.deepEqual(hist.map((x) => [x.decision, x.cantidad_aprobada]), [["APROBADA", 248], ["ANULADA", null], ["APROBADA", 252]]);
    assert.equal(hist[0].id, original[0].id, "la validación original queda intacta");
    // Nunca dos montos vigentes: lo aprobado de la tienda es 252, no 500.
    assert.equal(await conc.saldoPrevioAprobado(db, store, FECHA, -1), 252);
    s = await stopOf(db, c.stopId, store);
    assert.deepEqual([s.conciliado, s.conciliado_tienda, s.remanente_tienda, s.controles.conciliacion_fase], [252, 252, 0, "APROBADA"]);
  })
);

test("una anulación común (no por ajuste) no se presenta como «reemplazada por ajuste»", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 5);
    await chofer(db, c, 5);
    await conc.aprobar(db, c.stopId, { actor: "coord" });
    await conc.anular(db, c.stopId, { actor: "coord", motivo: "revisar" });
    const rec = await conc.getReconciliation(db, c.stopId);
    assert.equal(rec.history.find((x) => x.decision === "ANULADA").causa, null);
  })
);

/* ---------------- Comprobación atómica de lo que vio el coordinador ---------------- */

test("aprobar o marcar diferencia con una declaración que cambió: 409 DECLARATION_CHANGED y nada decidido", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 10);
    await chofer(db, c, 8);
    await assert.rejects(conc.aprobar(db, c.stopId, { actor: "coord", expectedDeclared: 7 }), (e) => is409("DECLARATION_CHANGED")(e) && e.current === 8);
    await assert.rejects(conc.marcarDiferencia(db, c.stopId, { actor: "coord", observacion: "x", expectedDeclared: 7 }), is409("DECLARATION_CHANGED"));
    const s = await stopOf(db, c.stopId, store);
    assert.equal(s.reconciliation_status, "PENDIENTE");
    await conc.aprobar(db, c.stopId, { actor: "coord", expectedDeclared: 8 });
    assert.equal((await stopOf(db, c.stopId, store)).conciliado, 8);
  })
);

/* ---------------- B y C. Remanente de Current y dos colectas ---------------- */

test("Current 260, declarado 252: se aprueba 252 y quedan 8 para otras colectas; el remanente no es diferencia", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const a = await colecta(db, store);
    await envios(db, store, 260);
    await chofer(db, a, 252);
    const antes = await conc.getReconciliation(db, a.stopId);
    assert.deepEqual([antes.current_total, antes.current_disponible, antes.queda_para_otras], [260, 260, 8]);
    await conc.aprobar(db, a.stopId, { actor: "coord", expectedDeclared: 252 });

    const s = await stopOf(db, a.stopId, store);
    assert.deepEqual([s.conciliado, s.current_total_tienda, s.conciliado_tienda, s.remanente_tienda], [252, 260, 252, 8]);
    assert.equal(s.controles.conciliacion, "CORRECTA");
    assert.equal(s.controles.con_diferencia, false, "el remanente de Current no convierte la colecta en incorrecta");

    // Segunda colecta de la tienda: puede tomar los 8, no 9.
    const b = await colecta(db, store, { startedAt: `${FECHA}T17:00:00` });
    await chofer(db, b, 9);
    assert.equal((await conc.getReconciliation(db, b.stopId)).queda_para_otras, -1);
    await assert.rejects(conc.aprobar(db, b.stopId, { actor: "coord", expectedDeclared: 9 }), is409());
    await svc.declareStopCount(db, b.stopId, 8, { routeId: b.routeId, source: "WEB", actor: "coord", expectedCount: 9, motivo: "recuento" });
    await conc.aprobar(db, b.stopId, { actor: "coord", expectedDeclared: 8 });
    assert.equal(await conc.saldoPrevioAprobado(db, store, FECHA, -1), 260, "el saldo nunca supera Current");
    assert.equal((await stopOf(db, b.stopId, store)).remanente_tienda, 0);
  })
);

test("conciliación tardía: Current ya incluye envíos de la siguiente colecta; declarar de más se ve como 409 en la otra, nunca en silencio", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const a = await colecta(db, store);
    const b = await colecta(db, store, { startedAt: `${FECHA}T17:00:00` });
    await envios(db, store, 270); // 252 de A + 18 de B, todos con alta del día
    await chofer(db, a, 262);     // A declara de más
    await chofer(db, b, 18);
    await conc.aprobar(db, a.stopId, { actor: "coord", expectedDeclared: 262 }); // por cantidad entra (262 ≤ 270)
    await assert.rejects(conc.aprobar(db, b.stopId, { actor: "coord", expectedDeclared: 18 }), (e) => e.statusCode === 409 && /supera el saldo disponible/.test(e.message));
    assert.equal((await conc.getReconciliation(db, b.stopId)).current_disponible, 8, "el faltante queda a la vista en la otra colecta");
  })
);

/* ---------------- D. Recepción contra lo conciliado, nunca contra Current ---------------- */

test("recepción 252/252 con Current 260: cierra CORRECTA sin observación y la colecta queda CERRADA; el remanente 8 sigue aparte", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    const ids = await envios(db, store, 252, { arrivedAt: `${FECHA}T14:00:00` });
    await envios(db, store, 8);
    await chofer(db, c, 252);
    await conc.aprobar(db, c.stopId, { actor: "coord", expectedDeclared: 252 });
    await recep.attributeManual(db, c.stopId, { deliveryIds: ids, motivo: "recibidos con la colecta", actor: "coord" });
    const r = await recep.getReception(db, c.stopId);
    assert.equal(r.requiere_observacion, false);
    const closed = await recep.closeReception(db, c.stopId, { actor: "picker", recibidoEsperado: 252 });
    assert.equal(closed.reception_status, "CORRECTA");
    const s = await stopOf(db, c.stopId, store);
    assert.equal(s.controles.cierre, "CERRADA");
    assert.equal(s.remanente_tienda, 8);
  })
);

test("recepción parcial 246/252: en curso, finalizar pide observación (requiere_observacion lo anticipa) y queda con diferencia", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    const ids = await envios(db, store, 252, { arrivedAt: `${FECHA}T14:00:00` });
    await chofer(db, c, 252);
    await conc.aprobar(db, c.stopId, { actor: "coord" });
    await recep.attributeManual(db, c.stopId, { deliveryIds: ids.slice(0, 246), motivo: "x", actor: "coord" });
    const r = await recep.getReception(db, c.stopId);
    assert.deepEqual([r.fase, r.requiere_observacion], ["EN_CURSO", true]);
    await assert.rejects(recep.closeReception(db, c.stopId, { actor: "picker", recibidoEsperado: 246 }), (e) => e.code === "OBSERVACION_REQUIRED");
    const closed = await recep.closeReception(db, c.stopId, { actor: "coord", recibidoEsperado: 246, observacion: "faltan 2" });
    assert.equal(closed.reception_status, "DIFERENCIA");
    assert.equal((await stopOf(db, c.stopId, store)).controles.cierre, "CERRADA_CON_DIFERENCIAS");
  })
);

/* ---------------- Rollback a mitad de operación ---------------- */

test("si la corrección falla después de anular (colecta cancelada), no queda nada anulado ni corregido", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 5);
    await chofer(db, c, 5);
    await conc.aprobar(db, c.stopId, { actor: "coord" });
    await db.query(`UPDATE public.routes SET status = 'CANCELLED' WHERE id = $1`, [c.routeId]);
    await db.query("SAVEPOINT intento");
    await assert.rejects(
      coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 6, expectedCount: 5, motivo: "x", anularConciliacion: true, actor: "coord" }),
      (e) => e.statusCode === 409
    );
    await db.query("ROLLBACK TO SAVEPOINT intento"); // lo que hace withTx con la transacción entera
    const s = await stopOf(db, c.stopId, store);
    assert.deepEqual([s.declared_count, s.reconciliation_status, s.reconciliation_amount], [5, "APROBADA", 5]);
    const n = (await db.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1`, [c.stopId])).rows[0].n;
    assert.equal(n, 1, "la anulación no quedó registrada");
  })
);

/* ---------------- Eficiencia: la vista previa masiva no hace N+1 ---------------- */

test("vista previa masiva: la cantidad de consultas no crece con la cantidad de tiendas (antes eran 2 por tienda)", { skip }, () =>
  tx(async (db) => {
    const make = async (n) => {
      const stopIds = [];
      for (let i = 0; i < n; i++) {
        const store = await tienda(db, `Masiva ${n}`);
        const c = await colecta(db, store);
        await envios(db, store, 3);
        await chofer(db, c, 2);
        stopIds.push(c.stopId);
      }
      return stopIds;
    };
    const contar = async (stopIds) => {
      let n = 0;
      const counted = { query: (...a) => { n++; return db.query(...a); } };
      const r = await conc.previewMasivo(counted, stopIds);
      return { n, r };
    };
    const dos = await contar(await make(2));
    const seis = await contar(await make(6));
    assert.equal(dos.n, seis.n, `2 tiendas: ${dos.n} consultas; 6 tiendas: ${seis.n}`);
    assert.ok(seis.n <= 3);
    assert.equal(seis.r.elegibles.length, 6);
    assert.ok(seis.r.grupos.every((g) => g.current_total === 3 && g.disponible === 3));
  })
);

/* ---------------- Concurrencia real (transacciones confirmadas) ---------------- */

// Datos confirmados en una tienda propia de la prueba; se borra todo al final.
async function conDatosConfirmados(fn) {
  const setup = await pool.connect();
  const created = { routeIds: [], deliveryIds: [], storeId: null };
  try {
    created.storeId = await tienda(setup, "Concurrencia");
    await fn(setup, created);
  } finally {
    for (const routeId of created.routeIds) {
      await setup.query(`DELETE FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = $1)`, [routeId]).catch(() => {});
      await setup.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]).catch(() => {});
    }
    if (created.deliveryIds.length) {
      await setup.query(`DELETE FROM public.delivery_status WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]).catch(() => {});
      await setup.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]).catch(() => {});
    }
    if (created.storeId) await setup.query(`DELETE FROM public.store_data WHERE id = $1`, [created.storeId]).catch(() => {});
    const left = await setup.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [created.storeId]);
    assert.equal(left.rows[0].n, 0, "la prueba no deja envíos en la base");
    setup.release();
  }
}

test("concurrencia: coordinación ajusta la declaración mientras otro coordinador aprueba lo que veía → la aprobación espera y da 409, nunca aprueba el valor viejo", { skip }, async () => {
  if (!HAS_DB) return;
  await conDatosConfirmados(async (setup, created) => {
    const c = await colecta(setup, created.storeId);
    created.routeIds.push(c.routeId);
    created.deliveryIds.push(...(await envios(setup, created.storeId, 10)));
    await chofer(setup, c, 8);

    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN"); await b.query("BEGIN");
      await coord.corregirDeclaracion(a, c.stopId, { routeId: c.routeId, count: 9, expectedCount: 8, motivo: "ajuste +1", actor: "nahuel" });
      const pb = conc.aprobar(b, c.stopId, { actor: "coord", expectedDeclared: 8 }).then(() => ({ ok: true }), (e) => ({ ok: false, e }));
      await new Promise((r) => setTimeout(r, 150)); // b queda esperando la fila de la parada
      await a.query("COMMIT");
      const rb = await pb;
      await b.query("ROLLBACK");
      assert.equal(rb.ok, false);
      assert.equal(rb.e.code, "DECLARATION_CHANGED");
      assert.equal(rb.e.current, 9);
      const s = await setup.query(`SELECT declared_count, reconciliation_status FROM public.route_stop_pickups WHERE route_stop_id = $1`, [c.stopId]);
      assert.deepEqual([s.rows[0].declared_count, s.rows[0].reconciliation_status], [9, "PENDIENTE"]);
    } finally {
      try { await a.query("ROLLBACK"); } catch {} a.release();
      try { await b.query("ROLLBACK"); } catch {} b.release();
    }
  });
});

test("concurrencia: el saldo que libera un ajuste con revalidación no lo puede tomar otra colecta de la tienda en el medio", { skip }, async () => {
  if (!HAS_DB) return;
  await conDatosConfirmados(async (setup, created) => {
    const a = await colecta(setup, created.storeId);
    const b = await colecta(setup, created.storeId, { startedAt: `${FECHA}T17:00:00` });
    created.routeIds.push(a.routeId, b.routeId);
    created.deliveryIds.push(...(await envios(setup, created.storeId, 10)));
    await chofer(setup, a, 8);
    await setup.query("BEGIN"); await conc.aprobar(setup, a.stopId, { actor: "coord" }); await setup.query("COMMIT");
    await chofer(setup, b, 4); // B quiere 4; disponible para B: 10 − 8 = 2

    const ta = await pool.connect();
    const tb = await pool.connect();
    try {
      await ta.query("BEGIN"); await tb.query("BEGIN");
      // A: ajuste 8 → 9 con anulación y nueva aprobación en la MISMA transacción.
      await coord.corregirDeclaracion(ta, a.stopId, { routeId: a.routeId, count: 9, expectedCount: 8, motivo: "ajuste +1", anularConciliacion: true, reaprobar: true, actor: "nahuel" });
      const pb = conc.aprobar(tb, b.stopId, { actor: "coord", expectedDeclared: 4 }).then(() => ({ ok: true }), (e) => ({ ok: false, e }));
      await new Promise((r) => setTimeout(r, 150)); // B espera el candado tienda+fecha
      await ta.query("COMMIT");
      const rb = await pb;
      if (rb.ok) await tb.query("COMMIT"); else await tb.query("ROLLBACK");
      assert.equal(rb.ok, false, "B no pudo usar los 8 que A liberó al anular");
      assert.match(rb.e.message, /supera el saldo disponible/);
      const total = await setup.query(
        `SELECT COALESCE(SUM(p.reconciliation_amount),0)::int AS n FROM public.route_stop_pickups p WHERE p.route_stop_id = ANY($1::bigint[]) AND p.reconciliation_status = 'APROBADA'`,
        [[a.stopId, b.stopId]]
      );
      assert.equal(total.rows[0].n, 9);
    } finally {
      try { await ta.query("ROLLBACK"); } catch {} ta.release();
      try { await tb.query("ROLLBACK"); } catch {} tb.release();
    }
  });
});

test.after(async () => { if (pool) await pool.end(); });
