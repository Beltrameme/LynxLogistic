// collectionService: el hecho «colectado» (fecha efectiva + estado interno),
// una sola puerta para LightData y el escaneo del chofer de Lynx.
// Las pruebas de interpretación de fechas no usan base; las demás corren
// contra el Postgres del ambiente (BEGIN … ROLLBACK) y se saltean sin
// TEST_PG_HOST.
const test = require("node:test");
const assert = require("node:assert/strict");
const collection = require("../current/delivery/collectionService");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
test.after(async () => { if (pool) await pool.end(); });

/* ---------------- fecha_colecta de LightData ---------------- */

test("parseLegacyCollectedAt: ISO con zona (UTC) es un instante; ISO sin zona y DMY son hora AR; basura → null", () => {
  assert.deepEqual(collection.parseLegacyCollectedAt("2026-09-21T18:24:14.000Z"), { value: "2026-09-21T18:24:14.000Z", utc: true });
  assert.deepEqual(collection.parseLegacyCollectedAt(" 2026-09-21T18:24:14-03:00 "), { value: "2026-09-21T18:24:14-03:00", utc: true });
  assert.deepEqual(collection.parseLegacyCollectedAt("2026-10-14 10:00:00"), { value: "2026-10-14T10:00:00", utc: false });
  assert.deepEqual(collection.parseLegacyCollectedAt("2026-10-14"), { value: "2026-10-14T00:00:00", utc: false });
  assert.deepEqual(collection.parseLegacyCollectedAt("5/9/2026 7:05"), { value: "2026-09-05T07:05:00", utc: false });
  assert.deepEqual(collection.parseLegacyCollectedAt("05-09-2026"), { value: "2026-09-05T00:00:00", utc: false });
  for (const bad of [null, undefined, "", "   ", "ayer", "2026-13-45", "32/01/2026"]) assert.equal(collection.parseLegacyCollectedAt(bad), null, String(bad));
});

/* ---------------- recordCollection ---------------- */

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
async function envio(db, { ops = "ENTERED", statusMl = "shipped" } = {}) {
  const store = (await db.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`)).rows[0].id;
  const id = (await db.query(`INSERT INTO public.deliveries (store_id) VALUES ($1) RETURNING id::int AS id`, [store])).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, status, status_ml, ops_status, fecha_wynflex) VALUES ($1, 'En camino', $2, $3, '2026-10-13T09:00:00')`, [id, statusMl, ops]);
  return id;
}
const estado = async (db, id) => (await db.query(
  `SELECT ops_status, status, status_ml, fecha_wynflex::text AS fecha_wynflex, collected_at::text AS collected_at, collected_source
     FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
const at = (s) => collection.parseLegacyCollectedAt(s);

test("idempotente; con dos fuentes queda la colecta más temprana; nunca toca status_ml, status ni la fecha de sistema", { skip }, () =>
  tx(async (db) => {
    const id = await envio(db);
    const r1 = await collection.recordCollection(db, id, { at: at("2026-10-14 10:00:00"), source: "lightdata", actor: "lightdata" });
    assert.equal(r1.transitioned, true);
    const r2 = await collection.recordCollection(db, id, { at: at("2026-10-14 10:00:00"), source: "lightdata", actor: "lightdata" });
    assert.equal(r2.transitioned, false, "repetir no vuelve a transicionar");
    await collection.recordCollection(db, id, { at: at("2026-10-15 08:00:00"), source: "lynx_scan" }); // más tarde: no pisa
    assert.deepEqual(await estado(db, id), {
      ops_status: "COLLECTED", status: "En camino", status_ml: "shipped", fecha_wynflex: "2026-10-13 09:00:00",
      collected_at: "2026-10-14 10:00:00", collected_source: "lightdata",
    });
    await collection.recordCollection(db, id, { at: at("2026-10-14 07:00:00"), source: "lynx_scan" }); // más temprano: gana
    const s = await estado(db, id);
    assert.deepEqual([s.collected_at, s.collected_source], ["2026-10-14 07:00:00", "lynx_scan"]);
    const n = (await db.query(`SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'COLLECTED'`, [id])).rows[0].n;
    assert.equal(n, 1, "un solo evento de colecta");
  })
);

test("estado posterior (en reparto, entregado, cancelado): registra la fecha y no retrocede", { skip }, () =>
  tx(async (db) => {
    for (const ops of ["SHELVED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"]) {
      const id = await envio(db, { ops });
      const r = await collection.recordCollection(db, id, { at: at("2026-10-14 10:00:00"), source: "lightdata" });
      const s = await estado(db, id);
      assert.deepEqual([r.transitioned, s.ops_status, s.collected_at], [false, ops, "2026-10-14 10:00:00"], ops);
    }
  })
);

test("fecha ilegible (dateUnknown): pasa a COLLECTED sin inventar una fecha", { skip }, () =>
  tx(async (db) => {
    const id = await envio(db);
    const r = await collection.recordCollection(db, id, { dateUnknown: true, source: "lightdata", actor: "lightdata" });
    const s = await estado(db, id);
    assert.deepEqual([r.transitioned, s.ops_status, s.collected_at, s.collected_source], [true, "COLLECTED", null, null]);
  })
);

test("escaneo de Lynx en vivo (sin fecha explícita) usa la hora actual de la base; fuente inválida se rechaza", { skip }, () =>
  tx(async (db) => {
    const id = await envio(db);
    await collection.recordCollection(db, id, { source: "lynx_scan", actor: "chofer" });
    const { rows } = await db.query(`SELECT collected_at, LOCALTIMESTAMP AS ahora, collected_source FROM public.delivery_status WHERE delivery_id = $1`, [id]);
    assert.equal(rows[0].collected_source, "lynx_scan");
    assert.ok(Math.abs(rows[0].collected_at - rows[0].ahora) < 60_000);
    const ev = (await db.query(`SELECT source FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'COLLECTED'`, [id])).rows;
    assert.deepEqual(ev, [{ source: "driver_app" }]);
    await assert.rejects(collection.recordCollection(db, id, { source: "deposito" }), /fuente inválida/);
  })
);
