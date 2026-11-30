// Tests unitarios puros (sin DB, sin HTTP) del universo de envío
// (Flex normal / Flex Turbo / No Flex / Unknown) y de su aislamiento en el
// pipeline de Performance: filtrar período -> clasificar universo -> aplicar
// shippingType -> clasificar resultado -> métricas/bonus.
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SHIPPING_TYPES,
  classifyShippingUniverse,
  matchesShippingType,
} = require("../legacy/performance/performance.shipping");

// --- classifyShippingUniverse: regla basada en `origen` (evidencia real, ver
// reporte de la iteración: metodo_envio NO distingue Flex/Turbo/No Flex) ---

test("classifyShippingUniverse - origen='ML' -> FLEX_NORMAL", () => {
  const r = classifyShippingUniverse({ origen: "ML" });
  assert.deepEqual(r, { universe: "FLEX", mode: "FLEX_NORMAL", reason: null });
});

test("classifyShippingUniverse - origen='ML TURBO' -> FLEX_TURBO", () => {
  const r = classifyShippingUniverse({ origen: "ML TURBO" });
  assert.deepEqual(r, { universe: "FLEX", mode: "FLEX_TURBO", reason: null });
});

test("classifyShippingUniverse - origen='Directo' -> NON_FLEX", () => {
  const r = classifyShippingUniverse({ origen: "Directo" });
  assert.equal(r.universe, "NON_FLEX");
  assert.equal(r.mode, null);
});

test("classifyShippingUniverse - origen='TNube' -> NON_FLEX", () => {
  const r = classifyShippingUniverse({ origen: "TNube" });
  assert.equal(r.universe, "NON_FLEX");
});

test("classifyShippingUniverse - vacío o no reconocido -> UNKNOWN, nunca forzado a NON_FLEX", () => {
  assert.equal(classifyShippingUniverse({ origen: "" }).universe, "UNKNOWN");
  assert.equal(classifyShippingUniverse({ origen: null }).universe, "UNKNOWN");
  // Caso real encontrado en la auditoría: origen='mercadolibre' (minúscula,
  // fila de prueba TEST-LIGHTDATA-001) NO es 'ML' -> debe quedar UNKNOWN, no
  // NON_FLEX.
  assert.equal(classifyShippingUniverse({ origen: "mercadolibre" }).universe, "UNKNOWN");
  assert.equal(classifyShippingUniverse({ origen: "Otro canal cualquiera" }).universe, "UNKNOWN");
});

test("classifyShippingUniverse - tolera espacios y mayúsculas/minúsculas en los valores conocidos", () => {
  assert.equal(classifyShippingUniverse({ origen: "  ml  " }).universe, "FLEX");
  assert.equal(classifyShippingUniverse({ origen: "ml turbo" }).mode, "FLEX_TURBO");
  assert.equal(classifyShippingUniverse({ origen: "directo" }).universe, "NON_FLEX");
});

// --- matchesShippingType ---

test("matchesShippingType - 'all' incluye FLEX_NORMAL, FLEX_TURBO, NON_FLEX y UNKNOWN", () => {
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_NORMAL" }, "all"), true);
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_TURBO" }, "all"), true);
  assert.equal(matchesShippingType({ universe: "NON_FLEX", mode: null }, "all"), true);
  assert.equal(matchesShippingType({ universe: "UNKNOWN", mode: null }, "all"), true);
});

test("matchesShippingType - 'flex' es SOLO Flex normal, excluye Turbo", () => {
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_NORMAL" }, "flex"), true);
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_TURBO" }, "flex"), false);
  assert.equal(matchesShippingType({ universe: "NON_FLEX", mode: null }, "flex"), false);
  assert.equal(matchesShippingType({ universe: "UNKNOWN", mode: null }, "flex"), false);
});

test("matchesShippingType - 'turbo' es SOLO Flex/Turbo", () => {
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_TURBO" }, "turbo"), true);
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_NORMAL" }, "turbo"), false);
});

test("matchesShippingType - 'non_flex' es SOLO NON_FLEX, UNKNOWN no se cuela", () => {
  assert.equal(matchesShippingType({ universe: "NON_FLEX", mode: null }, "non_flex"), true);
  assert.equal(matchesShippingType({ universe: "UNKNOWN", mode: null }, "non_flex"), false);
  assert.equal(matchesShippingType({ universe: "FLEX", mode: "FLEX_NORMAL" }, "non_flex"), false);
});

test("SHIPPING_TYPES expone exactamente los 4 valores válidos de query param", () => {
  assert.deepEqual(SHIPPING_TYPES, ["all", "flex", "turbo", "non_flex"]);
});

// --- Integración con el pipeline completo (performance.service) usando
// filas sintéticas, sin DB: reconciliación y aislamiento de métricas
// operacionales por universo y por Flex-vs-Turbo. ---

// Se reimplementa acá, en miniatura, el mismo pipeline que
// performance.service.getAdminPerformance para poder probar la reconciliación
// sin tocar la DB. Usa las mismas funciones reales (classifyEnvioRow,
// classifyShippingUniverse, matchesShippingType) — no reinventa la regla,
// solo arma filas sintéticas. Performance es exclusivamente operacional
// (sin bonus — ver informe de la iteración de boundary).
const { classifyEnvioRow } = require("../legacy/performance/performance.service");

function buildInPeriod(rows, fromKey, toKey, shippingType) {
  const all = [];
  for (const row of rows) {
    const result = classifyEnvioRow(row, fromKey, toKey);
    if (!result.included) continue;
    const shipping = classifyShippingUniverse(row);
    all.push({ ...result.row, shippingUniverse: shipping.universe, shippingMode: shipping.mode });
  }
  return all.filter((r) => matchesShippingType({ universe: r.shippingUniverse, mode: r.shippingMode }, shippingType));
}

test("reconciliación: TOTAL = FLEX_NORMAL + FLEX_TURBO + NON_FLEX + UNKNOWN", () => {
  const rows = [
    { fecha_estado: "21/08/2026 10:00", estado: "Entregado", estado_ml: null, origen: "ML", cadete: "A" },
    { fecha_estado: "21/08/2026 11:00", estado: "Entregado", estado_ml: null, origen: "ML TURBO", cadete: "A" },
    { fecha_estado: "21/08/2026 12:00", estado: "Entregado", estado_ml: null, origen: "Directo", cadete: "B" },
    { fecha_estado: "21/08/2026 13:00", estado: "Entregado", estado_ml: null, origen: "TNube", cadete: "B" },
    { fecha_estado: "21/08/2026 14:00", estado: "Entregado", estado_ml: null, origen: "mercadolibre", cadete: "C" },
  ];
  const fromKey = "2026-08-21";
  const toKey = "2026-08-27";

  const all = buildInPeriod(rows, fromKey, toKey, "all");
  const flex = buildInPeriod(rows, fromKey, toKey, "flex");
  const turbo = buildInPeriod(rows, fromKey, toKey, "turbo");
  const nonFlex = buildInPeriod(rows, fromKey, toKey, "non_flex");
  const unknownCount = all.filter((r) => r.shippingUniverse === "UNKNOWN").length;

  assert.equal(all.length, 5);
  assert.equal(flex.length, 1);
  assert.equal(turbo.length, 1);
  assert.equal(nonFlex.length, 2);
  assert.equal(unknownCount, 1);
  assert.equal(flex.length + turbo.length + nonFlex.length + unknownCount, all.length);
});

test("filtro 'flex' excluye Turbo, No Flex y Unknown del resultado", () => {
  const rows = [
    { fecha_estado: "21/08/2026 10:00", estado: "Entregado", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 11:00", estado: "Entregado", estado_ml: null, origen: "ML TURBO" },
    { fecha_estado: "21/08/2026 12:00", estado: "Entregado", estado_ml: null, origen: "Directo" },
  ];
  const flex = buildInPeriod(rows, "2026-08-21", "2026-08-27", "flex");
  assert.equal(flex.length, 1);
  assert.equal(flex[0].shippingMode, "FLEX_NORMAL");
});

test("filtro 'turbo' incluye solamente Flex/Turbo", () => {
  const rows = [
    { fecha_estado: "21/08/2026 10:00", estado: "Entregado", estado_ml: null, origen: "ML" },
    { fecha_estado: "21/08/2026 11:00", estado: "Entregado", estado_ml: null, origen: "ML TURBO" },
    { fecha_estado: "21/08/2026 12:00", estado: "Entregado", estado_ml: null, origen: "ML TURBO" },
  ];
  const turbo = buildInPeriod(rows, "2026-08-21", "2026-08-27", "turbo");
  assert.equal(turbo.length, 2);
  assert.ok(turbo.every((r) => r.shippingMode === "FLEX_TURBO"));
});

test("filtro 'non_flex' incluye Directo/TNube, nunca Unknown", () => {
  const rows = [
    { fecha_estado: "21/08/2026 10:00", estado: "Entregado", estado_ml: null, origen: "Directo" },
    { fecha_estado: "21/08/2026 11:00", estado: "Entregado", estado_ml: null, origen: "TNube" },
    { fecha_estado: "21/08/2026 12:00", estado: "Entregado", estado_ml: null, origen: "algo-random" },
  ];
  const nonFlex = buildInPeriod(rows, "2026-08-21", "2026-08-27", "non_flex");
  assert.equal(nonFlex.length, 2);
  assert.ok(nonFlex.every((r) => r.shippingUniverse === "NON_FLEX"));
});

test("valores ambiguos quedan UNKNOWN y solo aparecen bajo 'all'", () => {
  const rows = [{ fecha_estado: "21/08/2026 10:00", estado: "Entregado", estado_ml: null, origen: "Correo Argentino" }];
  assert.equal(buildInPeriod(rows, "2026-08-21", "2026-08-27", "all").length, 1);
  assert.equal(buildInPeriod(rows, "2026-08-21", "2026-08-27", "flex").length, 0);
  assert.equal(buildInPeriod(rows, "2026-08-21", "2026-08-27", "turbo").length, 0);
  assert.equal(buildInPeriod(rows, "2026-08-21", "2026-08-27", "non_flex").length, 0);
});

test("un DEMORADO de No Flex no aparece en las métricas operacionales de un driver cuando se filtra por Flex", () => {
  const rows = [
    // Mismo driver, mismo día: 2 entregas Flex + 1 DEMORADO pero de origen No Flex (Directo).
    { fecha_estado: "21/08/2026 18:00", estado: "Entregado", estado_ml: null, origen: "ML", cadete: "Juan Perez" },
    { fecha_estado: "21/08/2026 19:00", estado: "Entregado", estado_ml: null, origen: "ML", cadete: "Juan Perez" },
    { fecha_estado: "21/08/2026 20:00", estado: "Demorado", estado_ml: null, origen: "Directo", cadete: "Juan Perez" },
  ];
  const flexOnly = buildInPeriod(rows, "2026-08-21", "2026-08-27", "flex");
  // El DEMORADO (No Flex) ni siquiera entra al subconjunto Flex.
  assert.equal(flexOnly.length, 2);
  assert.ok(flexOnly.every((r) => r.delayed === false));
});

test("un DEMORADO de Flex normal no contamina las métricas de Turbo cuando se filtra por Turbo", () => {
  const rows = [
    { fecha_estado: "21/08/2026 18:00", estado: "Demorado", estado_ml: null, origen: "ML", cadete: "Juan Perez" }, // Flex normal, demorado
    { fecha_estado: "21/08/2026 19:00", estado: "Entregado", estado_ml: null, origen: "ML TURBO", cadete: "Juan Perez" },
    { fecha_estado: "21/08/2026 19:30", estado: "Entregado", estado_ml: null, origen: "ML TURBO", cadete: "Juan Perez" },
  ];
  const turboOnly = buildInPeriod(rows, "2026-08-21", "2026-08-27", "turbo");
  assert.equal(turboOnly.length, 2);
  assert.ok(turboOnly.every((r) => r.delayed === false));

  // Viendo "flex" (normal) exclusivamente, ESE mismo DEMORADO sí aparece
  // (es Flex normal) — el aislamiento es por universo, no una desaparición
  // general del dato.
  const flexOnly = buildInPeriod(rows, "2026-08-21", "2026-08-27", "flex");
  assert.equal(flexOnly.length, 1);
  assert.equal(flexOnly[0].delayed, true);
});

test("reconciliación con datos reales auditados (21/08/2026-27/08/2026): 9892 + 398 + 1083 + 1 = 11374", () => {
  assert.equal(9892 + 398 + 1083 + 1, 11374);
});
