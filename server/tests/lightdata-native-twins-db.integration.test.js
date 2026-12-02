// Conciliación de nativos con su gemelo de LightData (nativeTwin.js) sobre
// Postgres REAL: vincula, copia el estado paso a paso por opsService y deja
// el gemelo y la identidad nativa como estaban. Cada prueba en BEGIN …
// ROLLBACK. Se saltea sin TEST_PG_HOST.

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

const tw = require("../integrations/lightdata/nativeTwin");
const { cancelByStore, CancelError } = require("../current/delivery/cancelService");
const statusSync = require("../integrations/lightdata/statusSync");
const { NATIVE_DELIVERY_SQL } = require("../current/delivery/nativeDelivery");
const { publicStatusOf } = require("../current/delivery/publicStatus");

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    try { await client.query("ROLLBACK"); } catch { /* conexión rota */ }
    client.release();
  }
}

// Las pasadas abren una transacción por envío: acá, un savepoint de la de la prueba.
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
const did = () => String(900000000 + Math.floor(Math.random() * 99999999));
// Teléfono propio de cada prueba: el dump trae envíos reales y no tienen que
// cruzarse con estos.
const tel = () => `11${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
const quiet = { log() {}, error() {} };

async function tienda(db) {
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`NAT-TWIN ${uniq()}`]);
  return rows[0].id;
}

async function nativo(db, storeId, { phone, nombre = "Ana Pérez", cp = "1405" }) {
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (store_id, method, nombre_destinatario, telefono_destinatario, direccion, codigo_postal, postal_code_norm, cantidad_bultos, external_reference)
     VALUES ($1, 'external', $2, $3, 'Corrientes 1234', $4, $6, 1, $5) RETURNING id::int AS id`,
    [storeId, nombre, phone, cp, uniq().slice(-6), cp]
  );
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status) VALUES ($1, NOW(), 'ENTERED')`, [rows[0].id]);
  return rows[0].id;
}

// El gemelo como lo deja el sincronizador: envío lightdata de la misma tienda,
// referencia externa y su fila de Legacy.
async function gemelo(db, storeId, { phone, nombre = "Ana Pérez", cp = "1405", estado = "En camino", fechaEstado = null }) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, nombre_destinatario, tel_destinatario, cp, estado, fecha_colecta, fecha_estado)
     VALUES ($1::bigint, 'particular', 'Directo', 'NAT-TWIN', $2, $3, $4, $5, '2026-11-26T17:34:27.000Z', $6)`,
    [id, nombre, phone, cp, estado, fechaEstado]
  );
  const { rows } = await db.query(
    `INSERT INTO public.deliveries (store_id, method, nombre_destinatario, telefono_destinatario, direccion, codigo_postal, postal_code_norm, cantidad_bultos)
     VALUES ($1, 'lightdata', $2, $3, 'Corrientes 1234', $4, $5, 1) RETURNING id::int AS id`,
    [storeId, nombre, phone, cp, cp]
  );
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status) VALUES ($1, NOW(), 'COLLECTED')`, [rows[0].id]);
  await db.query(`INSERT INTO public.delivery_external_refs (delivery_id, provider, external_id) VALUES ($1, 'lightdata', $2)`, [rows[0].id, id]);
  return { id: rows[0].id, did: id };
}

const estadoDe = async (db, id) => (await db.query(
  `SELECT ds.ops_status, ds.status, ds.label_printed_at, ds.completed_at,
          (SELECT json_agg(json_build_object('from', e.from_status, 'to', e.to_status, 'source', e.source, 'actor', e.actor, 'notes', e.notes) ORDER BY e.id)
             FROM public.delivery_ops_events e WHERE e.delivery_id = ds.delivery_id) AS eventos,
          (SELECT count(*)::int FROM public.delivery_webhook_pending w WHERE w.delivery_id = ds.delivery_id) AS webhooks,
          (SELECT ${NATIVE_DELIVERY_SQL} FROM public.deliveries d WHERE d.id = ds.delivery_id) AS nativo
     FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];

const vinculo = async (db, id) => (await db.query(`SELECT * FROM public.native_lightdata_links WHERE delivery_id = $1`, [id])).rows[0];

test("vincula el nativo con su gemelo y le copia «En camino» paso a paso; el gemelo no cambia", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    const g = await gemelo(db, store, { phone });
    const gAntes = await estadoDe(db, g.id);
    const statusAntes = (await estadoDe(db, n)).status;

    const link = await tw.linkPass(poolOver(db), { log: quiet });
    assert.ok(link.linked >= 1, JSON.stringify(link));
    const v = await vinculo(db, n);
    assert.equal(v.twin_delivery_id, String(g.id));
    assert.equal(v.lightdata_id, g.did);
    assert.equal(v.match_rule, "telefono+cp");

    await tw.mirrorPass(poolOver(db), { log: quiet });
    const e = await estadoDe(db, n);
    assert.equal(e.ops_status, "OUT_FOR_DELIVERY");
    assert.equal(e.status, statusAntes, "no copia el texto de LightData al status que expone la API");
    assert.equal((await vinculo(db, n)).last_estado, "En camino", "lo que dice LightData queda en el vínculo");
    assert.deepEqual(e.eventos.map((x) => [x.from, x.to, x.source, x.actor]),
      [["ENTERED", "COLLECTED", "system", "lightdata"], ["COLLECTED", "OUT_FOR_DELIVERY", "system", "lightdata"]]);
    assert.match(e.eventos[0].notes, new RegExp(`LightData ${g.did}`));
    assert.ok(e.webhooks >= 1, "encola el recálculo de webhooks");
    assert.equal(publicStatusOf(e.ops_status, e.label_printed_at, false), "OUT_FOR_DELIVERY");
    assert.equal(e.nativo, true, "sigue siendo nativo: no se le agregó la referencia de LightData");

    assert.deepEqual(await estadoDe(db, g.id), gAntes, "el gemelo queda igual");
  })
);

test("LightData informa Entregado: el nativo se entrega; otra pasada no hace nada", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    const g = await gemelo(db, store, { phone });
    await tw.linkPass(poolOver(db), { log: quiet });
    await tw.mirrorPass(poolOver(db), { log: quiet });

    await db.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-11-27T20:58:32.000Z' WHERE lightdata_id = $1::bigint`, [g.did]);
    await tw.mirrorPass(poolOver(db), { log: quiet });
    const e = await estadoDe(db, n);
    assert.equal(e.ops_status, "DELIVERED");
    const fecha = (await db.query(`SELECT (completed_at AT TIME ZONE current_setting('TimeZone'))::timestamptz AS f, completed_at FROM public.delivery_status WHERE delivery_id = $1`, [n])).rows[0];
    assert.ok(fecha.completed_at, "carga la fecha de entrega");
    assert.equal(new Date(fecha.f).toISOString(), "2026-11-27T20:58:32.000Z", "la que informa LightData");
    assert.equal(e.eventos.length, 3);

    await tw.linkPass(poolOver(db), { log: quiet });
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.equal((await estadoDe(db, n)).eventos.length, 3, "idempotente");
    assert.equal((await db.query(`SELECT count(*)::int AS c FROM public.native_lightdata_links WHERE delivery_id = $1`, [n])).rows[0].c, 1);
  })
);

test("datos distintos entre los dos lados: vincula por nombre + teléfono (el 9 de adelante)", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone: `9${phone}`, nombre: "Federico Leonel Fleitas", cp: "1437" });
    await gemelo(db, store, { phone, nombre: "federico leonel fleitas", cp: "1436" });
    await tw.linkPass(poolOver(db), { log: quiet });
    assert.equal((await vinculo(db, n))?.match_rule, "nombre+telefono|cp");
  })
);

test("dos gemelos posibles: no vincula ni mueve nada", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    await gemelo(db, store, { phone });
    await gemelo(db, store, { phone });
    const link = await tw.linkPass(poolOver(db), { log: quiet });
    assert.ok(link.ambiguous >= 1);
    assert.equal(await vinculo(db, n), undefined);
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.equal((await estadoDe(db, n)).ops_status, "ENTERED");
  })
);

test("un nativo que ya se opera en Lynx (en estantería) no se toca", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    await gemelo(db, store, { phone, estado: "Entregado" });
    await tw.linkPass(poolOver(db), { log: quiet });
    const shelf = (await db.query(`SELECT id FROM public.warehouse_shelves ORDER BY id LIMIT 1`)).rows[0];
    if (!shelf) return; // la base no trae estanterías
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2 WHERE delivery_id = $1`, [n, shelf.id]);
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.equal((await estadoDe(db, n)).ops_status, "ENTERED");
  })
);

test("la pasada de estados de LightData la incluye, y con LIGHTDATA_NATIVE_TWINS=off no hace nada", { skip }, () =>
  tx(async (db) => {
    assert.deepEqual(await tw.twinsPass(poolOver(db), { log: quiet, env: { LIGHTDATA_NATIVE_TWINS: "off" } }), { disabled: true });
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    await gemelo(db, store, { phone });
    const r = await tw.twinsPass(poolOver(db), { log: quiet, env: {} });
    assert.ok(r.link.linked >= 1 && r.mirror.moved >= 1, JSON.stringify(r));
    assert.equal((await estadoDe(db, n)).ops_status, "OUT_FOR_DELIVERY");
    assert.equal(typeof statusSync.statusPass, "function");
  })
);

test("desvincular: deja de copiar estado y el par no se vuelve a armar solo", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    const g = await gemelo(db, store, { phone, estado: "Retirado" });
    await tw.linkPass(poolOver(db), { log: quiet });
    assert.equal(await tw.unlink(db, n, { by: "coord", reason: "No era este pedido" }), true);
    assert.equal(await tw.unlink(db, n, { by: "coord", reason: "otra vez" }), false, "una sola vez");
    await db.query(`UPDATE legacy.envios SET estado = 'Entregado' WHERE lightdata_id = $1::bigint`, [g.did]);
    await tw.linkPass(poolOver(db), { log: quiet });
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.equal((await estadoDe(db, n)).ops_status, "ENTERED");
    const v = await vinculo(db, n);
    assert.ok(v.unlinked_at);
    assert.equal(v.unlink_reason, "No era este pedido");
  })
);

test("cancelar por API: bloqueado si LightData ya lo tiene (vinculado o con gemelo sin conciliar); sin gemelo, se cancela", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const pool = poolOver(db);
    const p1 = tel();
    const vinculado = await nativo(db, store, { phone: p1 });
    await gemelo(db, store, { phone: p1 });
    await tw.linkPass(pool, { log: quiet });
    await assert.rejects(cancelByStore(pool, vinculado, store, { actor: "api" }), (e) => e instanceof CancelError && e.statusCode === 409);

    const p2 = tel();
    const sinConciliar = await nativo(db, store, { phone: p2 });
    await gemelo(db, store, { phone: p2 });
    await assert.rejects(cancelByStore(pool, sinConciliar, store, { actor: "api" }), (e) => e instanceof CancelError && e.statusCode === 409);
    assert.equal((await estadoDe(db, sinConciliar)).ops_status, "ENTERED");

    const libre = await nativo(db, store, { phone: tel(), nombre: "Otro Cliente", cp: "1000" });
    await cancelByStore(pool, libre, store, { actor: "api" });
    assert.equal((await estadoDe(db, libre)).ops_status, "CANCELLED");
  })
);

test("un pedido cerrado a mano del mismo cliente impide vincular su gemelo al pedido abierto", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const cerrado = await nativo(db, store, { phone });
    await db.query(`UPDATE public.delivery_status SET ops_status = 'DELIVERED' WHERE delivery_id = $1`, [cerrado]);
    const abierto = await nativo(db, store, { phone });
    await gemelo(db, store, { phone });
    const r = await tw.linkPass(poolOver(db), { log: quiet });
    assert.ok(r.ambiguous >= 1, JSON.stringify(r));
    assert.equal(await vinculo(db, abierto), undefined);
  })
);

/* ---------- fechas y chofer para la API externa ---------- */

const trace = require("../current/delivery/deliveryTrace");
const fs = require("node:fs");
const path = require("node:path");

const fechas = async (db, id) => {
  const r = (await db.query(
    `SELECT (pickup_at AT TIME ZONE current_setting('TimeZone'))::timestamptz AS pickup,
            (assigned_at AT TIME ZONE current_setting('TimeZone'))::timestamptz AS assigned,
            (completed_at AT TIME ZONE current_setting('TimeZone'))::timestamptz AS completed
       FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
  const iso = (v) => (v ? new Date(v).toISOString() : null);
  return { pickup: iso(r.pickup), assigned: iso(r.assigned), completed: iso(r.completed) };
};

const historial = (db, lightdataId, estado, fechaEstado) => db.query(
  `INSERT INTO legacy.envios_estado_historial (lightdata_id, estado, origen, fecha_estado, source) VALUES ($1::bigint, $2, 'Directo', $3, 'poller')`,
  [lightdataId, estado, fechaEstado]
);

const choferTrace = async (db, id) => trace.driverName((await db.query(
  `SELECT ds.ops_status, ${trace.TRACE_DRIVER_COLUMNS}
     FROM public.deliveries d
     LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
     ${trace.TRACE_DRIVER_JOIN}
    WHERE d.id = $1`, [id])).rows[0]);

async function chofer(db, { firstName, lastName = "Medina", lightdataUsername = null }) {
  const u = uniq();
  const { rows } = await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, $2, $3, $4, 'x', 'DRIVER') RETURNING id`,
    [`trace${u}`, firstName, lastName, `trace${u}@example.com`]
  );
  const d = await db.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1, $2) RETURNING id::int AS id`, [rows[0].id, lightdataUsername]);
  return d.rows[0].id;
}

test("copia las fechas de LightData: retiro, salida a reparto (primer «En camino») y entrega", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    const g = await gemelo(db, store, { phone, fechaEstado: "2026-11-27T13:10:00.000Z" });
    // El «En camino» de las 13:10 ya lo dejó en el historial el trigger de
    // legacy.envios al insertar el gemelo; después hubo una visita fallida.
    await historial(db, g.did, "Retirado", "2026-11-26T17:34:27.000Z");
    await db.query(`UPDATE legacy.envios SET estado = 'Nadie', fecha_estado = '2026-11-27T16:00:00.000Z' WHERE lightdata_id = $1::bigint`, [g.did]);
    await tw.linkPass(poolOver(db), { log: quiet });
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.deepEqual(await fechas(db, n), { pickup: "2026-11-26T17:34:27.000Z", assigned: "2026-11-27T13:10:00.000Z", completed: null });

    await db.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-11-27T20:58:32.000Z' WHERE lightdata_id = $1::bigint`, [g.did]);
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.deepEqual(await fechas(db, n),
      { pickup: "2026-11-26T17:34:27.000Z", assigned: "2026-11-27T13:10:00.000Z", completed: "2026-11-27T20:58:32.000Z" });
  })
);

test("entregado de una sola pasada y sin «En camino»: la salida a reparto no queda después de la entrega", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    await gemelo(db, store, { phone, estado: "Entregado", fechaEstado: "2026-11-27T20:58:32.000Z" });
    await tw.linkPass(poolOver(db), { log: quiet });
    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.equal((await estadoDe(db, n)).ops_status, "DELIVERED");
    assert.deepEqual(await fechas(db, n),
      { pickup: "2026-11-26T17:34:27.000Z", assigned: "2026-11-27T20:58:32.000Z", completed: "2026-11-27T20:58:32.000Z" });
  })
);

test("la migración completa las fechas de los envíos ya copiados, sin pisar las cargadas", { skip }, () =>
  tx(async (db) => {
    const sql = fs.readFileSync(path.join(__dirname, "../migration"), "utf8");
    const desde = sql.indexOf("DO $$", sql.indexOf("-- API externa: fechas de retiro y de salida a reparto"));
    const bloque = sql.slice(desde, sql.indexOf("END $$;", desde) + "END $$;".length);
    assert.ok(desde > 0 && bloque.includes("pickup_at"), "el bloque está en server/migration");

    const store = await tienda(db);
    const [p1, p2] = [tel(), tel()];
    const conHistorial = await nativo(db, store, { phone: p1 });
    const g1 = await gemelo(db, store, { phone: p1, estado: "Entregado", fechaEstado: "2026-11-27T20:58:32.000Z" });
    await historial(db, g1.did, "En camino", "2026-11-27T13:10:00.000Z");
    const sinHistorial = await nativo(db, store, { phone: p2, nombre: "Luis Gómez", cp: "1406" });
    await gemelo(db, store, { phone: p2, nombre: "Luis Gómez", cp: "1406", estado: "Entregado", fechaEstado: "2026-11-27T21:00:00.000Z" });
    await tw.linkPass(poolOver(db), { log: quiet });
    await tw.mirrorPass(poolOver(db), { log: quiet });
    // Como quedaron los envíos copiados antes de este cambio.
    await db.query(`UPDATE public.delivery_status SET pickup_at = NULL, assigned_at = NULL WHERE delivery_id = ANY($1::int[])`, [[conHistorial, sinHistorial]]);
    await db.query(`UPDATE public.delivery_ops_events SET at = '2026-11-27 18:05:00' WHERE delivery_id = $1 AND to_status = 'OUT_FOR_DELIVERY'`, [sinHistorial]);

    await db.query(bloque);
    const a = await fechas(db, conHistorial);
    assert.equal(a.pickup, "2026-11-26T17:34:27.000Z");
    assert.equal(a.assigned, "2026-11-27T13:10:00.000Z", "el primer «En camino» de LightData");
    assert.equal(a.completed, "2026-11-27T20:58:32.000Z", "no toca la entrega");
    const b = (await db.query(`SELECT assigned_at::text AS a FROM public.delivery_status WHERE delivery_id = $1`, [sinHistorial])).rows[0];
    assert.equal(b.a, "2026-11-27 18:05:00", "sin «En camino»: el momento en que Lynx copió «en reparto»");

    await db.query(`UPDATE public.delivery_status SET pickup_at = '2026-01-01 10:00:00' WHERE delivery_id = $1`, [conHistorial]);
    await db.query(bloque);
    assert.equal((await db.query(`SELECT pickup_at::text AS p FROM public.delivery_status WHERE delivery_id = $1`, [conHistorial])).rows[0].p,
      "2026-01-01 10:00:00", "otra corrida no pisa lo cargado");
  })
);

test("chofer para la API: el cadete de LightData se resuelve al chofer de Lynx (usuario principal o alias) y sale solo el nombre de pila", { skip }, () =>
  tx(async (db) => {
    const store = await tienda(db);
    const phone = tel();
    const n = await nativo(db, store, { phone });
    const g = await gemelo(db, store, { phone });
    const usuario = `sebastianmedina${uniq()}`;
    await chofer(db, { firstName: "SEBASTIAN", lightdataUsername: usuario });
    await db.query(`UPDATE legacy.envios SET cadete = $2 WHERE lightdata_id = $1::bigint`, [g.did, ` ${usuario.toUpperCase()} `]);
    await tw.linkPass(poolOver(db), { log: quiet });
    assert.equal(await choferTrace(db, n), null, "todavía no salió a reparto");

    await tw.mirrorPass(poolOver(db), { log: quiet });
    assert.equal(await choferTrace(db, n), "Sebastian");

    const alias = `jsanchez${uniq()}`;
    const otro = await chofer(db, { firstName: "juan carlos", lastName: "Sánchez" });
    await db.query(`INSERT INTO public.driver_legacy_alias (driver_id, lightdata_username) VALUES ($1, $2)`, [otro, alias]);
    await db.query(`UPDATE legacy.envios SET cadete = $2 WHERE lightdata_id = $1::bigint`, [g.did, alias]);
    assert.equal(await choferTrace(db, n), "Juan", "por alias");

    await db.query(`UPDATE legacy.envios SET cadete = $2 WHERE lightdata_id = $1::bigint`, [g.did, `sinchofer${uniq()}`]);
    assert.equal(await choferTrace(db, n), null, "un usuario de LightData sin chofer de Lynx no se muestra");

    await db.query(`UPDATE legacy.envios SET cadete = $2 WHERE lightdata_id = $1::bigint`, [g.did, usuario]);
    await tw.unlink(db, n, { by: "prueba", reason: "prueba" });
    assert.equal(await choferTrace(db, n), null, "desvinculado: deja de informar el chofer de LightData");
  })
);
