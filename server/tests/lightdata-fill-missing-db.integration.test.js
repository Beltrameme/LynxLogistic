// Datos que LightData informa después del alta (fillMissing.js, recorrido
// #351): el sincronizador importó envíos cuya fila de Legacy todavía no tenía
// dirección; Legacy se completó y Current quedó vacío para siempre. Postgres
// REAL, cada prueba en BEGIN … ROLLBACK. Se saltea sin TEST_PG_HOST.

const test = require("node:test");
const assert = require("node:assert/strict");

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
test.after(async () => { if (pool) await pool.end(); });

const importer = require("../integrations/lightdata/importer");
const statusSync = require("../integrations/lightdata/statusSync");
const { fillMissing, fillableFields, TEXT_FIELDS } = require("../integrations/lightdata/fillMissing");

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

// syncAll abre una transacción por envío: acá, un savepoint de la de la prueba.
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
const quiet = { log() {}, error() {} };

async function tienda(db) {
  const nombre = `LD Fill ${uniq()}`;
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [nombre]);
  await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [nombre, rows[0].id]);
  return nombre;
}

// Fila de Legacy como la ve el sincronizador apenas LightData la informa: un
// Flex de ML sin comprador, dirección, CP ni coordenadas.
async function filaIncompleta(db, nombre) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, estado, estado_ml, turbo, bultos)
     VALUES ($1::bigint, $2, 'MercadoLibre', $3, 'En camino al destinatario', 'shipped', 'No', '1')`,
    [id, mlId(), nombre]
  );
  return id;
}

// LightData completa la fila más tarde.
const completar = (db, id, extra = {}) => db.query(
  `UPDATE legacy.envios SET nombre_destinatario = $2, tel_destinatario = $3, direccion = $4, cp = $5, localidad = $6,
          latitud = $7, longitud = $8 WHERE lightdata_id = $1::bigint`,
  [id, extra.nombre ?? "Ana Pérez", "1155550000", extra.direccion ?? "Corrientes 1234", extra.cp ?? "1824", "Lanús",
   extra.lat ?? "-34.70", extra.lng ?? "-58.39"]
);

const fila = async (db, id) => (await db.query(`SELECT * FROM legacy.envios WHERE lightdata_id = $1::bigint`, [id])).rows[0];
const envio = async (db, deliveryId) => (await db.query(
  `SELECT d.nombre_destinatario, d.telefono_destinatario, d.direccion, d.codigo_postal, d.localidad, d.postal_code_norm,
          d.delivery_latitude, d.delivery_longitude, ds.geo_status, ds.geo_source, d.xmin::text AS version
     FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [deliveryId])).rows[0];

async function importadoIncompleto(db) {
  const nombre = await tienda(db);
  const id = await filaIncompleta(db, nombre);
  const { deliveryId } = await importer.importLegacyRow(db, await fila(db, id));
  return { id, deliveryId };
}

test("importado sin dirección y completado después en LightData: la pasada lo completa y lo geolocaliza", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    const antes = await envio(db, deliveryId);
    assert.equal(antes.direccion, null);
    assert.equal(antes.geo_status, "pending");

    await completar(db, id);
    const out = await statusSync.syncAll(poolOver(db), { log: quiet });
    assert.ok(out.filled >= 1, JSON.stringify(out));

    const e = await envio(db, deliveryId);
    assert.deepEqual(
      [e.nombre_destinatario, e.telefono_destinatario, e.direccion, e.codigo_postal, e.localidad, e.postal_code_norm, e.delivery_latitude, e.delivery_longitude],
      ["Ana Pérez", "1155550000", "Corrientes 1234", "1824", "Lanús", "1824", -34.70, -58.39]
    );
    assert.equal(e.geo_status, "resolved");
    assert.equal(e.geo_source, "ml", "un Flex: las coordenadas son las de Mercado Libre que copia LightData");
  })
);

test("completar no toca estado, custodia, estantería ni asignación (el envío ya está en la calle, como en el #351)", { skip }, () =>
  tx(async (db) => {
    const ops = require("../current/delivery/opsService");
    const claims = require("../current/routes/claimService");
    const { id, deliveryId } = await importadoIncompleto(db);
    const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
    await ops.transition(db, deliveryId, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
    const u = (await db.query(`INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', 'T', $2, 'x', 'DRIVER') RETURNING id::int AS id`, [`fill_${uniq()}`, `fill_${uniq()}@test.local`])).rows[0].id;
    const driver = (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [u])).rows[0].id;
    await claims.claimDelivery(db, { driverId: driver, deliveryId, actor: "prueba" });

    const snap = async () => (await db.query(
      `SELECT ds.ops_status, ds.status, ds.status_ml, ds.shelf_id, d.driver_id,
              (SELECT json_agg(json_build_object('stop', rsd.route_stop_id, 'loaded', rsd.loaded_at, 'wh', rsd.load_warehouse_id,
                                                 'released', rsd.released_at, 'outcome', rsd.outcome) ORDER BY rsd.id)
                 FROM public.route_stop_deliveries rsd WHERE rsd.delivery_id = d.id) AS rsd,
              (SELECT count(*)::int FROM public.delivery_ops_events e WHERE e.delivery_id = d.id) AS events
         FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [deliveryId])).rows[0];
    const antes = await snap();
    await completar(db, id);
    const r = await fillMissing(db, deliveryId, await fila(db, id));
    assert.ok(r.filled.includes("direccion"));
    assert.deepEqual(await snap(), antes);
  })
);

test("idempotente: una segunda pasada no escribe nada", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    await completar(db, id);
    await statusSync.syncAll(poolOver(db), { log: quiet });
    const v1 = await envio(db, deliveryId);
    const again = await fillMissing(db, deliveryId, await fila(db, id));
    assert.deepEqual(again.filled, []);
    assert.equal((await envio(db, deliveryId)).version, v1.version, "la fila del envío no se reescribe");
  })
);

test("nunca pisa lo cargado en Current: completa solo lo vacío (también lo corregido a mano)", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    await db.query(`UPDATE public.deliveries SET direccion = 'Corregida 99', delivery_latitude = -34.60, delivery_longitude = -58.40 WHERE id = $1`, [deliveryId]);
    await completar(db, id, { direccion: "Otra 1", lat: "-34.99", lng: "-58.99" });
    const r = await fillMissing(db, deliveryId, await fila(db, id));
    assert.ok(!r.filled.includes("direccion") && !r.filled.includes("delivery_latitude"), JSON.stringify(r.filled));
    assert.ok(r.filled.includes("codigo_postal") && r.filled.includes("nombre_destinatario"));
    const e = await envio(db, deliveryId);
    assert.deepEqual([e.direccion, e.delivery_latitude, e.delivery_longitude, e.codigo_postal], ["Corregida 99", -34.60, -58.40, "1824"]);
  })
);

test("coordenadas de a par: con 0,0 en Current se completan las dos; sin coordenadas en Legacy no se inventan", { skip }, () =>
  tx(async (db) => {
    const a = await importadoIncompleto(db);
    await db.query(`UPDATE public.deliveries SET delivery_latitude = 0, delivery_longitude = 0 WHERE id = $1`, [a.deliveryId]);
    await completar(db, a.id);
    assert.ok((await fillMissing(db, a.deliveryId, await fila(db, a.id))).filled.includes("delivery_latitude"));
    const e = await envio(db, a.deliveryId);
    assert.deepEqual([e.delivery_latitude, e.delivery_longitude], [-34.70, -58.39]);

    const b = await importadoIncompleto(db);
    await completar(db, b.id, { lat: "0", lng: "" });
    await fillMissing(db, b.deliveryId, await fila(db, b.id));
    const eb = await envio(db, b.deliveryId);
    assert.deepEqual([eb.delivery_latitude, eb.delivery_longitude, eb.geo_status], [null, null, "pending"]);
    assert.equal(eb.direccion, "Corrientes 1234", "la dirección sí");
  })
);

test("lo que entró por OAuth (cuenta de ML) o no es de la cuenta LightData no se toca", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    await completar(db, id);
    await db.query(`UPDATE public.deliveries SET usuario_ml_id = 123456 WHERE id = $1`, [deliveryId]);
    assert.deepEqual((await fillMissing(db, deliveryId, await fila(db, id))).filled, []);
    assert.equal((await envio(db, deliveryId)).direccion, null);

    const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`Otra ${uniq()}`])).rows[0].id;
    const otro = (await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [store])).rows[0].id;
    assert.deepEqual((await fillMissing(db, otro, await fila(db, id))).filled, []);
  })
);

test("conteo sin escribir (fillableFields) = lo que el UPDATE completa, caso por caso", { skip }, () =>
  tx(async (db) => {
    const actual = async (deliveryId) => (await db.query(
      `SELECT ${TEXT_FIELDS.join(", ")}, delivery_latitude, delivery_longitude FROM public.deliveries WHERE id = $1`, [deliveryId])).rows[0];
    const casos = [
      async () => {},
      async (d) => db.query(`UPDATE public.deliveries SET direccion = 'Corregida 99', delivery_latitude = -34.6, delivery_longitude = -58.4 WHERE id = $1`, [d]),
      async (d) => db.query(`UPDATE public.deliveries SET delivery_latitude = 0, delivery_longitude = 0, codigo_postal = '  ' WHERE id = $1`, [d]),
    ];
    for (const [i, prep] of casos.entries()) {
      const { id, deliveryId } = await importadoIncompleto(db);
      await prep(deliveryId);
      await completar(db, id, i === 2 ? { lat: "0", lng: "" } : {});
      const row = await fila(db, id);
      const previsto = fillableFields(await actual(deliveryId), row);
      const { filled } = await fillMissing(db, deliveryId, row);
      assert.deepEqual([...filled].sort(), [...previsto].sort(), `caso ${i}`);
      assert.deepEqual(fillableFields(await actual(deliveryId), row), [], `caso ${i}: después no queda nada`);
    }
  })
);

test("la recepción (refreshOne) también completa; no crea envíos ni referencias", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    const refsAntes = (await db.query(`SELECT count(*)::int AS n FROM public.delivery_external_refs WHERE delivery_id = $1`, [deliveryId])).rows[0].n;
    const totalAntes = (await db.query(`SELECT count(*)::int AS n FROM public.deliveries`)).rows[0].n;
    await completar(db, id);
    const r = await statusSync.refreshOne(db, deliveryId);
    assert.ok(r.filled.includes("direccion"), JSON.stringify(r));
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.delivery_external_refs WHERE delivery_id = $1`, [deliveryId])).rows[0].n, refsAntes);
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM public.deliveries`)).rows[0].n, totalAntes);
  })
);

// 12-nov-2026: después de la entrega LightData pone en «observaciones» la nota
// del chofer («Recibió Fulano, DNI …»): completar no la copia al comentario
// (el alta sí copia el comentario: ahí es la indicación de la tienda).
test("completar no copia «observaciones» al comentario del destino", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    await completar(db, id);
    await db.query(`UPDATE legacy.envios SET observaciones = $2 WHERE lightdata_id = $1::bigint`, [id, "Recibió Juan Pérez, DNI 12345678"]);
    const r = await fillMissing(db, deliveryId, await fila(db, id));
    assert.ok(r.filled.includes("direccion"), JSON.stringify(r.filled));
    assert.ok(!r.filled.includes("comentario_destino"), JSON.stringify(r.filled));
    const { comentario_destino } = (await db.query(`SELECT comentario_destino FROM public.deliveries WHERE id = $1`, [deliveryId])).rows[0];
    assert.equal(comentario_destino, null);
  })
);

// Coordenadas de LightData fuera de Argentina: no se completan (el resto sí).
test("coordenadas fuera de Argentina no se completan; el conteo sin escribir dice lo mismo", { skip }, () =>
  tx(async (db) => {
    const { id, deliveryId } = await importadoIncompleto(db);
    await completar(db, id, { lat: "40.41", lng: "-3.70" });
    const row = await fila(db, id);
    const actual = (await db.query(`SELECT ${TEXT_FIELDS.join(", ")}, delivery_latitude, delivery_longitude FROM public.deliveries WHERE id = $1`, [deliveryId])).rows[0];
    assert.ok(!fillableFields(actual, row).includes("delivery_latitude"));
    const r = await fillMissing(db, deliveryId, row);
    assert.ok(r.filled.includes("direccion") && !r.filled.includes("delivery_latitude"), JSON.stringify(r.filled));
    const e = await envio(db, deliveryId);
    assert.deepEqual([e.delivery_latitude, e.delivery_longitude], [null, null]);
  })
);

// La pasada de estados entera (statusPass) no registra errores por envío: el
// 12-nov-2026 fallaba en cada uno con «applyLegacyRow is not defined».
test("la pasada de estados completa recorre los abiertos sin errores", { skip }, () =>
  tx(async (db) => {
    const { id } = await importadoIncompleto(db);
    await completar(db, id);
    const errores = [];
    const out = await statusSync.syncAll(poolOver(db), { log: { log() {}, error: (m) => errores.push(m) } });
    assert.equal(out.errors, 0, errores.join(" | "));
    assert.deepEqual(errores, []);
  })
);
