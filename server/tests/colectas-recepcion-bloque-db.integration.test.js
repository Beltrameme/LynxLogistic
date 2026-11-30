// Colectas en vivo · recepción física: contadores reales (sin tope), paginación
// de los sin atribuir, fases, atribución manual en bloque con vista previa y
// confirmación explícita de finalización. Incluye una réplica del caso real
// «Kalydon Prueba» (16/11/2026): 250 recibidos sin colecta elegida, 248
// declarados y conciliados.
// Contra el Postgres del ambiente (BEGIN … ROLLBACK). Cada prueba crea su
// propia tienda, así los contadores no dependen de los datos de la base.
// Se saltea sin TEST_PG_HOST.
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
const NEXT = "2026-09-15";

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

async function tienda(db, name = "Prueba recepción") {
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id::int AS id`, [`${name} ${Date.now()}-${Math.random()}`]);
  return rows[0].id;
}
async function driver(db) {
  const d = (await db.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0];
  assert.ok(d, "la base de prueba necesita un chofer activo");
  return d.id;
}

// Colecta de una tienda, en curso, con hora de salida (routes.started_at).
async function colecta(db, storeId, { fecha = FECHA, status = "IN_PROGRESS", startedAt = `${FECHA}T13:28:27` } = {}) {
  const route = await svc.createRoute(db, {
    type: "PICKUP", scheduled_date: fecha, created_by: "prueba", notes: `Recepción ${Date.now()}-${Math.random()}`,
    stops: [{ type: "PICKUP", store_id: storeId }],
  });
  await db.query(`UPDATE public.routes SET status = $2, driver_id = $3, started_at = $4::timestamp WHERE id = $1`, [route.id, status, await driver(db), startedAt]);
  return { routeId: route.id, stopId: route.stops[0].id };
}

// n envíos de la tienda, alta en `alta`, colectados en `colecta` (null: sin
// fecha de colecta conocida) y (si arrivedAt) ingresados a depósito por el
// picker SIN colecta elegida (solo el evento ARRIVED_WAREHOUSE).
async function envios(db, storeId, n, { alta = `${FECHA}T10:00:00`, colecta = alta, arrivedAt = `${FECHA}T14:00:00` } = {}) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (store_id) SELECT $1 FROM generate_series(1, $2) RETURNING id::int AS id`,
    [storeId, n]
  );
  const ids = rows.map((r) => r.id);
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status)
     SELECT unnest($1::int[]), $2::timestamp, $3::timestamp, CASE WHEN $3::timestamp IS NULL THEN NULL ELSE 'lynx_scan' END, 'COLLECTED'`,
    [ids, alta, colecta]
  );
  if (arrivedAt) {
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, at)
       SELECT unnest($1::int[]), 'COLLECTED', 'ARRIVED_WAREHOUSE', 'scanner', 'picker', $2::timestamp`,
      [ids, arrivedAt]
    );
  }
  return ids;
}

const declarar = (db, c, n) => svc.declareStopCount(db, c.stopId, n, { routeId: c.routeId, source: "WEB", actor: "coord" });
const is409 = (code) => (e) => e.statusCode === 409 && e.code === code;

/* ---------------- Contadores reales y paginación ---------------- */

test("más de 200 sin atribuir: el total es exacto (sin tope) y la lista se pagina", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 230);

    const r = await recep.getReception(db, c.stopId);
    assert.equal(r.sin_atribuir_total, 230, "el total no se corta en 200");
    assert.equal(r.sin_atribuir.length, 200, "primera página por defecto");
    assert.deepEqual(r.sin_atribuir_page, { limit: 200, offset: 0, returned: 200, total: 230, has_more: true });
    assert.equal(r.contadores.recibidos_tienda_ventana, 230);
    assert.equal(r.contadores.atribuidos_esta_colecta, 0);
    assert.equal(r.contadores.sin_atribuir_total, 230);
    assert.equal(r.contadores.colectas_tienda_fecha, 1);

    const p2 = await recep.getReception(db, c.stopId, { limit: 200, offset: 200 });
    assert.equal(p2.sin_atribuir.length, 30);
    assert.equal(p2.sin_atribuir_page.has_more, false);
    const ids = new Set([...r.sin_atribuir, ...p2.sin_atribuir].map((x) => x.delivery_id));
    assert.equal(ids.size, 230, "las páginas no se solapan ni pierden paquetes");

    const big = await recep.getReception(db, c.stopId, { limit: 5000 });
    assert.equal(big.sin_atribuir_page.limit, recep.SIN_ATRIBUIR_PAGE_MAX, "el tamaño de página tiene un máximo");
  })
);

test("la ventana cuenta el PRIMER ingreso: un paquete que ya había ingresado antes (devolución) no es de esta colecta", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 3);
    const [vuelta] = await envios(db, store, 1, { alta: "2026-09-01T10:00:00", arrivedAt: "2026-09-02T10:00:00" });
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, at) VALUES ($1, 'RETURNED', 'ARRIVED_WAREHOUSE', 'scanner', 'picker', $2::timestamp)`,
      [vuelta, `${FECHA}T15:00:00`]
    );
    const r = await recep.getReception(db, c.stopId);
    assert.equal(r.contadores.recibidos_tienda_ventana, 3);
    assert.ok(!r.sin_atribuir.some((x) => x.delivery_id === vuelta));
  })
);

/* ---------------- Fases y confirmación de finalización ---------------- */

test("fases: sin recepción → en curso → coincide (no se cierra sola) → excede; confirmar con coincidencia da CORRECTA sin observación", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    const ids = await envios(db, store, 4);
    await declarar(db, c, 3);
    const fase = async () => (await recep.getReception(db, c.stopId)).fase;

    assert.equal(await fase(), "SIN_RECEPCION");
    await recep.attributeManual(db, c.stopId, { deliveryIds: ids.slice(0, 2), motivo: "prueba", actor: "coord" });
    assert.equal(await fase(), "EN_CURSO");
    await recep.attributeManual(db, c.stopId, { deliveryIds: [ids[2]], motivo: "prueba", actor: "coord" });
    assert.equal(await fase(), "COINCIDE_SIN_CERRAR");
    const still = await recep.getReception(db, c.stopId);
    assert.equal(still.reception_status, "PENDIENTE", "llegar a la cantidad no cierra la recepción");

    await recep.attributeManual(db, c.stopId, { deliveryIds: [ids[3]], motivo: "prueba", actor: "coord" });
    assert.equal(await fase(), "EXCEDE");
    await recep.unattribute(db, c.stopId, { deliveryId: ids[3], motivo: "no era", actor: "coord" });

    await assert.rejects(recep.closeReception(db, c.stopId, { actor: "picker", recibidoEsperado: 2 }), is409("RECEPTION_CHANGED"));
    const closed = await recep.closeReception(db, c.stopId, { actor: "picker", recibidoEsperado: 3 });
    assert.equal(closed.reception_status, "CORRECTA");
    assert.equal(closed.fase, "CERRADA_CORRECTA");
  })
);

test("cierre: si lo recibido coincide con lo declarado pero no con lo conciliado, es diferencia y exige observación", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    const ids = await envios(db, store, 3);
    await declarar(db, c, 3);
    await conc.aprobar(db, c.stopId, { actor: "coord" });
    await recep.attributeManual(db, c.stopId, { deliveryIds: ids, motivo: "prueba", actor: "coord" });
    // Caso defensivo: una conciliación con un monto distinto del recibido.
    await db.query(`UPDATE public.route_stop_pickups SET reconciliation_amount = 2 WHERE route_stop_id = $1`, [c.stopId]);
    assert.equal((await recep.getReception(db, c.stopId)).fase, "DIFIERE_CONCILIADO");
    await assert.rejects(recep.closeReception(db, c.stopId, { actor: "coord" }), (e) => e.statusCode === 400 && e.code === "OBSERVACION_REQUIRED");
    const r = await recep.closeReception(db, c.stopId, { actor: "coord", observacion: "conciliado mal cargado" });
    assert.equal(r.reception_status, "DIFERENCIA");
  })
);

/* ---------------- Atribución en bloque ---------------- */

test("en bloque: vista previa → confirmación con total y huella; motivo obligatorio; un registro por paquete; nunca de otra tienda ni ya contados", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const otra = await tienda(db, "Otra tienda");
    const c = await colecta(db, store);
    const ids = await envios(db, store, 5);
    const ajenos = await envios(db, otra, 2);
    const otraColecta = await colecta(db, otra);
    await recep.attributeManual(db, otraColecta.stopId, { deliveryIds: ajenos, motivo: "prueba", actor: "coord" });
    await recep.attributeManual(db, c.stopId, { deliveryIds: [ids[0]], motivo: "ya escaneado", actor: "coord" });

    const pv = await recep.previewBulkAttribution(db, c.stopId);
    assert.equal(pv.permitido, true);
    assert.equal(pv.candidatos, 4);
    assert.deepEqual(new Set(pv.delivery_ids), new Set(ids.slice(1)));
    assert.equal(pv.recibido_actual, 1);
    assert.equal(pv.recibido_resultante, 5);
    assert.equal((await recep.getReception(db, c.stopId)).recibido, 1, "la vista previa no escribe nada");

    await assert.rejects(recep.attributeAllUnattributed(db, c.stopId, { esperado: 4, huella: pv.huella, motivo: " ", actor: "coord" }), (e) => e.statusCode === 400);
    await assert.rejects(recep.attributeAllUnattributed(db, c.stopId, { esperado: 3, huella: pv.huella, motivo: "x", actor: "coord" }), is409("SIN_ATRIBUIR_CHANGED"));
    await assert.rejects(recep.attributeAllUnattributed(db, c.stopId, { esperado: 4, huella: "otra", motivo: "x", actor: "coord" }), is409("SIN_ATRIBUIR_CHANGED"));

    const res = await recep.attributeAllUnattributed(db, c.stopId, { esperado: 4, huella: pv.huella, motivo: "recibidos sin colecta elegida", actor: "coord" });
    assert.equal(res.atribuidos.length, 4);
    assert.equal(res.recibido, 5);
    const h = (await db.query(
      `SELECT count(*)::int AS n FROM public.route_stop_pickup_reception_history WHERE route_stop_id = $1 AND decision = 'ATRIBUIDO_MANUAL' AND observacion = 'En bloque (4): recibidos sin colecta elegida' AND actor = 'coord'`,
      [c.stopId]
    )).rows[0].n;
    assert.equal(h, 4, "un registro de historial por paquete, marcado como en bloque");
    const ev = (await db.query(`SELECT DISTINCT evidence FROM public.route_stop_pickup_reception_items WHERE route_stop_id = $1 AND delivery_id = ANY($2::int[])`, [c.stopId, ids.slice(1)])).rows;
    assert.deepEqual(ev.map((x) => x.evidence), ["MANUAL"]);
    const ajenosAca = (await db.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reception_items WHERE route_stop_id = $1 AND delivery_id = ANY($2::int[])`, [c.stopId, ajenos])).rows[0].n;
    assert.equal(ajenosAca, 0);
  })
);

test("en bloque: si entra un paquete nuevo entre la vista previa y la confirmación, 409 con la vista previa actualizada", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 3);
    const pv = await recep.previewBulkAttribution(db, c.stopId);
    await envios(db, store, 1, { arrivedAt: `${FECHA}T16:00:00` });
    await assert.rejects(
      recep.attributeAllUnattributed(db, c.stopId, { esperado: pv.candidatos, huella: pv.huella, motivo: "x", actor: "coord" }),
      (e) => is409("SIN_ATRIBUIR_CHANGED")(e) && e.preview.candidatos === 4
    );
    assert.equal((await recep.getReception(db, c.stopId)).recibido, 0, "no se atribuyó nada");
  })
);

test("en bloque bloqueado con dos colectas de la misma tienda el mismo día (se atribuye uno por uno)", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c1 = await colecta(db, store);
    await colecta(db, store, { startedAt: `${FECHA}T17:00:00` });
    await envios(db, store, 3);
    const pv = await recep.previewBulkAttribution(db, c1.stopId);
    assert.equal(pv.permitido, false);
    assert.equal(pv.bloqueo.code, "VARIAS_COLECTAS_MISMO_DIA");
    assert.equal(pv.otras_colectas_tienda.length, 1);
    await assert.rejects(
      recep.attributeAllUnattributed(db, c1.stopId, { esperado: pv.candidatos, huella: pv.huella, motivo: "x", actor: "coord" }),
      is409("VARIAS_COLECTAS_MISMO_DIA")
    );
    assert.equal((await recep.getReception(db, c1.stopId)).contadores.colectas_tienda_fecha, 2);
  })
);

test("en bloque con evidencia temporal: excluye lo ingresado antes de la salida, después de la salida de la siguiente colecta y lo colectado después del día", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store, { startedAt: `${FECHA}T12:00:00` });
    const buenos = await envios(db, store, 2, { arrivedAt: `${FECHA}T14:00:00` });
    await envios(db, store, 1, { arrivedAt: `${FECHA}T09:00:00` });
    await colecta(db, store, { fecha: NEXT, startedAt: `${NEXT}T08:00:00` });
    await envios(db, store, 1, { arrivedAt: `${NEXT}T11:00:00` });
    await envios(db, store, 1, { alta: `${NEXT}T07:00:00`, arrivedAt: `${NEXT}T07:30:00` }); // colectado al día siguiente
    // Dados de alta en Lynx al día siguiente (LightData lo trajo tarde, o entró
    // al escanear): con colecta del día, o sin fecha de colecta conocida, NO se
    // excluyen por la fecha de alta.
    const altaTardia = await envios(db, store, 1, { alta: `${NEXT}T07:00:00`, colecta: `${FECHA}T11:00:00`, arrivedAt: `${NEXT}T07:30:00` });
    const sinFecha = await envios(db, store, 1, { alta: `${NEXT}T07:00:00`, colecta: null, arrivedAt: `${NEXT}T07:30:00` });

    const pv = await recep.previewBulkAttribution(db, c.stopId);
    assert.equal(pv.permitido, true);
    assert.deepEqual(new Set(pv.delivery_ids), new Set([...buenos, ...altaTardia, ...sinFecha]));
    const ex = Object.fromEntries(pv.excluidos.map((x) => [x.code, x.n]));
    assert.deepEqual(ex, { ANTES_DE_LA_SALIDA: 1, DESPUES_DE_LA_SIGUIENTE: 1, COLECTA_POSTERIOR: 1 });
    assert.equal(pv.sin_atribuir_total, 7, "los excluidos siguen a la vista como sin atribuir");
  })
);

test("en bloque no aplica con la recepción cerrada", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const c = await colecta(db, store);
    await envios(db, store, 2);
    await recep.closeReception(db, c.stopId, { actor: "coord", observacion: "sin declaración" });
    const pv = await recep.previewBulkAttribution(db, c.stopId);
    assert.equal(pv.bloqueo.code, "RECEPTION_CLOSED");
    await assert.rejects(recep.attributeAllUnattributed(db, c.stopId, { esperado: 2, huella: pv.huella, motivo: "x", actor: "coord" }), is409("RECEPTION_CLOSED"));
  })
);

/* ---------------- Réplica del caso Kalydon Prueba ---------------- */

test("caso Kalydon: 250 recibidos sin colecta, 248 declarados y conciliados → 0 atribuidos y 250 sin atribuir; en bloque deja EXCEDE +2 y cerrar exige justificar", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db, "KALYDON prueba");
    const c = await colecta(db, store, { startedAt: `${FECHA}T13:28:27` });
    const recibidos = await envios(db, store, 248, { alta: `${FECHA}T09:16:00`, arrivedAt: `${FECHA}T13:55:34` });
    await declarar(db, c, 248);
    await conc.aprobar(db, c.stopId, { actor: "admin" });
    const tardios = await envios(db, store, 2, { alta: `${FECHA}T14:01:10`, arrivedAt: `${FECHA}T14:23:04` });
    await envios(db, store, 2, { alta: `${FECHA}T14:01:10`, arrivedAt: null }); // los que no llegaron al depósito

    const enVivo = async () => (await svc.enVivoSummary(db, FECHA)).flatMap((r) => r.stops).find((s) => s.stop_id === c.stopId);
    let s = await enVivo();
    assert.equal(s.controles.declaracion, "CORRECTA");
    assert.equal(s.controles.conciliacion, "CORRECTA");
    assert.equal(s.controles.recepcion, "PENDIENTE");
    assert.equal(s.controles.recepcion_fase, "SIN_RECEPCION");
    assert.equal(s.received_count, 0);
    assert.equal(s.sin_atribuir_tienda, 250, "En vivo muestra el número real, no un tope");

    const r = await recep.getReception(db, c.stopId);
    assert.deepEqual(
      [r.contadores.recibidos_tienda_ventana, r.contadores.atribuidos_esta_colecta, r.contadores.sin_atribuir_total, r.contadores.declarados, r.contadores.conciliados],
      [250, 0, 250, 248, 248]
    );
    assert.equal(r.sin_atribuir.length, 200);

    const pv = await recep.previewBulkAttribution(db, c.stopId);
    assert.equal(pv.candidatos, 250);
    assert.deepEqual(pv.diferencias_resultantes, { vs_declarado: 2, vs_conciliado: 2 });
    await recep.attributeAllUnattributed(db, c.stopId, { esperado: 250, huella: pv.huella, motivo: "recepción sin colecta elegida; única colecta de la tienda en la fecha", actor: "coord" });

    s = await enVivo();
    assert.equal(s.received_count, 250);
    assert.equal(s.sin_atribuir_tienda, 0);
    assert.equal(s.controles.recepcion_fase, "EXCEDE");
    assert.equal(s.controles.recepcion, "PENDIENTE", "no se cierra sola");

    await assert.rejects(recep.closeReception(db, c.stopId, { actor: "picker", recibidoEsperado: 250 }), (e) => e.code === "OBSERVACION_REQUIRED");
    const closed = await recep.closeReception(db, c.stopId, { actor: "coord", recibidoEsperado: 250, observacion: "2 envíos que LightData trajo después de la conciliación" });
    assert.equal(closed.reception_status, "DIFERENCIA");
    s = await enVivo();
    assert.equal(s.controles.cierre, "CERRADA_CON_DIFERENCIAS");
    assert.equal(s.reconciliation_amount, 248, "la conciliación aprobada no se toca");
    assert.ok(recibidos.length + tardios.length === 250);
  })
);

test.after(async () => { if (pool) await pool.end(); });
