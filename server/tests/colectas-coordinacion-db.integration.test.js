// Colectas en vivo · etapa 1 de coordinación: declaración del chofer contra
// corrección de coordinación, detalle consolidado de tienda (hechos de la
// tienda una sola vez) y corrección guiada en una transacción.
// Réplica de «Kalydon Prueba» (248 declarados y conciliados, 252 en Current,
// 250 recibidos) y escenario de dos colectas de una misma tienda.
// Contra el Postgres del ambiente (BEGIN … ROLLBACK); cada prueba crea su
// tienda. Se saltea sin TEST_PG_HOST.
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
const coord = require("../current/routes/coordinacionService");

const FECHA = "2026-09-14";

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
async function tienda(db, name = "Prueba coordinación") {
  return (await db.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id::int AS id`, [`${name} ${Date.now()}-${Math.random()}`])).rows[0].id;
}
async function driverId(db) {
  const d = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0];
  assert.ok(d, "la base de prueba necesita un chofer activo");
  return d.id;
}
async function colecta(db, storeId, { startedAt = `${FECHA}T13:28:27` } = {}) {
  const route = await svc.createRoute(db, {
    type: "PICKUP", scheduled_date: FECHA, created_by: "prueba", notes: `Coordinación ${Date.now()}-${Math.random()}`,
    stops: [{ type: "PICKUP", store_id: storeId }],
  });
  const drv = await driverId(db);
  await db.query(`UPDATE public.routes SET status = 'IN_PROGRESS', driver_id = $2, started_at = $3::timestamp WHERE id = $1`, [route.id, drv, startedAt]);
  return { routeId: route.id, stopId: route.stops[0].id, driverId: drv };
}
async function envios(db, storeId, n, { alta = `${FECHA}T10:00:00`, arrivedAt = `${FECHA}T14:00:00` } = {}) {
  const ids = (await db.query(`INSERT INTO public.deliveries (store_id) SELECT $1 FROM generate_series(1, $2) RETURNING id::int AS id`, [storeId, n])).rows.map((r) => r.id);
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) SELECT unnest($1::int[]), $2::timestamp, $2::timestamp, 'lynx_scan', 'COLLECTED'`, [ids, alta]);
  if (arrivedAt) {
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, at) SELECT unnest($1::int[]), 'COLLECTED', 'ARRIVED_WAREHOUSE', 'scanner', 'picker', $2::timestamp`,
      [ids, arrivedAt]
    );
  }
  return ids;
}
const chofer = (db, c, n) => svc.declareStopCount(db, c.stopId, n, { routeId: c.routeId, driverId: c.driverId, source: "MOBILE", actor: "fabichofer" });
const stopOf = async (db, stopId) => (await svc.enVivoSummary(db, FECHA)).flatMap((r) => r.stops).find((s) => s.stop_id === stopId);
const is409 = (code) => (e) => e.statusCode === 409 && e.code === code;

// Kalydon: 248 declarados por el chofer y aprobados; 4 tardíos (2 ingresan);
// 2 originales nunca ingresan. Current 252, recibidos 250.
async function kalydon(db) {
  const store = await tienda(db, "KALYDON prueba");
  const c = await colecta(db, store);
  await envios(db, store, 246, { alta: `${FECHA}T09:16:00`, arrivedAt: `${FECHA}T13:55:34` });
  await envios(db, store, 2, { alta: `${FECHA}T10:00:00`, arrivedAt: null }); // conciliados que nunca ingresan
  await chofer(db, c, 248);
  await conc.aprobar(db, c.stopId, { actor: "admin" });
  await envios(db, store, 4, { alta: `${FECHA}T14:01:10`, arrivedAt: `${FECHA}T14:23:04` }); // tardíos
  return { store, c };
}

/* ---------------- En vivo: chofer contra coordinación ---------------- */

test("En vivo distingue la declaración del chofer de la corrección de coordinación y trae los recibidos de la tienda", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 3);
    await chofer(db, c, 248);
    let s = await stopOf(db, c.stopId);
    assert.equal(s.declarado_chofer, 248);
    assert.equal(s.declaracion_corregida, false);
    assert.equal(s.recibidos_tienda, 3);
    assert.equal(s.sin_atribuir_tienda, 3);

    await svc.declareStopCount(db, c.stopId, 250, { routeId: c.routeId, source: "WEB", actor: "coord", expectedCount: 248, motivo: "recuento" });
    s = await stopOf(db, c.stopId);
    assert.equal(s.declared_count, 250);
    assert.equal(s.declarado_chofer, 248, "lo que dijo el chofer no se pierde");
    assert.equal(s.declaracion_corregida, true);
  })
);

/* ---------------- Detalle consolidado de tienda ---------------- */

test("detalle de tienda Kalydon: hechos de la tienda una sola vez (Current 252, recibidos 250) y la línea de tiempo", { skip }, () =>
  tx(async (db) => {
    const { store, c } = await kalydon(db);
    const t = await coord.storeDay(db, store, FECHA);
    assert.equal(t.current_total, 252);
    assert.equal(t.recibidos_tienda, 250);
    assert.equal(t.sin_atribuir_tienda, 250);
    assert.equal(t.routes.length, 1);
    const s = t.routes[0].stops[0];
    assert.deepEqual([s.declared_count, s.reconciliation_amount, s.received_count, s.current_total_tienda], [248, 248, 0, 252]);
    const hechos = t.timeline.map((x) => `${x.control}:${x.decision}`);
    assert.ok(hechos.includes("DECLARACION:DECLARADA"));
    assert.ok(hechos.includes("CONCILIACION:APROBADA"));
    const aprob = t.timeline.find((x) => x.decision === "APROBADA");
    assert.equal(aprob.valor, 248);
    assert.equal(aprob.observado, 248, "lo observado al aprobar queda congelado");
    assert.ok(t.routes[0].stops.every((x) => x.store_id === store));
    assert.equal(c.stopId, s.stop_id);
  })
);

test("detalle de tienda con dos colectas: las dos aparecen por separado y la línea de tiempo agrupa la atribución por paquete", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db, "Tienda Doble");
    const a = await colecta(db, store, { startedAt: `${FECHA}T09:00:00` });
    const b = await colecta(db, store, { startedAt: `${FECHA}T15:00:00` });
    const ids = await envios(db, store, 5, { arrivedAt: `${FECHA}T12:00:00` });
    await chofer(db, a, 30);
    await chofer(db, b, 20);
    await recep.attributeManual(db, a.stopId, { deliveryIds: ids.slice(0, 3), motivo: "llegaron con A", actor: "coord" });

    const t = await coord.storeDay(db, store, FECHA);
    assert.deepEqual(t.routes.map((r) => r.route_id).sort(), [a.routeId, b.routeId].sort());
    assert.equal(t.current_total, 5, "Current es de la tienda: un solo valor");
    const atribucion = t.timeline.filter((x) => x.control === "RECEPCION" && x.decision === "ATRIBUIDO_MANUAL");
    assert.equal(atribucion.length, 1);
    assert.equal(atribucion[0].n, 3);
  })
);

test("detalle de tienda inexistente: 404; tienda sin colectas ese día: sin colectas pero con sus hechos", { skip }, () =>
  tx(async (db) => {
    await assert.rejects(coord.storeDay(db, 2147480000, FECHA), (e) => e.statusCode === 404);
    const store = await tienda(db);
    await envios(db, store, 2);
    const t = await coord.storeDay(db, store, FECHA);
    assert.equal(t.routes.length, 0);
    assert.equal(t.current_total, 2);
    assert.deepEqual(t.timeline, []);
  })
);

/* ---------------- Corrección guiada ---------------- */

test("corregir con la conciliación pendiente: motivo obligatorio, historial con el valor anterior y el del chofer intacto", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await chofer(db, c, 248);
    await assert.rejects(coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 250, expectedCount: 248, motivo: " ", actor: "coord" }), (e) => e.code === "MOTIVO_REQUIRED");
    await assert.rejects(coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 250, expectedCount: 247, motivo: "x", actor: "coord" }), is409("DECLARATION_CHANGED"));
    await assert.rejects(coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 248, expectedCount: 248, motivo: "x", actor: "coord" }), (e) => e.code === "SIN_CAMBIOS");

    const r = await coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 250, expectedCount: 248, motivo: "recuento en depósito", actor: "coord" });
    assert.deepEqual(r.pasos.map((p) => p.paso), ["DECLARACION_CORREGIDA"]);
    const h = await svc.declarationHistory(db, c.stopId);
    assert.deepEqual([h[0].declared_count, h[0].previous_count, h[0].source, h[0].motivo], [250, 248, "WEB", "recuento en depósito"]);
    assert.deepEqual([h[1].declared_count, h[1].source], [248, "MOBILE"], "la declaración original del chofer se conserva");
  })
);

test("Kalydon: con la conciliación aprobada no se corrige sin anular; con anular + reaprobar queda APROBADA → ANULADA → APROBADA sin reescribir la original", { skip }, () =>
  tx(async (db) => {
    const { store, c } = await kalydon(db);
    await assert.rejects(
      coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 250, expectedCount: 248, motivo: "recuento", actor: "coord" }),
      is409("RECONCILED")
    );
    const original = (await db.query(`SELECT id, created_at, cantidad_aprobada FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 AND decision = 'APROBADA'`, [c.stopId])).rows;
    assert.equal(original.length, 1);

    const r = await coord.corregirDeclaracion(db, c.stopId, {
      routeId: c.routeId, count: 250, expectedCount: 248, motivo: "recuento en depósito", anularConciliacion: true, reaprobar: true, actor: "coord",
    });
    assert.deepEqual(r.pasos.map((p) => p.paso), ["CONCILIACION_ANULADA", "DECLARACION_CORREGIDA", "CONCILIACION_APROBADA"]);
    const hist = (await db.query(`SELECT id, decision, cantidad_aprobada, observacion FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 ORDER BY created_at, id`, [c.stopId])).rows;
    assert.deepEqual(hist.map((x) => x.decision), ["APROBADA", "ANULADA", "APROBADA"]);
    assert.equal(hist[0].id, original[0].id);
    assert.equal(hist[0].cantidad_aprobada, 248, "la aprobación original queda tal cual");
    assert.match(hist[1].observacion, /Corrección de declaración 248 → 250: recuento en depósito/);
    assert.equal(hist[2].cantidad_aprobada, 250);

    const t = await coord.storeDay(db, store, FECHA);
    assert.equal(t.current_total, 252, "Current no se toca");
    const s = t.routes[0].stops[0];
    assert.equal(s.declarado_chofer, 248);
    assert.equal(s.declaracion_corregida, true);
  })
);

test("si volver a aprobar no alcanza el saldo, falla todo junto: nada queda anulado ni corregido a medias", { skip }, () =>
  tx(async (db) => {
    const { c } = await kalydon(db);
    await db.query("SAVEPOINT intento");
    await assert.rejects(
      coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 300, expectedCount: 248, motivo: "x", anularConciliacion: true, reaprobar: true, actor: "coord" }),
      (e) => e.statusCode === 409
    );
    await db.query("ROLLBACK TO SAVEPOINT intento"); // lo mismo que hace withTx con la transacción entera
    const s = await stopOf(db, c.stopId);
    assert.deepEqual([s.declared_count, s.reconciliation_status, s.reconciliation_amount], [248, "APROBADA", 248]);
  })
);

test("recepción finalizada: no se corrige sin reabrir; con reabrir vuelve a pendiente y queda en el historial", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await chofer(db, c, 5);
    await recep.closeReception(db, c.stopId, { actor: "picker", observacion: "no llegó nada" });
    await assert.rejects(
      coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 0, expectedCount: 5, motivo: "no retiró", actor: "coord" }),
      is409("RECEPTION_CLOSED")
    );
    const r = await coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 0, expectedCount: 5, motivo: "no retiró", reabrirRecepcion: true, actor: "coord" });
    assert.deepEqual(r.pasos.map((p) => p.paso), ["RECEPCION_REABIERTA", "DECLARACION_CORREGIDA"]);
    assert.equal(r.stop.reception_status ?? (await stopOf(db, c.stopId)).reception_status, "PENDIENTE");
    const reab = (await db.query(`SELECT observacion FROM public.route_stop_pickup_reception_history WHERE route_stop_id = $1 AND decision = 'REABIERTA'`, [c.stopId])).rows;
    assert.match(reab[0].observacion, /Corrección de declaración 5 → 0: no retiró/);
  })
);

test("sin declaración previa no hay nada que corregir; parada de otro recorrido es 404", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await assert.rejects(coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId, count: 1, expectedCount: 0, motivo: "x", actor: "coord" }), is409("SIN_DECLARACION"));
    await chofer(db, c, 3);
    await assert.rejects(coord.corregirDeclaracion(db, c.stopId, { routeId: c.routeId + 100000, count: 1, expectedCount: 3, motivo: "x", actor: "coord" }), (e) => e.statusCode === 404);
  })
);

test.after(async () => { if (pool) await pool.end(); });
