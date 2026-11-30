// Tests unitarios puros (sin DB, sin HTTP) del módulo de Performance
// operativa: parseo tolerante de fecha_estado, semana operativa
// viernes-jueves, y clasificación de estado. Performance es exclusivamente
// operacional (sin bonus/tarifas/vehículo — ver informe de la iteración de
// boundary); esos tests se removieron de acá.
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolvePeriod,
  parseFechaEstado,
  isValidDateKey,
  daysBetweenKeys,
} = require("../legacy/performance/performance.periods");
const { classifyEstado } = require("../legacy/performance/performance.classification");
const { classifyEnvioRow } = require("../legacy/performance/performance.service");

test("parseFechaEstado - naive ISO Lightdata (sin sufijo de zona)", () => {
  assert.deepEqual(parseFechaEstado("2026-09-15 20:59:59"), {
    dateKey: "2026-09-15",
    hour: 20,
    minute: 59,
  });
});

test("parseFechaEstado - exactamente 21:00:00 se identifica como hora 21 (no antes)", () => {
  const parsed = parseFechaEstado("2026-09-15 21:00:00");
  assert.equal(parsed.hour, 21);
});

test("parseFechaEstado - formato DD/MM/YYYY con hora", () => {
  assert.deepEqual(parseFechaEstado("15/09/2026 20:30"), {
    dateKey: "2026-09-15",
    hour: 20,
    minute: 30,
  });
});

test("parseFechaEstado - formato DD/MM/YYYY sin hora -> hour null", () => {
  assert.deepEqual(parseFechaEstado("15/09/2026"), {
    dateKey: "2026-09-15",
    hour: null,
    minute: null,
  });
});

test("parseFechaEstado - vacío/null/formato desconocido -> null", () => {
  assert.equal(parseFechaEstado(""), null);
  assert.equal(parseFechaEstado(null), null);
  assert.equal(parseFechaEstado("no es una fecha"), null);
});

// --- Contrato de timezone de fecha_estado (post-integración automática de
// Lightdata — ver informe de la iteración). `legacy.envios` se vació por
// completo: de acá en más la única fuente de `fecha_estado` es el poller de
// Lightdata, que persiste el valor crudo tal cual (con "Z" = UTC real). Ya
// no hace falta proteger el artefacto histórico de ManualLoad.tsx/SheetJS
// (legacy, sin datos vigentes, no se tocó en este cambio) — por eso el test
// que antes exigía IGNORAR el sufijo "Z" se reemplaza por el contrato
// opuesto: "Z"/offset explícito ahora SÍ es timezone real y se convierte.
// -----------------------------------------------------------------------

test("parseFechaEstado - DMY local (histórico): se interpreta literal, hora de Argentina", () => {
  assert.deepEqual(parseFechaEstado("21/09/2026 19:01"), {
    dateKey: "2026-09-21",
    hour: 19,
    minute: 1,
  });
});

test("parseFechaEstado - ISO SIN timezone: naive, se lee literal como hora de Argentina (no se asume UTC)", () => {
  assert.deepEqual(parseFechaEstado("2026-09-21T19:01:35"), {
    dateKey: "2026-09-21",
    hour: 19,
    minute: 1,
  });
});

test("parseFechaEstado - ISO con 'Z' (UTC real de Lightdata): se convierte a hora operativa de Argentina", () => {
  assert.deepEqual(parseFechaEstado("2026-09-21T22:01:35.000Z"), {
    dateKey: "2026-09-21",
    hour: 19,
    minute: 1,
  });
});

test("parseFechaEstado - ISO con offset explícito: se respeta el offset y se convierte a Argentina", () => {
  assert.deepEqual(parseFechaEstado("2026-09-21T19:01:35-03:00"), {
    dateKey: "2026-09-21",
    hour: 19,
    minute: 1,
  });
});

test("parseFechaEstado - cambio de día: un UTC de madrugada cae en el día calendario ANTERIOR en Argentina", () => {
  // 2026-09-22T01:30 UTC = 2026-09-21 22:30 en Buenos Aires (UTC-3): crítico
  // para premios diarios de choferes, que se calculan por día operativo.
  assert.deepEqual(parseFechaEstado("2026-09-22T01:30:00.000Z"), {
    dateKey: "2026-09-21",
    hour: 22,
    minute: 30,
  });
});

test("parseFechaEstado - UTC que NO cambia de día calendario en Argentina", () => {
  // 14:00 UTC = 11:00 Argentina, mismo día.
  assert.deepEqual(parseFechaEstado("2026-09-21T14:00:00.000Z"), {
    dateKey: "2026-09-21",
    hour: 11,
    minute: 0,
  });
});

// Ver informe "LYNX — Ajustes finales de Liquidaciones + Auditoría de
// Performance": toOperationalParts() pasó a reusar UNA sola instancia de
// Intl.DateTimeFormat (antes se reconstruía en cada llamada — 992ms vs
// 78ms para 12.000 llamadas, el grueso del tiempo de fetchEnviosForPeriod).
// Esto prueba que la instancia compartida no arrastra estado entre
// llamadas con inputs distintos intercalados — mismo resultado sin importar
// cuántas veces ni en qué orden se llame.
test("toOperationalParts (vía parseFechaEstado) - la instancia de Intl.DateTimeFormat compartida no arrastra estado entre llamadas intercaladas", () => {
  const inputA = "2026-09-21T22:01:35.000Z"; // -> 21/09 19:01 AR
  const inputB = "2026-09-22T01:30:00.000Z"; // -> 21/09 22:30 AR (cruza de día)
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(parseFechaEstado(inputA), { dateKey: "2026-09-21", hour: 19, minute: 1 });
    assert.deepEqual(parseFechaEstado(inputB), { dateKey: "2026-09-21", hour: 22, minute: 30 });
  }
});

test("parseFechaEstado - offset '+00:00' explícito (equivalente a Z) también convierte a Argentina", () => {
  assert.deepEqual(parseFechaEstado("2026-09-21T22:01:35+00:00"), {
    dateKey: "2026-09-21",
    hour: 19,
    minute: 1,
  });
});

test("parseFechaEstado - null / undefined / string vacío -> null", () => {
  assert.equal(parseFechaEstado(null), null);
  assert.equal(parseFechaEstado(undefined), null);
  assert.equal(parseFechaEstado(""), null);
});

test("parseFechaEstado - input inválido -> null (misma convención que antes, sin inventar una hora)", () => {
  assert.equal(parseFechaEstado("no es una fecha"), null);
  assert.equal(parseFechaEstado("2026/13"), null);
});

test("resolvePeriod - semana operativa viernes a jueves (misma definición que driverDeliveries.ts)", () => {
  const realNow = Date.now;
  Date.now = () => new Date("2026-09-17T15:00:00.000Z").getTime(); // jueves 17/09 en Argentina
  try {
    assert.deepEqual(
      { from: resolvePeriod("current_week").from, to: resolvePeriod("current_week").to },
      { from: "2026-09-11", to: "2026-09-17" }
    );
    assert.deepEqual(
      { from: resolvePeriod("previous_week").from, to: resolvePeriod("previous_week").to },
      { from: "2026-09-04", to: "2026-09-10" }
    );
    assert.deepEqual(
      { from: resolvePeriod("previous_day").from, to: resolvePeriod("previous_day").to },
      { from: "2026-09-16", to: "2026-09-16" }
    );
  } finally {
    Date.now = realNow;
  }
});

test("classifyEstado - ENTREGADO es correcto", () => {
  const c = classifyEstado("ENTREGADO", null);
  assert.equal(c.delivered, true);
  assert.equal(c.correct, true);
  assert.equal(c.incorrect, false);
});

test("classifyEstado - DEMORADO es incidencia/incorrecto", () => {
  const c = classifyEstado("DEMORADO", null);
  assert.equal(c.delayed, true);
  assert.equal(c.incorrect, true);
});

test("classifyEstado - estado intermedio (EN CAMINO) no es ni correcto ni incorrecto", () => {
  const c = classifyEstado("EN CAMINO", null);
  assert.equal(c.correct, false);
  assert.equal(c.incorrect, false);
});

// --- Fechas legacy reales (dataset auditado en la DB local: ~99.9% de
// `legacy.envios.fecha_estado` viene como "DD/MM/YYYY HH:MM", sin segundos)
// -----------------------------------------------------------------------

test("classifyEnvioRow - DMY real sin segundos, 20:59 -> antes de 21 y dentro del período", () => {
  const result = classifyEnvioRow(
    { fecha_estado: "27/08/2026 20:59", estado: "Entregado", estado_ml: null },
    "2026-08-21",
    "2026-08-27"
  );
  assert.equal(result.included, true);
  assert.equal(result.row.dateKey, "2026-08-27");
  assert.equal(result.row.before21, true);
  assert.equal(result.row.after21, false);
});

test("classifyEnvioRow - DMY 21:00 en punto -> after21 (no antes)", () => {
  const result = classifyEnvioRow(
    { fecha_estado: "27/08/2026 21:00", estado: "Entregado", estado_ml: null },
    "2026-08-21",
    "2026-08-27"
  );
  assert.equal(result.row.before21, false);
  assert.equal(result.row.after21, true);
});

test("classifyEnvioRow - DMY 21:01 -> after21", () => {
  const result = classifyEnvioRow(
    { fecha_estado: "27/08/2026 21:01", estado: "Entregado", estado_ml: null },
    "2026-08-21",
    "2026-08-27"
  );
  assert.equal(result.row.after21, true);
});

test("classifyEnvioRow - misma semántica entre DMY, ISO con segundos e ISO con T", () => {
  const base = { estado: "Entregado", estado_ml: null };
  const dmy = classifyEnvioRow({ ...base, fecha_estado: "27/08/2026 20:59" }, "2026-08-21", "2026-08-27");
  const isoSeconds = classifyEnvioRow({ ...base, fecha_estado: "2026-08-27 20:59:00" }, "2026-08-21", "2026-08-27");
  const isoT = classifyEnvioRow({ ...base, fecha_estado: "2026-08-27T20:59:00" }, "2026-08-21", "2026-08-27");

  for (const result of [dmy, isoSeconds, isoT]) {
    assert.equal(result.included, true);
    assert.equal(result.row.dateKey, "2026-08-27");
    assert.equal(result.row.hour, 20);
    assert.equal(result.row.before21, true);
    assert.equal(result.row.after21, false);
  }
});

test("classifyEnvioRow - fuera del rango (día anterior/posterior) se excluye sin marcarse unparseable", () => {
  const before = classifyEnvioRow(
    { fecha_estado: "20/08/2026 10:00", estado: "Entregado", estado_ml: null },
    "2026-08-21",
    "2026-08-27"
  );
  const after = classifyEnvioRow(
    { fecha_estado: "28/08/2026 10:00", estado: "Entregado", estado_ml: null },
    "2026-08-21",
    "2026-08-27"
  );
  assert.equal(before.included, false);
  assert.equal(before.unparseable, false);
  assert.equal(after.included, false);
  assert.equal(after.unparseable, false);
});

test("classifyEnvioRow - fecha inválida ('sin fecha') se marca unparseable y no rompe nada", () => {
  const result = classifyEnvioRow(
    { fecha_estado: "sin fecha", estado: "Entregado", estado_ml: null },
    "2026-08-21",
    "2026-08-27"
  );
  assert.equal(result.included, false);
  assert.equal(result.unparseable, true);
  assert.equal(result.row, null);
});

test("isValidDateKey - formato correcto y fecha de calendario real", () => {
  assert.equal(isValidDateKey("2026-08-27"), true);
  assert.equal(isValidDateKey("2026-13-01"), false); // mes inválido
  assert.equal(isValidDateKey("2026-02-30"), false); // día inexistente
  assert.equal(isValidDateKey("27/08/2026"), false); // formato incorrecto (DMY)
  assert.equal(isValidDateKey(""), false);
  assert.equal(isValidDateKey(undefined), false);
});

test("daysBetweenKeys - cantidad de días entre dos claves YYYY-MM-DD", () => {
  assert.equal(daysBetweenKeys("2026-08-21", "2026-08-27"), 6);
  assert.equal(daysBetweenKeys("2026-08-21", "2026-08-21"), 0);
});

test("resolvePeriod - custom respeta from/to tal cual (el día 'to' queda incluido completo)", () => {
  const period = resolvePeriod("custom", { from: "2026-08-21", to: "2026-08-27" });
  assert.equal(period.key, "custom");
  assert.equal(period.from, "2026-08-21");
  assert.equal(period.to, "2026-08-27");

  // Cualquier hora del día "to" cae en el mismo dateKey -> classifyEnvioRow
  // la incluye (no hace falta un "endExclusive" en tiempo real, ver
  // performance.periods.js).
  const lastMinuteOfDay = classifyEnvioRow(
    { fecha_estado: "27/08/2026 23:59", estado: "Entregado", estado_ml: null },
    period.from,
    period.to
  );
  assert.equal(lastMinuteOfDay.included, true);

  const nextDay = classifyEnvioRow(
    { fecha_estado: "28/08/2026 00:00", estado: "Entregado", estado_ml: null },
    period.from,
    period.to
  );
  assert.equal(nextDay.included, false);
});
