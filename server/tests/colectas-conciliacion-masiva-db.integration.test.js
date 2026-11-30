// Módulo Colectas · Etapa 2: conciliación masiva (reutiliza conc.aprobar()
// de Etapa 1 sin duplicar reglas; ver informe "LYNX — Colectas: en vivo,
// Etapa 2"). Contra el Postgres del ambiente (BEGIN … ROLLBACK donde
// aplica). Se saltea sin TEST_PG_HOST.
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

async function crearEnvioCurrent(db, storeId, fechaWynflexISO, opsStatus = "ENTERED") {
  const d = await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan',$3)`, [d.rows[0].id, fechaWynflexISO, opsStatus]);
  return d.rows[0].id;
}
async function crearColectaDeclarada(db, storeId, fecha, declaredCount, { notes } = {}) {
  const route = await svc.createRoute(db, {
    type: "PICKUP", scheduled_date: fecha, created_by: "prueba", notes: notes ?? `Masiva test ${Date.now()}-${Math.random()}`,
    stops: [{ type: "PICKUP", store_id: storeId }],
  });
  const stopId = route.stops[0].id;
  await db.query(`UPDATE public.route_stop_pickups SET declared_count = $2, declared_at = NOW() WHERE route_stop_id = $1`, [stopId, declaredCount]);
  return { routeId: route.id, stopId };
}

// confirmarMasivo abre SUS PROPIAS conexiones desde un pool real (una por
// parada, ver conciliacionService.js) -- no puede recibir el client de un
// tx() con BEGIN/ROLLBACK (esa transacción nunca commitea, así que las
// otras conexiones no verían nada). Por eso las pruebas que usan
// confirmarMasivo corren contra el pool real, con commits reales y
// limpieza manual -- mismo patrón que las pruebas de concurrencia real
// de Etapa 1.
async function withRealCleanup(fn) {
  if (!HAS_DB) return;
  const cleanup = { routeIds: [], deliveryIds: [] };
  try {
    await fn(pool, cleanup);
  } finally {
    for (const routeId of cleanup.routeIds) {
      await pool.query(`DELETE FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = $1)`, [routeId]).catch(() => {});
      await pool.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]).catch(() => {});
    }
    for (const id of cleanup.deliveryIds) {
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [id]).catch(() => {});
    }
  }
}
async function envioReal(pool, cleanup, storeId, fechaWynflexISO, opsStatus = "ENTERED") {
  const id = await crearEnvioCurrent(pool, storeId, fechaWynflexISO, opsStatus);
  cleanup.deliveryIds.push(id);
  return id;
}
async function colectaReal(pool, cleanup, storeId, fecha, declaredCount, opts) {
  const r = await crearColectaDeclarada(pool, storeId, fecha, declaredCount, opts);
  cleanup.routeIds.push(r.routeId);
  return r;
}

test("aprobación masiva por jornada: múltiples tiendas, todas elegibles", { skip }, () =>
  withRealCleanup(async (pool, cleanup) => {
    const { stores } = await fixtures(pool);
    const fecha = "2026-09-20";
    await envioReal(pool, cleanup, stores[0], `${fecha}T09:00:00`);
    await envioReal(pool, cleanup, stores[1], `${fecha}T09:00:00`);
    await envioReal(pool, cleanup, stores[1], `${fecha}T09:05:00`);
    const a = await colectaReal(pool, cleanup, stores[0], fecha, 1);
    const b = await colectaReal(pool, cleanup, stores[1], fecha, 2);

    const resultado = await conc.confirmarMasivo(pool, [a.stopId, b.stopId], { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 2);
    assert.equal(resultado.omitidos.length, 0);
    assert.deepEqual(resultado.aprobados.map((r) => r.reconciliation_amount).sort(), [1, 2]);
  })
);

test("aprobación completa de un recorrido: todas sus paradas con cliente, de una sola vez", { skip }, () =>
  withRealCleanup(async (pool, cleanup) => {
    const { stores } = await fixtures(pool);
    const fecha = "2026-09-21";
    await envioReal(pool, cleanup, stores[0], `${fecha}T09:00:00`);
    await envioReal(pool, cleanup, stores[1], `${fecha}T09:00:00`);
    const route = await svc.createRoute(pool, {
      type: "PICKUP", scheduled_date: fecha, created_by: "prueba", notes: `Recorrido masivo ${Date.now()}`,
      stops: [{ type: "PICKUP", store_id: stores[0] }, { type: "PICKUP", store_id: stores[1] }],
    });
    cleanup.routeIds.push(route.id);
    for (const stop of route.stops) {
      await pool.query(`UPDATE public.route_stop_pickups SET declared_count = 1, declared_at = NOW() WHERE route_stop_id = $1`, [stop.id]);
    }
    const ids = await conc.stopsPorRecorrido(pool, route.id);
    assert.equal(ids.length, 2);
    const resultado = await conc.confirmarMasivo(pool, ids, { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 2);
    assert.equal(resultado.omitidos.length, 0);
  })
);

test("dos colectas de la misma tienda y fecha: si el declarado conjunto CABE en el disponible, no es ambiguo -- se aprueban las dos", { skip }, () =>
  withRealCleanup(async (pool, cleanup) => {
    const { stores } = await fixtures(pool);
    const storeId = stores[0];
    const fecha = "2026-09-22";
    for (let i = 0; i < 100; i++) await envioReal(pool, cleanup, storeId, `${fecha}T09:00:00`);
    for (let i = 0; i < 40; i++) await envioReal(pool, cleanup, storeId, `${fecha}T18:00:00`); // 140 en total

    const manana = await colectaReal(pool, cleanup, storeId, fecha, 100, { notes: "Mañana" });
    const tarde = await colectaReal(pool, cleanup, storeId, fecha, 40, { notes: "Tarde" });

    const preview = await conc.previewMasivo(pool, [manana.stopId, tarde.stopId]);
    assert.equal(preview.grupos.length, 1);
    assert.equal(preview.grupos[0].ambiguo, false, "100+40=140 cabe exacto en los 140 disponibles: no es ambiguo");
    assert.deepEqual(preview.elegibles.sort(), [manana.stopId, tarde.stopId].sort());

    const resultado = await conc.confirmarMasivo(pool, [manana.stopId, tarde.stopId], { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 2);
    assert.equal(resultado.omitidos.length, 0);
    const amounts = resultado.aprobados.map((r) => r.reconciliation_amount).sort((x, y) => x - y);
    assert.deepEqual(amounts, [40, 100]);
  })
);

test("saldo compartido insuficiente: dos colectas de la misma tienda+fecha que en conjunto EXCEDEN el disponible quedan excluidas como grupo ambiguo, ninguna se aprueba por orden cronológico", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 10; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`); // solo 10 disponibles

    const a = await crearColectaDeclarada(db, storeId, LUNES, 6, { notes: "A" });
    const b = await crearColectaDeclarada(db, storeId, LUNES, 6, { notes: "B" }); // 6+6=12 > 10

    const preview = await conc.previewMasivo(db, [a.stopId, b.stopId]);
    assert.equal(preview.grupos[0].ambiguo, true);
    assert.equal(preview.elegibles.length, 0, "ninguna queda elegible: no hay evidencia de a cuál le corresponde el faltante");
    assert.equal(preview.ambiguosExcluidos.length, 2);

    const resultado = await conc.confirmarMasivo(db, [a.stopId, b.stopId], { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 0, "ninguna de las dos se aprueba masivamente, aunque cronológicamente A sea 'primera'");
    assert.equal(resultado.omitidos.length, 2);
    assert.ok(resultado.omitidos.every((o) => /grupo ambiguo/.test(o.motivo)));

    const estados = await db.query(`SELECT reconciliation_status FROM public.route_stop_pickups WHERE route_stop_id = ANY($1::int[])`, [[a.stopId, b.stopId]]);
    assert.ok(estados.rows.every((r) => r.reconciliation_status === "PENDIENTE"), "quedan intactas, a disposición de una revisión individual manual");
  })
);

test("diferencias pendientes: una parada ya marcada DIFERENCIA se excluye de la masiva y se informa, nunca se reintenta en silencio", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);
    const conDiferencia = await crearColectaDeclarada(db, storeId, LUNES, 50); // mucho más que lo disponible
    await conc.marcarDiferencia(db, conDiferencia.stopId, { actor: "coordinador", observacion: "Current insuficiente" });

    const resultado = await conc.confirmarMasivo(db, [conDiferencia.stopId], { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 0);
    assert.equal(resultado.omitidos.length, 1);
    assert.match(resultado.omitidos[0].motivo, /diferencia pendiente/);
  })
);

test("registros ya aprobados: una parada ya APROBADA se informa como tal, no se vuelve a procesar ni duplica saldo/historial", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);
    const colecta = await crearColectaDeclarada(db, storeId, LUNES, 1);
    await conc.aprobar(db, colecta.stopId, { actor: "coordinador" });

    const resultado = await conc.confirmarMasivo(db, [colecta.stopId], { actor: "coordinador2" });
    assert.equal(resultado.aprobados.length, 0);
    assert.equal(resultado.omitidos.length, 1);
    assert.equal(resultado.omitidos[0].motivo, "ya estaba aprobada");

    const hist = await db.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1`, [colecta.stopId]);
    assert.equal(hist.rows[0].n, 1, "sigue habiendo una sola fila de historial: no se duplicó");
  })
);

test("resultados parciales: un lote mixto discrimina aprobados y omitidos con motivo, nunca informa éxito total si algo se omitió", { skip }, () =>
  withRealCleanup(async (pool, cleanup) => {
    const { stores } = await fixtures(pool);
    const storeId = stores[0];
    const fecha = "2026-09-23";
    await envioReal(pool, cleanup, storeId, `${fecha}T09:00:00`); // 1 disponible
    const buena = await colectaReal(pool, cleanup, storeId, fecha, 1);
    const sinDeclarar = await colectaReal(pool, cleanup, storeId, fecha, null);
    const wh = await pool.query(`SELECT id::int AS id FROM public.warehouses LIMIT 1`);
    let depositoStopId = null;
    if (wh.rows.length) {
      const dep = await colectaReal(pool, cleanup, storeId, fecha, 1);
      await pool.query(`UPDATE public.route_stop_pickups SET store_id = NULL, warehouse_id = $2 WHERE route_stop_id = $1`, [dep.stopId, wh.rows[0].id]);
      depositoStopId = dep.stopId;
    }

    const ids = [buena.stopId, sinDeclarar.stopId, ...(depositoStopId ? [depositoStopId] : [])];
    const resultado = await conc.confirmarMasivo(pool, ids, { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 1);
    assert.equal(resultado.aprobados[0].route_stop_id, buena.stopId);
    assert.equal(resultado.omitidos.length, ids.length - 1);
    const motivos = resultado.omitidos.map((o) => o.motivo);
    assert.ok(motivos.some((m) => /sin una cantidad declarada/.test(m)));
    if (depositoStopId) assert.ok(motivos.some((m) => /depósito/.test(m)));
  })
);

test("dos coordinadores simultáneos aprobando el MISMO lote: nunca se duplica ni se excede el saldo real", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const storeId = stores[0];
  const fecha = "2026-09-17";
  let routeIds = [];
  let deliveryIds = [];
  try {
    for (let i = 0; i < 10; i++) {
      const d = await pool.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
      deliveryIds.push(d.rows[0].id);
      await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan','COLLECTED')`, [d.rows[0].id, `${fecha}T09:00:00`]);
    }
    const a = await crearColectaDeclarada(pool, storeId, fecha, 6, { notes: `Coord simultáneo A ${Date.now()}` });
    const b = await crearColectaDeclarada(pool, storeId, fecha, 4, { notes: `Coord simultáneo B ${Date.now()}` });
    routeIds.push(a.routeId, b.routeId);
    // 6+4=10: cabe exacto, no ambiguo -- pero dos coordinadores mandan EL
    // MISMO lote al mismo tiempo; no debe duplicarse ninguna aprobación.
    const [r1, r2] = await Promise.all([
      conc.confirmarMasivo(pool, [a.stopId, b.stopId], { actor: "coordinador1" }),
      conc.confirmarMasivo(pool, [a.stopId, b.stopId], { actor: "coordinador2" }),
    ]);
    const totalAprobados = r1.aprobados.length + r2.aprobados.length;
    const totalYaAprobadas = [...r1.omitidos, ...r2.omitidos].filter((o) => o.motivo === "ya estaba aprobada").length;
    assert.equal(totalAprobados, 2, "entre los dos coordinadores, cada parada se aprueba una sola vez en total");
    assert.ok(totalYaAprobadas >= 0);

    const total = await pool.query(
      `SELECT COALESCE(SUM(reconciliation_amount),0)::int AS n FROM public.route_stop_pickups WHERE route_stop_id = ANY($1::int[]) AND reconciliation_status = 'APROBADA'`,
      [[a.stopId, b.stopId]]
    );
    assert.equal(total.rows[0].n, 10, "el saldo total aprobado es exactamente 10, nunca 20 por un doble conteo");

    for (const stopId of [a.stopId, b.stopId]) {
      const hist = await pool.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 AND decision = 'APROBADA'`, [stopId]);
      assert.equal(hist.rows[0].n, 1, "una sola aprobación histórica por parada, no dos");
    }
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

test("aprobación masiva concurrente con una aprobación individual de la MISMA parada: solo una gana, la otra queda informada sin duplicar", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const storeId = stores[0];
  const fecha = "2026-09-18";
  let routeId = null;
  let deliveryIds = [];
  try {
    const d = await pool.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
    deliveryIds.push(d.rows[0].id);
    await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan','COLLECTED')`, [d.rows[0].id, `${fecha}T09:00:00`]);
    const colecta = await crearColectaDeclarada(pool, storeId, fecha, 1, { notes: `Masiva vs individual ${Date.now()}` });
    routeId = colecta.routeId;

    const intentarIndividual = async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const res = await conc.aprobar(client, colecta.stopId, { actor: "individual" });
        await client.query("COMMIT");
        return { ok: true, res };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        return { ok: false, error: err.message };
      } finally { client.release(); }
    };

    const [individual, masiva] = await Promise.all([
      intentarIndividual(),
      conc.confirmarMasivo(pool, [colecta.stopId], { actor: "masiva" }),
    ]);

    const masivaGano = masiva.aprobados.length === 1;
    const individualGano = individual.ok;
    assert.notEqual(masivaGano, individualGano, "exactamente uno de los dos caminos aprobó la parada, nunca ambos ni ninguno");

    const hist = await pool.query(`SELECT count(*)::int AS n FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = $1 AND decision = 'APROBADA'`, [colecta.stopId]);
    assert.equal(hist.rows[0].n, 1, "una sola aprobación quedó registrada, sin importar cuál camino ganó");
  } finally {
    if (routeId) {
      await pool.query(`DELETE FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = $1)`, [routeId]).catch(() => {});
      await pool.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]).catch(() => {});
    }
    for (const id of deliveryIds) {
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = $1`, [id]).catch(() => {});
      await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [id]).catch(() => {});
    }
  }
});

test("atomicidad por grupo: A(6)+B(4) son un grupo no ambiguo (10=disponible) que compite por el lock con una aprobación individual de C(4) de la misma tienda+fecha -- el grupo se aprueba completo o no se aprueba nada, nunca a medias", { skip }, async () => {
  if (!HAS_DB) return;
  const { stores } = await fixtures(pool);
  const storeId = stores[0];
  const fecha = "2026-09-25";
  let routeIds = [];
  let deliveryIds = [];
  try {
    for (let i = 0; i < 10; i++) {
      const d = await pool.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [storeId]);
      deliveryIds.push(d.rows[0].id);
      await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, collected_at, collected_source, ops_status) VALUES ($1,$2::timestamp,$2::timestamp,'lynx_scan','COLLECTED')`, [d.rows[0].id, `${fecha}T09:00:00`]);
    }
    const a = await crearColectaDeclarada(pool, storeId, fecha, 6, { notes: `Grupo A ${Date.now()}` });
    const b = await crearColectaDeclarada(pool, storeId, fecha, 4, { notes: `Grupo B ${Date.now()}` });
    const c = await crearColectaDeclarada(pool, storeId, fecha, 4, { notes: `Individual C ${Date.now()}` });
    routeIds.push(a.routeId, b.routeId, c.routeId);

    // A+B=10 cabe exacto en el disponible (grupo no ambiguo). C es una
    // TERCERA colecta de la MISMA tienda+fecha que no forma parte de este
    // lote masivo -- se aprueba por el camino individual, en paralelo,
    // compitiendo por el mismo advisory lock de tienda+fecha que retiene
    // confirmarMasivo durante todo el procesamiento del grupo A+B.
    const intentarIndividualC = async () => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const res = await conc.aprobar(client, c.stopId, { actor: "individual" });
        await client.query("COMMIT");
        return { ok: true, res };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        return { ok: false, error: err.message };
      } finally { client.release(); }
    };

    const [individualC, masivaAB] = await Promise.all([
      intentarIndividualC(),
      conc.confirmarMasivo(pool, [a.stopId, b.stopId], { actor: "coordinador" }),
    ]);

    const grupoCompleto = masivaAB.aprobados.length === 2;
    const grupoVacio = masivaAB.aprobados.length === 0;
    assert.ok(grupoCompleto || grupoVacio, "el grupo A+B nunca queda a medias: o se aprueban las dos, o ninguna");
    assert.notEqual(grupoCompleto, individualC.ok, "si el grupo se completó, C debió perder (y viceversa): el saldo compartido nunca se excede");

    const estados = await pool.query(
      `SELECT route_stop_id::int AS id, reconciliation_status, reconciliation_amount FROM public.route_stop_pickups WHERE route_stop_id = ANY($1::int[])`,
      [[a.stopId, b.stopId, c.stopId]]
    );
    const aprobadas = estados.rows.filter((r) => r.reconciliation_status === "APROBADA");
    const totalAprobado = aprobadas.reduce((acc, r) => acc + r.reconciliation_amount, 0);
    assert.ok(totalAprobado === 10 || totalAprobado === 4, "el total aprobado nunca excede el disponible (10), sea cual sea el camino que ganó");

    if (grupoCompleto) {
      assert.deepEqual(aprobadas.map((r) => r.id).sort(), [a.stopId, b.stopId].sort(), "si el grupo ganó, son exactamente A y B -- nunca C ni una mezcla");
    } else {
      assert.deepEqual(aprobadas.map((r) => r.id), [c.stopId], "si el grupo perdió, gana C, y A/B quedan intactas (PENDIENTE), no a medias");
      const historialAB = await pool.query(
        `SELECT count(*)::int AS n FROM public.route_stop_pickup_reconciliation_history WHERE route_stop_id = ANY($1::int[])`,
        [[a.stopId, b.stopId]]
      );
      assert.equal(historialAB.rows[0].n, 0, "el ROLLBACK del grupo no deja historial a medias para A ni B");
    }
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

test("doble envío de la misma solicitud masiva (reintento de red): la segunda vez informa 'ya estaba aprobada', no duplica nada", { skip }, () =>
  withRealCleanup(async (pool, cleanup) => {
    const { stores } = await fixtures(pool);
    const storeId = stores[0];
    const fecha = "2026-09-24";
    await envioReal(pool, cleanup, storeId, `${fecha}T09:00:00`);
    const colecta = await colectaReal(pool, cleanup, storeId, fecha, 1);

    const primera = await conc.confirmarMasivo(pool, [colecta.stopId], { actor: "coordinador" });
    assert.equal(primera.aprobados.length, 1);

    const segunda = await conc.confirmarMasivo(pool, [colecta.stopId], { actor: "coordinador" }); // mismo request, de nuevo
    assert.equal(segunda.aprobados.length, 0);
    assert.equal(segunda.omitidos[0].motivo, "ya estaba aprobada");

    const row = await pool.query(`SELECT reconciliation_amount FROM public.route_stop_pickups WHERE route_stop_id = $1`, [colecta.stopId]);
    assert.equal(row.rows[0].reconciliation_amount, 1, "el monto no cambió ni se reaplicó");
  })
);

test("preview desactualizado: si algo cambia entre el preview y la confirmación, confirmarMasivo recalcula y no repite lo que dijo el preview", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const storeId = stores[0];
    for (let i = 0; i < 10; i++) await crearEnvioCurrent(db, storeId, `${LUNES}T09:00:00`);
    const a = await crearColectaDeclarada(db, storeId, LUNES, 10);

    const preview = await conc.previewMasivo(db, [a.stopId]);
    assert.deepEqual(preview.elegibles, [a.stopId], "el preview la muestra elegible");

    // Entre el preview y la confirmación, alguien más la aprueba a mano.
    await conc.aprobar(db, a.stopId, { actor: "otro-coordinador" });

    const resultado = await conc.confirmarMasivo(db, [a.stopId], { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 0, "no la vuelve a aprobar: ya no está PENDIENTE");
    assert.equal(resultado.omitidos[0].motivo, "ya estaba aprobada");
  })
);

test("paradas de depósito (warehouse_id) quedan excluidas de la masiva, informadas con su motivo", { skip }, () =>
  tx(async (db) => {
    const { stores } = await fixtures(db);
    const wh = await db.query(`SELECT id::int AS id FROM public.warehouses LIMIT 1`);
    if (!wh.rows.length) return;
    const colecta = await crearColectaDeclarada(db, stores[0], LUNES, 1);
    await db.query(`UPDATE public.route_stop_pickups SET store_id = NULL, warehouse_id = $2 WHERE route_stop_id = $1`, [colecta.stopId, wh.rows[0].id]);

    const preview = await conc.previewMasivo(db, [colecta.stopId]);
    assert.deepEqual(preview.depositosExcluidos, [colecta.stopId]);
    assert.equal(preview.elegibles.length, 0);

    const resultado = await conc.confirmarMasivo(db, [colecta.stopId], { actor: "coordinador" });
    assert.equal(resultado.aprobados.length, 0);
    assert.match(resultado.omitidos[0].motivo, /depósito/);
  })
);

test("HTTP: preview y confirmar por fecha, bajo requireProfile", { skip }, () =>
  tx(async (db) => {
    const express = require("express");
    const { createRouter } = require("../current/routes/routes");
    const { stores } = await fixtures(db);

    const admin = (await db.query(
      `SELECT user_id::int AS id FROM public.admin_data WHERE profile IN ('COORDINADOR','ADMIN_TOTAL') AND active IS DISTINCT FROM false LIMIT 1`
    )).rows[0];
    if (!admin) return;

    const fechaHttp = "2026-09-19";
    await crearEnvioCurrent(db, stores[0], `${fechaHttp}T09:00:00`);
    const colecta = await crearColectaDeclarada(db, stores[0], fechaHttp, 1);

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
      const base = `http://localhost:${server.address().port}/v2/routes`;
      const preview = await fetch(`${base}/conciliacion/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fecha: fechaHttp }) }).then((r) => r.json());
      assert.ok(preview.ok);
      assert.ok(preview.preview.elegibles.includes(colecta.stopId));

      const confirmar = await fetch(`${base}/conciliacion/confirmar`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fecha: fechaHttp }) }).then((r) => r.json());
      assert.ok(confirmar.ok, JSON.stringify(confirmar));
      assert.ok(confirmar.resultado.aprobados.some((a) => a.route_stop_id === colecta.stopId));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  })
);
