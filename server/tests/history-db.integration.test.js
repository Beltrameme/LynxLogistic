// Historial operativo de un envío contra el Postgres del ambiente (BEGIN … ROLLBACK).
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({ host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD, database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2 });
}
const hist = require("../current/ops/historyService");
const ops = require("../current/delivery/opsService");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

test("historial: estado actual + eventos en orden, con quién y desde dónde", { skip }, () =>
  tx(async (db) => {
    const { rows } = await db.query(`SELECT delivery_id::int AS id FROM public.delivery_status WHERE ops_status = 'ENTERED' ORDER BY delivery_id LIMIT 1`);
    assert.ok(rows.length, "hace falta un envío en ENTERED");
    const id = rows[0].id;
    const antes = await hist.historialDeEnvio(db, id);
    assert.equal(antes.delivery.id, id);
    assert.equal(antes.delivery.ops_status, "ENTERED");

    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", actor: "prueba", notes: "recepción en planta" });
    const despues = await hist.historialDeEnvio(db, id);
    assert.equal(despues.delivery.ops_status, "ARRIVED_WAREHOUSE");
    assert.equal(despues.events.length, antes.events.length + 1);
    const ultimo = despues.events[despues.events.length - 1];
    assert.equal(ultimo.from_status, "ENTERED");
    assert.equal(ultimo.to_status, "ARRIVED_WAREHOUSE");
    assert.equal(ultimo.source, "scanner");
    assert.equal(ultimo.actor, "prueba");
    assert.equal(ultimo.notes, "recepción en planta");
    for (let i = 1; i < despues.events.length; i++) assert.ok(new Date(despues.events[i - 1].at) <= new Date(despues.events[i].at), "en orden cronológico");
  })
);

test("historial: envío inexistente → null; id inválido → error", { skip }, () =>
  tx(async (db) => {
    assert.equal(await hist.historialDeEnvio(db, 999999999), null);
    await assert.rejects(() => hist.historialDeEnvio(db, "abc"), /inválido/);
  })
);
