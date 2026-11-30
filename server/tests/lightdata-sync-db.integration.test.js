// Sincronizador LightData -> Current (etapa 2) contra un Postgres REAL.
// Cada prueba corre en una transacción que se deshace al final.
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
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const syncJob = require("../integrations/lightdata/syncJob");
const repo = require("../integrations/lightdata/repository");
const rules = require("../integrations/lightdata/rules");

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

// runOnce abre una transacción por envío: acá cada una es un savepoint de la
// transacción de la prueba.
function poolOver(db) {
  let n = 0;
  return {
    query: (s, p) => db.query(s, p),
    connect: async () => {
      const sp = `sp_${++n}`;
      return {
        query: (sql, params) => {
          if (sql === "BEGIN") return db.query(`SAVEPOINT ${sp}`);
          if (sql === "COMMIT") return db.query(`RELEASE SAVEPOINT ${sp}`);
          if (sql === "ROLLBACK") return db.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return db.query(sql, params);
        },
        release() {},
      };
    },
  };
}

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const did = () => String(700000000 + Math.floor(Math.random() * 99999999));
const mlId = () => String(45000000000 + Math.floor(Math.random() * 999999999));
const quiet = { log() {}, error() {} };

async function tienda(db, { mapear = true } = {}) {
  const nombre = `SYNC Tienda ${uniq()}`;
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [nombre]);
  if (mapear) await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [nombre, rows[0].id]);
  return { id: rows[0].id, nombre };
}

async function conOauth(db, storeId) {
  const acc = (await db.query(
    `INSERT INTO public.account_data (provider, display_name, auto_entry, active, ml_user_id) VALUES ('Mercadolibre','ML',TRUE,TRUE,$1) RETURNING id::int AS id`,
    [Number(mlId())])).rows[0].id;
  await db.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [storeId, acc]);
  await db.query(`INSERT INTO public.mercado_token (account_id, user_id, access_token, refresh_token, expires_at) VALUES ($1, $2, 'x', 'y', 0)`, [acc, Number(mlId())]);
  return acc;
}

// Inserta el envío en Legacy (el trigger anota la primera aparición en el
// historial) y lo devuelve como lo ve el sincronizador.
async function envio(db, { nombre, origen = "Directo", tracking = null, estado = "En camino", estado_ml = null, colectado = "2026-10-14 10:00:00" } = {}) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, nombre_destinatario,
                                direccion, cp, latitud, longitud, estado, estado_ml, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, $2, $3, $4, 'Ana', 'Corrientes 1234', '1414', '-34.59', '-58.42', $5, $6, 'No', '1', $7)`,
    [id, tracking, origen, nombre, estado, estado_ml, colectado]
  );
  const { rows } = await db.query(
    `SELECT e.*, (SELECT min(observed_at) FROM legacy.envios_estado_historial h WHERE h.lightdata_id = e.lightdata_id) AS first_seen_at
       FROM legacy.envios e WHERE e.lightdata_id = $1::bigint`, [id]);
  return rows[0];
}

async function decision(db, id) {
  const { rows } = await db.query(`SELECT mode, decision, delivery_id::int AS delivery_id FROM public.lightdata_current_sync WHERE lightdata_id = $1::bigint`, [String(id)]);
  return rows[0] ?? null;
}
async function refsCount(db, id) {
  const { rows } = await db.query(`SELECT count(*)::int AS n FROM public.delivery_external_refs WHERE provider = 'lightdata' AND external_id = $1`, [String(id)]);
  return rows[0].n;
}

test("on: un Directo de tienda mapeada entra colectado, con referencia y decisión registrada", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });
    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.equal(r.decision, "IMPORTED");
    const { rows } = await db.query(
      `SELECT ds.ops_status, d.tipo_envio, d.store_id::int AS store_id FROM public.deliveries d
         JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [r.deliveryId]);
    assert.deepEqual(rows[0], { ops_status: "COLLECTED", tipo_envio: "otro", store_id: t.id });
    const ev = await db.query(`SELECT actor, source FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY id DESC LIMIT 1`, [r.deliveryId]);
    assert.deepEqual(ev.rows[0], { actor: "lightdata", source: "system" });
    assert.deepEqual(await decision(db, e.lightdata_id), { mode: "on", decision: "IMPORTED", delivery_id: r.deliveryId });
  })
);

test("shadow: decide y registra, pero no crea nada", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });
    const r = await syncJob.processRow(db, e, { mode: "shadow" });
    assert.equal(r.decision, "IMPORTED");
    assert.equal(await refsCount(db, e.lightdata_id), 0);
    assert.deepEqual(await decision(db, e.lightdata_id), { mode: "shadow", decision: "IMPORTED", delivery_id: null });
  })
);

// Sin rescate: el comportamiento anterior (solo se anota la excepción).
const SIN_RESCATE = { recover: false, fallback: false };

test("ML de tienda con OAuth: espera; pasada la hora queda como excepción y no se crea (rescate apagado)", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped" });
    const ahora = new Date(new Date(e.first_seen_at).getTime() + 10 * 60000);
    assert.equal((await syncJob.processRow(db, e, { mode: "on", now: ahora })).decision, "WAITING_OAUTH");

    const tarde = new Date(new Date(e.first_seen_at).getTime() + 61 * 60000);
    assert.equal((await syncJob.processRow(db, e, { mode: "on", now: tarde, oauth: SIN_RESCATE })).decision, "OAUTH_PENDING");
    assert.equal(await refsCount(db, e.lightdata_id), 0);
    const exc = await db.query(`SELECT reason, status FROM public.integration_exceptions WHERE external_id = $1`, [String(e.lightdata_id)]);
    assert.deepEqual(exc.rows, [{ reason: "OAUTH_PENDING", status: "OPEN" }]);
  })
);

// Un envío ML de tienda con OAuth, ya pasada la hora de espera.
async function pendienteOauth(db) {
  const t = await tienda(db);
  const acc = await conOauth(db, t.id);
  const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped" });
  const tarde = new Date(new Date(e.first_seen_at).getTime() + 61 * 60000);
  const mlUser = (await db.query(`SELECT user_id::text AS u FROM public.mercado_token WHERE account_id = $1`, [acc])).rows[0].u;
  return { t, acc, e, tarde, mlUser };
}

async function exceptionStatus(db, e) {
  const { rows } = await db.query(`SELECT reason, status FROM public.integration_exceptions WHERE external_id = $1 ORDER BY id`, [String(e.lightdata_id)]);
  return rows;
}

test("OAUTH_PENDING ya no es final: se vuelve a evaluar; lo rescatado sí es final", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const pendiente = await envio(db, { nombre: t.nombre });
    await repo.recordSyncDecision(db, { lightdataId: pendiente.lightdata_id, mode: "on", decision: "OAUTH_PENDING" });
    const recuperado = await envio(db, { nombre: t.nombre });
    await repo.recordSyncDecision(db, { lightdataId: recuperado.lightdata_id, mode: "on", decision: "OAUTH_RECOVERED" });
    const importado = await envio(db, { nombre: t.nombre });
    await repo.recordSyncDecision(db, { lightdataId: importado.lightdata_id, mode: "on", decision: "OAUTH_FALLBACK" });

    const since = new Date(new Date(pendiente.first_seen_at).getTime() - 60000);
    const ids = (await repo.syncCandidates(db, { since, mode: "on", finals: rules.SYNC_FINAL, limit: 2000, now: new Date(pendiente.first_seen_at) }))
      .map((r) => String(r.lightdata_id));
    assert.ok(ids.includes(String(pendiente.lightdata_id)), "el OAUTH_PENDING se reintenta");
    assert.ok(!ids.includes(String(recuperado.lightdata_id)), "OAUTH_RECOVERED es final");
    assert.ok(!ids.includes(String(importado.lightdata_id)), "OAUTH_FALLBACK es final");
  })
);

test("rescate por Mercado Libre: lo que trae OAuth se vincula, sin crear otro ni cambiar de cuenta", { skip }, () =>
  tx(async (db) => {
    const { t, acc, e, tarde, mlUser } = await pendienteOauth(db);
    // ya había quedado pendiente en una pasada anterior
    assert.equal((await syncJob.processRow(db, e, { mode: "on", now: tarde, oauth: SIN_RESCATE })).decision, "OAUTH_PENDING");

    const llamadas = [];
    const recoverViaMl = async (userId, tracking) => {
      llamadas.push({ userId, tracking });
      const id = (await db.query(
        `INSERT INTO public.deliveries (store_id, account_id, usuario_ml_id, tracking, tipo_envio, origen)
         VALUES ($1, $2, 1, $3::bigint, 'flex', 'Mercadolibre') RETURNING id::int AS id`, [t.id, acc, tracking])).rows[0].id;
      await db.query(`INSERT INTO public.delivery_status (delivery_id, updated_by) VALUES ($1, 'System')`, [id]);
      return { success: true, delivery: id };
    };
    const r = await syncJob.processRow(db, e, { mode: "on", now: tarde, recoverViaMl, log: quiet });

    assert.equal(r.decision, "OAUTH_RECOVERED");
    assert.deepEqual(llamadas, [{ userId: mlUser, tracking: e.numero_tracking }], "pide el envío con el token de la tienda");
    const { rows } = await db.query(`SELECT account_id::int AS a, tracking::text AS tr FROM public.deliveries WHERE id = $1`, [r.deliveryId]);
    assert.deepEqual(rows[0], { a: acc, tr: e.numero_tracking }, "no cambia de cuenta");
    assert.equal(await refsCount(db, e.lightdata_id), 1, "se vincula con el did de LightData");
    const n = await db.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [t.id]);
    assert.equal(n.rows[0].n, 1, "no se creó un segundo envío");
    assert.deepEqual(await exceptionStatus(db, e), [{ reason: "OAUTH_PENDING", status: "RESOLVED" }]);
    assert.deepEqual(await decision(db, e.lightdata_id), { mode: "on", decision: "OAUTH_RECOVERED", delivery_id: r.deliveryId });
  })
);

test("rescate desde LightData: si ML no lo trae, entra con la cuenta LightData y no vuelve a crearse", { skip }, () =>
  tx(async (db) => {
    const { t, e, tarde } = await pendienteOauth(db);
    assert.equal((await syncJob.processRow(db, e, { mode: "on", now: tarde, oauth: SIN_RESCATE })).decision, "OAUTH_PENDING");
    assert.deepEqual(await exceptionStatus(db, e), [{ reason: "OAUTH_PENDING", status: "OPEN" }]);

    const recoverViaMl = async () => { throw new Error("ML no respondió"); };
    const r = await syncJob.processRow(db, e, { mode: "on", now: tarde, recoverViaMl, log: quiet });

    assert.equal(r.decision, "OAUTH_FALLBACK");
    const { rows } = await db.query(
      `SELECT a.provider, d.tracking, d.usuario_ml_id, ds.ops_status FROM public.deliveries d
         JOIN public.account_data a ON a.id = d.account_id
         JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [r.deliveryId]);
    assert.deepEqual(rows[0], { provider: "lightdata", tracking: null, usuario_ml_id: null, ops_status: "COLLECTED" });
    const refs = await db.query(`SELECT provider FROM public.delivery_external_refs WHERE delivery_id = $1 ORDER BY provider`, [r.deliveryId]);
    assert.deepEqual(refs.rows.map((x) => x.provider), ["lightdata", "mercadolibre"], "lleva el did y el número de ML");
    assert.deepEqual(await exceptionStatus(db, e), [{ reason: "OAUTH_PENDING", status: "RESOLVED" }]);
    assert.deepEqual(await decision(db, e.lightdata_id), { mode: "on", decision: "OAUTH_FALLBACK", delivery_id: r.deliveryId });

    // una segunda evaluación lo reconoce: vincula, no crea
    const otra = await syncJob.processRow(db, e, { mode: "on", now: tarde, recoverViaMl, log: quiet });
    assert.deepEqual([otra.decision, otra.deliveryId], ["LINKED", r.deliveryId]);
    const n = await db.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [t.id]);
    assert.equal(n.rows[0].n, 1);
  })
);

test("rescate en modo recover: si ML no lo trae queda OAUTH_PENDING, sin crear nada", { skip }, () =>
  tx(async (db) => {
    const { e, tarde } = await pendienteOauth(db);
    const recoverViaMl = async () => { throw new Error("ML no respondió"); };
    const r = await syncJob.processRow(db, e, { mode: "on", now: tarde, oauth: { recover: true, fallback: false }, recoverViaMl, log: quiet });
    assert.equal(r.decision, "OAUTH_PENDING");
    assert.equal(await refsCount(db, e.lightdata_id), 0);
    assert.deepEqual(await exceptionStatus(db, e), [{ reason: "OAUTH_PENDING", status: "OPEN" }]);
  })
);

test("shadow: un OAUTH_PENDING no dispara el rescate", { skip }, () =>
  tx(async (db) => {
    const { e, tarde } = await pendienteOauth(db);
    let llamado = false;
    const recoverViaMl = async () => { llamado = true; };
    const r = await syncJob.processRow(db, e, { mode: "shadow", now: tarde, recoverViaMl, log: quiet });
    assert.equal(r.decision, "OAUTH_PENDING");
    assert.equal(llamado, false);
    assert.equal(await refsCount(db, e.lightdata_id), 0);
  })
);

// Envío que entró por OAuth (alta en Lynx el 13, estado de ML «shipped»).
async function envioOauth(db, t, acc, tracking, { ops = "ENTERED" } = {}) {
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, account_id, usuario_ml_id, tracking, tipo_envio, origen)
     VALUES ($1, $2, 1, $3::bigint, 'flex', 'Mercadolibre') RETURNING id::int AS id`, [t.id, acc, tracking])).rows[0].id;
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, status, status_ml, fecha_wynflex, ops_status)
     VALUES ($1, 'System', 'En camino', 'shipped', '2026-10-13T09:00:00', $2)`, [id, ops]);
  return id;
}
const estadoCompleto = async (db, id) => (await db.query(
  `SELECT d.account_id::int AS account, ds.ops_status, ds.status, ds.status_ml, ds.fecha_wynflex::text AS fecha_wynflex,
          ds.collected_at::text AS collected_at, ds.collected_source
     FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [id])).rows[0];

test("OAuth + LightData: se vincula sin duplicar, conserva cuenta, alta y estado de ML; registra la colecta y pasa a COLLECTED", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped" });
    const oauth = await envioOauth(db, t, acc, e.numero_tracking);

    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.deepEqual([r.decision, r.deliveryId], ["LINKED", oauth]);
    assert.deepEqual(await estadoCompleto(db, oauth), {
      account: acc, ops_status: "COLLECTED", status: "En camino", status_ml: "shipped",
      fecha_wynflex: "2026-10-13 09:00:00", collected_at: "2026-10-14 10:00:00", collected_source: "lightdata",
    }, "Lynx: Colectado · ML: En camino; la fecha de alta original no cambia");
    assert.equal(await refsCount(db, e.lightdata_id), 1);
    const n = (await db.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE tracking = $1::bigint`, [e.numero_tracking])).rows[0].n;
    assert.equal(n, 1, "no se duplica");
    const ev = (await db.query(`SELECT source, actor FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'COLLECTED'`, [oauth])).rows;
    assert.deepEqual(ev, [{ source: "system", actor: "lightdata" }]);
  })
);

test("OAuth que ya avanzó (en depósito) + LightData: se registra la fecha de colecta pero el estado interno no retrocede", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped" });
    const oauth = await envioOauth(db, t, acc, e.numero_tracking, { ops: "ARRIVED_WAREHOUSE" });
    await syncJob.processRow(db, e, { mode: "on" });
    const s = await estadoCompleto(db, oauth);
    assert.deepEqual([s.ops_status, s.collected_at, s.status_ml], ["ARRIVED_WAREHOUSE", "2026-10-14 10:00:00", "shipped"]);
    const ev = (await db.query(`SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE delivery_id = $1`, [oauth])).rows[0].n;
    assert.equal(ev, 0, "no hubo transición");
  })
);

test("alta directa desde LightData: fecha de colecta real (ISO UTC → hora AR), distinta de la de sistema, y COLLECTED", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    // 01:30 UTC del 14 = 22:30 del 13 en Argentina.
    const e = await envio(db, { nombre: t.nombre, colectado: "2026-10-14T01:30:00.000Z" });
    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.equal(r.decision, "IMPORTED");
    const s = await estadoCompleto(db, r.deliveryId);
    assert.deepEqual([s.ops_status, s.collected_at, s.collected_source], ["COLLECTED", "2026-10-13 22:30:00", "lightdata"]);
    assert.notEqual(s.fecha_wynflex, s.collected_at, "la fecha de sistema es la del alta en Lynx, no la de colecta");
  })
);

test("terminal en LightData entra cerrado; sin tienda queda pendiente con excepción", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const estadoDe = async (id) => (await db.query(
      `SELECT ds.ops_status, ds.status FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];
    const entregado = await envio(db, { nombre: t.nombre, estado: "Entregado" });
    const r1 = await syncJob.processRow(db, entregado, { mode: "on" });
    assert.equal(r1.decision, "IMPORTED");
    assert.deepEqual(await estadoDe(r1.deliveryId), { ops_status: "DELIVERED", status: "Entregado" });
    assert.equal(await refsCount(db, entregado.lightdata_id), 1);
    const cancelado = await envio(db, { nombre: t.nombre, estado: "Cancelado", colectado: null });
    const r2 = await syncJob.processRow(db, cancelado, { mode: "on" });
    assert.equal(r2.decision, "IMPORTED");
    assert.equal((await estadoDe(r2.deliveryId)).ops_status, "CANCELLED", "sin colecta también cierra");
    const ml = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado: "Entregado", estado_ml: "delivered" });
    const r3 = await syncJob.processRow(db, ml, { mode: "on" });
    assert.equal(r3.decision, "IMPORTED");
    assert.equal((await estadoDe(r3.deliveryId)).ops_status, "DELIVERED");
    // Un abierto no se cierra por esto
    const abierto = await envio(db, { nombre: t.nombre });
    assert.equal((await estadoDe((await syncJob.processRow(db, abierto, { mode: "on" })).deliveryId)).ops_status, "COLLECTED");

    const sinMapa = await tienda(db, { mapear: false });
    const e = await envio(db, { nombre: sinMapa.nombre });
    assert.equal((await syncJob.processRow(db, e, { mode: "on" })).decision, "STORE_UNMAPPED");
    const exc = await db.query(`SELECT reason FROM public.integration_exceptions WHERE external_id = $1 AND status = 'OPEN'`, [String(e.lightdata_id)]);
    assert.deepEqual(exc.rows, [{ reason: "STORE_UNMAPPED" }]);
  })
);

test("candidatos: solo lo visto por primera vez después de activarse, sin repetir lo ya decidido", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const nuevo = await envio(db, { nombre: t.nombre });
    const viejo = await envio(db, { nombre: t.nombre });
    // `viejo` ya se había visto antes de la activación
    await db.query(
      `INSERT INTO legacy.envios_estado_historial (lightdata_id, estado, estado_ml, origen, fecha_estado, observed_at, source)
       VALUES ($1::bigint, 'Colectado', NULL, 'Directo', 'antes', NOW() - interval '2 hours', 'poller')`, [viejo.lightdata_id]);
    const decidido = await envio(db, { nombre: t.nombre });
    await repo.recordSyncDecision(db, { lightdataId: decidido.lightdata_id, mode: "on", decision: "IMPORTED" });
    const descartado = await envio(db, { nombre: t.nombre });
    await repo.recordSyncDecision(db, { lightdataId: descartado.lightdata_id, mode: "on", decision: "SKIPPED_TERMINAL" });
    const pendiente = await envio(db, { nombre: t.nombre });
    await repo.recordSyncDecision(db, { lightdataId: pendiente.lightdata_id, mode: "on", decision: "STORE_UNMAPPED" });

    const since = new Date(new Date(nuevo.first_seen_at).getTime() - 60000);
    const ids = (await repo.syncCandidates(db, { since, mode: "on", finals: rules.SYNC_FINAL, limit: 2000, now: new Date(nuevo.first_seen_at) }))
      .map((r) => String(r.lightdata_id));
    assert.ok(ids.includes(String(nuevo.lightdata_id)), "el nuevo entra");
    assert.ok(!ids.includes(String(viejo.lightdata_id)), "el visto antes de activar no entra");
    assert.ok(!ids.includes(String(decidido.lightdata_id)), "lo decidido no se repite");
    assert.ok(ids.includes(String(descartado.lightdata_id)), "lo que antes se descartaba por cerrado se reevalúa");

    // Un pendiente que ya salió de la ventana de lookbackDays se sigue
    // reintentando; uno resuelto, no.
    const lejos = new Date(new Date(nuevo.first_seen_at).getTime() + 10 * 24 * 60 * 60 * 1000);
    const tarde = (await repo.syncCandidates(db, { since, mode: "on", finals: rules.SYNC_FINAL, limit: 2000, now: lejos, lookbackDays: 3 }))
      .map((r) => String(r.lightdata_id));
    assert.ok(tarde.includes(String(pendiente.lightdata_id)), "lo pendiente se reintenta aunque haya pasado la ventana");
    assert.ok(!tarde.includes(String(nuevo.lightdata_id)), "lo nunca mirado fuera de la ventana no se busca en el historial");
    assert.ok(!tarde.includes(String(decidido.lightdata_id)), "lo resuelto no vuelve");
    assert.ok(!tarde.includes(String(viejo.lightdata_id)), "lo visto antes de activar tampoco");
    assert.ok(ids.includes(String(pendiente.lightdata_id)), "lo pendiente se reintenta");
    assert.ok(ids.indexOf(String(nuevo.lightdata_id)) < ids.indexOf(String(pendiente.lightdata_id)), "primero lo nunca mirado");
  })
);

test("una pasada completa: crea, registra el resultado y la segunda no repite", { skip }, () =>
  tx(async (db) => {
    await db.query(`DELETE FROM public.integration_sync_state WHERE name = 'lightdata'`);
    const p = poolOver(db);
    await repo.syncState(p, "lightdata", "on"); // activa: since = ahora
    const t = await tienda(db);
    const a = await envio(db, { nombre: t.nombre });
    const b = await envio(db, { nombre: t.nombre, estado: "Cancelado" });

    const r1 = await syncJob.runOnce(p, { mode: "on", now: new Date(new Date(a.first_seen_at).getTime() + 1000), log: quiet });
    assert.equal(r1.ran, true);
    assert.equal((await decision(db, a.lightdata_id)).decision, "IMPORTED");
    assert.equal((await decision(db, b.lightdata_id)).decision, "IMPORTED", "el cancelado entra cerrado");
    const st = (await db.query(`SELECT mode, last_result FROM public.integration_sync_state WHERE name = 'lightdata'`)).rows[0];
    assert.equal(st.mode, "on");
    assert.ok(st.last_result.counts.IMPORTED >= 1);

    const r2 = await syncJob.runOnce(p, { mode: "on", now: new Date(new Date(a.first_seen_at).getTime() + 2000), log: quiet });
    assert.equal(r2.counts.IMPORTED ?? 0, 0, "la segunda pasada no vuelve a crear");
    assert.equal(await refsCount(db, a.lightdata_id), 1);
  })
);

test("un pendiente que pasó la ventana de reintento entra igual en la pasada siguiente, una sola vez", { skip }, () =>
  tx(async (db) => {
    await db.query(`DELETE FROM public.integration_sync_state WHERE name = 'lightdata'`);
    const p = poolOver(db);
    await repo.syncState(p, "lightdata", "on");
    const { t, e, tarde } = await pendienteOauth(db);
    const r1 = await syncJob.runOnce(p, { mode: "on", now: tarde, oauth: SIN_RESCATE, log: quiet });
    assert.equal(r1.counts.OAUTH_PENDING, 1);
    const recoverViaMl = async () => { throw new Error("ML no respondió"); };
    const diezDias = new Date(tarde.getTime() + 10 * 24 * 60 * 60 * 1000);
    const r2 = await syncJob.runOnce(p, { mode: "on", now: diezDias, lookbackDays: 3, recoverViaMl, log: quiet });
    assert.equal(r2.counts.OAUTH_FALLBACK, 1, "diez días después sigue en la lista y se importa");
    const r3 = await syncJob.runOnce(p, { mode: "on", now: diezDias, lookbackDays: 3, recoverViaMl, log: quiet });
    assert.equal(r3.seen, 0, "resuelto, ya no vuelve");
    const n = await db.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [t.id]);
    assert.equal(n.rows[0].n, 1);
    assert.equal(await refsCount(db, e.lightdata_id), 1);
  })
);

test("cambiar de modo reinicia la activación: lo de la prueba en sombra no se trae al prender", { skip }, () =>
  tx(async (db) => {
    await db.query(`DELETE FROM public.integration_sync_state WHERE name = 'lightdata'`);
    const s1 = await repo.syncState(db, "lightdata", "shadow");
    const s2 = await repo.syncState(db, "lightdata", "shadow");
    assert.equal(String(s1.since), String(s2.since), "mismo modo: misma activación");
    await db.query(`UPDATE public.integration_sync_state SET since = since - interval '1 day' WHERE name = 'lightdata'`);
    const s3 = await repo.syncState(db, "lightdata", "on");
    assert.ok(new Date(s3.since) > new Date(new Date(s1.since).getTime() - 3600000), "al pasar a on, since vuelve a ahora");
  })
);

/* ---------- auditoría 14-oct ---------- */

const statusSync = require("../integrations/lightdata/statusSync");
const exceptionsRepo = require("../current/integrations/integrationExceptions");
const { accountBelongsToStore } = require("../current/delivery/intakeValidation");

test("estados: la pasada recorre todos los abiertos por tandas, no solo la primera", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const e = await envio(db, { nombre: t.nombre });
      ids.push({ did: e.lightdata_id, delivery: (await syncJob.processRow(db, e, { mode: "on" })).deliveryId });
    }
    await db.query(`UPDATE legacy.envios SET estado = 'Entregado' WHERE lightdata_id = ANY($1::bigint[])`, [ids.map((x) => String(x.did))]);
    await statusSync.syncAll(poolOver(db), { pageSize: 1, log: quiet });
    const { rows } = await db.query(
      `SELECT ops_status FROM public.delivery_status WHERE delivery_id = ANY($1::int[])`, [ids.map((x) => x.delivery)]);
    assert.deepEqual(rows.map((r) => r.ops_status), ["DELIVERED", "DELIVERED", "DELIVERED"]);
  })
);

test("estados: un abierto de hace más de 30 días ya no se relee", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });
    const id = (await syncJob.processRow(db, e, { mode: "on" })).deliveryId;
    await db.query(`UPDATE public.delivery_status SET fecha_wynflex = NOW() - INTERVAL '31 days' WHERE delivery_id = $1`, [id]);
    const rows = await repo.openImportedWithLegacy(db, { limit: 5000 });
    assert.equal(rows.some((r) => r.delivery_id === id), false);
  })
);

test("el aviso de un QR de ML escaneado antes de que LightData lo informara se cierra al entrar", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const ml = mlId();
    await exceptionsRepo.recordException(db, { provider: "mercadolibre", externalId: ml, reason: "LEGACY_NOT_FOUND" });
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: ml, estado_ml: "ready_to_ship" });
    assert.equal((await syncJob.processRow(db, e, { mode: "on" })).decision, "IMPORTED");
    const { rows } = await db.query(
      `SELECT status FROM public.integration_exceptions WHERE provider = 'mercadolibre' AND external_id = $1`, [ml]);
    assert.deepEqual(rows.map((r) => r.status), ["RESOLVED"]);
  })
);

test("la cuenta «LightData» no se ofrece para cargar envíos a mano", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await repo.lightdataAccountFor(db, t.id);
    assert.equal(await accountBelongsToStore(db, t.id, acc), false);
  })
);
/* ---------- datos que no entran en Current (LightData 1633531) ---------- */

test("textos más largos que su columna: entra recortado y queda FIELD_TRUNCATED abierta, sin el texto", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const id = did();
    // 12 caracteres (el camión es uno solo para Postgres) x 30 = 360; sin el
    // espacio final, que rules.text recorta, 359.
    const direccion = "Av. Señor 🚚 ".repeat(30);
    await db.query(
      `INSERT INTO legacy.envios (lightdata_id, origen, nombre_fantasia, nombre_destinatario, tel_destinatario,
                                  direccion, observaciones, cp, latitud, longitud, estado, turbo, bultos, fecha_colecta)
       VALUES ($1::bigint, 'Directo', $2, 'Ana', $3, $4, $5, '1414', '-34.59', '-58.42', 'En camino', 'No', '40000', '2026-10-14 10:00:00')`,
      [id, t.nombre, "11".repeat(30), direccion, "o".repeat(300)]
    );
    const e = (await db.query(
      `SELECT e.*, (SELECT min(observed_at) FROM legacy.envios_estado_historial h WHERE h.lightdata_id = e.lightdata_id) AS first_seen_at
         FROM legacy.envios e WHERE e.lightdata_id = $1::bigint`, [id])).rows[0];

    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.equal(r.decision, "IMPORTED");

    const { rows } = await db.query(
      `SELECT char_length(direccion) AS dir, char_length(comentario_destino) AS com,
              char_length(telefono_destinatario) AS tel, cantidad_bultos::int AS bultos, left(direccion, 12) AS inicio
         FROM public.deliveries WHERE id = $1`, [r.deliveryId]);
    assert.deepEqual(rows[0], { dir: 255, com: 255, tel: 40, bultos: 1, inicio: "Av. Señor 🚚 " });

    const exc = await db.query(
      `SELECT reason, status, detail FROM public.integration_exceptions WHERE external_id = $1`, [id]);
    assert.equal(exc.rows.length, 1);
    assert.deepEqual([exc.rows[0].reason, exc.rows[0].status], ["FIELD_TRUNCATED", "OPEN"]);
    assert.deepEqual(exc.rows[0].detail, {
      delivery_id: r.deliveryId, via: "sync",
      campos: [
        { campo: "telefono_destinatario", largo: 60, limite: 40 },
        { campo: "comentario_destino", largo: 300, limite: 255 },
        { campo: "direccion", largo: 359, limite: 255 },
        { campo: "cantidad_bultos", valor: "40000", limite: 32767 },
      ],
    });
  })
);

test("un dato que la base rechaza queda como DATA_INVALID y, después de 5 intentos, espera una hora", { skip }, () =>
  tx(async (db) => {
    await db.query(`DELETE FROM public.integration_sync_state WHERE name = 'lightdata'`);
    const p = poolOver(db);
    await repo.syncState(p, "lightdata", "on");
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });

    // Un error real de Postgres de la clase 22 (lo que daba bultos = 40000
    // en un SMALLINT), solo para este envío.
    const processRowImpl = async (c, row, o) => {
      if (String(row.lightdata_id) !== String(e.lightdata_id)) return syncJob.processRow(c, row, o);
      await c.query("SELECT $1::int::smallint", [40000]);
      return { decision: "IMPORTED", deliveryId: null };
    };
    const errores = [];
    const log = { log() {}, error: (m) => errores.push(String(m)) };

    for (let i = 1; i <= 5; i++) {
      const r = await syncJob.runOnce(p, { mode: "on", now: new Date(), log, processRowImpl });
      assert.equal(r.counts.ERROR, 1, `intento ${i}`);
    }
    const exc = await db.query(
      `SELECT reason, status, attempts, detail FROM public.integration_exceptions WHERE external_id = $1`, [String(e.lightdata_id)]);
    assert.equal(exc.rows.length, 1);
    assert.deepEqual([exc.rows[0].reason, exc.rows[0].status, exc.rows[0].attempts], ["DATA_INVALID", "OPEN", 5]);
    assert.equal(exc.rows[0].detail.code, "22003");
    assert.deepEqual(Object.keys(exc.rows[0].detail).sort(), ["code", "column", "constraint", "table"]);

    const r6 = await syncJob.runOnce(p, { mode: "on", now: new Date(), log, processRowImpl });
    assert.equal(r6.seen, 0, "dentro de la hora no se vuelve a tomar");

    const r7 = await syncJob.runOnce(p, { mode: "on", now: new Date(Date.now() + 61 * 60000), log, processRowImpl });
    assert.equal(r7.counts.ERROR, 1, "pasada la hora, se reintenta");

    const propios = errores.filter((m) => m.includes(String(e.lightdata_id)));
    assert.equal(propios.length, 3, "log en el intento 1, en el 5 y en el de la hora siguiente");
  })
);

test("fecha de colecta ilegible: entra COLLECTED sin fecha (no se inventa) y queda identificada en el Monitor, sin cerrarse sola", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre, colectado: "colectado ayer a la tarde" });
    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.equal(r.decision, "IMPORTED");
    const s = await estadoCompleto(db, r.deliveryId);
    assert.deepEqual([s.ops_status, s.collected_at, s.collected_source], ["COLLECTED", null, null]);
    const exc = (await db.query(
      `SELECT status, detail FROM public.integration_exceptions WHERE provider = 'lightdata' AND external_id = $1 AND reason = 'COLLECTION_DATE_UNREADABLE'`,
      [String(e.lightdata_id)])).rows;
    assert.equal(exc.length, 1);
    assert.equal(exc[0].status, "OPEN", "el alta exitosa no la cierra (no es auto-resoluble)");
    assert.deepEqual(exc[0].detail, { delivery_id: r.deliveryId, valor: "colectado ayer a la tarde", motivo: "ilegible" });
  })
);

const excFecha = async (db, e) => (await db.query(
  `SELECT status, detail FROM public.integration_exceptions WHERE provider = 'lightdata' AND external_id = $1 AND reason = 'COLLECTION_DATE_UNREADABLE'`,
  [String(e.lightdata_id)])).rows;

test("sin fecha_colecta: el envío del listado de colectados entra COLLECTED sin fecha (nunca la de sistema) y queda la excepción", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped", colectado: null });
    const oauth = await envioOauth(db, t, acc, e.numero_tracking);
    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.deepEqual([r.decision, r.deliveryId], ["LINKED", oauth]);
    const s = await estadoCompleto(db, oauth);
    assert.deepEqual([s.ops_status, s.collected_at, s.fecha_wynflex], ["COLLECTED", null, "2026-10-13 09:00:00"]);
    const exc = await excFecha(db, e);
    assert.deepEqual(exc.map((x) => [x.status, x.detail.motivo, x.detail.valor]), [["OPEN", "sin fecha", ""]]);
  })
);

test("fecha informada después por LightData: se completa en la pasada, sin duplicar ni mover el estado, y cierra la excepción", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped", colectado: "" });
    const oauth = await envioOauth(db, t, acc, e.numero_tracking);
    await syncJob.processRow(db, e, { mode: "on" });
    // El envío siguió su curso (llegó a depósito) y LightData completa la fecha.
    await db.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE' WHERE delivery_id = $1`, [oauth]);
    await db.query(`UPDATE legacy.envios SET fecha_colecta = '2026-10-14T13:00:00.000Z' WHERE lightdata_id = $1::bigint`, [e.lightdata_id]);

    const p = poolOver(db);
    assert.ok((await syncJob.completeCollectionDates(p, { log: quiet })) >= 1);
    const s = await estadoCompleto(db, oauth);
    assert.deepEqual([s.ops_status, s.collected_at, s.collected_source], ["ARRIVED_WAREHOUSE", "2026-10-14 10:00:00", "lightdata"]);
    assert.deepEqual((await excFecha(db, e)).map((x) => x.status), ["RESOLVED"]);
    assert.equal(await refsCount(db, e.lightdata_id), 1);
    // Otra pasada no hace nada más.
    await syncJob.completeCollectionDates(p, { log: quiet });
    const ev = (await db.query(`SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'COLLECTED'`, [oauth])).rows[0].n;
    assert.equal(ev, 1, "una sola transición a COLLECTED (la del vínculo)");
  })
);

test("envío ya entregado que aparece en LightData: recibe la fecha de colecta y sigue Entregado", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "delivered" });
    const oauth = await envioOauth(db, t, acc, e.numero_tracking, { ops: "DELIVERED" });
    const r = await syncJob.processRow(db, e, { mode: "on" });
    assert.deepEqual([r.decision, r.deliveryId], ["LINKED", oauth]);
    const s = await estadoCompleto(db, oauth);
    assert.deepEqual([s.ops_status, s.collected_at, s.status_ml], ["DELIVERED", "2026-10-14 10:00:00", "shipped"]);
  })
);

test("reprocesar la misma fila: idempotente (sin duplicar envío, referencias, eventos ni mover la fecha)", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const acc = await conOauth(db, t.id);
    const e = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: mlId(), estado_ml: "shipped" });
    const oauth = await envioOauth(db, t, acc, e.numero_tracking);
    const r1 = await syncJob.processRow(db, e, { mode: "on" });
    const antes = await estadoCompleto(db, oauth);
    const r2 = await syncJob.processRow(db, e, { mode: "on" });
    assert.deepEqual([r1.deliveryId, r2.deliveryId, r2.decision], [oauth, oauth, "LINKED"]);
    assert.deepEqual(await estadoCompleto(db, oauth), antes);
    assert.equal(await refsCount(db, e.lightdata_id), 1);
    const n = (await db.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE tracking = $1::bigint`, [e.numero_tracking])).rows[0].n;
    assert.equal(n, 1);
    const ev = (await db.query(`SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE delivery_id = $1`, [oauth])).rows[0].n;
    assert.equal(ev, 1, "un solo evento (ENTERED → COLLECTED)");
  })
);
