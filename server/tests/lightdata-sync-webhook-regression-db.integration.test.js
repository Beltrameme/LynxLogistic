// Fase 8.1: regresión puntual pedida por la auditoría de integración --
// confirmar que, DESPUÉS de fusionar Backend principal (que envuelve
// applyLegacyStatus en applyLegacyRow, ver fix/asignacion-efectiva-paradas),
// statusSync.syncAll y statusSync.refreshOne siguen generando el evento
// público (webhook_events) cuando corresponde. El hook de Fase 5 vive
// DENTRO de applyLegacyStatus (enqueueWebhookRecompute); applyLegacyRow lo
// envuelve sin tocarlo -- esta prueba ejercita la composición real, no solo
// que compile.
//
//   TEST_PG_HOST=... TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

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
const statusSync = require("../integrations/lightdata/statusSync");
const webhookEvents = require("../current/delivery/webhookEvents");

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

// Mismo envoltorio que lightdata-sync-db.integration.test.js: BEGIN/COMMIT/
// ROLLBACK de la "pool" falsa se traducen a savepoints de la transacción de
// la prueba, para poder usar syncAll/processPendingRecomputes (que esperan
// un Pool real) sin salir de la transacción que se deshace al final.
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

async function tienda(db) {
  const nombre = `SYNCWH Tienda ${uniq()}`;
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [nombre]);
  await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [nombre, rows[0].id]);
  return { id: rows[0].id, nombre };
}

async function envio(db, { nombre, estado = "En camino" } = {}) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, origen, nombre_fantasia, nombre_destinatario,
                                direccion, cp, latitud, longitud, estado, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, 'Directo', $2, 'Ana', 'Corrientes 1234', '1414', '-34.59', '-58.42', $3, 'No', '1', '2026-10-14 10:00:00')`,
    [id, nombre, estado]
  );
  const { rows } = await db.query(`SELECT * FROM legacy.envios WHERE lightdata_id = $1::bigint`, [id]);
  return rows[0];
}

async function webhookEventsFor(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT event_type, public_status, previous_public_status FROM public.webhook_events
      WHERE delivery_id = $1 ORDER BY id ASC`,
    [deliveryId]
  );
  return rows;
}

test("statusSync.syncAll: un cierre vía LightData sigue encolando y emitiendo delivery.delivered", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });
    const imported = await syncJob.processRow(db, e, { mode: "on" });
    assert.equal(imported.decision, "IMPORTED");
    const deliveryId = imported.deliveryId;

    // La importación en sí ya deja un delivery.created pendiente de drenar
    // (ver webhookQueue en la creación) -- lo drenamos primero para que la
    // transición que de verdad importa en esta prueba (Entregado) quede
    // sola y sea inequívoca.
    await webhookEvents.processPendingRecomputes(poolOver(db));
    const antes = await webhookEventsFor(db, deliveryId);
    assert.ok(antes.some((r) => r.event_type === "delivery.created"), "la creación ya generó su propio evento");

    await db.query(`UPDATE legacy.envios SET estado = 'Entregado' WHERE lightdata_id = $1::bigint`, [e.lightdata_id]);
    const result = await statusSync.syncAll(poolOver(db), { pageSize: 50, log: { log() {}, error() {} } });
    assert.equal(result.changed, 1, "syncAll detectó el cambio de estado real");

    const pendiente = await db.query(`SELECT 1 FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(pendiente.rows.length, 1, "applyLegacyRow -> applyLegacyStatus sigue encolando la marca de recompute");

    const { processed, emitted } = await webhookEvents.processPendingRecomputes(poolOver(db));
    assert.equal(processed, 1);
    assert.ok(emitted >= 1, "el drenado emitió al menos un evento nuevo");

    const despues = await webhookEventsFor(db, deliveryId);
    assert.ok(
      despues.some((r) => r.event_type === "delivery.delivered" && r.public_status === "DELIVERED"),
      "el evento público delivery.delivered se generó después del cierre vía LightData"
    );
  })
);

test("statusSync.refreshOne: la misma composición funciona llamada punto a punto (recepción)", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const e = await envio(db, { nombre: t.nombre });
    const imported = await syncJob.processRow(db, e, { mode: "on" });
    const deliveryId = imported.deliveryId;
    await webhookEvents.processPendingRecomputes(poolOver(db));

    await db.query(`UPDATE legacy.envios SET estado = 'Cancelado' WHERE lightdata_id = $1::bigint`, [e.lightdata_id]);
    const r = await statusSync.refreshOne(db, deliveryId);
    assert.equal(r.changed, true, "refreshOne (recepción) detectó el cambio real");

    const pendiente = await db.query(`SELECT 1 FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [deliveryId]);
    assert.equal(pendiente.rows.length, 1, "refreshOne -> applyLegacyRow -> applyLegacyStatus sigue encolando el recompute");

    const { emitted } = await webhookEvents.processPendingRecomputes(poolOver(db));
    assert.ok(emitted >= 1);
    const despues = await webhookEventsFor(db, deliveryId);
    assert.ok(
      despues.some((row) => row.event_type === "delivery.cancelled" && row.public_status === "CANCELLED"),
      "el evento público delivery.cancelled se generó después del refreshOne"
    );
  })
);
