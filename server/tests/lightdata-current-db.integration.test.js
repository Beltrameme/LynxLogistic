// LightData -> Current contra un Postgres REAL: alta al escanear, que nunca
// duplique, que respete lo que entró por OAuth, el estado que informa
// LightData, el aviso Flex de la recepción y la cola de etiquetas.
// Cada prueba corre en una transacción que se deshace al final, salvo la de
// concurrencia, que necesita dos conexiones y limpia lo suyo.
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

const importer = require("../integrations/lightdata/importer");
const statusSync = require("../integrations/lightdata/statusSync");
const recv = require("../current/warehouse/receiveService");
const ops = require("../current/delivery/opsService");
const { LYNX_LABEL_CANDIDATE } = require("../current/delivery/labelService");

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

// resolveForScan abre su propia transacción: acá se la convierte en un
// savepoint de la transacción de la prueba, así todo se deshace al final.
function poolOver(db) {
  const client = {
    query: (sql, params) => {
      if (sql === "BEGIN") return db.query("SAVEPOINT fake_tx");
      if (sql === "COMMIT") return db.query("RELEASE SAVEPOINT fake_tx");
      if (sql === "ROLLBACK") return db.query("ROLLBACK TO SAVEPOINT fake_tx");
      return db.query(sql, params);
    },
    release() {},
  };
  return { connect: async () => client, query: (s, p) => db.query(s, p) };
}

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const did = () => String(800000000 + Math.floor(Math.random() * 99999999));
const mlId = () => String(46000000000 + Math.floor(Math.random() * 999999999));

async function tienda(db, { mapear = true } = {}) {
  const nombre = `LD Tienda ${uniq()}`;
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [nombre]);
  if (mapear) await mapearTienda(db, nombre, rows[0].id);
  return { id: rows[0].id, nombre };
}

async function mapearTienda(db, nombre, storeId) {
  await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [nombre, storeId]);
}

// fecha_colecta: toda fila de LightData sale del listado de colectados.
const COLECTA = "2026-11-16T13:30:00.000Z"; // 16/11 10:30 en Argentina
async function filaLegacy(db, { nombre, origen = "MercadoLibre", tracking = mlId(), estado = "En camino al destinatario", estado_ml = "shipped", cp = "1414", fecha_colecta = COLECTA } = {}) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, nombre_destinatario,
                                direccion, cp, latitud, longitud, estado, estado_ml, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, $2, $3, $4, 'Ana Pérez', 'Corrientes 1234', $5, '-34.59', '-58.42', $6, $7, 'No', '1', $8)`,
    [id, tracking, origen, nombre, cp, estado, estado_ml, fecha_colecta]
  );
  const { rows } = await db.query(`SELECT * FROM legacy.envios WHERE lightdata_id = $1::bigint`, [id]);
  return rows[0];
}

async function refs(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT provider, external_id FROM public.delivery_external_refs WHERE delivery_id = $1 ORDER BY provider`, [deliveryId]);
  return rows.map((r) => `${r.provider}:${r.external_id}`);
}

async function excepcion(db, externalId) {
  const { rows } = await db.query(
    `SELECT reason, status, attempts FROM public.integration_exceptions WHERE external_id = $1 ORDER BY id`, [String(externalId)]);
  return rows;
}

/* ---------- alta ---------- */

test("un envío ML de tienda mapeada entra con la cuenta LightData, sin tracking y con sus dos referencias", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const fila = await filaLegacy(db, { nombre: t.nombre });

    const r = await importer.resolveForScan(poolOver(db), { did: fila.lightdata_id });
    assert.equal(r.created, true);

    const { rows } = await db.query(
      `SELECT d.store_id::int AS store_id, d.tracking, d.usuario_ml_id, d.tipo_envio, d.origen, a.provider,
              ds.status_ml, ds.ops_status, ds.collected_at::text AS collected_at, ds.collected_source
         FROM public.deliveries d JOIN public.account_data a ON a.id = d.account_id
         JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [r.deliveryId]);
    // El alta al escanear registra la colecta igual que el sincronizador.
    assert.deepEqual(rows[0], {
      store_id: t.id, tracking: null, usuario_ml_id: null, tipo_envio: "flex", origen: "LightData",
      provider: "lightdata", status_ml: "shipped", ops_status: "COLLECTED",
      collected_at: "2026-11-16 10:30:00", collected_source: "lightdata",
    });
    assert.deepEqual(await refs(db, r.deliveryId), [`lightdata:${fila.lightdata_id}`, `mercadolibre:${fila.numero_tracking}`]);

    // reescanear (por did o por el QR de ML) no crea otro
    const otra = await importer.resolveForScan(poolOver(db), { mlTracking: fila.numero_tracking });
    assert.deepEqual([otra.deliveryId, otra.created], [r.deliveryId, false]);
  })
);

test("la cuenta LightData de la tienda se crea una sola vez", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const a = await importer.resolveForScan(poolOver(db), { did: (await filaLegacy(db, { nombre: t.nombre })).lightdata_id });
    const b = await importer.resolveForScan(poolOver(db), { did: (await filaLegacy(db, { nombre: t.nombre })).lightdata_id });
    assert.notEqual(a.deliveryId, b.deliveryId);
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM public.store_has_accounts sha JOIN public.account_data a ON a.id = sha.account_id
        WHERE sha.store_id = $1 AND a.provider = 'lightdata'`, [t.id]);
    assert.equal(rows[0].n, 1);
  })
);

test("tienda sin mapear: no crea nada, deja la excepción y se resuelve al mapearla", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db, { mapear: false });
    const fila = await filaLegacy(db, { nombre: t.nombre });

    await assert.rejects(
      () => importer.resolveForScan(poolOver(db), { did: fila.lightdata_id }),
      (e) => e instanceof importer.LightdataScanError && e.code === "STORE_UNMAPPED" && e.statusCode === 422 && e.message.includes(t.nombre)
    );
    await assert.rejects(() => importer.resolveForScan(poolOver(db), { did: fila.lightdata_id }));
    assert.deepEqual(await excepcion(db, fila.lightdata_id), [{ reason: "STORE_UNMAPPED", status: "OPEN", attempts: 2 }]);
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM public.delivery_external_refs WHERE external_id = $1`, [String(fila.lightdata_id)]);
    assert.equal(rows[0].n, 0);

    await mapearTienda(db, t.nombre, t.id);
    const r = await importer.resolveForScan(poolOver(db), { did: fila.lightdata_id });
    assert.equal(r.created, true);
    assert.deepEqual(await excepcion(db, fila.lightdata_id), [{ reason: "STORE_UNMAPPED", status: "RESOLVED", attempts: 2 }]);
  })
);

test("un did que no está en Legacy: 404 claro y excepción anotada", { skip }, () =>
  tx(async (db) => {
    const fantasma = did();
    await assert.rejects(
      () => importer.resolveForScan(poolOver(db), { did: fantasma }),
      (e) => e.code === "LEGACY_NOT_FOUND" && e.statusCode === 404
    );
    assert.deepEqual(await excepcion(db, fantasma), [{ reason: "LEGACY_NOT_FOUND", status: "OPEN", attempts: 1 }]);
  })
);

test("un envío que ya entró por OAuth se vincula: no cambia de cuenta ni status_ml; registra la colecta (ENTERED → COLLECTED)", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const fila = await filaLegacy(db, { nombre: t.nombre, estado_ml: "delivered" });
    const acc = (await db.query(`INSERT INTO public.account_data (provider, display_name, ml_user_id) VALUES ('Mercadolibre','Cuenta ML', 123) RETURNING id::int AS id`)).rows[0].id;
    const oauth = (await db.query(
      `INSERT INTO public.deliveries (store_id, account_id, usuario_ml_id, tracking, tipo_envio, origen, codigo_postal)
       VALUES ($1, $2, 123, $3::bigint, 'flex', 'Mercadolibre', '1414') RETURNING id::int AS id`,
      [t.id, acc, fila.numero_tracking])).rows[0].id;
    await db.query(`INSERT INTO public.delivery_status (delivery_id, status_ml, updated_by) VALUES ($1, 'shipped', 'System')`, [oauth]);

    const r = await importer.resolveForScan(poolOver(db), { did: fila.lightdata_id });
    assert.deepEqual([r.deliveryId, r.created], [oauth, false]);
    // se le agregan las referencias (la de ML repite su tracking: queda la tabla completa)
    assert.deepEqual(await refs(db, oauth), [`lightdata:${fila.lightdata_id}`, `mercadolibre:${fila.numero_tracking}`]);
    const { rows } = await db.query(
      `SELECT d.account_id::int AS account_id, ds.status_ml, ds.ops_status, ds.collected_at::text AS collected_at FROM public.deliveries d
         JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [oauth]);
    assert.deepEqual(rows[0], { account_id: acc, status_ml: "shipped", ops_status: "COLLECTED", collected_at: "2026-11-16 10:30:00" },
      "LightData no gobierna lo que vino por OAuth (cuenta y status_ml), pero su colecta es un hecho operativo");
    assert.equal(await statusSync.refreshOne(db, oauth), null);
  })
);

/* ---------- estado ---------- */

test("LightData informa delivered: se cierra con su nombre y no se toca la estantería", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const fila = await filaLegacy(db, { nombre: t.nombre });
    const { deliveryId } = await importer.resolveForScan(poolOver(db), { did: fila.lightdata_id });

    await db.query(`UPDATE legacy.envios SET estado = 'Entregado', estado_ml = 'delivered' WHERE lightdata_id = $1::bigint`, [fila.lightdata_id]);
    const r = await statusSync.refreshOne(db, deliveryId);
    assert.deepEqual(r.closed, { from: "COLLECTED", to: "DELIVERED" });

    const ev = await ops.events(db, deliveryId);
    const last = ev[ev.length - 1];
    assert.equal(last.to_status, "DELIVERED");
    assert.equal(last.actor, "lightdata");
    assert.match(last.notes, /LightData informó delivered/);

    // una segunda pasada no hace nada
    const again = await statusSync.refreshOne(db, deliveryId);
    assert.deepEqual([again.changed, again.closed], [false, null]);
  })
);

test("un Directo se cierra con el estado de texto de LightData", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const fila = await filaLegacy(db, { nombre: t.nombre, origen: "Directo", tracking: null, estado_ml: null, estado: "En camino" });
    const { deliveryId } = await importer.resolveForScan(poolOver(db), { did: fila.lightdata_id });
    await db.query(`UPDATE legacy.envios SET estado = 'Entregado 2DA visita' WHERE lightdata_id = $1::bigint`, [fila.lightdata_id]);
    const r = await statusSync.refreshOne(db, deliveryId);
    assert.equal(r.closed.to, "DELIVERED");
  })
);

/* ---------- recepción: aviso Flex con el estado de LightData ---------- */

test("recepción: Flex de LightData que ML no muestra En camino avisa; en camino no", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const listo = await filaLegacy(db, { nombre: t.nombre, estado_ml: "ready_to_ship" });
    const enCamino = await filaLegacy(db, { nombre: t.nombre, estado_ml: "shipped" });

    const a = await importer.resolveForScan(poolOver(db), { did: listo.lightdata_id });
    const ra = await recv.receive(db, { deliveryId: a.deliveryId, actor: "picker1" });
    assert.equal(ra.flex.checked, true);
    assert.equal(ra.flex.status_ml, "ready_to_ship");
    assert.ok(ra.alerts.some((x) => x.code === "FLEX_NOT_SHIPPED"));
    assert.equal(ra.ops.to, "SHELVED");

    const b = await importer.resolveForScan(poolOver(db), { did: enCamino.lightdata_id });
    const rb = await recv.receive(db, { deliveryId: b.deliveryId, actor: "picker1" });
    assert.equal(rb.flex.ok, true);
    assert.ok(!rb.alerts.some((x) => x.code === "FLEX_NOT_SHIPPED"));

    // el estado de LightData no toca la custodia: sigue estanteado
    await db.query(`UPDATE legacy.envios SET estado_ml = 'shipped' WHERE lightdata_id = $1::bigint`, [listo.lightdata_id]);
    await statusSync.refreshOne(db, a.deliveryId);
    const { rows } = await db.query(`SELECT ops_status, status_ml, shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [a.deliveryId]);
    assert.equal(rows[0].ops_status, "SHELVED");
    assert.equal(rows[0].status_ml, "shipped");
    assert.notEqual(rows[0].shelf_id, null);
  })
);

/* ---------- etiquetas ---------- */

test("cola de etiquetas: un Directo de LightData no pide etiqueta Lynx; uno manual sí", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const fila = await filaLegacy(db, { nombre: t.nombre, origen: "Directo", tracking: null, estado_ml: null });
    const { deliveryId: deLightdata } = await importer.resolveForScan(poolOver(db), { did: fila.lightdata_id });
    const manual = (await db.query(
      `INSERT INTO public.deliveries (store_id, method, origen, tipo_envio, codigo_postal) VALUES ($1,'manual','particular','otro','1414') RETURNING id::int AS id`,
      [t.id])).rows[0].id;

    const { rows } = await db.query(
      `SELECT d.id::int AS id FROM public.deliveries d WHERE d.id = ANY($1::int[]) AND ${LYNX_LABEL_CANDIDATE} ORDER BY d.id`,
      [[deLightdata, manual]]);
    assert.deepEqual(rows.map((r) => r.id), [manual]);
  })
);

/* ---------- datos que no entran en Current (LightData 1633531) ---------- */

test("al escanear, un texto más largo que su columna entra recortado y queda el aviso, que reescanear no cierra", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const id = did();
    await db.query(
      `INSERT INTO legacy.envios (lightdata_id, origen, nombre_fantasia, nombre_destinatario,
                                  direccion, observaciones, cp, latitud, longitud, estado, turbo, bultos, fecha_colecta)
       VALUES ($1::bigint, 'Directo', $2, 'Ana Pérez', $3, $4, '1414', '-34.59', '-58.42', 'En camino', 'No', '1', $5)`,
      [id, t.nombre, "d".repeat(300), "o".repeat(300), COLECTA]
    );

    const r = await importer.resolveForScan(poolOver(db), { did: id });
    assert.equal(r.created, true);
    const { rows } = await db.query(
      `SELECT char_length(direccion) AS dir, char_length(comentario_destino) AS com FROM public.deliveries WHERE id = $1`, [r.deliveryId]);
    assert.deepEqual(rows[0], { dir: 255, com: 255 });
    assert.deepEqual(await excepcion(db, id), [{ reason: "FIELD_TRUNCATED", status: "OPEN", attempts: 1 }]);

    const otra = await importer.resolveForScan(poolOver(db), { did: id });
    assert.deepEqual([otra.deliveryId, otra.created], [r.deliveryId, false]);
    assert.deepEqual(await excepcion(db, id), [{ reason: "FIELD_TRUNCATED", status: "OPEN", attempts: 1 }]);
  })
);

/* ---------- concurrencia ---------- */

test("dos escaneos simultáneos del mismo envío crean uno solo", { skip }, async () => {
  const setup = await pool.connect();
  let t, fila;
  try {
    t = await tienda(setup);
    fila = await filaLegacy(setup, { nombre: t.nombre });
  } finally { setup.release(); }

  try {
    const [a, b] = await Promise.all([
      importer.resolveForScan(pool, { did: fila.lightdata_id }),
      importer.resolveForScan(pool, { mlTracking: fila.numero_tracking }),
    ]);
    assert.equal(a.deliveryId, b.deliveryId);
    assert.deepEqual([a.created, b.created].sort(), [false, true]);
    const { rows } = await pool.query(
      `SELECT count(DISTINCT delivery_id)::int AS n FROM public.delivery_external_refs WHERE external_id IN ($1, $2)`,
      [String(fila.lightdata_id), String(fila.numero_tracking)]);
    assert.equal(rows[0].n, 1);
  } finally {
    const ids = (await pool.query(
      `SELECT DISTINCT delivery_id FROM public.delivery_external_refs WHERE external_id IN ($1, $2)`,
      [String(fila.lightdata_id), String(fila.numero_tracking)])).rows.map((r) => r.delivery_id);
    await pool.query(`DELETE FROM public.delivery_external_refs WHERE delivery_id = ANY($1::int[])`, [ids]);
    await pool.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = ANY($1::int[])`, [ids]);
    await pool.query(`DELETE FROM public.delivery_financials WHERE delivery_id = ANY($1::int[])`, [ids]);
    await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = ANY($1::int[])`, [ids]);
    await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [ids]);
    await pool.query(`DELETE FROM public.integration_exceptions WHERE external_id IN ($1, $2)`, [String(fila.lightdata_id), String(fila.numero_tracking)]);
    const accs = (await pool.query(`SELECT account_id FROM public.store_has_accounts WHERE store_id = $1`, [t.id])).rows.map((r) => r.account_id);
    await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = $1`, [t.id]);
    await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::bigint[])`, [accs]);
    await pool.query(`DELETE FROM public.legacy_store_map WHERE store_id = $1`, [t.id]);
    await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [t.id]);
    await pool.query(`DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = $1::bigint`, [fila.lightdata_id]);
    await pool.query(`DELETE FROM legacy.envios WHERE lightdata_id = $1::bigint`, [fila.lightdata_id]);
  }
});
