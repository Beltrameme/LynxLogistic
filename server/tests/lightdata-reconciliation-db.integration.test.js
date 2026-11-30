// Conciliación diaria Legacy -> Current contra un Postgres REAL. Cada prueba
// corre en una transacción que se deshace al final.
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
const rec = require("../integrations/lightdata/reconciliation");
const job = require("../integrations/lightdata/reconciliationJob");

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

const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
const did = () => String(700000000 + Math.floor(Math.random() * 99999999));
const mlId = () => String(45000000000 + Math.floor(Math.random() * 999999999));

async function tienda(db, { mapear = true } = {}) {
  const nombre = `CONC Tienda ${uniq()}`;
  const { rows } = await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [nombre]);
  if (mapear) await db.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [nombre, rows[0].id]);
  return { id: rows[0].id, nombre };
}

async function envio(db, { nombre, origen = "Directo", tracking = null, estado = "En camino" } = {}) {
  const id = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, numero_tracking, origen, nombre_fantasia, nombre_destinatario,
                                direccion, cp, latitud, longitud, estado, estado_ml, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, $2, $3, $4, 'Ana', 'Corrientes 1234', '1414', '-34.59', '-58.42', $5, NULL, 'No', '1', '2026-10-20 10:00:00')`,
    [id, tracking, origen, nombre, estado]
  );
  const { rows } = await db.query(
    `SELECT e.*, (SELECT min(observed_at) FROM legacy.envios_estado_historial h WHERE h.lightdata_id = e.lightdata_id) AS first_seen_at
       FROM legacy.envios e WHERE e.lightdata_id = $1::bigint`, [id]);
  return rows[0];
}

const fila = (report, e) => report.rows.find((r) => r.did === String(e.lightdata_id));

test("conciliación por ID: presente, faltante sin tienda y duplicado", { skip }, () =>
  tx(async (db) => {
    const t = await tienda(db);
    const bien = await envio(db, { nombre: t.nombre });
    await syncJob.processRow(db, bien, { mode: "on" });

    const sinTienda = await tienda(db, { mapear: false });
    const falta = await envio(db, { nombre: sinTienda.nombre });

    // Un ML que entró por LightData y además quedó otro Delivery con su tracking
    const ml = mlId();
    const dup = await envio(db, { nombre: t.nombre, origen: "MercadoLibre", tracking: ml });
    await syncJob.processRow(db, dup, { mode: "on" });
    await db.query(`INSERT INTO public.deliveries (store_id, tracking) VALUES ($1, $2::bigint)`, [t.id, ml]);

    const from = new Date(new Date(bien.first_seen_at).getTime() - 60000);
    const report = await rec.reconcile(db, { from, to: new Date(Date.now() + 60000), all: true });
    assert.equal(fila(report, bien).category, "IN_CURRENT");
    assert.equal(fila(report, falta).category, "STORE_UNMAPPED");
    assert.equal(fila(report, dup).category, "DUPLICATED");
    assert.equal(fila(report, dup).missing, true);
  })
);

test("corrida diaria: se guarda una vez por día, con los envíos con problema", { skip }, () =>
  tx(async (db) => {
    const sinTienda = await tienda(db, { mapear: false });
    const falta = await envio(db, { nombre: sinTienda.nombre });
    const day = job.arParts(new Date(falta.first_seen_at)).day;
    await db.query(`DELETE FROM public.lightdata_reconciliation_runs WHERE day = $1::date`, [day]);

    const r1 = await job.runDay(db, day);
    assert.equal(r1.ran, true);
    const { rows } = await db.query(`SELECT total, missing, missing_rows FROM public.lightdata_reconciliation_runs WHERE day = $1::date`, [day]);
    assert.ok(rows[0].missing >= 1);
    assert.ok(rows[0].missing_rows.some((m) => m.did === String(falta.lightdata_id) && m.category === "STORE_UNMAPPED"));

    const r2 = await job.runDay(db, day);
    assert.equal(r2.ran, false, "el mismo día no se repite");
  })
);
