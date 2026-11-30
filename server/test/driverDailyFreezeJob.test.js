// Tests unitarios del scheduler de congelado proactivo de Driver Daily
// Performance (ver informe "LYNX — Auditoría definitiva del cálculo de
// Premios Elite"): el guard de solapamiento y qué ventana de fechas
// congela cada tick. Sin DB real: pool.connect mockeado (solo lo necesita
// el advisory lock) y driverDailyPerformance.service.ensureRangeSnapshots
// mockeado — mismo patrón que lightdataJob.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const job = require("../legacy/driverLiquidaciones/driverDailyFreezeJob");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");

const silentLog = { log: () => {}, error: () => {} };

function fakePool() {
  return {
    connect: async () => ({
      query: async (sql) => {
        if (String(sql).includes("pg_try_advisory_lock")) return { rows: [{ locked: true }] };
        return { rows: [] };
      },
      release: () => {},
    }),
  };
}

// Mismo fakePool, pero cuenta cuántas veces se conectó a la DB — para
// probar que el atajo en memoria (confirmedFrozenThrough) de verdad no
// toca la DB en absoluto, ni siquiera para el advisory lock.
function countingPool() {
  const pool = fakePool();
  let connects = 0;
  return {
    connect: async (...args) => {
      connects++;
      return pool.connect(...args);
    },
    get connects() {
      return connects;
    },
  };
}

test("startDriverDailyFreezeJob - congela una ventana de [hoy - lookbackDays, hoy] en America/Argentina/Buenos_Aires", async () => {
  const seen = [];
  const original = dailyPerformance.ensureRangeSnapshots;
  dailyPerformance.ensureRangeSnapshots = async (_pool, fromKey, toKey) => {
    seen.push({ fromKey, toKey });
  };
  try {
    const { run, stop } = job.startDriverDailyFreezeJob({
      pool: fakePool(),
      log: silentLog,
      intervalMs: 10_000_000,
      lookbackDays: 3,
      runOnStart: false,
    });
    stop();
    const now = new Date("2026-06-15T04:30:00Z"); // 01:30 Argentina, 15/06 todavía
    const out = await run(now);
    assert.deepEqual(seen, [{ fromKey: "2026-06-12", toKey: "2026-06-15" }]);
    assert.deepEqual(out, { fromKey: "2026-06-12", toKey: "2026-06-15" });
  } finally {
    dailyPerformance.ensureRangeSnapshots = original;
  }
});

test("startDriverDailyFreezeJob - la ventana usa el día calendario de Argentina, no el de UTC", async () => {
  const seen = [];
  const original = dailyPerformance.ensureRangeSnapshots;
  dailyPerformance.ensureRangeSnapshots = async (_pool, fromKey, toKey) => {
    seen.push({ fromKey, toKey });
  };
  try {
    const { run, stop } = job.startDriverDailyFreezeJob({ pool: fakePool(), log: silentLog, intervalMs: 10_000_000, lookbackDays: 2, runOnStart: false });
    stop();
    // 2026-06-16T02:00:00Z = 2026-06-15 23:00 en Argentina (todavía 15, no 16).
    const now = new Date("2026-06-16T02:00:00Z");
    await run(now);
    assert.deepEqual(seen, [{ fromKey: "2026-06-13", toKey: "2026-06-15" }]);
  } finally {
    dailyPerformance.ensureRangeSnapshots = original;
  }
});

test("startDriverDailyFreezeJob - un tick en curso saltea al siguiente si se lo llama antes de terminar", async () => {
  let calls = 0;
  let resolveFirst;
  const original = dailyPerformance.ensureRangeSnapshots;
  dailyPerformance.ensureRangeSnapshots = () =>
    new Promise((resolve) => {
      resolveFirst = resolve;
      calls++;
    });

  try {
    const { run, stop } = job.startDriverDailyFreezeJob({ pool: fakePool(), log: silentLog, intervalMs: 10_000_000 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1, "el tick de arranque debe haber llegado a invocar ensureRangeSnapshots una vez");

    const second = await run();
    assert.equal(second, null, "un tick ya en curso debe saltear al que llega encima");
    assert.equal(calls, 1, "ensureRangeSnapshots no debe invocarse una segunda vez mientras el primer tick sigue abierto");

    resolveFirst();
    stop();
  } finally {
    dailyPerformance.ensureRangeSnapshots = original;
  }
});

test("startDriverDailyFreezeJob - un error inesperado no tumba el proceso, el próximo tick reintenta", async () => {
  const original = dailyPerformance.ensureRangeSnapshots;
  let attempt = 0;
  dailyPerformance.ensureRangeSnapshots = async () => {
    attempt += 1;
    if (attempt === 1) throw new Error("DB caída");
    return null;
  };
  try {
    const { run, stop } = job.startDriverDailyFreezeJob({ pool: fakePool(), log: silentLog, intervalMs: 10_000_000, runOnStart: false });
    stop();
    const first = await run(new Date("2026-06-15T04:30:00Z"));
    assert.equal(first, null, "un error en el tick devuelve null, nunca lanza");
    const second = await run(new Date("2026-06-15T04:35:00Z"));
    assert.notEqual(second, null, "el siguiente tick reintenta normalmente");
  } finally {
    dailyPerformance.ensureRangeSnapshots = original;
  }
});

// A partir de acá: el atajo en memoria (confirmedFrozenThrough) que evita
// tocar la DB durante todo el día mientras no hay nada nuevo para
// congelar (ver comentario de startDriverDailyFreezeJob). isDayClosed
// también se mockea acá porque, a diferencia de ensureRangeSnapshots, la
// implementación real siempre mira el reloj real del sistema (no el `now`
// inyectado en run()) — mockearla es la única forma de controlar
// determinísticamente si "hoy" está o no cerrado en estos tests.

test("startDriverDailyFreezeJob - una vez confirmado el rezago, los ticks siguientes el mismo día (antes de las 23:30) no tocan la DB", async () => {
  const originalEnsure = dailyPerformance.ensureRangeSnapshots;
  const originalIsClosed = dailyPerformance.isDayClosed;
  let ensureCalls = 0;
  dailyPerformance.ensureRangeSnapshots = async () => {
    ensureCalls++;
    return { ok: true };
  };
  dailyPerformance.isDayClosed = () => false; // "hoy" nunca cerrado en este test
  try {
    const pool = countingPool();
    const { run, stop } = job.startDriverDailyFreezeJob({ pool, log: silentLog, intervalMs: 10_000_000, runOnStart: false });
    stop();

    const first = await run(new Date("2026-06-15T04:30:00Z"));
    assert.equal(ensureCalls, 1);
    assert.equal(pool.connects, 1, "el primer tick sí toca la DB (advisory lock)");
    assert.deepEqual(first, { fromKey: "2026-06-12", toKey: "2026-06-15" });

    const second = await run(new Date("2026-06-15T05:00:00Z")); // mismo día, media hora después
    assert.equal(ensureCalls, 1, "el segundo tick no debe volver a llamar a ensureRangeSnapshots");
    assert.equal(pool.connects, 1, "el segundo tick no debe tocar la DB en absoluto");
    assert.deepEqual(second, { fromKey: null, toKey: "2026-06-15", skipped: true });
  } finally {
    dailyPerformance.ensureRangeSnapshots = originalEnsure;
    dailyPerformance.isDayClosed = originalIsClosed;
  }
});

test("startDriverDailyFreezeJob - una vez que hoy cierra y queda confirmado, los ticks siguientes el mismo día tampoco tocan la DB", async () => {
  const originalEnsure = dailyPerformance.ensureRangeSnapshots;
  const originalIsClosed = dailyPerformance.isDayClosed;
  let ensureCalls = 0;
  dailyPerformance.ensureRangeSnapshots = async () => {
    ensureCalls++;
    return { ok: true };
  };
  let closed = false; // "hoy" (2026-06-15) recién cierra en el segundo tick
  dailyPerformance.isDayClosed = (dateKey) => (dateKey === "2026-06-15" ? closed : true);
  try {
    const pool = countingPool();
    const { run, stop } = job.startDriverDailyFreezeJob({ pool, log: silentLog, intervalMs: 10_000_000, runOnStart: false });
    stop();

    await run(new Date("2026-06-15T04:30:00Z")); // 01:30 AR, no cerrado — confirma "ayer"
    assert.equal(ensureCalls, 1);
    assert.equal(pool.connects, 1);

    closed = true; // pasó 23:30 AR
    const afterClose = await run(new Date("2026-06-16T02:35:00Z")); // 23:35 AR del 15/06
    assert.equal(ensureCalls, 2, "hoy recién cerró — tiene que confirmar de nuevo");
    assert.equal(pool.connects, 2);
    assert.deepEqual(afterClose, { fromKey: "2026-06-12", toKey: "2026-06-15" });

    const later = await run(new Date("2026-06-16T02:50:00Z")); // 23:50 AR, mismo día operativo
    assert.equal(ensureCalls, 2, "ya confirmado — no debe volver a llamar a ensureRangeSnapshots");
    assert.equal(pool.connects, 2, "ya confirmado — no debe volver a tocar la DB");
    assert.deepEqual(later, { fromKey: null, toKey: "2026-06-15", skipped: true });
  } finally {
    dailyPerformance.ensureRangeSnapshots = originalEnsure;
    dailyPerformance.isDayClosed = originalIsClosed;
  }
});

test("startDriverDailyFreezeJob - si ensureRangeSnapshots no confirma éxito ({ ok: false } o vacío), el próximo tick vuelve a tocar la DB", async () => {
  const originalEnsure = dailyPerformance.ensureRangeSnapshots;
  const originalIsClosed = dailyPerformance.isDayClosed;
  let ensureCalls = 0;
  dailyPerformance.ensureRangeSnapshots = async () => {
    ensureCalls++;
    return { ok: false };
  };
  dailyPerformance.isDayClosed = () => false;
  try {
    const pool = countingPool();
    const { run, stop } = job.startDriverDailyFreezeJob({ pool, log: silentLog, intervalMs: 10_000_000, runOnStart: false });
    stop();
    await run(new Date("2026-06-15T04:30:00Z"));
    await run(new Date("2026-06-15T05:00:00Z"));
    assert.equal(ensureCalls, 2, "sin confirmación real, cada tick debe seguir intentando");
    assert.equal(pool.connects, 2);
  } finally {
    dailyPerformance.ensureRangeSnapshots = originalEnsure;
    dailyPerformance.isDayClosed = originalIsClosed;
  }
});

test("startDriverDailyFreezeJob - al cruzar la medianoche, si ayer ya quedó confirmado y hoy todavía no cerró, el tick se saltea", async () => {
  const originalEnsure = dailyPerformance.ensureRangeSnapshots;
  const originalIsClosed = dailyPerformance.isDayClosed;
  let ensureCalls = 0;
  dailyPerformance.ensureRangeSnapshots = async () => {
    ensureCalls++;
    return { ok: true };
  };
  dailyPerformance.isDayClosed = (dateKey) => dateKey <= "2026-06-15"; // todo lo de ayer y antes, cerrado; hoy (16) no
  try {
    const pool = countingPool();
    const { run, stop } = job.startDriverDailyFreezeJob({ pool, log: silentLog, intervalMs: 10_000_000, runOnStart: false });
    stop();

    // Último tick del 15/06, ya cerrado — confirma hasta el 15.
    await run(new Date("2026-06-16T02:35:00Z")); // 23:35 AR del 15/06, "hoy" todavía es 2026-06-15
    assert.equal(ensureCalls, 1);

    // Primer tick del 16/06 de madrugada — "hoy" pasa a ser 2026-06-16, todavía no cerrado.
    const now16 = await run(new Date("2026-06-16T13:00:00Z")); // 10:00 AR del 16/06
    assert.equal(ensureCalls, 1, "ayer (15/06) ya está confirmado — no hace falta volver a tocar la DB hasta que cierre el 16/06");
    assert.equal(pool.connects, 1);
    assert.deepEqual(now16, { fromKey: null, toKey: "2026-06-16", skipped: true });
  } finally {
    dailyPerformance.ensureRangeSnapshots = originalEnsure;
    dailyPerformance.isDayClosed = originalIsClosed;
  }
});
