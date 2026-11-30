// «Operación del día» contra un Postgres REAL, por diferencia: se mide, se
// agrega lo propio dentro de la transacción, se vuelve a medir. Así la prueba
// no depende de cuánto haya en la base.

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
const svc = require("../current/ops/dayService");
const ops = require("../current/delivery/opsService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}
const hoy = async (db) => (await db.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS f`)).rows[0].f;
const paso = (r, p) => r.embudo.find((x) => x.paso === p).n;

test("una alta y un ingreso a planta hechos hoy suman uno en su paso del embudo", { skip }, () =>
  tx(async (db) => {
    const fecha = await hoy(db);
    const antes = await svc.resumenDelDia(db, fecha);

    const { rows } = await db.query(
      `INSERT INTO public.deliveries (method, origen, nombre_fantasia, nombre_destinatario, direccion, codigo_postal, postal_code_norm, tipo_envio)
       VALUES ('external','tienda','Tienda Prueba','Destinatario','Calle 1','1704','1704','otro') RETURNING id::int AS id`);
    const id = rows[0].id;
    await db.query(`INSERT INTO public.delivery_status (delivery_id, updated_by, fecha_wynflex, geo_status) VALUES ($1,'test',NOW(),'resolved')`, [id]);
    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", actor: "test" });

    const despues = await svc.resumenDelDia(db, fecha);
    assert.equal(paso(despues, "ENTERED"), paso(antes, "ENTERED") + 1, "una alta más");
    assert.equal(paso(despues, "ARRIVED_WAREHOUSE"), paso(antes, "ARRIVED_WAREHOUSE") + 1, "un ingreso más");
    assert.equal(paso(despues, "DELIVERED"), paso(antes, "DELIVERED"), "lo demás no se mueve");

    const h = new Date().getHours();
    const fila = despues.por_hora[h];
    assert.ok(fila, "hay una fila por hora");
  })
);

test("las consultas del día usan índice: eventos por rango de `at` y «reportando» por received_at", { skip }, () =>
  tx(async (db) => {
    // El índice que en prod va aparte (CONCURRENTLY); acá, dentro de la transacción.
    await db.query(`CREATE INDEX IF NOT EXISTS idx_delivery_ops_events_at ON public.delivery_ops_events (at)`);
    const seen = [];
    const spy = { query: (sql, params) => { seen.push({ sql, params }); return db.query(sql, params); } };
    await svc.resumenDelDia(spy, await hoy(db));
    await db.query(`SET LOCAL enable_seqscan = off`);
    const plan = async (re) => {
      const q = seen.find((x) => re.test(x.sql));
      assert.ok(q, `falta la consulta ${re}`);
      const { rows } = await db.query(`EXPLAIN ${q.sql}`, q.params);
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    };
    assert.match(await plan(/FROM public\.delivery_ops_events WHERE/), /Index Cond: \(+at >=/, "eventos del día");
    assert.match(await plan(/extract\(hour FROM at\)/), /Index Cond: \(+at >=/, "eventos por hora");
    assert.match(await plan(/AS reportando/), /Index Cond: \(+received_at >=/, "choferes reportando");
  })
);

test("la fecha se valida y el resumen tiene todas sus partes", { skip }, () =>
  tx(async (db) => {
    await assert.rejects(() => svc.resumenDelDia(db, "ayer"), /fecha inválida/);
    const r = await svc.resumenDelDia(db, "2026-01-01");
    for (const k of ["embudo", "otros", "recorridos", "avisos", "choferes", "por_hora", "stock"]) assert.ok(k in r, k);
    assert.equal(r.embudo.length, 7);
    assert.equal(r.por_hora.length, 24);
    assert.ok("fuera_de_lugar" in r.avisos);
  })
);

// O8: received_at tiene zona; el día se corta en Buenos Aires aunque la
// sesión de Postgres (o RDS) esté en UTC.
test("choferes activos: se cuentan por el día de Buenos Aires aunque la sesión esté en UTC", { skip }, () =>
  tx(async (db) => {
    const { rows: [d] } = await db.query(`SELECT id::int AS id FROM public.driver_data ORDER BY id LIMIT 1`);
    assert.ok(d, "hace falta un chofer en la base");
    await db.query(`SET LOCAL TimeZone = 'UTC'`);
    const antes10 = await svc.resumenDelDia(db, "2031-03-10");
    const antes11 = await svc.resumenDelDia(db, "2031-03-11");
    // 23:30 del 10 en Buenos Aires = 02:30 UTC del 11.
    await db.query(
      `INSERT INTO public.driver_positions (driver_id, latitude, longitude, recorded_at, received_at, source)
       VALUES ($1, -34.6, -58.4, '2031-03-11T02:30:00Z', '2031-03-11T02:30:00Z', 'test')`, [d.id]);
    assert.equal((await svc.resumenDelDia(db, "2031-03-10")).choferes.activos, antes10.choferes.activos + 1, "cuenta el 10");
    assert.equal((await svc.resumenDelDia(db, "2031-03-11")).choferes.activos, antes11.choferes.activos, "no el 11");
  })
);
