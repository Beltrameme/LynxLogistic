// Tests unitarios del job del Turbo automático (turboJob): que una falla al
// conectarse a la base no lo deje muerto y que una conexión rota no vuelva al
// pool. Sin DB real: pool falso y svc.tick reemplazado en el módulo (el job lo
// llama en cada pasada) — mismo patrón que driverDailyFreezeJob.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const svc = require("../current/turbo/turboDispatchService");
const { startTurboJob } = require("../current/turbo/turboJob");

const silentLog = { log: () => {}, error: () => {} };
const TICK = { checked: 0, advanced: 0, closed: 0, errors: 0 };

// Pool que falla las primeras `failures` conexiones; cuenta conexiones y
// guarda con qué se liberó cada cliente.
function flakyPool({ failures = 0, rollbackFails = false } = {}) {
  const pool = {
    connects: 0,
    released: [],
    connect: async () => {
      pool.connects++;
      if (pool.connects <= failures) throw new Error("connect ECONNREFUSED");
      return {
        query: async (sql) => {
          if (rollbackFails && sql === "ROLLBACK") throw new Error("Connection terminated unexpectedly");
          return { rows: [] };
        },
        release: (err) => { pool.released.push(err); },
      };
    },
  };
  return pool;
}

async function withTick(fn, body) {
  const original = svc.tick;
  svc.tick = fn;
  try { await body(); } finally { svc.tick = original; }
}

test("turboJob - si falla la conexión a la base, el próximo tick reintenta (no queda trabado)", () =>
  withTick(async () => TICK, async () => {
    const pool = flakyPool({ failures: 1 });
    const job = startTurboJob({ pool, log: silentLog, intervalMs: 10_000_000 });
    job.stop();
    await new Promise((r) => setTimeout(r, 20)); // termina la pasada de arranque, la que falla
    assert.equal(pool.connects, 1);
    const out = await job.run();
    assert.equal(pool.connects, 2, "el segundo tick tiene que volver a conectarse");
    assert.deepEqual(out, TICK);
    assert.deepEqual(pool.released, [false], "el cliente sano vuelve al pool");
  })
);

test("turboJob - un error del ciclo con la conexión rota descarta el cliente; con la conexión sana lo devuelve", async () => {
  await withTick(async () => { throw new Error("se cortó la conexión"); }, async () => {
    const pool = flakyPool({ rollbackFails: true });
    const job = startTurboJob({ pool, log: silentLog, intervalMs: 10_000_000 });
    job.stop();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await job.run(), null, "un error en el ciclo devuelve null, nunca lanza");
    assert.deepEqual(pool.released, [true, true], "si ni el ROLLBACK anda, el cliente se descarta");
  });
  await withTick(async () => { throw new Error("falla del ciclo"); }, async () => {
    const pool = flakyPool();
    const job = startTurboJob({ pool, log: silentLog, intervalMs: 10_000_000 });
    job.stop();
    await new Promise((r) => setTimeout(r, 20));
    await job.run();
    assert.deepEqual(pool.released, [false, false]);
  });
});
