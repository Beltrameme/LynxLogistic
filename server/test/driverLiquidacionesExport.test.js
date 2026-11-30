// Export Excel de Liquidaciones -> Choferes: puro, sin DB — arma workbooks
// a partir de fixtures ya calculadas (mismo shape que produce Driver Daily
// Performance, ver driverDailyPerformance.service.js/toDriverDeliveryDetailRow
// en driverLiquidaciones.service.js). Verifica la estructura pedida en
// "LYNX — Driver Daily Performance + Premios Elite" + "LYNX — Bloque final
// de correcciones" (ítem 6): una hoja "Resumen" + una hoja POR DÍA, cada
// una con el esquema actual (Fecha colecta/Tracking/Tienda/Destinatario/
// Dirección/CP/Zona/Estado/Same Day/Base/Premio Elite/Total/Estado Premio/
// Motivo Premio/Causante Pérdida Global) — Método de envío/Turbo/Doble ya
// NO son columnas; nunca expone pricing_status interno, override,
// manual_price, observación, ni ningún precio Store/ML/margen ajeno a la
// liquidación del Driver.
const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const { PassThrough } = require("stream");

const { buildDriverWorkbook, sendZip } = require("../legacy/driverLiquidaciones/driverLiquidacionesExport");
const { PRICING_STATUS } = require("../legacy/liquidaciones/pricing.service");

function fakeRes() {
  const stream = new PassThrough();
  stream.headers = {};
  stream.setHeader = (name, value) => { stream.headers[name] = value; };
  const chunks = [];
  stream.on("data", (c) => chunks.push(c));
  stream.getBuffer = () => Buffer.concat(chunks);
  return stream;
}

const PERIOD = { key: "current_week", from: "2026-09-18", to: "2026-09-24", label: "x", fromDisplay: "Viernes 18/09", toDisplay: "Jueves 24/09" };

// Columnas de la hoja de día (1-indexed, ver DAY_HEADERS en
// driverLiquidacionesExport.js) — Método de envío/Turbo/Doble se quitaron,
// Same Day se agregó (ver "LYNX — Bloque final de correcciones", ítem 6).
const COL = {
  FECHA_COLECTA: 1, TRACKING: 2, STORE: 3, DESTINATARIO: 4, DIRECCION: 5, CP: 6, ZONA: 7,
  ESTADO: 8, SAME_DAY: 9, BASE: 10, PREMIO: 11, TOTAL: 12,
  ESTADO_PREMIO: 13, MOTIVO_PREMIO: 14, CAUSANTE: 15,
};

function awardedRow(overrides = {}) {
  return {
    lightdata_id: 1,
    tracking: "TRK-1",
    fecha_colecta: "2026-09-18T12:00:00",
    destinatario: "Juan Perez",
    direccion: "Calle Falsa 123",
    cp: "1000",
    tier: "CABA",
    estado: "Entregado",
    metodo_envio: "Super Express",
    tariff_name: "Moto",
    is_turbo: false,
    turbo_source: null,
    is_double: false,
    calculated_base_price: 1500,
    base_price: 1500,
    manual_price: null,
    elite_eligible: true,
    elite_awarded: true,
    elite_bonus: 200,
    elite_status: "AWARDED",
    elite_reason: null,
    final_price: 1700,
    pricing_status: PRICING_STATUS.PRICED,
    has_override: false,
    override_observation: null,
    store_name: "Love Is Back",
    lightdata_username: "juanperez",
    ...overrides,
  };
}

function lostRow(overrides = {}) {
  return awardedRow({
    lightdata_id: 4,
    tracking: "TRK-4",
    elite_awarded: false,
    elite_bonus: 0,
    elite_status: "LOST",
    elite_reason: "Premio perdido — Demorado",
    final_price: 1500,
    ...overrides,
  });
}

function pendingRow(overrides = {}) {
  return {
    lightdata_id: 2,
    tracking: "TRK-2",
    fecha_colecta: "2026-09-18T13:00:00",
    destinatario: null,
    direccion: null,
    cp: "9999",
    tier: null,
    estado: "En camino",
    metodo_envio: null,
    tariff_name: "Moto",
    is_turbo: false,
    turbo_source: null,
    is_double: false,
    calculated_base_price: null,
    base_price: null,
    manual_price: null,
    elite_eligible: false,
    elite_awarded: false,
    elite_bonus: 0,
    elite_status: "UNPRICED",
    elite_reason: null,
    final_price: null,
    pricing_status: PRICING_STATUS.NO_TIER,
    has_override: false,
    override_observation: null,
    store_name: "Love Is Back",
    lightdata_username: "juanperez",
    ...overrides,
  };
}

function dayTotals(deliveries) {
  const priced = deliveries.filter((d) => d.pricing_status === PRICING_STATUS.PRICED);
  const base = priced.reduce((s, d) => s + (d.base_price || 0), 0);
  const premios = priced.reduce((s, d) => s + (d.elite_bonus || 0), 0);
  return { deliveries: deliveries.length, pricedDeliveries: priced.length, base, premios, total: base + premios };
}

function oneDay(dateKey, dayLabel, deliveries, { closed = true, eliteStatus = null, eliteReason = null, eliteCausantes = [] } = {}) {
  return { dateKey, dayLabel, closed, deliveries, eliteStatus, eliteReason, eliteCausantes, totals: dayTotals(deliveries) };
}

function summaryOfDays(days) {
  const all = days.flatMap((d) => d.deliveries);
  const priced = all.filter((d) => d.pricing_status === PRICING_STATUS.PRICED);
  const totalReparto = priced.reduce((s, d) => s + (d.base_price || 0), 0);
  const premioElite = priced.reduce((s, d) => s + (d.elite_bonus || 0), 0);
  return {
    deliveries: all.length,
    pricedDeliveries: priced.length,
    unresolvedDeliveries: all.length - priced.length,
    totalReparto,
    premioElite,
    colecta: null,
    totalFinal: totalReparto + premioElite,
    tariffName: all[0]?.tariff_name ?? null,
  };
}

// Los nombres de hoja de Excel no admiten "/" (safeSheetName lo reemplaza
// por espacio) — se busca por índice, nunca por el string original del
// dayLabel, para no acoplar el test a esa sanitización.
function sheetRows(workbook, index) {
  const sheet = workbook.worksheets[index];
  const rows = [];
  sheet.eachRow((row) => rows.push(row.values));
  return rows;
}

test("workbook - una hoja Resumen + una hoja por día, en ese orden", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const names = wb.worksheets.map((s) => s.name);
  assert.equal(names[0], "Resumen");
  assert.equal(names[1], "Viernes 18 09", '"/" no es válido en un nombre de hoja de Excel, se sanitiza a espacio');
});

test("hoja de día - columnas son exactamente el esquema aprobado Fase 1.5 (Driver)", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const headerRow = rows.find((r) => r[2] === "Tracking");
  assert.deepEqual(headerRow.slice(1), [
    "Fecha colecta", "Tracking", "Tienda", "Destinatario", "Dirección", "CP", "Zona", "Estado",
    "Same Day", "Base", "Premio Elite", "Total", "Estado Premio", "Motivo Premio",
    "Causante Pérdida Global",
  ]);
});

test("hoja de día - envío con Premio ganado: Base/Premio/Total correctos, Estado = Ganado", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const dataRow = rows.find((r) => r[COL.TRACKING] === "TRK-1");
  assert.equal(dataRow[COL.STORE], "Love Is Back");
  assert.equal(dataRow[COL.ZONA], "CABA");
  assert.equal(dataRow[COL.ESTADO], "Entregado");
  assert.equal(dataRow[COL.SAME_DAY], "Sí", "por defecto (same_day no especificado), se exporta como Sí");
  assert.equal(dataRow[COL.BASE], 1500);
  assert.equal(dataRow[COL.PREMIO], 200);
  assert.equal(dataRow[COL.TOTAL], 1700);
  assert.equal(dataRow[COL.ESTADO_PREMIO], "Ganado");
});

test("hoja de día - Fecha colecta es datetime REAL de Excel (dd/mm/yyyy hh:mm), sin corrimiento", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow({ fecha_colecta: "2026-09-18T09:45:00" })])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const sheet = wb.worksheets[1];
  let dataRow = null;
  sheet.eachRow((row) => { if (row.getCell(COL.TRACKING).value === "TRK-1") dataRow = row; });
  const fechaCell = dataRow.getCell(COL.FECHA_COLECTA);
  assert.ok(fechaCell.value instanceof Date);
  assert.equal(fechaCell.numFmt, "dd/mm/yyyy hh:mm");
  assert.equal(fechaCell.value.toISOString(), "2026-09-18T09:45:00.000Z");
});

test("hoja de día - Same Day se exporta como 'Sí'/'No' (ver auditoría 'LYNX — Reasignación Same Day')", async () => {
  const days = [
    oneDay("2026-09-18", "Viernes 18/09", [
      awardedRow({ same_day: true }),
      lostRow({ lightdata_id: 5, tracking: "TRK-5", same_day: false }),
    ]),
  ];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const rowSameDay = rows.find((r) => r[COL.TRACKING] === "TRK-1");
  const rowNotSameDay = rows.find((r) => r[COL.TRACKING] === "TRK-5");
  assert.equal(rowSameDay[COL.SAME_DAY], "Sí");
  assert.equal(rowNotSameDay[COL.SAME_DAY], "No");
});

test("hoja de día - Método de envío/Turbo/Doble ya NO son columnas (ver 'LYNX — Bloque final de correcciones', ítem 6)", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow({ is_turbo: true, is_double: true, metodo_envio: "Super Express" })])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const headerRow = rows.find((r) => r[2] === "Tracking").slice(1);
  for (const removed of ["Método de envío", "Turbo", "Doble"]) {
    assert.ok(!headerRow.includes(removed), `"${removed}" no debe ser una columna`);
  }
});

test("hoja de día - Tracking y CP se exportan como texto forzado", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow({ tracking: "90000000001", cp: "1000" })])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const sheet = wb.worksheets[1];
  let dataRow = null;
  sheet.eachRow((row) => { if (row.getCell(COL.TRACKING).value === "90000000001") dataRow = row; });
  assert.ok(dataRow, "la fila con el tracking de 11 dígitos debe existir tal cual, sin notación científica");
  assert.equal(dataRow.getCell(COL.TRACKING).numFmt, "@");
  assert.equal(dataRow.getCell(COL.CP).numFmt, "@");
});

test("hoja de día - envío con Premio perdido: Premio en 0, Total = Base, Motivo visible", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [lostRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const dataRow = rows.find((r) => r[COL.TRACKING] === "TRK-4");
  assert.equal(dataRow[COL.BASE], 1500);
  assert.equal(dataRow[COL.PREMIO], "", "celda vacía (0 no se escribe como valor), nunca se confunde con Ganado");
  assert.equal(dataRow[COL.TOTAL], 1500);
  assert.equal(dataRow[COL.ESTADO_PREMIO], "Perdido");
  assert.equal(dataRow[COL.MOTIVO_PREMIO], "Premio perdido — Demorado");
});

test("hoja de día - envío pendiente exporta Base/Total vacíos, NUNCA $0", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [pendingRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const dataRow = rows.find((r) => r[COL.TRACKING] === "TRK-2");
  assert.equal(dataRow[COL.BASE], "");
  assert.equal(dataRow[COL.TOTAL], "");
  assert.notEqual(dataRow[COL.BASE], 0);
});

test("hoja de día - nunca expone pricing_status/override/manual_price/observación ni precio Store/ML/margen como columna", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow({ has_override: true, manual_price: 999, override_observation: "nota interna" })])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const headerRow = rows.find((r) => r[2] === "Tracking");
  const headerCells = headerRow.slice(1);
  assert.equal(headerCells.length, 15, "exactamente 15 columnas (sin Método de envío/Turbo/Doble, con Same Day y Causante Pérdida Global), nada de campos internos");
  for (const cell of headerCells) {
    assert.doesNotMatch(String(cell), /pricing_status|override|manual|observ|margen|ganancia/i);
  }
});

test("hoja de día - tiene autofilter y freeze panes sobre la tabla de detalle", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const sheet = wb.worksheets[1];
  assert.ok(sheet.autoFilter, "debe tener autofilter configurado");
  assert.ok(sheet.views?.[0]?.state === "frozen", "debe tener freeze panes");
});

test("hoja de día - totales al pie: Base, Premios, Total del día", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow(), lostRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const totalsRow = rows.find((r) => r[9] === "Totales");
  assert.ok(totalsRow, "debe existir la fila de Totales");
  assert.equal(totalsRow[10], 3000, "Base: 1500 + 1500");
  assert.equal(totalsRow[11], 200, "Premios: solo el ganado");
  assert.equal(totalsRow[12], 3200, "Total: 3000 + 200");
});

test("Resumen - resumen por día primero, TOTAL BASE/PREMIOS/GENERAL al final", async () => {
  const days = [
    oneDay("2026-09-18", "Viernes 18/09", [awardedRow()]),
    oneDay("2026-09-19", "Sábado 19/09", [lostRow()]),
  ];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 0);
  const labels = rows.map((r) => r[1]);
  assert.ok(labels.includes("TOTAL BASE"));
  assert.ok(labels.includes("TOTAL PREMIOS"));
  assert.ok(labels.includes("TOTAL GENERAL"));

  const totalBaseRow = rows.find((r) => r[1] === "TOTAL BASE");
  assert.equal(totalBaseRow[2], 3000);
  const totalPremiosRow = rows.find((r) => r[1] === "TOTAL PREMIOS");
  assert.equal(totalPremiosRow[2], 200);
  const totalGeneralRow = rows.find((r) => r[1] === "TOTAL GENERAL");
  assert.equal(totalGeneralRow[2], 3200);

  const viernesRow = rows.find((r) => typeof r[1] === "string" && r[1].startsWith("Viernes"));
  assert.equal(viernesRow[3], 1500);
  assert.equal(viernesRow[4], 200);
  assert.equal(viernesRow[5], 1700);

  // El resumen por día aparece ANTES que los totales de la semana (mismo
  // orden que pidió el informe: por día primero, generales al final).
  const dayRowIndex = rows.findIndex((r) => typeof r[1] === "string" && r[1].startsWith("Viernes"));
  const totalRowIndex = rows.findIndex((r) => r[1] === "TOTAL BASE");
  assert.ok(dayRowIndex < totalRowIndex, "el resumen por día va antes que los totales generales");
});

test("hoja de día - resumen final: Premio Elite GANADO/PERDIDO + Motivo", async () => {
  const daysGanado = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow()], { eliteStatus: "GANADO", eliteReason: null })];
  const wbGanado = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(daysGanado), days: daysGanado });
  const rowsGanado = sheetRows(wbGanado, 1);
  const verdictRow = rowsGanado.find((r) => r[1] === "Premio Elite");
  assert.equal(verdictRow[2], "✅ GANADO");

  const daysPerdido = [oneDay("2026-09-18", "Viernes 18/09", [lostRow()], { eliteStatus: "PERDIDO", eliteReason: "Demorado" })];
  const wbPerdido = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(daysPerdido), days: daysPerdido });
  const rowsPerdido = sheetRows(wbPerdido, 1);
  const verdictRowPerdido = rowsPerdido.find((r) => r[1] === "Premio Elite");
  assert.equal(verdictRowPerdido[2], "❌ PERDIDO");
  const motivoRow = rowsPerdido.find((r) => r[1] === "Motivo (del día completo)");
  assert.equal(motivoRow[2], "Demorado");
});

// Ver auditoría "LYNX — Aura Flex / Elite individual vs pérdida global":
// el bug real exportaba Estado=Entregado + Motivo Premio=Reprogramado
// después de las 23:00 para 63 filas que nunca estuvieron reprogramadas.
test("hoja de día - un envío LOST-pero-exitoso exporta SU PROPIO motivo, nunca el del causante; el causante se marca aparte", async () => {
  const causante = lostRow({
    lightdata_id: 99,
    tracking: "AURA-CAUSANTE-001",
    estado: "Reprogramado",
    elite_reason: "Reprogramado después de las 23:00",
    elite_is_causante: true,
  });
  const exitosoSinPremio = lostRow({
    lightdata_id: 100,
    tracking: "AURA-ENTREGADO-001",
    estado: "Entregado",
    elite_reason: "Entregado antes de las 21:00", // verdad individual — NUNCA "Reprogramado..."
    elite_is_causante: false,
  });
  const days = [
    oneDay("2026-10-02", "Viernes 02/10", [causante, exitosoSinPremio], {
      eliteStatus: "PERDIDO",
      eliteReason: "Reprogramado después de las 23:00",
      eliteCausantes: [{ lightdata_id: 99, tracking: "AURA-CAUSANTE-001", store_name: "STORE TEST AURA", reason: "Reprogramado después de las 23:00" }],
    }),
  ];
  const wb = buildDriverWorkbook({ driverName: "Aura Flex", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);

  const rowExitoso = rows.find((r) => r[COL.TRACKING] === "AURA-ENTREGADO-001");
  assert.equal(rowExitoso[COL.ESTADO], "Entregado");
  // Motivo Premio ahora muestra la taxonomía visible (ver "LYNX — Cierre
  // definitivo Elite/Snapshot 06/10", punto 5-6), no el texto crudo —
  // "Elite — ..." nunca "Reprogramado" — ese envío se entregó bien.
  assert.equal(rowExitoso[COL.MOTIVO_PREMIO], "Elite — Entregado antes de las 21:00", "nunca debe decir Reprogramado — ese envío se entregó bien");
  assert.equal(rowExitoso[COL.CAUSANTE], "", "no es causante");

  const rowCausante = rows.find((r) => r[COL.TRACKING] === "AURA-CAUSANTE-001");
  assert.equal(rowCausante[COL.MOTIVO_PREMIO], "Regular — Envío reprogramado post 21");
  assert.equal(rowCausante[COL.CAUSANTE], "Sí", "el causante real sí se marca en la columna nueva");

  // El resumen del día muestra el motivo global + identifica al causante por tracking/Store.
  const motivoRow = rows.find((r) => r[1] === "Motivo (del día completo)");
  assert.equal(motivoRow[2], "Reprogramado después de las 23:00");
  const causanteRow = rows.find((r) => r[1] === "Envío causante");
  assert.match(causanteRow[2], /AURA-CAUSANTE-001/);
  assert.match(causanteRow[2], /STORE TEST AURA/);
});

// Ver auditoría "LYNX — Reasignación Same Day": un envío reasignado emite
// dos filas — evidencia (bajo el driver histórico, no pagable) y económica
// (bajo el dueño actual, Same Day=No). El Excel debe reflejar ambas sin
// confundirlas con un envío pendiente ni con un Premio real.
test("hoja de día - fila de evidencia (is_elite_evidence_only) exporta Base/Premio/Total vacíos, Same Day=Sí, nunca 'Pendiente'", async () => {
  const evidencia = lostRow({
    lightdata_id: 50,
    tracking: "TEST-EVIDENCIA",
    elite_reason: "Reprogramado después de las 23:00",
    elite_is_causante: true,
    base_price: null,
    final_price: null,
    elite_bonus: 0,
    same_day: true,
    is_elite_evidence_only: true,
  });
  const days = [oneDay("2026-09-18", "Viernes 18/09", [evidencia])];
  const wb = buildDriverWorkbook({ driverName: "Driver Histórico", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const row = rows.find((r) => r[COL.TRACKING] === "TEST-EVIDENCIA");
  assert.equal(row[COL.SAME_DAY], "Sí", "para el driver histórico, el envío SÍ pertenece a su propia ventana Same Day");
  assert.equal(row[COL.BASE], "", "evidencia: nunca un valor, y NUNCA el texto 'Pendiente'");
  assert.equal(row[COL.PREMIO], "");
  assert.equal(row[COL.TOTAL], "");
  assert.equal(row[COL.CAUSANTE], "Sí", "sigue identificándose como causante real de ese día");
});

test("hoja de día - fila económica reasignada (same_day=false) exporta Same Day=No y cobra Base real, sin motivo/causante ajeno", async () => {
  const economica = awardedRow({
    lightdata_id: 51,
    tracking: "TEST-ECONOMICA",
    elite_status: null,
    elite_reason: null,
    elite_is_causante: false,
    elite_bonus: 0,
    base_price: 1800,
    final_price: 1800,
    same_day: false,
    is_elite_evidence_only: false,
  });
  const days = [oneDay("2026-09-18", "Viernes 18/09", [economica])];
  const wb = buildDriverWorkbook({ driverName: "Driver Actual", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const row = rows.find((r) => r[COL.TRACKING] === "TEST-ECONOMICA");
  assert.equal(row[COL.SAME_DAY], "No");
  assert.equal(row[COL.BASE], 1800, "cobra la Base real aunque Same Day sea No");
  assert.equal(row[COL.PREMIO], "", "nunca Premio por un envío que no es Same Day propio");
  assert.equal(row[COL.MOTIVO_PREMIO], "", "no hereda ningún motivo ajeno — Same Day=No ya es la explicación");
  assert.equal(row[COL.CAUSANTE], "", "nunca puede ser causante de un día que no es el suyo");
});

// Ítem 3 (ver "LYNX — Correcciones finales antes de cerrar FASE B"): orden
// Flex -> Flex Turbo -> Tienda Nube -> Directo -> Otros, SOLO dentro de
// Liquidaciones (retractado para Lista Legacy) — puramente visual, nunca
// toca totales/cálculos.
test("hoja de día - orden Flex -> Flex Turbo -> Tienda Nube -> Directo -> Otros, sin alterar los totales del día", async () => {
  const directo = awardedRow({ lightdata_id: 10, tracking: "TRK-DIRECTO", origen: "Directo", is_turbo: false, base_price: 1000, elite_bonus: 0, final_price: 1000 });
  const otros = awardedRow({ lightdata_id: 11, tracking: "TRK-OTROS", origen: "OtroOrigenRaro", is_turbo: false, base_price: 1000, elite_bonus: 0, final_price: 1000 });
  const flexTurbo = awardedRow({ lightdata_id: 12, tracking: "TRK-FLEXTURBO", origen: "MercadoLibre", is_turbo: true, base_price: 1000, elite_bonus: 0, final_price: 1000 });
  const tn = awardedRow({ lightdata_id: 13, tracking: "TRK-TN", origen: "TN", is_turbo: false, base_price: 1000, elite_bonus: 0, final_price: 1000 });
  const flex = awardedRow({ lightdata_id: 14, tracking: "TRK-FLEX", origen: "MercadoLibre", is_turbo: false, base_price: 1000, elite_bonus: 200, final_price: 1200 });
  // A propósito "revueltas" en la entrada (Directo, Otros, FlexTurbo, TN, Flex).
  const deliveries = [directo, otros, flexTurbo, tn, flex];
  const days = [oneDay("2026-09-18", "Viernes 18/09", deliveries)];
  const totalsAntes = dayTotals(deliveries);

  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 1);
  const trackingOrder = rows.map((r) => r[COL.TRACKING]).filter((t) => typeof t === "string" && t.startsWith("TRK-"));
  assert.deepEqual(trackingOrder, ["TRK-FLEX", "TRK-FLEXTURBO", "TRK-TN", "TRK-DIRECTO", "TRK-OTROS"]);

  // Los totales del día (ya precalculados por dayTotals, ver oneDay() más
  // arriba) nunca se recalculan a partir del array reordenado — deben
  // seguir siendo exactamente los mismos.
  assert.deepEqual(days[0].totals, totalsAntes);
  const totalsRow = rows.find((r) => r[9] === "Totales");
  assert.equal(totalsRow[10], totalsAntes.base);
  assert.equal(totalsRow[11], totalsAntes.premios);
  assert.equal(totalsRow[12], totalsAntes.total);
});

test("Resumen - avisa envíos sin precio, sin incluirlos en el total", async () => {
  const days = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow(), pendingRow()])];
  const wb = buildDriverWorkbook({ driverName: "Juan Perez", period: PERIOD, summary: summaryOfDays(days), days });
  const rows = sheetRows(wb, 0);
  const warnRow = rows.find((r) => typeof r[1] === "string" && r[1].includes("sin precio asignado"));
  assert.ok(warnRow, "debe avisar sobre el envío pendiente");
  const totalRow = rows.find((r) => r[1] === "TOTAL BASE");
  assert.equal(totalRow[2], 1500, "el total NO incluye el envío pendiente");
});

// Masivo = ZIP con un .xlsx por Chofer, construido con buildDriverWorkbook —
// EXACTAMENTE la misma función que el individual.
test("Excel masivo - ZIP con un .xlsx por Chofer, mismo detalle que el individual", async () => {
  const daysA = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow()])];
  const daysB = [oneDay("2026-09-18", "Viernes 18/09", [awardedRow({ lightdata_id: 3, tracking: "TRK-3", store_name: "Pensado por Bebés", lightdata_username: "mariagomez" })])];
  const drivers = [
    { driverId: 1, driverName: "Juan Perez", lightdataUsername: "juanperez" },
    { driverId: 2, driverName: "Maria Gomez", lightdataUsername: "mariagomez" },
  ];
  const driverDetails = new Map([
    ["1", { summary: summaryOfDays(daysA), days: daysA }],
    ["2", { summary: summaryOfDays(daysB), days: daysB }],
  ]);
  const entries = drivers.map((d) => ({
    name: `liquidacion_${d.driverName}`,
    workbook: buildDriverWorkbook({ driverName: d.driverName, period: PERIOD, ...driverDetails.get(String(d.driverId)) }),
  }));

  const res = fakeRes();
  await sendZip(res, "choferes.zip", entries);
  const zip = await JSZip.loadAsync(res.getBuffer());
  const names = Object.keys(zip.files);
  assert.equal(names.length, 2, "un .xlsx por cada uno de los 2 choferes");

  const juanBuf = await zip.files["liquidacion_Juan Perez.xlsx"].async("nodebuffer");
  const juanWb = new ExcelJS.Workbook();
  await juanWb.xlsx.load(juanBuf);
  let bulkTotal;
  juanWb.worksheets[1].eachRow((row) => {
    if (row.values[2] === "TRK-1") bulkTotal = row.values[COL.TOTAL];
  });
  assert.equal(bulkTotal, 1700, "el total dentro del ZIP es idéntico al individual — misma función");
});
