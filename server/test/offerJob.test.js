// Tests unitarios del job de ofertas de recorridos (offerJob) y de su
// offerService.tick: una falla al conectarse no lo deja muerto, y un despacho
// que falla no frena a los demás. Sin DB real: pool y client falsos, y
// svc.tick reemplazado en el módulo cuando se prueba el job (mismo patrón que
// driverDailyFreezeJob.test.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const svc = require("../current/routes/offerService");
const { startOfferJob } = require("../current/routes/offerJob");

const silentLog = { log: () => {}, error: () => {} };
const TICK = { checked: 0, expired: 0, closed: 0, errors: 0, notifications: [] };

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

test("offerJob - si falla la conexión a la base, el próximo tick reintenta (no queda trabado)", () =>
  withTick(async () => TICK, async () => {
    const pool = flakyPool({ failures: 1 });
    const job = startOfferJob({ pool, log: silentLog, intervalMs: 10_000_000 });
    job.stop();
    assert.equal(await job.run(), null);
    assert.equal(pool.connects, 1);
    const out = await job.run();
    assert.equal(pool.connects, 2, "el segundo tick tiene que volver a conectarse");
    assert.deepEqual(out, TICK);
    assert.deepEqual(pool.released, [false], "el cliente sano vuelve al pool");
  })
);

test("offerJob - un error del ciclo con la conexión rota descarta el cliente", () =>
  withTick(async () => { throw new Error("se cortó la conexión"); }, async () => {
    const pool = flakyPool({ rollbackFails: true });
    const job = startOfferJob({ pool, log: silentLog, intervalMs: 10_000_000 });
    job.stop();
    assert.equal(await job.run(), null);
    assert.deepEqual(pool.released, [true]);
  })
);

// Como Postgres: después de un error, la transacción queda abortada y todo
// falla hasta el ROLLBACK TO SAVEPOINT.
function fakeDb({ failRoute }) {
  let aborted = false;
  const updates = [];
  const db = {
    updates,
    query: async (sql, params = []) => {
      if (/^ROLLBACK TO SAVEPOINT/.test(sql)) { aborted = false; return { rows: [] }; }
      if (aborted) throw new Error("current transaction is aborted, commands ignored until end of transaction block");
      if (/^(SAVEPOINT|RELEASE SAVEPOINT)/.test(sql)) return { rows: [] };
      if (sql.includes("JOIN public.routes r ON r.id = d.route_id")) {
        return { rows: [{ route_id: failRoute, route_status: "PLANNED" }, { route_id: 2, route_status: "CANCELLED" }] };
      }
      if (sql.includes("FROM public.route_dispatches WHERE route_id = $1")) {
        if (params[0] === failRoute) { aborted = true; throw new Error("fila rota"); }
        return { rows: [{ route_id: params[0], kind: "ADMIN", status: "OFFERING" }] };
      }
      if (/^UPDATE public.route_dispatches/.test(sql)) updates.push(params);
      return { rows: [] };
    },
  };
  return db;
}

test("offerService.tick - un despacho que falla no aborta la pasada: los demás se cierran igual", async () => {
  const db = fakeDb({ failRoute: 1 });
  const original = console.error;
  console.error = () => {};
  let out;
  try { out = await svc.tick(db, { now: new Date("2026-10-31T12:00:00Z") }); } finally { console.error = original; }
  assert.equal(out.checked, 2);
  assert.equal(out.errors, 1);
  assert.equal(out.closed, 1, "el recorrido cancelado cierra su despacho aunque el anterior haya fallado");
  assert.deepEqual(db.updates.map((p) => [p[0], p[1]]), [[2, "CANCELLED"]]);
});
