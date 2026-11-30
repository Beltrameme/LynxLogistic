// Reparación de fechas de colecta (scripts/lightdata-completar-fecha-colecta.js)
// contra un Postgres REAL. Cada prueba corre en una transacción que se deshace.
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

const fix = require("../scripts/lightdata-completar-fecha-colecta");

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

// apply() abre una transacción por envío: acá cada una es un savepoint.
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

const quiet = { log() {}, error() {} };
const did = () => String(700000000 + Math.floor(Math.random() * 99999999));

// Un envío de Current vinculado a LightData como lo dejaba el código
// anterior: sin collected_at. Devuelve { id, ld }.
async function envio(db, { ops = "ENTERED", colectado = "2031-03-10T13:00:00.000Z", statusMl = "shipped" } = {}) {
  const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`FIX ${did()}`])).rows[0].id;
  const id = (await db.query(
    `INSERT INTO public.deliveries (store_id, tipo_envio, origen) VALUES ($1, 'flex', 'LightData') RETURNING id::int AS id`, [store])).rows[0].id;
  await db.query(
    `INSERT INTO public.delivery_status (delivery_id, updated_by, status, status_ml, fecha_wynflex, ops_status)
     VALUES ($1, 'System', 'En camino', $2, '2031-03-09T09:00:00', $3)`, [id, statusMl, ops]);
  const ld = await fila(db, id, colectado);
  return { id, ld };
}
async function fila(db, deliveryId, colectado) {
  const ld = did();
  await db.query(
    `INSERT INTO legacy.envios (lightdata_id, origen, nombre_fantasia, estado, turbo, bultos, fecha_colecta)
     VALUES ($1::bigint, 'Directo', 'FIX', 'En camino', 'No', '1', $2)`, [ld, colectado]);
  await db.query(`INSERT INTO public.delivery_external_refs (delivery_id, provider, external_id) VALUES ($1, 'lightdata', $2)`, [deliveryId, ld]);
  return ld;
}
const estado = async (db, id) => (await db.query(
  `SELECT ops_status, status, status_ml, collected_at::text AS collected_at, collected_source, fecha_wynflex::text AS fecha_wynflex
     FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0];
const eventos = async (db, id) => (await db.query(
  `SELECT from_status, to_status, source, actor FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY id`, [id])).rows;
// Solo los envíos de la prueba (la base tiene otros candidatos).
const solo = (r, ids) => r.items.filter((it) => ids.includes(it.deliveryId));

test("arLocal: ISO con Z pasa a hora de Argentina; sin zona ya es local", () => {
  assert.equal(fix.arLocal({ value: "2026-11-18T01:30:00.000Z", utc: true }), "2026-11-17 22:30:00");
  assert.equal(fix.arLocal({ value: "2026-11-18T01:30:00", utc: false }), "2026-11-18 01:30:00");
});

test("plan: rango por día de Argentina, la más temprana por envío, y lo ilegible o vacío no se toca", () => {
  const rows = [
    { delivery_id: 1, lightdata_id: "10", fecha_colecta: "2026-11-02T02:00:00.000Z", ops_status: "ENTERED" },   // 1-nov 23:00 AR
    { delivery_id: 2, lightdata_id: "20", fecha_colecta: "2026-10-31T23:00:00.000Z", ops_status: "DELIVERED" }, // 31-oct 20:00 AR
    { delivery_id: 3, lightdata_id: "30", fecha_colecta: "2026-11-05T15:00:00.000Z", ops_status: "DELIVERED" },
    { delivery_id: 3, lightdata_id: "31", fecha_colecta: "2026-11-04T15:00:00.000Z", ops_status: "DELIVERED" },
    { delivery_id: 4, lightdata_id: "40", fecha_colecta: "", ops_status: "ENTERED" },
    { delivery_id: 5, lightdata_id: "50", fecha_colecta: "ayer", ops_status: "ENTERED" },
    { delivery_id: 6, lightdata_id: "60", fecha_colecta: "2026-11-20T15:00:00.000Z", ops_status: "COLLECTED" },
  ];
  const p = fix.plan(rows, { desde: "2026-11-01", hasta: "2026-11-18" });
  assert.deepEqual(p.items.map((i) => [i.deliveryId, i.local]), [[1, "2026-11-01 23:00:00"], [3, "2026-11-04 12:00:00"]]);
  assert.deepEqual(p.items[1].refs, ["30", "31"]);
  const s = fix.summarize(p);
  assert.deepEqual(
    [s.a_completar, s.pasan_a_colectado, s.sin_fecha_en_lightdata, s.fecha_ilegible, s.fuera_de_rango, s.con_varias_filas],
    [2, 1, 1, 1, 2, 1]);
  assert.deepEqual(s.por_dia_de_colecta, { "2026-11-01": 1, "2026-11-04": 1 });
});

test("run: sin --desde válido no hace nada", async () => {
  await assert.rejects(() => fix.run({ query: async () => { throw new Error("no debía consultar"); } }, { desde: "1/11" }), /--desde/);
});

test("ensayo: informa y no escribe", { skip }, () =>
  tx(async (db) => {
    const e = await envio(db);
    const r = await fix.run(poolOver(db), { desde: "2031-03-01", hasta: "2031-03-31", log: quiet });
    assert.match(r.modo, /ENSAYO/);
    assert.equal(r.resultado, undefined);
    assert.ok(r.a_completar >= 1 && r.pasan_a_colectado >= 1);
    assert.deepEqual([(await estado(db, e.id)).collected_at, (await eventos(db, e.id)).length], [null, 0]);
  })
);

test("aplicar: ENTERED queda COLLECTED con la fecha de LightData en hora AR y su evento; no toca el estado del proveedor ni la fecha de alta", { skip }, () =>
  tx(async (db) => {
    const e = await envio(db, { colectado: "2031-03-10T01:30:00.000Z" }); // 9-mar 22:30 AR
    const r = await fix.run(poolOver(db), { desde: "2031-03-01", hasta: "2031-03-31", aplicar: true, log: quiet });
    assert.equal(r.resultado.errores, 0);
    assert.deepEqual(await estado(db, e.id), {
      ops_status: "COLLECTED", status: "En camino", status_ml: "shipped",
      collected_at: "2031-03-09 22:30:00", collected_source: "lightdata", fecha_wynflex: "2031-03-09 09:00:00",
    });
    assert.deepEqual(await eventos(db, e.id), [{ from_status: "ENTERED", to_status: "COLLECTED", source: "system", actor: "lightdata" }]);
  })
);

test("aplicar: un estado posterior no retrocede, solo recibe la fecha", { skip }, () =>
  tx(async (db) => {
    const ids = [];
    for (const ops of ["DELIVERED", "SHELVED", "CANCELLED", "COLLECTED"]) ids.push([ops, (await envio(db, { ops })).id]);
    await fix.run(poolOver(db), { desde: "2031-03-01", hasta: "2031-03-31", aplicar: true, log: quiet });
    for (const [ops, id] of ids) {
      const s = await estado(db, id);
      assert.deepEqual([s.ops_status, s.collected_at], [ops, "2031-03-10 10:00:00"], ops);
      assert.equal((await eventos(db, id)).length, 0, `${ops}: sin transición`);
    }
  })
);

test("aplicar: con dos filas de LightData queda la más temprana; fuera de rango, sin fecha o ilegible no se tocan", { skip }, () =>
  tx(async (db) => {
    const dos = await envio(db, { ops: "DELIVERED", colectado: "2031-03-12T15:00:00.000Z" });
    await fila(db, dos.id, "2031-03-11T15:00:00.000Z");
    const fuera = await envio(db, { colectado: "2031-02-27T15:00:00.000Z" });
    const vacia = await envio(db, { colectado: "" });
    const rara = await envio(db, { colectado: "no es una fecha" });
    const r = await fix.run(poolOver(db), { desde: "2031-03-01", hasta: "2031-03-31", aplicar: true, log: quiet });
    assert.equal(r.resultado.errores, 0);
    assert.equal((await estado(db, dos.id)).collected_at, "2031-03-11 12:00:00");
    for (const e of [fuera, vacia, rara]) assert.deepEqual([(await estado(db, e.id)).collected_at, (await estado(db, e.id)).ops_status], [null, "ENTERED"]);
  })
);

test("aplicar dos veces: la segunda no encuentra nada de la primera y no duplica eventos", { skip }, () =>
  tx(async (db) => {
    const e = await envio(db);
    const p = poolOver(db);
    await fix.run(p, { desde: "2031-03-01", hasta: "2031-03-31", aplicar: true, log: quiet });
    const r2 = await fix.run(p, { desde: "2031-03-01", hasta: "2031-03-31", aplicar: true, log: quiet });
    assert.equal(r2.a_completar, 0);
    assert.equal((await eventos(db, e.id)).length, 1);
  })
);

test("aplicar: si el sincronizador lo completó entre el plan y la escritura, se respeta su fecha", { skip }, () =>
  tx(async (db) => {
    const e = await envio(db);
    const p = fix.plan(await fix.candidates(db), { desde: "2031-03-01", hasta: "2031-03-31" });
    await db.query(`UPDATE public.delivery_status SET collected_at = '2031-03-10 08:00:00', collected_source = 'lightdata' WHERE delivery_id = $1`, [e.id]);
    const out = await fix.apply(poolOver(db), solo(p, [e.id]), { log: quiet });
    assert.deepEqual([out.completados, out.ya_tenian_fecha], [0, 1]);
    assert.equal((await estado(db, e.id)).collected_at, "2031-03-10 08:00:00");
  })
);
