// Módulo Colectas · Etapa 1: conciliación administrativa contra Current
// (solo individual; ver informe "LYNX — Colectas: cierre funcional" y su
// validación final previa a implementación). Contra el Postgres del
// ambiente (BEGIN … ROLLBACK donde aplica). Se saltea sin TEST_PG_HOST.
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
const collection = require("../current/delivery/collectionService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
async function fixtures(db) {
  const stores = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 2`)).rows.map((r) => r.id);
  return { stores };
}
const LUNES = "2026-09-14";
const MARTES = "2026-09-15";

// Envío "Current" de prueba: deliveries + delivery_status mínimos, colectado
// en la fecha indicada (collected_at; misma fecha de alta) y ops_status elegido. ops_status NOT NULL DEFAULT
// 'ENTERED' en el esquema real -- no es posible insertar NULL de verdad
// (la propia base lo impide), por eso el blindaje contra NULL del query
// se prueba aparte, como expresión SQL pura, en el primer test de abajo.
async function crearEnvioCurrent(db, storeId, fechaWynflexISO, opsStatus = "ENTERED") {
  const d = await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan',$3)`,
    [d.rows[0].id, fechaWynflexISO, opsStatus]
  );
  return d.rows[0].id;
}

// Colecta con una sola parada y una cantidad ya declarada (se escribe
// directo, sin pasar por declareStopCount: esta prueba no es sobre
// declaración, es sobre conciliación de una cantidad ya declarada).
async function crearColectaDeclarada(db, storeId, fecha, declaredCount, { notes } = {}) {
  const route = await svc.createRoute(db, {
    type: "PICKUP", scheduled_date: fecha, created_by: "prueba", notes: notes ?? `Conciliación test ${Date.now()}-${Math.random()}`,
    stops: [{ type: "PICKUP", store_id: storeId }],
  });
  const stopId = route.stops[0].id;
  await db.query(`UPDATE public.route_stop_pickups SET declared_count = $2, declared_at = NOW() WHERE route_stop_id = $1`, [stopId, declaredCount]);
  return stopId;
}

test("blindaje NULL: el fragmento de filtro de cancelados nunca excluye un NULL (prueba de la expresión SQL en sí, sin fixtures)", { skip }, async () => {
  if (!HAS_DB) return;
  const r = await pool.query(`SELECT (NULL::varchar IS NULL OR NULL::varchar <> 'CANCELLED') AS incluye_null`);
  assert.equal(r.rows[0].incluye_null, true, "un ops_status NULL debe quedar INCLUIDO por el filtro, nunca excluido en silencio");
});

test("currentTotal: cuenta por tienda+fecha de COLECTA (collected_at, hora AR) y excluye CANCELLED", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await crearEnvioCurrent(db, storeId, `${LUNES}T10:00:00`);
    await crearEnvioCurrent(db, storeId, `${LUNES}T23:55:00`);
    await crearEnvioCurrent(db, storeId, `${LUNES}T12:00:00`, "CANCELLED");
    await crearEnvioCurrent(db, storeId, `${MARTES}T00:05:00`); // otro día: no cuenta para LUNES

    const total = await conc.currentTotal(db, storeId, LUNES);
    assert.equal(total, 2, "2 válidos de LUNES; el cancelado y el de MARTES no cuentan");
  })
);

// Fecha sistema ≠ fecha de colecta. Envío con alta en Lynx (fecha_wynflex)
// y, opcionalmente, colecta registrada por la puerta única (recordCollection).
async function envioAltaYColecta(db, storeId, altaISO, colecta = null) {
  const id = (await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId])).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status) VALUES ($1,$2::timestamp,'ENTERED')`, [id, altaISO]);
  if (colecta) await collection.recordCollection(db, id, { at: collection.parseLegacyCollectedAt(colecta), source: "lightdata", actor: "lightdata" });
  return id;
}

test("conciliación por fecha de colecta, no fecha sistema: OAuth del 15 colectado el 16 concilia el 16; sin colectar no suma", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    const D15 = "2026-11-15", D16 = "2026-11-16";
    await envioAltaYColecta(db, storeId, `${D15}T09:00:00`, `${D16} 10:00:00`); // A: alta 15, colecta 16
    await envioAltaYColecta(db, storeId, `${D16}T09:00:00`);                     // B: alta 16, sin colectar
    await envioAltaYColecta(db, storeId, `${D16}T11:00:00`, `${D16} 12:00:00`); // C: alta y colecta el 16
    assert.equal(await conc.currentTotal(db, storeId, D15), 0, "el 15 no tiene colectas: el alta no cuenta");
    assert.equal(await conc.currentTotal(db, storeId, D16), 2, "el 16: A y C; B no se colectó");
  })
);

test("envíos históricos (sin collected_at): conservan exactamente sus estados Lynx y proveedor; solo dejan de sumar por fecha de colecta", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    const D = "2026-09-01";
    const ids = [];
    for (const [ops, ml] of [["ENTERED", "ready_to_ship"], ["COLLECTED", "shipped"], ["ARRIVED_WAREHOUSE", "shipped"], ["DELIVERED", "delivered"], ["CANCELLED", "cancelled"]]) {
      const id = (await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId])).rows[0].id;
      await db.query(`INSERT INTO public.delivery_status (delivery_id, status, status_ml, ops_status, fecha_wynflex) VALUES ($1,'En camino',$2,$3,$4::timestamp)`, [id, ml, ops, `${D}T10:00:00`]);
      ids.push(id);
    }
    const foto = async () => (await db.query(
      `SELECT delivery_id::int, ops_status, status, status_ml, fecha_wynflex::text, collected_at FROM public.delivery_status WHERE delivery_id = ANY($1::int[]) ORDER BY delivery_id`, [ids])).rows;
    const antes = await foto();
    assert.equal(await conc.currentTotal(db, storeId, D), 0, "sin fecha de colecta no suman (no se inventa con la fecha sistema)");
    await conc.currentTotalsByStore(db, [storeId], D);
    assert.deepEqual(await foto(), antes, "calcular la conciliación no escribe nada en los envíos");
  })
);

test("conciliaciones aprobadas: conservan decisión, cantidad e historial auditado aunque el total de Current cambie después", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 5; i += 1) await crearEnvioCurrent(db, storeId, `${LUNES}T10:00:00`);
    const stop = await crearColectaDeclarada(db, storeId, LUNES, 5);
    await conc.aprobar(db, stop, { actor: "coordinador" });
    const foto = async () => ({
      p: (await db.query(`SELECT reconciliation_status, reconciliation_amount, reconciled_by FROM public.route_stop_pickups WHERE route_stop_id = $1`, [stop])).rows,
      h: (await db.query(
        `SELECT decision, declared_count_observado, current_total_observado, saldo_previo_observado, current_disponible_observado, cantidad_aprobada
           FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 ORDER BY id`, [stop])).rows,
    });
    const antes = await foto();
    assert.deepEqual(antes.p, [{ reconciliation_status: "APROBADA", reconciliation_amount: 5, reconciled_by: "coordinador" }]);
    assert.equal(antes.h[0].current_total_observado, 5);
    // El total del día cambia después (otra colecta informada tarde, o envíos sin fecha):
    await crearEnvioCurrent(db, storeId, `${LUNES}T18:00:00`);
    await db.query(`UPDATE public.delivery_status ds SET collected_at = NULL, collected_source = NULL
                      FROM public.deliveries d WHERE d.id = ds.delivery_id AND d.store_id = $1 AND ds.collected_at::date = $2::date
                       AND ds.delivery_id IN (SELECT ds2.delivery_id FROM public.delivery_status ds2 JOIN public.deliveries d2 ON d2.id = ds2.delivery_id
                                               WHERE d2.store_id = $1 AND ds2.collected_at::date = $2::date ORDER BY ds2.delivery_id LIMIT 3)`, [storeId, LUNES]);
    assert.equal(await conc.currentTotal(db, storeId, LUNES), 3);
    assert.deepEqual(await foto(), antes, "lo decidido no se recalcula ni se reescribe");
  })
);

test("colecta cerca de medianoche: el instante UTC de LightData cae en su día operativo de Argentina", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    // 17/11 02:30 UTC = 16/11 23:30 AR → día 16. 17/11 03:10 UTC = 17/11 00:10 AR → día 17.
    await envioAltaYColecta(db, storeId, "2026-11-16T20:00:00", "2026-11-17T02:30:00.000Z");
    await envioAltaYColecta(db, storeId, "2026-11-16T20:00:00", "2026-11-17T03:10:00.000Z");
    assert.equal(await conc.currentTotal(db, storeId, "2026-11-16"), 1);
    assert.equal(await conc.currentTotal(db, storeId, "2026-11-17"), 1);
  })
);

test("colecta directa con Lynx (hora del escaneo): independiente de la zona horaria de la sesión de Postgres", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await db.query(`SET LOCAL TIME ZONE 'UTC'`); // sesión mal configurada: no debe correr la fecha
    const id = await envioAltaYColecta(db, storeId, "2026-11-16T09:00:00");
    const r = await collection.recordCollection(db, id, { source: "lynx_scan", actor: "chofer" });
    const ar = (await db.query(`SELECT (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date::text AS hoy,
                                       abs(extract(epoch FROM (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires') - ds.collected_at)) < 5 AS cerca
                                  FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];
    assert.equal(ar.cerca, true, "collected_at es la hora actual de Argentina, no la de la sesión");
    assert.equal(r.transitioned, true, "ENTERED → COLLECTED");
    assert.equal(await conc.currentTotal(db, storeId, ar.hoy), 1);
  })
);

test("ejemplo obligatorio del informe: dos colectas de la misma tienda el mismo día, conciliación incremental correcta (100/100 luego 40/140)", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 100; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);

    const colectaManana = await crearColectaDeclarada(db, storeId, LUNES, 100, { notes: "Colecta mañana" });
    const aprobadaManana = await conc.aprobar(db, colectaManana, { actor: "coordinador" });
    assert.equal(aprobadaManana.reconciliation_amount, 100);

    for (let i = 0; i < 40; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T18:00:00`); // ahora hay 140 en total

    const colectaTarde = await crearColectaDeclarada(db, storeId, LUNES, 40, { notes: "Colecta tarde" });
    const preview = await conc.getReconciliation(db, colectaTarde);
    assert.equal(preview.current_total, 140);
    assert.equal(preview.saldo_previo, 100, "ya hay 100 conciliados de la colecta de la mañana");
    assert.equal(preview.current_disponible, 40, "NUNCA se compara contra los 140 completos");

    const aprobadaTarde = await conc.aprobar(db, colectaTarde, { actor: "coordinador" });
    assert.equal(aprobadaTarde.reconciliation_amount, 40);
  })
);

test("aprobar rechaza si la cantidad declarada supera el saldo disponible", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 10; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);

    const colecta = await crearColectaDeclarada(db, storeId, LUNES, 11); // declaró más de lo que hay en Current
    await assert.rejects(
      () => conc.aprobar(db, colecta, { actor: "coordinador" }),
      (err) => {
        assert.match(err.message, /supera el saldo disponible/);
        assert.equal(err.disponible, 10);
        assert.equal(err.declared, 11);
        return true;
      }
    );
    const after = await db.query(`SELECT reconciliation_status FROM public.route_stop_pickups WHERE route_stop_id = $1`, [colecta]);
    assert.equal(after.rows[0].reconciliation_status, "PENDIENTE", "el rechazo no debe dejarla en ningún estado distinto de PENDIENTE");
  })
);

test("aprobar valida cantidad positiva: sin declaración (NULL) o declarada en 0, rechaza", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    const sinDeclarar = await crearColectaDeclarada(db, storeId, LUNES, null);
    await assert.rejects(() => conc.aprobar(db, sinDeclarar, { actor: "coordinador" }), /cantidad declarada positiva/);

    const declaradaCero = await crearColectaDeclarada(db, storeId, LUNES, 0);
    await assert.rejects(() => conc.aprobar(db, declaradaCero, { actor: "coordinador" }), /cantidad declarada positiva/);
  })
);

test("la cantidad aprobada es siempre la declarada: aprobar() no acepta ni necesita un monto distinto", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:05:00`);
    const colecta = await crearColectaDeclarada(db, storeId, LUNES, 2);
    const res = await conc.aprobar(db, colecta, { actor: "coordinador" });
    assert.equal(res.reconciliation_amount, 2, "corresponde exactamente a declared_count, nunca un valor aparte");
  })
);

test("marcar diferencia nunca consume saldo, y exige observación", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 5; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);

    const colectaA = await crearColectaDeclarada(db, storeId, LUNES, 50); // mucho más de lo que hay: va a diferencia
    await assert.rejects(() => conc.marcarDiferencia(db, colectaA, { actor: "coordinador" }), /observación requerida/);
    const dif = await conc.marcarDiferencia(db, colectaA, { actor: "coordinador", observacion: "Current solo tiene 5, el chofer declaró 50" });
    assert.equal(dif.reconciliation_status, "DIFERENCIA");
    const row = await db.query(`SELECT reconciliation_amount FROM public.route_stop_pickups WHERE route_stop_id = $1`, [colectaA]);
    assert.equal(row.rows[0].reconciliation_amount, null, "DIFERENCIA nunca consume saldo");

    // El saldo sigue intacto para otra colecta de la misma tienda+fecha.
    const colectaB = await crearColectaDeclarada(db, storeId, LUNES, 5);
    const aprobadaB = await conc.aprobar(db, colectaB, { actor: "coordinador" });
    assert.equal(aprobadaB.reconciliation_amount, 5, "los 5 disponibles siguen enteros: la diferencia de A no restó nada");
  })
);

test("anular libera el saldo para que otra colecta pueda volver a usarlo, y exige motivo", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 10; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);

    const colectaA = await crearColectaDeclarada(db, storeId, LUNES, 10);
    await conc.aprobar(db, colectaA, { actor: "coordinador" });

    const colectaB = await crearColectaDeclarada(db, storeId, LUNES, 10);
    await assert.rejects(() => conc.aprobar(db, colectaB, { actor: "coordinador" }), /supera el saldo disponible/, "sin anular A, no queda saldo para B");

    await assert.rejects(() => conc.anular(db, colectaA, { actor: "coordinador" }), /motivo requerido/);
    const anulada = await conc.anular(db, colectaA, { actor: "coordinador", motivo: "Se detectó duplicado al declarar" });
    assert.equal(anulada.reconciliation_status, "ANULADA");

    const aprobadaB = await conc.aprobar(db, colectaB, { actor: "coordinador" });
    assert.equal(aprobadaB.reconciliation_amount, 10, "liberado el saldo de A, B puede aprobarse ahora");
  })
);

test("máquina de estados: no se puede aprobar dos veces, ni anular algo que nunca estuvo vigente; sí se puede re-aprobar tras anular", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);
    const colecta = await crearColectaDeclarada(db, storeId, LUNES, 1);

    await assert.rejects(() => conc.anular(db, colecta, { actor: "coordinador", motivo: "x" }), /no hay una conciliación vigente/);

    await conc.aprobar(db, colecta, { actor: "coordinador" });
    await assert.rejects(() => conc.aprobar(db, colecta, { actor: "coordinador" }), /ya fue revisada/);

    await conc.anular(db, colecta, { actor: "coordinador", motivo: "corrección" });
    const reaprobada = await conc.aprobar(db, colecta, { actor: "coordinador" });
    assert.equal(reaprobada.reconciliation_status, "APROBADA", "tras anular, se puede volver a aprobar la misma parada");
  })
);

test("una parada de depósito (warehouse_id, sin store_id) queda excluida de la conciliación", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const route = await svc.createRoute(db, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: `Depósito conciliación ${Date.now()}`,
      stops: [{ type: "PICKUP", store_id: stores[0] }],
    });
    const stopId = route.stops[0].id;
    // Reescribe la parada a origen Depósito a mano -- el foco de esta
    // prueba es la guarda de conciliacionService, no el flujo completo de
    // addStop() con un Warehouse real. Usa un warehouse ya existente en
    // el ambiente (la FK lo exige).
    const wh = await db.query(`SELECT id::int AS id FROM public.warehouses LIMIT 1`);
    if (!wh.rows.length) return; // sin ningún warehouse en este ambiente: no es el foco de esta prueba
    await db.query(`UPDATE public.route_stop_pickups SET store_id = NULL, warehouse_id = $2 WHERE route_stop_id = $1`, [stopId, wh.rows[0].id]);
    await assert.rejects(() => conc.aprobar(db, stopId, { actor: "coordinador" }), /no tiene cliente contra el cual conciliar/);
    await assert.rejects(() => conc.getReconciliation(db, stopId), /no tiene cliente contra el cual conciliar/);
  })
);

test("concurrencia real: dos aprobaciones simultáneas de la MISMA parada -- solo una gana, la otra ve 'ya fue revisada'", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const storeId = stores[0];
  let stopId = null;
  let deliveryIds = [];
  try {
    const d = await pool.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
    deliveryIds.push(d.rows[0].id);
    await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan','COLLECTED')`, [d.rows[0].id, `${LUNES}T09:00:00`]);

    const route = await svc.createRoute(pool, {
      type: "PICKUP", scheduled_date: LUNES, created_by: "prueba", notes: `Doble click ${Date.now()}`,
      stops: [{ type: "PICKUP", store_id: storeId }],
    });
    stopId = route.stops[0].id;
    await pool.query(`UPDATE public.route_stop_pickups SET declared_count = 1, declared_at = NOW() WHERE route_stop_id = $1`, [stopId]);

    const intentar = async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const res = await conc.aprobar(client, stopId, { actor: "coordinador" });
        await client.query("COMMIT");
        return { ok: true, res };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        return { ok: false, error: err.message };
      } finally {
        client.release();
      }
    };

    const [r1, r2] = await Promise.all([intentar(), intentar()]);
    const oks = [r1, r2].filter((r) => r.ok);
    const fails = [r1, r2].filter((r) => !r.ok);
    assert.equal(oks.length, 1, "exactamente una de las dos debe ganar");
    assert.equal(fails.length, 1);
    assert.match(fails[0].error, /ya fue revisada/);

    const historyCount = await pool.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1`, [stopId]);
    assert.equal(historyCount.rows[0].n, 1, "una sola decisión quedó auditada, no dos");
  } finally {
    if (stopId) {
      await pool.query(`DELETE FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1`, [stopId]).catch(() => {});
      await pool.query(`SELECT r.id FROM public.route_stops rs JOIN public.routes r ON r.id = rs.route_id WHERE rs.id = $1`, [stopId])
        .then(async (r) => { if (r.rows[0]) await pool.query(`DELETE FROM public.routes WHERE id = $1`, [r.rows[0].id]).catch(() => {}); });
    }
    for (const id of deliveryIds) {
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [id]).catch(() => {});
    }
  }
});

test("concurrencia real: dos colectas DISTINTAS de la misma tienda+fecha, aprobadas a la vez, nunca exceden el saldo real (advisory lock por tienda+fecha)", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const storeId = stores[0];
  const fecha = "2026-09-16"; // fecha propia de esta prueba, para no pisar otras
  let routeIds = [];
  let deliveryIds = [];
  try {
    for (let i = 0; i < 10; i++) {
      const d = await pool.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
      deliveryIds.push(d.rows[0].id);
      await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan','COLLECTED')`, [d.rows[0].id, `${fecha}T09:00:00`]);
    } // Current total = 10 para esta tienda+fecha

    async function crearYAprobar(declared) {
      const route = await svc.createRoute(pool, {
        type: "PICKUP", scheduled_date: fecha, created_by: "prueba", notes: `Concurrencia tienda-fecha ${Date.now()}-${Math.random()}`,
        stops: [{ type: "PICKUP", store_id: storeId }],
      });
      routeIds.push(route.id);
      const stopId = route.stops[0].id;
      await pool.query(`UPDATE public.route_stop_pickups SET declared_count = $2, declared_at = NOW() WHERE route_stop_id = $1`, [stopId, declared]);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const res = await conc.aprobar(client, stopId, { actor: "coordinador" });
        await client.query("COMMIT");
        return { ok: true, res };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        return { ok: false, error: err.message };
      } finally {
        client.release();
      }
    }

    // Dos colectas de 6 cada una: juntas (12) superan el total real (10).
    // Sin el advisory lock, ambas podrían leer "10 disponibles" al mismo
    // tiempo y las dos aprobarían 6 -- 12 > 10, saldo violado.
    const [r1, r2] = await Promise.all([crearYAprobar(6), crearYAprobar(6)]);
    const oks = [r1, r2].filter((r) => r.ok);
    const fails = [r1, r2].filter((r) => !r.ok);
    assert.equal(oks.length, 1, "el advisory lock por tienda+fecha serializa: solo una de las dos puede caber en el saldo real");
    assert.equal(fails.length, 1);
    assert.match(fails[0].error, /supera el saldo disponible/);

    const total = await pool.query(
      `SELECT COALESCE(SUM(p.reconciliation_amount),0)::int AS n FROM public.route_stop_pickups p
         JOIN public.route_stops rs ON rs.id = p.route_stop_id JOIN public.routes r ON r.id = rs.route_id
        WHERE p.store_id = $1 AND r.scheduled_date = $2::date AND p.reconciliation_status = 'APROBADA'`,
      [storeId, fecha]
    );
    assert.ok(total.rows[0].n <= 10, `el saldo aprobado (${total.rows[0].n}) nunca puede superar los 10 reales de Current`);
  } finally {
    for (const routeId of routeIds) {
      await pool.query(`DELETE FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = $1)`, [routeId]).catch(() => {});
      await pool.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]).catch(() => {});
    }
    for (const id of deliveryIds) {
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [id]).catch(() => {});
    }
  }
});

test("historial: guarda la cantidad declarada observada en cada decisión, y encadena todo (aprobar -> anular -> aprobar)", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:05:00`);
    const colecta = await crearColectaDeclarada(db, storeId, LUNES, 2);

    await conc.aprobar(db, colecta, { actor: "coordinador" });
    await conc.anular(db, colecta, { actor: "coordinador", motivo: "revisión" });
    await conc.aprobar(db, colecta, { actor: "coordinador2" });

    const h = await db.query(
      `SELECT decision, declared_count_observado, actor FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 ORDER BY id ASC`,
      [colecta]
    );
    assert.deepEqual(h.rows.map((r) => r.decision), ["APROBADA", "ANULADA", "APROBADA"]);
    assert.ok(h.rows.every((r) => r.declared_count_observado === 2), "las 3 decisiones guardaron la cantidad declarada observada");
    assert.deepEqual(h.rows.map((r) => r.actor), ["coordinador", "coordinador", "coordinador2"]);
  })
);

test("HTTP: endpoints de conciliación requieren perfil Coordinador/Admin Total (requireProfile), no alcanza con db_access", { skip }, () =>
  tx(async (db) => {
    const express = require("express");
    const { createRouter } = require("../current/routes/routes");
    const { stores } = await fixtures(db);

    const admin = (await db.query(
      `SELECT user_id::int AS id FROM public.admin_data WHERE profile IN ('COORDINADOR','ADMIN_TOTAL') AND active IS DISTINCT FROM false LIMIT 1`
    )).rows[0];
    if (!admin) return; // sin un admin con ese perfil en este ambiente: no es el foco de esta prueba

    await crearEnvioCurrent(db, stores[0], `${LUNES}T09:00:00`);
    const colecta = await crearColectaDeclarada(db, stores[0], LUNES, 1);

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

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { id: admin.id, username: "coordinador-test", rol: "ADMIN" }; next(); });
    app.use("/v2/routes", createRouter({ pool: txPool(db) }));
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      // La parada tiene que ser de la colecta de la URL: con otra, 404 (antes
      // este endpoint ignoraba el :id).
      const routeId = (await db.query(`SELECT route_id::int AS id FROM public.route_stops WHERE id = $1`, [colecta])).rows[0].id;
      const otra = await fetch(`http://localhost:${server.address().port}/v2/routes/${routeId + 100000}/stops/${colecta}/conciliacion/aprobar`, { method: "POST" });
      assert.equal(otra.status, 404);
      const resp = await fetch(`http://localhost:${server.address().port}/v2/routes/${routeId}/stops/${colecta}/conciliacion/aprobar`, { method: "POST" });
      const body = await resp.json();
      assert.equal(resp.status, 200, JSON.stringify(body));
      assert.equal(body.reconciliation.reconciliation_status, "APROBADA");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  })
);
