// Raleo de posiciones (G1) contra un Postgres REAL: lo ya guardado cuenta
// como «la anterior» y el latido se guarda igual. Cada prueba corre en una
// transacción que se deshace. Se saltea si no hay TEST_PG_* en el ambiente.

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
test.after(async () => { await pool?.end(); });

const svc = require("../current/driver/locationService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

test("raleo con la base: a 2 s de la última guardada no se guarda; el latido sí, y cuenta para la siguiente", { skip }, () =>
  tx(async (db) => {
    const { rows: [d] } = await db.query(`SELECT id::int AS id FROM public.driver_data ORDER BY id LIMIT 1`);
    assert.ok(d, "hace falta un chofer en la base");
    const t0 = Date.parse("2031-05-05T12:00:00Z");
    const at = (s, source = "background") => ({ latitude: -34.6, longitude: -58.4, recorded_at: new Date(t0 + s * 1000).toISOString(), source });
    const now = t0 + 60_000;

    const first = svc.parseBatch([at(0)], now).accepted;
    assert.equal((await svc.storePositions(db, d.id, first)).inserted, 1);

    const batch = svc.parseBatch([at(2), at(3, "heartbeat"), at(15), at(25)], now).accepted;
    const stored = await svc.storedTimesAround(db, d.id, batch, 20_000);
    assert.deepEqual(stored, [t0]);
    const kept = svc.thinPositions(batch, stored, 20_000);
    assert.deepEqual(kept.map((p) => [(p.recorded_at.getTime() - t0) / 1000, p.source]), [[3, "heartbeat"], [25, "background"]]);

    assert.equal((await svc.storePositions(db, d.id, kept)).inserted, 2);
    const { rows } = await db.query(
      `SELECT extract(epoch FROM recorded_at - $2::timestamptz)::int AS s, source FROM public.driver_positions
        WHERE driver_id = $1 AND recorded_at >= $2 ORDER BY recorded_at`, [d.id, new Date(t0)]);
    assert.deepEqual(rows, [{ s: 0, source: "background" }, { s: 3, source: "heartbeat" }, { s: 25, source: "background" }]);
  })
);
