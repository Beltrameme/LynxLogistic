// Reconstrucción puntual de la semana WYN (ver informe "Liquidaciones —
// Cierre de la semana", Parte 2). Puro en cuanto al armado de fechas: se
// mockea lightdataPollerService.runSync para no pegarle a LightData real
// ni a la DB — lo que se prueba es la ITERACIÓN día por día, nunca un
// pedido de rango ancho de una sola vez.
const test = require("node:test");
const assert = require("node:assert/strict");

const service = require("../legacy/lightdata/lightdataPollerService");
const { reconstructWeek } = require("../legacy/lightdata/reconstructCurrentWeek");

test("reconstructWeek - llama runSync UNA vez por día, nunca un solo pedido con el rango completo", async () => {
  const calls = [];
  const original = service.runSync;
  service.runSync = async (pool, { fechaDesde, fechaHasta }) => {
    calls.push({ fechaDesde, fechaHasta });
    return { received: 1, inserted: 1, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 };
  };
  try {
    await reconstructWeek({ from: "2026-09-18", to: "2026-09-20", log: { log() {}, error() {} } });
    assert.equal(calls.length, 3, "3 días (18, 19, 20) -> 3 llamadas separadas, una por día");
    assert.deepEqual(calls.map((c) => c.fechaDesde), ["2026-09-18 00:00:00", "2026-09-19 00:00:00", "2026-09-20 00:00:00"]);
    assert.deepEqual(calls.map((c) => c.fechaHasta), ["2026-09-18 23:59:59", "2026-09-19 23:59:59", "2026-09-20 23:59:59"]);
  } finally {
    service.runSync = original;
  }
});

test("reconstructWeek - from==to reconstruye un solo día", async () => {
  const calls = [];
  const original = service.runSync;
  service.runSync = async (pool, args) => {
    calls.push(args);
    return { received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 };
  };
  try {
    await reconstructWeek({ from: "2026-09-23", to: "2026-09-23", log: { log() {}, error() {} } });
    assert.equal(calls.length, 1);
  } finally {
    service.runSync = original;
  }
});

test("reconstructWeek - si un día falla, sigue con los demás (no aborta todo el rango)", async () => {
  const original = service.runSync;
  let n = 0;
  service.runSync = async () => {
    n += 1;
    if (n === 2) throw new Error("Lightdata caído un momento");
    return { received: 1, inserted: 0, updated: 1, unchanged: 0, skipped: 0, durationMs: 1 };
  };
  try {
    const results = await reconstructWeek({ from: "2026-09-18", to: "2026-09-20", log: { log() {}, error() {} } });
    assert.equal(results.length, 3);
    assert.ok(results[1].error, "el día que falló queda marcado con error");
    assert.ok(!results[0].error && !results[2].error, "los otros dos días igual se procesan");
  } finally {
    service.runSync = original;
  }
});
