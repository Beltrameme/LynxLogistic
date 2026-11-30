// Tests unitarios del scheduler de Lightdata: cálculo de fechas/horas en
// America/Argentina/Buenos_Aires (explícito, no depende del TZ del host) y
// el guard de solapamiento. Sin DB real: pool.connect mockeado (solo lo
// necesita el advisory lock) y lightdataPollerService.runSync mockeado.
const test = require("node:test");
const assert = require("node:assert/strict");
const job = require("../legacy/lightdata/lightdataJob");
const service = require("../legacy/lightdata/lightdataPollerService");

const silentLog = { log: () => {}, error: () => {} };

// Pool falso: pg_try_advisory_lock siempre da `true` (nadie más lo tiene) y
// pg_advisory_unlock no hace nada — alcanza para probar el guard `running`
// y el scheduling sin una DB real.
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

/* ---------- timezone (explícito, no depende del TZ del proceso) ---------- */

test("todayInTZ - una medianoche UTC de enero es todavía el día anterior en Buenos Aires (UTC-3)", () => {
  // 2026-01-01T02:30:00Z = 2025-12-31 23:30 en America/Argentina/Buenos_Aires.
  const now = new Date("2026-01-01T02:30:00Z");
  assert.equal(job.todayInTZ(now), "2025-12-31");
});

test("todayInTZ - misma marca de tiempo UTC, ya entrado el día en Buenos Aires", () => {
  const now = new Date("2026-01-01T15:00:00Z"); // 12:00 en Buenos Aires
  assert.equal(job.todayInTZ(now), "2026-01-01");
});

test("hourInTZ - refleja la hora de Buenos Aires, no la de UTC", () => {
  const now = new Date("2026-06-15T04:30:00Z"); // 01:30 en Buenos Aires (UTC-3 todo el año)
  assert.equal(job.hourInTZ(now), 1);
});

test("addDays - resta un día sin caer en un huso/DST equivocado", () => {
  assert.equal(job.addDays("2026-01-01", -1), "2025-12-31");
  assert.equal(job.addDays("2026-03-01", -1), "2026-02-28");
});

/* ---------- viernes de la semana operativa ---------- */

test("fridayOfWeek - un lunes pertenece al viernes de 3 días antes", () => {
  assert.equal(job.fridayOfWeek("2026-06-15"), "2026-06-12"); // lunes -> viernes
});

test("fridayOfWeek - un viernes es su propio inicio de semana", () => {
  assert.equal(job.fridayOfWeek("2026-06-12"), "2026-06-12");
});

test("fridayOfWeek - un jueves pertenece al viernes de 6 días antes (último día de esa semana)", () => {
  assert.equal(job.fridayOfWeek("2026-06-18"), "2026-06-12");
});

/* ---------- ventana de reconciliación (ver auditoría "LYNX — Problema 1,
   reasignaciones post-cierre"): ya NO es solo "ayer + hoy" -- ahora
   reconcilia TODA la semana operativa (viernes..hoy) en cada tick, para
   que una reasignación tardía (ej. envío del viernes que LightData
   actualiza el lunes) vuelva a entrar sola, sin reconstrucción manual.
   "reconcileUntilHour" pasó a gobernar el borde viernes->jueves: agrega
   también el jueves de la semana recién cerrada, antes de esa hora. ---- */

test("datesToSync - un lunes trae viernes..lunes completos (toda la semana transcurrida)", () => {
  const now = new Date("2026-06-15T18:00:00Z"); // lunes 15:00 AR, fuera de la ventana de reconciliación
  const dates = job.datesToSync(now, 3);
  assert.deepEqual(dates, ["2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15"]);
});

test("datesToSync - un jueves (último día) trae la semana completa de 7 días", () => {
  const now = new Date("2026-06-18T18:00:00Z"); // jueves 15:00 AR
  const dates = job.datesToSync(now, 3);
  assert.deepEqual(dates, ["2026-06-12", "2026-06-13", "2026-06-14", "2026-06-15", "2026-06-16", "2026-06-17", "2026-06-18"]);
});

test("datesToSync - borde jueves→viernes: antes de la hora de reconciliación, el viernes TAMBIÉN trae el jueves de la semana que acaba de cerrar", () => {
  const now = new Date("2026-06-19T04:30:00Z"); // viernes 01:30 AR (nueva semana recién empezada)
  const dates = job.datesToSync(now, 3);
  // 2026-06-19 es viernes -> su propia semana es solo ["2026-06-19"], más
  // el jueves anterior (2026-06-18, última fecha de la semana YA CERRADA).
  assert.deepEqual(dates, ["2026-06-18", "2026-06-19"]);
});

test("datesToSync - borde jueves→viernes: pasada la hora de reconciliación, el viernes YA NO trae el jueves anterior", () => {
  const now = new Date("2026-06-19T18:00:00Z"); // viernes 15:00 AR
  const dates = job.datesToSync(now, 3);
  assert.deepEqual(dates, ["2026-06-19"]);
});

test("datesToSync - hora de reconciliación configurable (mismo borde viernes→jueves)", () => {
  const now = new Date("2026-06-19T08:30:00Z"); // viernes 05:30 AR
  assert.deepEqual(job.datesToSync(now, 6), ["2026-06-18", "2026-06-19"]);
  assert.deepEqual(job.datesToSync(now, 5), ["2026-06-19"]);
});

test("datesToSync - nunca incluye fechas futuras a 'hoy'", () => {
  const now = new Date("2026-06-15T18:00:00Z"); // lunes
  const dates = job.datesToSync(now, 3);
  assert.ok(dates.every((d) => d <= "2026-06-15"), "ninguna fecha debe superar 'hoy'");
});

test("windowFor - arma fecha_desde/fecha_hasta del día completo", () => {
  assert.deepEqual(job.windowFor("2026-06-15"), {
    fechaDesde: "2026-06-15 00:00:00",
    fechaHasta: "2026-06-15 23:59:59",
  });
});

/* ---------- hotPathWindow (ver "LYNX — Validación integral pre-deploy",
   2026-10-07): ventana única del hot path -- reemplaza el loop día-por-
   día de datesToSync() dentro de startLightdataJob. [hoy-14, hoy] en una
   sola llamada, nunca una fecha por día. ------------------------------- */

test("hotPathWindow - ventana [hoy-14, hoy] para un 'hoy' fijo, con el default de 14 días", () => {
  const now = new Date("2026-10-07T15:00:00Z"); // miércoles 12:00 AR -> hoy = 2026-10-07
  const w = job.hotPathWindow(now);
  assert.equal(w.fromDate, "2026-09-23");
  assert.equal(w.toDate, "2026-10-07");
  assert.equal(w.fechaDesde, "2026-09-23 00:00:00");
  assert.equal(w.fechaHasta, "2026-10-07 23:59:59");
});

test("hotPathWindow - daysBack es configurable", () => {
  const now = new Date("2026-10-07T15:00:00Z");
  const w = job.hotPathWindow(now, 7);
  assert.equal(w.fromDate, "2026-09-30");
  assert.equal(w.toDate, "2026-10-07");
});

test("hotPathWindow - incluye 'hoy' completo (23:59:59), nunca corta el día en curso", () => {
  const now = new Date("2026-10-07T03:00:00Z"); // 00:00 AR -> recién empezando el día en Argentina
  const w = job.hotPathWindow(now);
  assert.equal(w.toDate, "2026-10-07");
  assert.equal(w.fechaHasta, "2026-10-07 23:59:59");
});

test("DEFAULT_HOT_PATH_DAYS_BACK coincide con HISTORICAL_MAX_DAYS_BACK -- la ventana del hot path ya cubre el mismo alcance que cubría lightdata-historico", () => {
  assert.equal(job.DEFAULT_HOT_PATH_DAYS_BACK, job.HISTORICAL_MAX_DAYS_BACK);
  assert.equal(job.DEFAULT_HOT_PATH_DAYS_BACK, 14);
});

/* ---------- reconciliación histórica (ver auditoría "LYNX — Problema 1"):
   datesToSync nunca vuelve a mirar un día una vez que sale de la semana
   operativa actual -- la mayoría de los "+600 reprogramado" stale en
   legacy.envios se explican exactamente por eso. historicalWindow computa
   una ventana ANCHA [hoy-14, hoy-2] para un segundo job, independiente y
   mucho menos frecuente, que la pide en UNA sola llamada (no día por día)
   -- ver lightdataJob.js para el detalle y la medición empírica contra la
   API real que lo respalda. ---------------------------------------------- */

test("historicalWindow - ventana [hoy-14, hoy-2] para un 'hoy' fijo", () => {
  const now = new Date("2026-06-19T18:00:00Z"); // viernes 15:00 AR -> hoy = 2026-06-19
  const w = job.historicalWindow(now);
  assert.equal(w.fromDate, "2026-06-05"); // 2026-06-19 - 14
  assert.equal(w.toDate, "2026-06-17"); // 2026-06-19 - 2
  assert.deepEqual(w, {
    fromDate: "2026-06-05",
    toDate: "2026-06-17",
    fechaDesde: "2026-06-05 00:00:00",
    fechaHasta: "2026-06-17 23:59:59",
  });
});

test("historicalWindow - nunca incluye 'hoy' ni 'ayer': esos ya los cubre el hot path (datesToSync) cada 5'", () => {
  const now = new Date("2026-06-19T18:00:00Z");
  const today = job.todayInTZ(now);
  const yesterday = job.addDays(today, -1);
  const w = job.historicalWindow(now);
  assert.ok(w.toDate < yesterday, "el borde superior de la ventana histórica debe quedar antes de 'ayer'");
  assert.ok(w.toDate !== today && w.toDate !== yesterday);

  // Comparación explícita contra lo que datesToSync() devolvería para el
  // mismo 'now': ningún día de la ventana histórica debe pisar esas fechas.
  const hotPathDates = new Set(job.datesToSync(now));
  let cursor = w.fromDate;
  while (cursor <= w.toDate) {
    assert.ok(!hotPathDates.has(cursor), `${cursor} no debería estar en ambas ventanas a la vez`);
    cursor = job.addDays(cursor, 1);
  }
});

test("historicalWindow - caso de la auditoría: un jueves descalificado que se resuelve el lunes siguiente cae DENTRO de la ventana histórica y FUERA de datesToSync", () => {
  // Jueves 2026-06-18: última fecha de esa semana operativa. "now" se mueve
  // al lunes siguiente (2026-06-22), ya bien afuera de la ventana de
  // reconciliación de datesToSync (que solo mira la semana operativa EN
  // CURSO + el borde de reconciliación de 3am) -- hoy, ese jueves ya no
  // vuelve a sincronizarse nunca más. La ventana histórica nueva sí lo
  // alcanza (está a solo 4 días, muy dentro de [hoy-14, hoy-2]).
  const THURSDAY = "2026-06-18";
  const now = new Date("2026-06-22T18:00:00Z"); // lunes 15:00 AR (nueva semana operativa, lejos del borde de las 3am)

  const hotPathDates = job.datesToSync(now);
  assert.ok(!hotPathDates.includes(THURSDAY), "datesToSync ya no debe traer ese jueves: quedó fuera de la semana operativa actual");

  const w = job.historicalWindow(now);
  assert.ok(THURSDAY >= w.fromDate && THURSDAY <= w.toDate, "el jueves debe caer dentro de la ventana histórica [hoy-14, hoy-2]");
});

/* ---------- startHistoricalReconciliationJob: mismo patrón de
   scheduling/guards que startLightdataJob, pero con UNA sola llamada a
   runSync por tick (la ventana ancha completa), nunca una por día. ------- */

test("startHistoricalReconciliationJob - una corrida invoca runSync UNA sola vez con la ventana [hoy-14, hoy-2]", async () => {
  const calls = [];
  const original = service.runSync;
  service.runSync = async (_pool, { fechaDesde, fechaHasta }) => {
    calls.push({ fechaDesde, fechaHasta });
    return { received: 5, inserted: 1, updated: 2, unchanged: 2, skipped: 0, durationMs: 9500, runId: 1 };
  };

  try {
    const { run, stop } = job.startHistoricalReconciliationJob({
      pool: fakePool(),
      log: silentLog,
      intervalMs: 10_000_000,
      runOnStart: false,
    });
    stop();

    const now = new Date("2026-06-19T18:00:00Z");
    const out = await run(now);

    assert.equal(calls.length, 1, "debe llamar a runSync una sola vez, nunca una por día");
    assert.deepEqual(calls[0], { fechaDesde: "2026-06-05 00:00:00", fechaHasta: "2026-06-17 23:59:59" });
    assert.equal(out.inserted, 1);
    assert.equal(out.fromDate, "2026-06-05");
    assert.equal(out.toDate, "2026-06-17");
  } finally {
    service.runSync = original;
  }
});

test("startHistoricalReconciliationJob - un error de runSync no tumba el job y se reporta en el resultado", async () => {
  const original = service.runSync;
  service.runSync = async () => {
    throw new Error("Lightdata caído");
  };

  try {
    const { run, stop } = job.startHistoricalReconciliationJob({
      pool: fakePool(),
      log: silentLog,
      intervalMs: 10_000_000,
      runOnStart: false,
    });
    stop();

    const out = await run(new Date("2026-06-19T18:00:00Z"));
    assert.equal(out.error, "Lightdata caído");
  } finally {
    service.runSync = original;
  }
});

test("startHistoricalReconciliationJob - usa una clave de advisory lock DISTINTA a la del poller normal", () => {
  assert.notEqual(job.HISTORICAL_LOCK_KEY, job.LOCK_KEY);
});

test("startHistoricalReconciliationJob - un tick en curso saltea al siguiente (mismo guard 'running' que el poller normal)", async () => {
  let calls = 0;
  let resolveFirst;
  const original = service.runSync;
  service.runSync = () =>
    new Promise((resolve) => {
      resolveFirst = resolve;
      calls++;
    }).then(() => ({ received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1, runId: 1 }));

  try {
    const { run, stop } = job.startHistoricalReconciliationJob({ pool: fakePool(), log: silentLog, intervalMs: 10_000_000 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1);

    const second = await run();
    assert.equal(second, null, "un tick ya en curso debe saltearse");
    assert.equal(calls, 1);

    resolveFirst();
    stop();
  } finally {
    service.runSync = original;
  }
});

/* ---------- guard de solapamiento (running en memoria) ---------- */

test("startLightdataJob - un tick en curso saltea al siguiente si se lo llama antes de terminar", async () => {
  let calls = 0;
  let resolveFirst;
  const original = service.runSync;
  service.runSync = () =>
    new Promise((resolve) => {
      resolveFirst = resolve;
      calls++;
    }).then(() => ({ received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1, runId: 1 }));

  try {
    const { run, stop } = job.startLightdataJob({ pool: fakePool(), log: silentLog, intervalMs: 10_000_000 });
    // El propio arranque de startLightdataJob ya dispara un run() interno
    // (fire-and-forget) que queda colgado en el runSync mockeado. Se le da
    // margen real (no solo microtasks) para que su cadena de awaits
    // (pool.connect -> advisory lock -> runSync) llegue a incrementar
    // `calls` antes de afirmar nada.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1, "el tick de arranque debe haber llegado a invocar runSync una vez");

    // Mientras ese primer tick sigue abierto (running=true), un segundo
    // intento explícito debe saltearse sin invocar runSync de nuevo.
    const second = await run();
    assert.equal(second, null, "un tick ya en curso debe saltear al que llega encima");
    assert.equal(calls, 1, "runSync no debe invocarse una segunda vez mientras el primer tick sigue abierto");

    resolveFirst();
    stop();
  } finally {
    service.runSync = original;
  }
});

// Modelo simplificado (ver "LYNX — Validación integral pre-deploy",
// 2026-10-07): reemplaza el viejo test "corre una vez por cada fecha de
// datesToSync" -- ya NO hay un loop día-por-día, el hot path llama
// runSync() UNA sola vez por tick con la ventana de hotPathWindow().
test("startLightdataJob - UNA sola llamada a runSync por tick, con la ventana [hoy-14, hoy] (nunca un loop por fecha)", async () => {
  const calls = [];
  const original = service.runSync;
  service.runSync = async (_pool, { fechaDesde, fechaHasta }) => {
    calls.push({ fechaDesde, fechaHasta });
    return { received: 2000, inserted: 50, updated: 100, unchanged: 1850, skipped: 0, durationMs: 9000, runId: 1 };
  };

  try {
    const { run, stop } = job.startLightdataJob({
      pool: fakePool(),
      log: silentLog,
      intervalMs: 10_000_000,
      runOnStart: false,
    });
    stop();
    const now = new Date("2026-10-07T15:00:00Z"); // miércoles 12:00 AR
    const out = await run(now);

    assert.equal(calls.length, 1, "runSync debe llamarse exactamente una vez por tick, nunca una por fecha");
    assert.equal(calls[0].fechaDesde, "2026-09-23 00:00:00", "rango desde hoy-14");
    assert.equal(calls[0].fechaHasta, "2026-10-07 23:59:59", "rango hasta hoy, día completo");
    assert.equal(out.fromDate, "2026-09-23");
    assert.equal(out.toDate, "2026-10-07");
    assert.equal(out.inserted, 50);
  } finally {
    service.runSync = original;
  }
});

test("startLightdataJob - un error de runSync no tumba el job, el resultado trae el error sin reventar", async () => {
  const original = service.runSync;
  service.runSync = async () => {
    throw new Error("Lightdata respondió HTTP 429 (retryAfterSeconds=30)");
  };

  try {
    const { run, stop } = job.startLightdataJob({
      pool: fakePool(),
      log: silentLog,
      intervalMs: 10_000_000,
      runOnStart: false,
    });
    stop();
    const out = await run(new Date("2026-10-07T15:00:00Z"));
    assert.equal(out.error, "Lightdata respondió HTTP 429 (retryAfterSeconds=30)");
  } finally {
    service.runSync = original;
  }
});

test("startLightdataJob - daysBack configurable cambia la ventana efectiva de la llamada real a runSync", async () => {
  const calls = [];
  const original = service.runSync;
  service.runSync = async (_pool, { fechaDesde, fechaHasta }) => {
    calls.push({ fechaDesde, fechaHasta });
    return { received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1, runId: 1 };
  };

  try {
    const { run, stop } = job.startLightdataJob({
      pool: fakePool(),
      log: silentLog,
      intervalMs: 10_000_000,
      daysBack: 7,
      runOnStart: false,
    });
    stop();
    await run(new Date("2026-10-07T15:00:00Z"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fechaDesde, "2026-09-30 00:00:00");
  } finally {
    service.runSync = original;
  }
});

// Precedencia de flags (ver "LYNX — Correcciones finales antes de cerrar
// FASE B", sección 4): LIGHTDATA_POLLER_ENABLED es el MASTER — en "false"
// apaga TODO, sin importar LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED.
// Funciones puras, nunca tocan process.env real — se les pasa un objeto
// cualquiera, así el test no puede tener efectos colaterales entre sí ni
// sobre el resto de la suite.
test("isPollerEnabled/isHistoricalReconciliationEnabled - las 4 combinaciones de flags", () => {
  // master ON (sin fijar) + historical ON (sin fijar) -> ambos.
  assert.equal(job.isPollerEnabled({}), true);
  assert.equal(job.isHistoricalReconciliationEnabled({}), true);

  // master ON + historical OFF explícito -> poller normal sí, histórico no.
  assert.equal(job.isPollerEnabled({ LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED: "false" }), true);
  assert.equal(job.isHistoricalReconciliationEnabled({ LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED: "false" }), false);

  // master OFF, historical sin fijar -> ninguno (el master manda).
  assert.equal(job.isPollerEnabled({ LIGHTDATA_POLLER_ENABLED: "false" }), false);
  assert.equal(job.isHistoricalReconciliationEnabled({ LIGHTDATA_POLLER_ENABLED: "false" }), false);

  // master OFF + historical ON explícito -> igual ninguno: el master
  // manda SIEMPRE, el flag del histórico nunca puede "ganarle".
  assert.equal(
    job.isHistoricalReconciliationEnabled({ LIGHTDATA_POLLER_ENABLED: "false", LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED: "true" }),
    false
  );

  // master ON explícito + historical ON explícito -> ambos.
  assert.equal(
    job.isHistoricalReconciliationEnabled({ LIGHTDATA_POLLER_ENABLED: "true", LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED: "true" }),
    true
  );
});

/* ---------- index.js no agenda un segundo scheduler automático (ver
   "LYNX — Validación integral pre-deploy", 2026-10-07) -----------------
   Lectura del código fuente, sin ejecutar nada (mismo patrón que
   "deleteLegacyData - el TRUNCATE alcanza únicamente legacy.envios",
   server/test/reconstructLegacyRoute.test.js) -- no se puede levantar
   index.js dentro del test (arranca el servidor real y escucha el
   puerto), así que se audita su fuente directamente. */
const fs = require("fs");
const path = require("path");

test("index.js ya NO invoca startHistoricalReconciliationJob automáticamente al arrancar", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.doesNotMatch(src, /startHistoricalReconciliationJob\s*\(/, "el segundo scheduler automático debe estar eliminado de index.js");
  // La función sigue disponible en lightdataJob.js (reutilizable para
  // reconciliación manual/futura) -- acá solo se audita que index.js no
  // la invoque como job automático.
  assert.equal(typeof job.startHistoricalReconciliationJob, "function", "la infraestructura sigue existiendo, solo no se agenda sola");
});

test("index.js sigue invocando startLightdataJob (el único scheduler automático de Lightdata que queda)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.match(src, /startLightdataJob\s*\(/);
});

/* ---------- History sigue dependiendo únicamente del mismo upsert/
   trigger (ver "LYNX — Validación integral pre-deploy"): el hot path
   simplificado sigue llamando a la MISMA service.runSync() de siempre --
   nunca se agregó un camino paralelo que escriba legacy.envios o dispare
   History por otro lado. La prueba de que el trigger realmente se
   dispara con datos reales ya vive en
   server/test/enviosEstadoHistorial.integration.test.js (sin tocar acá,
   ese archivo no cambió) -- esto solo confirma, a nivel de job, que
   sigue siendo la única puerta de entrada. ----------------------------- */
test("startLightdataJob sigue usando exactamente service.runSync (mismo upsert/trigger de siempre, ningún camino paralelo nuevo)", async () => {
  const calls = [];
  const original = service.runSync;
  service.runSync = async (poolArg, opts) => {
    calls.push({ poolArg, opts });
    return { received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1, runId: 1 };
  };
  try {
    const fp = fakePool();
    const { run, stop } = job.startLightdataJob({ pool: fp, log: silentLog, intervalMs: 10_000_000, runOnStart: false });
    stop();
    await run(new Date("2026-10-07T15:00:00Z"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].poolArg, fp, "se le pasa el mismo pool de siempre, sin una conexión paralela");
    assert.ok("fechaDesde" in calls[0].opts && "fechaHasta" in calls[0].opts, "misma forma de parámetros de siempre para runSync");
  } finally {
    service.runSync = original;
  }
});
