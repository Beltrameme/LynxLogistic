// Monitoreo LightData -> Current contra un Postgres REAL: lo que la pantalla
// muestra tiene que significar lo que dice, y las excepciones se tienen que
// abrir y cerrar cuando corresponde (ignorar dura, lo resuelto solo se
// cierra solo). Cada prueba corre en una transacción que se deshace al final.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 4,
  });
}

const exceptions = require("../current/integrations/integrationExceptions");
const importer = require("../integrations/lightdata/importer");
const syncJob = require("../integrations/lightdata/syncJob");
const statusSync = require("../integrations/lightdata/statusSync");
const repo = require("../integrations/lightdata/repository");
const rules = require("../integrations/lightdata/rules");
const routes = require("../integrations/lightdata/routes");

test.after(async () => { if (pool) await pool.end(); });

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

// Las transacciones propias del código son savepoints de la de la prueba.
function poolOver(db, { onQuery } = {}) {
  let n = 0;
  const q = (sql, params) => (onQuery ? onQuery(sql, params, () => db.query(sql, params)) : db.query(sql, params));
  return {
    query: q,
    connect: async () => {
      const sp = `sp_${++n}`;
      return {
        query: (sql, params) => {
          if (sql === "BEGIN") return db.query(`SAVEPOINT ${sp}`);
          if (sql === "COMMIT") return db.query(`RELEASE SAVEPOINT ${sp}`);
          if (sql === "ROLLBACK") return db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return q(sql, params);
        },
        release() {},
      };
    },
  };
}

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const did = () => String(600000000 + Math.floor(Math.random() * 99999999));
const mlId = () => String(44000000000 + Math.floor(Math.random() * 999999999));
const quiet = { log() {}, error() {} };

async function tienda(db, { mapear = true } = {}) {
  const nombre = `MON Tienda ${uniq()}`;
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [nombre]);
  if (mapear) await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [nombre, rows[0].id]);
  return { id: rows[0].id, nombre };
}

async function envio(db, { nombre, origen = "Directo", tracking = null, estado = "En camino", estado_ml = null } = {}) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, nombre_destinatario,
                                direccion, cp, latitud, longitud, estado, estado_ml, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, $2, $3, $4, 'Ana', 'Corrientes 1234', '1414', '-34.59', '-58.42', $5, $6, 'No', '1', '2026-10-14 10:00:00')`,
    [id, tracking, origen, nombre, estado, estado_ml]
  );
  const { rows } = await db.query(
    `SELECT e.*, (SELECT min(observed_at) FROM legacy.envios_estado_historial h WHERE h.lightdata_id = e.lightdata_id) AS first_seen_at
       FROM legacy.envios e WHERE e.lightdata_id = $1::bigint`, [id]);
  return rows[0];
}

async function estados(db, externalId) {
  const { rows } = await db.query(
    `SELECT provider, reason, status, attempts FROM public.integration_exceptions WHERE external_id = $1 ORDER BY id`, [String(externalId)]);
  return rows;
}

async function deliveryOauth(db, storeId, tracking) {
  const acc = (await db.query(
    `INSERT INTO public.account_data (provider, display_name, ml_user_id) VALUES ('Mercadolibre','Cuenta ML', 123) RETURNING id::int AS id`)).rows[0].id;
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, account_id, usuario_ml_id, tracking, tipo_envio, origen, codigo_postal)
     VALUES ($1, $2, 123, $3::bigint, 'flex', 'Mercadolibre', '1414') RETURNING id::int AS id`, [storeId, acc, tracking])).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, status_ml, updated_by) VALUES ($1, 'shipped', 'System')`, [id]);
  return id;
}

/* ---------- abrir y cerrar excepciones ---------- */

test("ignorar dura: el mismo problema no la vuelve a abrir; resuelta sí se reabre", { skip }, () =>
  tx(async (db) => {
    const ext = did();
    const rec = () => exceptions.recordException(db, { provider: "lightdata", externalId: ext, reason: "REF_CONFLICT", detail: { conflicts: [] } });
    await rec(); await rec();
    assert.deepEqual((await estados(db, ext)).map((r) => [r.status, r.attempts]), [["OPEN", 2]]);
    await db.query(`UPDATE public.integration_exceptions SET status = 'IGNORED' WHERE external_id = $1`, [ext]);
    await rec(); await rec();
    assert.deepEqual((await estados(db, ext)).map((r) => r.status), ["IGNORED"], "ignorada no se reabre");

    const ext2 = did();
    await exceptions.recordException(db, { provider: "lightdata", externalId: ext2, reason: "REF_CONFLICT" });
    await db.query(`UPDATE public.integration_exceptions SET status = 'RESOLVED' WHERE external_id = $1`, [ext2]);
    await exceptions.recordException(db, { provider: "lightdata", externalId: ext2, reason: "REF_CONFLICT" });
    assert.deepEqual((await estados(db, ext2)).map((r) => r.status), ["RESOLVED", "OPEN"], "resuelta: si vuelve, es nueva");
  })
);

test("resolveExceptions con motivo cierra solo ese motivo", { skip }, () =>
  tx(async (db) => {
    const ext = did();
    await exceptions.recordException(db, { provider: "lightdata", externalId: ext, reason: "LEGACY_NOT_FOUND" });
    await exceptions.recordException(db, { provider: "lightdata", externalId: ext, reason: "STORE_UNMAPPED" });
    const n = await exceptions.resolveExceptions(db, { provider: "lightdata", externalId: ext, reason: "LEGACY_NOT_FOUND" });
    assert.equal(n, 1);
    assert.deepEqual((await estados(db, ext)).map((r) => [r.reason, r.status]), [["LEGACY_NOT_FOUND", "RESOLVED"], ["STORE_UNMAPPED", "OPEN"]]);
  })
);

test("resolveSettled cierra lo que dejó de ser cierto y no se rompe con datos raros", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const tracking = mlId();
    await deliveryOauth(db, t.id, tracking);
    const pend = did();
    await exceptions.recordException(db, { provider: "lightdata", externalId: pend, reason: "OAUTH_PENDING", detail: { tracking, store_id: t.id } });
    const sigue = did();
    await exceptions.recordException(db, { provider: "lightdata", externalId: sigue, reason: "OAUTH_PENDING", detail: { tracking: mlId() } });
    const raro = did();
    await exceptions.recordException(db, { provider: "lightdata", externalId: raro, reason: "OAUTH_PENDING", detail: { tracking: "no-numérico" } });
    // «no está en LightData» por QR de ML: el envío ya está en Current por tracking
    await exceptions.recordException(db, { provider: "mercadolibre", externalId: tracking, reason: "LEGACY_NOT_FOUND", detail: { tracking } });
    // y por did: el envío ya entró (tiene su referencia)
    const e = await envio(db, { nombre: t.nombre });
    await exceptions.recordException(db, { provider: "lightdata", externalId: String(e.lightdata_id), reason: "LEGACY_NOT_FOUND" });
    await importer.resolveForScan(poolOver(db), { did: e.lightdata_id });
    // el import ya la cierra; se reabre a mano para probar el barrido
    await db.query(`UPDATE public.integration_exceptions SET status = 'OPEN', resolved_at = NULL WHERE external_id = $1 AND reason = 'LEGACY_NOT_FOUND'`, [String(e.lightdata_id)]);

    const n = await repo.resolveSettled(db);
    assert.ok(n >= 3, `cerró ${n}`);
    assert.equal((await estados(db, pend))[0].status, "RESOLVED");
    assert.equal((await estados(db, sigue))[0].status, "OPEN");
    assert.equal((await estados(db, raro))[0].status, "OPEN");
    assert.equal((await estados(db, tracking))[0].status, "RESOLVED");
    assert.equal((await estados(db, e.lightdata_id)).find((r) => r.reason === "LEGACY_NOT_FOUND").status, "RESOLVED");
  })
);

/* ---------- sincronizador ---------- */

test("el sincronizador cierra el «no está en LightData» del envío que encuentra, aun en shadow", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db, { mapear: false });
    const tracking = mlId();
    const e = await envio(db, { nombre: t.nombre, tracking });
    await exceptions.recordException(db, { provider: "lightdata", externalId: String(e.lightdata_id), reason: "LEGACY_NOT_FOUND" });
    await exceptions.recordException(db, { provider: "mercadolibre", externalId: tracking, reason: "LEGACY_NOT_FOUND" });
    const r = await syncJob.processRow(db, e, { mode: "shadow" });
    assert.equal(r.decision, "STORE_UNMAPPED");
    const ld = await estados(db, e.lightdata_id);
    assert.deepEqual(ld.map((x) => [x.reason, x.status]), [["LEGACY_NOT_FOUND", "RESOLVED"], ["STORE_UNMAPPED", "OPEN"]]);
    assert.equal((await estados(db, tracking))[0].status, "RESOLVED");
  })
);

test("si un escaneo lo creó en el medio, el sincronizador lo registra como vínculo, no como alta", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });
    let creado = null;
    // Carrera: justo después de que el sincronizador buscó y no lo encontró,
    // un escaneo lo da de alta.
    const carrera = poolOver(db, {
      onQuery: async (sql, params, run) => {
        const res = await run();
        if (!creado && sql.includes("FROM public.delivery_external_refs WHERE provider = 'lightdata' AND external_id")) {
          creado = await importer.resolveForScan(poolOver(db), { did: e.lightdata_id });
          return { ...res, rows: [] };
        }
        return res;
      },
    });
    const client = await carrera.connect();
    const r = await syncJob.processRow(client, e, { mode: "on" });
    assert.ok(creado?.created, "el escaneo lo creó");
    assert.equal(r.decision, "LINKED");
    assert.equal(r.deliveryId, creado.deliveryId);
    const { rows } = await db.query(`SELECT decision FROM public.lightdata_current_sync WHERE lightdata_id = $1::bigint`, [String(e.lightdata_id)]);
    assert.equal(rows[0].decision, "LINKED");
  })
);

/* ---------- lo que muestra la pantalla ---------- */

test("syncReport cuenta solo la activación actual y separa lo que ya no se reintenta", { skip }, () =>
  tx(async (db) => {
    const name = `mon-${uniq()}`;
    await db.query(`INSERT INTO public.integration_sync_state (name, mode, since) VALUES ($1, 'on', NOW() - INTERVAL '10 days')`, [name]);
    const since = (await db.query(`SELECT since FROM public.integration_sync_state WHERE name = $1`, [name])).rows[0].since;
    // Filas de prueba con fechas propias, todas posteriores a `since`. Las de
    // otras pruebas o del ambiente tienen otro first_seen_at, pero para no
    // depender de eso se comparan diferencias contra una foto previa.
    const foto = await repo.syncReport(db, name, { finals: rules.SYNC_FINAL });
    const ins = (decision, firstSeenDaysAgo, decidedDaysAgo) => db.query(
      `INSERT INTO public.lightdata_current_sync (lightdata_id, mode, decision, first_seen_at, decided_at)
       VALUES ($1::bigint, 'on', $2, NOW() - ($3::int * INTERVAL '1 day') + INTERVAL '1 minute', NOW() - ($4::int * INTERVAL '1 day'))`,
      [did(), decision, firstSeenDaysAgo, decidedDaysAgo]);
    await ins("IMPORTED", 1, 1);
    await ins("STORE_UNMAPPED", 2, 0);   // se sigue reintentando
    await ins("STORE_UNMAPPED", 8, 7);   // ya fuera de la ventana
    await ins("ERROR", 1, 0);            // error reciente
    await ins("ERROR", 9, 8);            // error viejo: no alerta
    await ins("IMPORTED", 30, 30);       // de una activación anterior: no cuenta
    const r = await repo.syncReport(db, name, { finals: rules.SYNC_FINAL });
    const d = (k) => (r.totals[k] ?? 0) - (foto.totals[k] ?? 0);
    assert.equal(d("IMPORTED"), 1, "lo de antes de `since` no cuenta");
    assert.equal(d("STORE_UNMAPPED"), 2);
    assert.equal(d("ERROR"), 2);
    assert.equal(r.stale_pending - foto.stale_pending, 2, "los dos de hace más de 3 días");
    assert.equal(r.recent_errors - foto.recent_errors, 1);
    assert.ok(new Date(r.oldest_pending_at) <= new Date(Date.now() - 2 * 86400000 + 120000), "el pendiente activo más viejo");
    assert.ok(new Date(r.oldest_pending_at) >= new Date(since));
  })
);

test("clientes sin tienda: agrupa por nombre (sin espacios de más), trae el mapeo vigente y se cierran por cliente", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db, { mapear: false });
    const otro = `MON Cliente ${uniq()}`;
    for (const [ext, cliente] of [[did(), t.nombre], [did(), ` ${t.nombre} `], [did(), otro]]) {
      await exceptions.recordException(db, { provider: "lightdata", externalId: ext, reason: "STORE_UNMAPPED", detail: { cliente, candidates: [] } });
    }
    let lista = (await repo.unmappedClients(db)).filter((c) => [t.nombre, otro].includes(c.cliente));
    assert.deepEqual(lista.map((c) => [c.cliente, c.n, c.mapped_store_ids]), [[t.nombre, 2, []], [otro, 1, []]]);

    await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [t.nombre, t.id]);
    lista = (await repo.unmappedClients(db)).filter((c) => c.cliente === t.nombre);
    assert.deepEqual(lista[0].mapped_store_ids, [t.id], "el mapeo vigente, no el del momento de la excepción");

    assert.equal(await repo.closeUnmappedClient(db, { cliente: ` ${t.nombre}`, status: "IGNORED", by: "qa" }), 2);
    lista = (await repo.unmappedClients(db)).filter((c) => [t.nombre, otro].includes(c.cliente));
    assert.deepEqual(lista.map((c) => c.cliente), [otro]);
  })
);

test("importados 24 h: separa escaneo de sincronizador", { skip }, () =>
  tx(async (db) => {
    const antes = await routes.importedLast24h(db);
    const t = await tienda(db);
    await importer.resolveForScan(poolOver(db), { did: (await envio(db, { nombre: t.nombre })).lightdata_id });
    await syncJob.processRow(db, await envio(db, { nombre: t.nombre }), { mode: "on" });
    const despues = await routes.importedLast24h(db);
    assert.deepEqual([despues.scan - antes.scan, despues.sync - antes.sync], [1, 1]);
  })
);

/* ---------- copia de estados ---------- */

test("la copia de estados deja su pasada, y también su error", { skip }, () =>
  tx(async (db) => {
    const r = await statusSync.statusPass(poolOver(db), { log: quiet });
    assert.equal(typeof r.seen, "number");
    let st = (await db.query(`SELECT mode, last_result FROM public.integration_sync_state WHERE name = $1`, [statusSync.STATE_NAME])).rows[0];
    assert.equal(st.mode, "on");
    assert.equal(st.last_result.seen, r.seen);

    const rota = poolOver(db, {
      onQuery: (sql, params, run) => (sql.includes("JOIN legacy.envios e") ? Promise.reject(new Error("legacy roto")) : run()),
    });
    await assert.rejects(() => statusSync.statusPass(rota, { log: quiet }), /legacy roto/);
    st = (await db.query(`SELECT last_result FROM public.integration_sync_state WHERE name = $1`, [statusSync.STATE_NAME])).rows[0];
    assert.equal(st.last_result.error, "legacy roto");
  })
);

/* ---------- completar datos que LightData agregó después ---------- */

// Un envío que el sincronizador trajo antes de que LightData tuviera
// destinatario y dirección (pasó con 803 envíos en prod, nov-2026).
async function envioVacio(db, { nombre }) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, estado, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, NULL, 'Directo', $2, 'En camino', 'No', '1', '2026-10-14 10:00:00')`,
    [id, nombre]
  );
  return (await db.query(`SELECT * FROM legacy.envios WHERE lightdata_id = $1::bigint`, [id])).rows[0];
}

async function importado(db, row) {
  const r = await syncJob.processRow(db, row, { mode: "on", log: quiet });
  assert.equal(r.decision, "IMPORTED");
  return (await db.query(
    `SELECT delivery_id::int AS id FROM public.delivery_external_refs WHERE provider = 'lightdata' AND external_id = $1`,
    [String(row.lightdata_id)]
  )).rows[0].id;
}

const datos = async (db, id) => (await db.query(
  `SELECT d.nombre_destinatario, d.telefono_destinatario, d.direccion, d.codigo_postal, d.localidad, d.provincia,
          d.delivery_latitude::float AS lat, d.delivery_longitude::float AS lng, d.postal_code_norm, ds.geo_status
     FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [id])).rows[0];

const enHuecos = async (db, id) => (await repo.importedWithGaps(db, { afterId: id - 1, limit: 5 })).some((r) => r.delivery_id === id);

test("completar: lo que entró vacío se llena cuando LightData lo completa, y la ubicación se reevalúa", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const id = await importado(db, await envioVacio(db, { nombre: t.nombre }));
    let d = await datos(db, id);
    assert.equal(d.direccion, null, "entra vacío, como en prod");
    assert.equal(await enHuecos(db, id), false, "sin nada que completar todavía, no es candidato");

    await db.query(
      `UPDATE legacy.envios SET nombre_destinatario = 'Teresa Deane', tel_destinatario = '1155550000',
              direccion = 'Victoria Ocampo 1234', cp = '1643', localidad = 'Beccar', ciudad = 'Buenos Aires',
              latitud = '-34,46', longitud = '-58.53'
        WHERE lightdata_id = (SELECT external_id::bigint FROM public.delivery_external_refs WHERE delivery_id = $1 AND provider = 'lightdata')`,
      [id]
    );
    assert.equal(await enHuecos(db, id), true);

    const r = await statusSync.fillAll(poolOver(db), { log: quiet });
    assert.ok(r.filled >= 1);
    assert.equal(r.errors, 0);
    d = await datos(db, id);
    assert.deepEqual(
      [d.nombre_destinatario, d.telefono_destinatario, d.direccion, d.codigo_postal, d.localidad, d.provincia, d.lat, d.lng],
      ["Teresa Deane", "1155550000", "Victoria Ocampo 1234", "1643", "Beccar", "Buenos Aires", -34.46, -58.53]
    );
    assert.equal(d.postal_code_norm, "1643", "la ubicación se volvió a evaluar con el CP nuevo");
    assert.equal(await enHuecos(db, id), false, "completo: no vuelve a aparecer en la pasada siguiente");
  })
);

test("completar: nunca pisa lo que Lynx ya tiene (una corrección a mano queda)", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const id = await importado(db, await envioVacio(db, { nombre: t.nombre }));
    await db.query(`UPDATE public.deliveries SET direccion = 'Corregida a mano 10', delivery_latitude = -34.6, delivery_longitude = -58.4 WHERE id = $1`, [id]);
    await db.query(
      `UPDATE legacy.envios SET direccion = 'Otra 99', nombre_destinatario = 'Ana', latitud = '-34.1', longitud = '-58.1'
        WHERE lightdata_id = (SELECT external_id::bigint FROM public.delivery_external_refs WHERE delivery_id = $1 AND provider = 'lightdata')`,
      [id]
    );
    await statusSync.fillAll(poolOver(db), { log: quiet });
    const d = await datos(db, id);
    assert.equal(d.direccion, "Corregida a mano 10");
    assert.deepEqual([d.lat, d.lng], [-34.6, -58.4]);
    assert.equal(d.nombre_destinatario, "Ana", "lo vacío sí se completa");
  })
);

test("completar: no toca envíos que no son de LightData, y una coordenada con basura no traba la pasada", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const id = await importado(db, await envioVacio(db, { nombre: t.nombre }));
    // El mismo envío como si hubiera entrado por Mercado Libre: no se completa desde LightData.
    await db.query(`UPDATE public.deliveries SET origen = 'Mercadolibre' WHERE id = $1`, [id]);
    await db.query(
      `UPDATE legacy.envios SET direccion = 'Otra 99', latitud = 'basura', longitud = '-58.1'
        WHERE lightdata_id = (SELECT external_id::bigint FROM public.delivery_external_refs WHERE delivery_id = $1 AND provider = 'lightdata')`,
      [id]
    );
    assert.equal(await enHuecos(db, id), false);
    const r = await statusSync.fillAll(poolOver(db), { log: quiet });
    assert.equal(r.errors, 0);
    assert.equal((await datos(db, id)).direccion, null);

    await db.query(`UPDATE public.deliveries SET origen = 'LightData' WHERE id = $1`, [id]);
    await statusSync.fillAll(poolOver(db), { log: quiet });
    const d = await datos(db, id);
    assert.equal(d.direccion, "Otra 99");
    assert.deepEqual([d.lat, d.lng], [null, null], "la coordenada inválida no se carga");
    assert.equal(await enHuecos(db, id), false, "y no queda como candidato eterno");

    // Geocodificada en otro país (pasa en LightData: Lima, México…): tampoco.
    await db.query(
      `UPDATE legacy.envios SET latitud = '19.3600118', longitud = '-99.0768069'
        WHERE lightdata_id = (SELECT external_id::bigint FROM public.delivery_external_refs WHERE delivery_id = $1 AND provider = 'lightdata')`,
      [id]
    );
    assert.equal(await enHuecos(db, id), false);
    await statusSync.fillAll(poolOver(db), { log: quiet });
    assert.deepEqual(Object.values(await datos(db, id)).slice(6, 8), [null, null]);
  })
);

test("completar: la pasada de estados lo hace y lo deja en el monitoreo", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const id = await importado(db, await envioVacio(db, { nombre: t.nombre }));
    await db.query(
      `UPDATE legacy.envios SET direccion = 'Larrea 1482', nombre_destinatario = 'Walter'
        WHERE lightdata_id = (SELECT external_id::bigint FROM public.delivery_external_refs WHERE delivery_id = $1 AND provider = 'lightdata')`,
      [id]
    );
    const r = await statusSync.statusPass(poolOver(db), { log: quiet });
    // Un abierto lo completa la copia de estados (applyLegacyRow, r.filled);
    // la pasada de completado (r.completed) queda para cerrados y viejos.
    assert.equal(r.errors, 0);
    assert.ok(r.filled + r.completed.filled >= 1, JSON.stringify(r));
    assert.equal((await datos(db, id)).direccion, "Larrea 1482");
    const st = (await db.query(`SELECT last_result FROM public.integration_sync_state WHERE name = $1`, [statusSync.STATE_NAME])).rows[0];
    assert.equal(st.last_result.filled, r.filled);
    assert.equal(st.last_result.completed.filled, r.completed.filled);
  })
);
