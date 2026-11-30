// Etapa C (labelService.markFirstRequest) sobre Postgres REAL, y el rótulo
// sin texto gris. Cada prueba de base en BEGIN … ROLLBACK; se saltea sin
// TEST_PG_HOST.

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

const labels = require("../current/delivery/labelService");
const { publicStatusOf } = require("../current/delivery/publicStatus");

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

async function envio(db, { ops = "ENTERED", tracking = null, printed = null, lightdata = false } = {}) {
  const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`ETAPA-C ${Date.now()}${Math.random()}`])).rows[0].id;
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, method, nombre_destinatario, direccion, codigo_postal, cantidad_bultos, tracking)
     VALUES ($1, 'external', 'Ana Pérez', 'Corrientes 1234', '1405', 1, $2) RETURNING id::int AS id`, [store, tracking])).rows[0].id;
  await db.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex, ops_status, label_printed_at) VALUES ($1, NOW(), $2, $3)`, [id, ops, printed]);
  if (lightdata) await db.query(`INSERT INTO public.delivery_external_refs (delivery_id, provider, external_id) VALUES ($1, 'lightdata', $2)`, [id, String(900000000 + id)]);
  return id;
}

const estado = async (db, id) => (await db.query(
  `SELECT ds.ops_status, ds.label_printed_at,
          (SELECT count(*)::int FROM public.delivery_webhook_pending w WHERE w.delivery_id = ds.delivery_id) AS pend,
          (SELECT count(*)::int FROM public.delivery_ops_events e WHERE e.delivery_id = ds.delivery_id) AS eventos
     FROM public.delivery_status ds WHERE ds.delivery_id = $1`, [id])).rows[0];

test("primera solicitud: TO_PICKUP, un aviso, ningún evento operativo; la segunda no hace nada", { skip }, () =>
  tx(async (db) => {
    const id = await envio(db);
    assert.equal(await labels.markFirstRequest(db, id), true);
    const a = await estado(db, id);
    assert.ok(a.label_printed_at);
    assert.equal(publicStatusOf(a.ops_status, a.label_printed_at, false), "TO_PICKUP");
    assert.equal(a.pend, 1);
    assert.equal(a.eventos, 0);

    await db.query(`DELETE FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id]);
    assert.equal(await labels.markFirstRequest(db, id), false);
    const b = await estado(db, id);
    assert.equal(b.label_printed_at.getTime(), a.label_printed_at.getTime());
    assert.equal(b.pend, 0);
  })
);

test("ya impresa por la impresión masiva: no se pisa la fecha ni se encola otro aviso", { skip }, () =>
  tx(async (db) => {
    const antes = new Date("2026-11-20T10:00:00Z");
    const id = await envio(db, { printed: antes });
    assert.equal(await labels.markFirstRequest(db, id), false);
    const e = await estado(db, id);
    assert.equal(e.label_printed_at.getTime(), antes.getTime());
    assert.equal(e.pend, 0);
  })
);

test("ya colectado, de Mercado Libre o con etiqueta de LightData: no se marca", { skip }, () =>
  tx(async (db) => {
    for (const o of [{ ops: "COLLECTED" }, { ops: "CANCELLED" }, { tracking: "48100000001" }, { lightdata: true }]) {
      const id = await envio(db, o);
      assert.equal(await labels.markFirstRequest(db, id), false, JSON.stringify(o));
      const e = await estado(db, id);
      assert.equal(e.label_printed_at, null, JSON.stringify(o));
      assert.equal(e.pend, 0, JSON.stringify(o));
    }
  })
);

test("envío que no existe: no falla", { skip }, () =>
  tx(async (db) => {
    assert.equal(await labels.markFirstRequest(db, 2147480000), false);
  })
);

test("rótulo térmico y A4 sin texto gris (la impresora térmica no lo imprime)", () => {
  const data = labels.toLabelData({
    id: 1, lynx_code: "LP000001234", store: "Tienda", receiver: "Ana Pérez", telefono: "1162456393",
    direccion: "Corrientes 1234", codigo_postal: "1405", localidad: "CABA", provincia: "Buenos Aires",
    comentario_destino: "Timbre 2B, dejar en portería", cantidad_bultos: 1, external_reference: "ABC-1",
    zona: "Zona 1", fecha_wynflex: new Date("2026-11-26T12:00:00Z"),
  });
  for (const svg of [labels.renderThermalLabel(data), labels.renderA4Cell(data)]) {
    const fills = [...svg.matchAll(/<text[^>]*fill="(#[0-9A-Fa-f]{6})"/g)].map((m) => m[1].toUpperCase());
    assert.ok(fills.length > 0);
    assert.deepEqual([...new Set(fills)].filter((c) => !["#000000", "#111111", "#FFFFFF"].includes(c)), []);
  }
});
