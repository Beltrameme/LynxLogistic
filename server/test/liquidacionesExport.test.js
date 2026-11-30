// Export Excel de Liquidaciones > Clientes: puro, sin DB — arma workbooks a
// partir de fixtures ya calculadas (mismo shape que produce
// liquidaciones.service.js: toDeliveryDetailRow) y verifica que el Excel
// es un documento COMERCIAL + de conciliación limpio — nunca expone
// pricing_status interno, override, manual_price ni observación como
// columna propia; "Estado" es siempre el estado OPERATIVO real del envío,
// nunca "VALORIZADO"; y nunca expone precio/costo interno ajeno a la
// liquidación comercial del Store (precio ML, precio chofer, margen,
// ganancia — ver auditoría Fase 1.5).
const test = require("node:test");
const assert = require("node:assert/strict");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const { PassThrough } = require("stream");

const { buildClienteWorkbook, buildDashboardWorkbook, sendZip } = require("../legacy/liquidaciones/liquidacionesExport");
const { PRICING_STATUS, applyDiscount } = require("../legacy/liquidaciones/pricing.service");

// "res" de mentira para probar sendZip sin un server HTTP real: un stream
// grabable con la misma interfaz mínima que usa liquidacionesExport.js
// (setHeader + los eventos de un Writable real).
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

// Columnas del detalle (1-indexed, ver DETAIL_HEADERS en liquidacionesExport.js).
const COL = {
  FECHA_COLECTA: 1, FECHA_ESTADO: 2, TRACKING: 3, DESTINATARIO: 4, DIRECCION: 5, CP: 6,
  LOCALIDAD: 7, ZONA: 8, ESTADO: 9, CHOFER: 10, METODO: 11, TURBO: 12, DOBLE: 13, PRECIO: 14, COBRANZA: 15,
};

function pricedRow(overrides = {}) {
  return {
    lightdata_id: 1,
    tracking: "TRK-1",
    fecha_colecta: "2026-09-21T12:00:00.000Z",
    fecha_estado: "2026-09-21T15:14:00.000Z",
    destinatario: "Juan Perez",
    direccion: "Calle Falsa 123",
    cp: "1000",
    localidad: " Victoria ",
    cadete: "testcadete",
    metodo_envio: "Super Express",
    tier: "CABA",
    estado: "Entregado",
    tariff_name: "ST",
    is_turbo: false,
    turbo_source: null,
    is_double: false,
    calculated_base_price: 3600,
    calculated_price: 3600,
    discount: 0,
    manual_price: null,
    final_price: 3600,
    pricing_status: PRICING_STATUS.PRICED,
    pricing_reason: null,
    has_override: false,
    override_observation: null,
    cobranza: null,
    ...overrides,
  };
}

function pendingRow(overrides = {}) {
  return {
    lightdata_id: 2,
    tracking: "TRK-2",
    fecha_colecta: "2026-09-21T13:00:00.000Z",
    fecha_estado: null,
    destinatario: null,
    direccion: null,
    cp: "9999",
    localidad: null,
    cadete: null,
    metodo_envio: null,
    tier: null,
    estado: "En camino",
    tariff_name: "ST",
    is_turbo: false,
    turbo_source: null,
    is_double: false,
    calculated_base_price: null,
    calculated_price: null,
    discount: 0,
    manual_price: null,
    final_price: null,
    pricing_status: PRICING_STATUS.NO_TIER,
    pricing_reason: "CP 9999 sin zona cargada para la tarifa ST",
    has_override: false,
    override_observation: null,
    cobranza: null,
    ...overrides,
  };
}

// Misma fórmula que liquidaciones.service.js summarizeDeliveries: subtotal
// = SUMA de precios COMERCIALES (final_price, sin descuento), el descuento
// se aplica UNA vez acá, nunca por fila. Cobranzas: suma sobre TODOS los
// envíos (no solo priced) y siempre resta de "Total liquidación" — nunca
// un neto negativo (ver informe "Nueva respuesta LightData").
function summaryOf(deliveries) {
  const priced = deliveries.filter((d) => d.pricing_status === PRICING_STATUS.PRICED);
  const subtotal = priced.reduce((s, d) => s + d.final_price, 0);
  const discount = deliveries[0]?.discount ?? 0;
  const total = applyDiscount(subtotal, discount);
  const cobranzaTotal = Math.round(deliveries.reduce((s, d) => s + (d.cobranza || 0), 0) * 100) / 100;
  const net = Math.round((total - cobranzaTotal) * 100) / 100;
  const settleType = net >= 0 ? "TOTAL_A_PAGAR" : "MONTO_A_RENDIR";
  return {
    deliveries: deliveries.length,
    pricedDeliveries: priced.length,
    unresolvedDeliveries: deliveries.length - priced.length,
    subtotalBeforeDiscount: subtotal,
    discountAmount: Math.round((subtotal - total) * 100) / 100,
    total,
    discount,
    tariffName: deliveries[0]?.tariff_name ?? null,
    cobranzaTotal,
    settleType,
    netAmount: Math.abs(net),
  };
}

// Helpers de lectura robustos a la posición exacta de filas (el resumen
// superior puede crecer/encogerse según descuento/cobranzas/pendientes) —
// buscan por etiqueta/columna 1 en vez de asumir un número de fila fijo.
function findHeaderRowIndex(sheet) {
  for (let i = 1; i <= sheet.rowCount; i++) {
    if (sheet.getRow(i).getCell(1).value === "Fecha colecta") return i;
  }
  throw new Error("No se encontró la fila de headers del detalle");
}

function dataRows(sheet) {
  const headerIdx = findHeaderRowIndex(sheet);
  const rows = [];
  for (let i = headerIdx + 1; i <= sheet.rowCount; i++) {
    const row = sheet.getRow(i);
    if (row.getCell(COL.TRACKING).value) rows.push(row);
  }
  return rows;
}

function findSummaryRow(sheet, label) {
  const headerIdx = findHeaderRowIndex(sheet);
  for (let i = 1; i < headerIdx; i++) {
    if (sheet.getRow(i).getCell(1).value === label) return sheet.getRow(i);
  }
  return null;
}

// --- columnas: núcleo operativo + solo lo comercial, nada interno --------

test("export individual - columnas son exactamente el esquema aprobado Fase 1.5 (Store)", async () => {
  const deliveries = [pricedRow()];
  const workbook = buildClienteWorkbook({ storeName: "Love Is Back", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const headerIdx = findHeaderRowIndex(sheet);
  const headers = sheet.getRow(headerIdx).values.filter((v) => v !== undefined && v !== null);
  assert.deepEqual(headers, [
    "Fecha colecta", "Fecha estado", "Tracking", "Destinatario", "Dirección", "CP",
    "Localidad", "Zona", "Estado", "Chofer", "Método de envío", "Turbo", "Doble",
    "Precio", "Cobranzas",
  ]);
});

test("export individual - NUNCA expone pricing_status/override/manual_price/observación ni precio interno (ML/chofer/margen) en ninguna celda", async () => {
  const deliveries = [pricedRow({ has_override: true, manual_price: 999, override_observation: "dato interno sensible" })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const allValues = [];
  sheet.eachRow((row) => row.eachCell({ includeEmpty: false }, (cell) => allValues.push(String(cell.value))));
  const flat = allValues.join(" | ");
  assert.ok(!flat.includes("dato interno sensible"), "la observación interna nunca debe llegar al Excel del cliente");
  assert.ok(!flat.toUpperCase().includes("VALORIZADO"), '"VALORIZADO" nunca debe aparecer en el Excel del cliente');
  assert.ok(!flat.toUpperCase().includes("OVERRIDE"), '"Override" nunca debe aparecer como columna/valor');
  assert.ok(!flat.toUpperCase().includes("MARGEN"), '"Margen" nunca debe aparecer');
  assert.ok(!flat.toUpperCase().includes("GANANCIA"), '"Ganancia" nunca debe aparecer');
});

// --- estado operativo real, nunca pricing_status -------------------------

test("export individual - Estado es el estado OPERATIVO real del envío, no el pricing_status interno", async () => {
  const deliveries = [pricedRow({ estado: "Entregado" }), pendingRow({ estado: "En camino" })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const estados = dataRows(sheet).map((r) => r.getCell(COL.ESTADO).value);
  assert.deepEqual(estados, ["Entregado", "En camino"]);
});

// --- fecha: datetime real, con hora, timezone Argentina correcto ---------

test("export individual - Fecha colecta y Fecha estado se exportan como datetime REAL de Excel (dd/mm/yyyy hh:mm), con hora, sin corrimiento", async () => {
  // legacy.envios guarda fecha_colecta/fecha_estado SIN huso explícito
  // (naive) — los dígitos YA son hora de pared de Argentina (ver
  // parseFechaEstado). Un string con "Z" es un caso DISTINTO (instante UTC
  // real, se convierte a Argentina) — no es el formato real de estos campos.
  const deliveries = [pricedRow({ fecha_colecta: "2026-09-22T14:32:00", fecha_estado: "2026-09-22T17:05:00" })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const row = dataRows(sheet)[0];
  const fechaColecta = row.getCell(COL.FECHA_COLECTA);
  const fechaEstado = row.getCell(COL.FECHA_ESTADO);
  assert.ok(fechaColecta.value instanceof Date, "Fecha colecta debe ser un Date real, no texto");
  assert.equal(fechaColecta.numFmt, "dd/mm/yyyy hh:mm");
  // 14:32 se conserva tal cual -> el dd/mm/yyyy hh:mm que ve Excel coincide
  // exactamente con lo que muestra Lynx, sin corrimiento de huso.
  assert.equal(fechaColecta.value.toISOString(), "2026-09-22T14:32:00.000Z");
  assert.ok(fechaEstado.value instanceof Date);
  assert.equal(fechaEstado.value.toISOString(), "2026-09-22T17:05:00.000Z");
});

test("export individual - un envío sin fecha_estado exporta esa celda vacía, nunca una fecha inventada", async () => {
  const deliveries = [pendingRow({ fecha_estado: null })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.FECHA_ESTADO).value, "");
});

// --- Tracking/CP: texto forzado, nunca notación científica ---------------

test("export individual - Tracking y CP se exportan como texto forzado (numFmt '@')", async () => {
  const deliveries = [pricedRow({ tracking: "1234567890123", cp: "1000" })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.TRACKING).value, "1234567890123");
  assert.equal(row.getCell(COL.TRACKING).numFmt, "@");
  assert.equal(row.getCell(COL.CP).value, "1000");
  assert.equal(row.getCell(COL.CP).numFmt, "@");
});

// --- Localidad: trim seguro, sin inventar ---------------------------------

test("export individual - Localidad se exporta con trim seguro, y vacía (no inventada) si no hay dato", async () => {
  const deliveries = [pricedRow({ localidad: "  Victoria  " }), pendingRow({ localidad: null })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const rows = dataRows(sheet);
  assert.equal(rows[0].getCell(COL.LOCALIDAD).value, "Victoria");
  assert.equal(rows[1].getCell(COL.LOCALIDAD).value, "");
});

// --- precio: nunca $0, nunca calculado-vs-override, número real -----------

test("export individual - un envío pendiente nunca exporta $0 en Precio, queda vacío", async () => {
  const deliveries = [pendingRow()];
  const workbook = buildClienteWorkbook({ storeName: "Store Pendiente", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.PRECIO).value, "");
});

test("export individual - Turbo/Doble se exportan como 'Sí'/'No' legible, y el Precio ya es el final (con ×2/manual si corresponde)", async () => {
  const deliveries = [pricedRow({ tracking: "TURBO-1", is_turbo: true, turbo_source: "REAL", is_double: true, final_price: 5000 })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.TURBO).value, "Sí");
  assert.equal(row.getCell(COL.DOBLE).value, "Sí");
  assert.equal(row.getCell(COL.PRECIO).value, 5000);
  assert.equal(typeof row.getCell(COL.PRECIO).value, "number", "el precio debe ser un número real, no un string formateado");
});

test("export individual - Chofer y Método de envío se exportan con el dato ya existente, sin lógica nueva", async () => {
  const deliveries = [pricedRow({ cadete: "juanperez", metodo_envio: "AMBA ENVIO ESTANDAR" })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.CHOFER).value, "juanperez");
  assert.equal(row.getCell(COL.METODO).value, "AMBA ENVIO ESTANDAR");
});

// --- autofilter / freeze panes --------------------------------------------

test("export individual - tiene autofilter y freeze panes sobre la tabla de detalle", async () => {
  const deliveries = [pricedRow()];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  assert.ok(sheet.autoFilter, "debe tener autofilter configurado");
  assert.ok(sheet.views?.[0]?.state === "frozen", "debe tener freeze panes");
});

// --- descuento en el resumen ----------------------------------------------

test("resumen - descuento 0% no muestra fila de Descuento ni Subtotal", async () => {
  const deliveries = [pricedRow({ discount: 0 })];
  const workbook = buildClienteWorkbook({ storeName: "Love Is Back", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  assert.equal(findSummaryRow(sheet, "Subtotal"), null, "0% no debe mostrar fila de subtotal");
  const headerIdx = findHeaderRowIndex(sheet);
  let sawDescuento = false;
  for (let i = 1; i < headerIdx; i++) {
    const v = sheet.getRow(i).getCell(1).value;
    if (typeof v === "string" && v.toLowerCase().includes("descuento")) sawDescuento = true;
  }
  assert.ok(!sawDescuento, "0% no debe mostrar fila de descuento");
  assert.ok(findSummaryRow(sheet, "Total liquidación"));
  assert.ok(findSummaryRow(sheet, "Total a pagar"), "sin cobranzas, el neto se muestra igual como Total a pagar");
});

test("resumen - descuento >0% muestra Subtotal, Descuento X% (monto) y Total liquidación", async () => {
  // final_price es el precio COMERCIAL (sin descontar) — el 10% se aplica
  // una sola vez a nivel de la liquidación, nunca en la fila.
  const deliveries = [pricedRow({ discount: 0.1, calculated_base_price: 10000, final_price: 10000 })];
  const workbook = buildClienteWorkbook({ storeName: "Pensado por Bebés", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const subtotalRow = findSummaryRow(sheet, "Subtotal");
  const descuentoRow = findSummaryRow(sheet, "Descuento 10%");
  const totalRow = findSummaryRow(sheet, "Total liquidación");
  const totalAPagarRow = findSummaryRow(sheet, "Total a pagar");

  assert.ok(subtotalRow, "debe mostrar Subtotal");
  assert.equal(subtotalRow.getCell(2).value, 10000);
  assert.ok(descuentoRow, "debe mostrar la fila de Descuento");
  assert.equal(descuentoRow.getCell(2).value, -1000);
  assert.ok(totalRow);
  assert.equal(totalRow.getCell(2).value, 9000);
  assert.ok(totalAPagarRow, "sin cobranzas, Total a pagar = Total liquidación");
  assert.equal(totalAPagarRow.getCell(2).value, 9000);
});

// --- Cobranzas (ver informe "Nueva respuesta LightData") --------------------

test("resumen - con cobranza, muestra la fila Cobranzas y Total a pagar descontado", async () => {
  const deliveries = [pricedRow({ cobranza: 800 })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const cobranzaRow = findSummaryRow(sheet, "Cobranzas");
  const totalAPagarRow = findSummaryRow(sheet, "Total a pagar");
  assert.ok(cobranzaRow, "debe mostrar la fila Cobranzas");
  assert.equal(cobranzaRow.getCell(2).value, -800, "las cobranzas siempre restan, se muestran en negativo");
  assert.ok(totalAPagarRow);
  assert.equal(totalAPagarRow.getCell(2).value, 2800, "3600 - 800");
});

test("resumen - cobranza mayor a la liquidación muestra 'Monto a rendir', nunca un negativo", async () => {
  const deliveries = [pricedRow({ cobranza: 10000 })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];

  const rendirRow = findSummaryRow(sheet, "Monto a rendir");
  const pagarRow = findSummaryRow(sheet, "Total a pagar");
  assert.ok(rendirRow, "debe mostrar 'Monto a rendir' en vez de 'Total a pagar'");
  assert.ok(!pagarRow);
  assert.equal(rendirRow.getCell(2).value, 6400, "10000 - 3600, siempre positivo");
});

test("detalle - la columna Cobranzas expone el valor efectivo por fila, sin tocar Precio", async () => {
  const deliveries = [pricedRow({ cobranza: 500 })];
  const workbook = buildClienteWorkbook({ storeName: "Store", period: PERIOD, summary: summaryOf(deliveries), deliveries });
  const buf = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(buf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.COBRANZA).value, 500);
  assert.equal(row.getCell(COL.PRECIO).value, 3600, "la cobranza nunca modifica el precio de la fila");
});

// --- masivo = ZIP con un .xlsx por Store, reutilizando buildClienteWorkbook ---
// (ver informe "Sprint Operativo — cierre", Parte 3: "no duplicar código,
// reutilizar exactamente el mismo export individual").

test("export masivo - ZIP con un .xlsx por Store, construido con la MISMA función que el individual", async () => {
  // Precio de FILA = comercial, sin descontar (4470). El total AGREGADO del
  // Store sí lleva el 5% (4246.5 = applyDiscount(4470, 0.05)) — son dos
  // números distintos a propósito (ver informe de la iteración).
  const delivery = pricedRow({ tracking: "BULK-1", calculated_base_price: 4470, final_price: 4470, discount: 0.05 });
  const summary = summaryOf([delivery]);
  const entries = [{ name: "liquidacion_pensado_por_bebes", workbook: buildClienteWorkbook({ storeName: "Pensado por Bebés", period: PERIOD, summary, deliveries: [delivery] }) }];

  const res = fakeRes();
  await sendZip(res, "clientes.zip", entries);
  assert.equal(res.headers["Content-Type"], "application/zip");

  const zip = await JSZip.loadAsync(res.getBuffer());
  const names = Object.keys(zip.files);
  assert.deepEqual(names, ["liquidacion_pensado_por_bebes.xlsx"]);

  const xlsxBuf = await zip.files["liquidacion_pensado_por_bebes.xlsx"].async("nodebuffer");
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(xlsxBuf);
  const sheet = loaded.worksheets[0];
  const row = dataRows(sheet)[0];
  assert.equal(row.getCell(COL.PRECIO).value, 4470, "el precio de la fila dentro del ZIP es idéntico al individual — misma función");
});

test("export masivo - un archivo por cada Store del período dentro del ZIP", async () => {
  const clients = [
    { storeId: 1, storeName: "Love Is Back" },
    { storeId: 2, storeName: "Pensado por Bebés" },
    { storeId: 3, storeName: "Store Sin Tarifa" },
  ];
  const detailByStoreId = new Map([
    ["1", { summary: summaryOf([pricedRow({ tracking: "LOVE-1" })]), deliveries: [pricedRow({ tracking: "LOVE-1" })] }],
    ["2", { summary: summaryOf([pricedRow({ tracking: "PPB-1", calculated_base_price: 4470, final_price: 4470, discount: 0.05 })]), deliveries: [pricedRow({ tracking: "PPB-1", calculated_base_price: 4470, final_price: 4470, discount: 0.05 })] }],
    ["3", { summary: summaryOf([pendingRow({ tracking: "PEND-1" })]), deliveries: [pendingRow({ tracking: "PEND-1" })] }],
  ]);
  const entries = clients.map((c) => ({ name: `liquidacion_${c.storeName}`, workbook: buildClienteWorkbook({ storeName: c.storeName, period: PERIOD, ...detailByStoreId.get(String(c.storeId)) }) }));

  const res = fakeRes();
  await sendZip(res, "clientes.zip", entries);
  const zip = await JSZip.loadAsync(res.getBuffer());
  assert.equal(Object.keys(zip.files).length, 3, "un .xlsx por cada uno de los 3 Stores, nada más (sin hoja Resumen extra)");
});

test("export masivo - nombres de archivo duplicados se resuelven sin colisionar (sin el límite de 31 de Excel)", async () => {
  const longName = "Un Nombre De Store Realmente Larguisimo Que Supera Treinta Y Un Caracteres";
  const entries = [
    { name: `liquidacion_${longName}`, workbook: buildClienteWorkbook({ storeName: longName, period: PERIOD, summary: summaryOf([pendingRow({ tracking: "A" })]), deliveries: [pendingRow({ tracking: "A" })] }) },
    { name: `liquidacion_${longName}`, workbook: buildClienteWorkbook({ storeName: longName, period: PERIOD, summary: summaryOf([pendingRow({ tracking: "B" })]), deliveries: [pendingRow({ tracking: "B" })] }) },
  ];

  const res = fakeRes();
  await sendZip(res, "clientes.zip", entries);
  const zip = await JSZip.loadAsync(res.getBuffer());
  const names = Object.keys(zip.files);
  assert.equal(names.length, 2, "los dos archivos deben coexistir, ninguno pisa al otro");
  assert.equal(new Set(names).size, 2, "nombres de archivo únicos dentro del ZIP");
  assert.ok(names[1].includes("(2)"), "el segundo nombre duplicado se desambigua con un sufijo");
});

// --- Dashboard: un único Excel, 2 hojas (ver informe "Liquidaciones — Cierre de la semana", Parte 4) ---

test("Dashboard - un único workbook con hojas Stores y Choferes, nunca un ZIP", async () => {
  const stores = [
    { storeName: "Arroyito", total: 150000, cobranzaTotal: 12000, settleType: "TOTAL_A_PAGAR", netAmount: 138000 },
    { storeName: "Deudor SRL", total: 3000, cobranzaTotal: 10000, settleType: "MONTO_A_RENDIR", netAmount: 7000 },
  ];
  // Daniela sin Premio Elite esa semana, Adrian CON $900 de Premio Elite
  // ganado (ver informe "LYNX — Última ronda de Liquidaciones — bug Premio
  // Elite": el Dashboard mostraba totalReparto, sin el premio — regresión
  // cubierta acá).
  const drivers = [
    { driverName: "Daniela Ancona", lightdataUsername: "danielaa", totalReparto: 300000, premioElite: 0, totalFinal: 300000 },
    { driverName: "Adrian Fea", lightdataUsername: "adrianfea", totalReparto: 48000, premioElite: 900, totalFinal: 48900 },
  ];
  const wb = buildDashboardWorkbook({ period: PERIOD, stores, drivers });

  assert.deepEqual(wb.worksheets.map((s) => s.name), ["Stores", "Choferes"]);

  const storesSheet = wb.getWorksheet("Stores");
  const storesRows = [];
  storesSheet.eachRow((r) => storesRows.push(r.values));
  const headerIdx = storesRows.findIndex((r) => r[1] === "Store");
  assert.deepEqual(storesRows[headerIdx].slice(1), ["Store", "Total liquidación"]);
  assert.deepEqual(storesRows[headerIdx + 1].slice(1), ["Arroyito", 138000], "monto final = netAmount, ya con descuento y cobranza — el mismo que pantalla");
  assert.deepEqual(storesRows[headerIdx + 2].slice(1), ["Deudor SRL", -7000], "Monto a rendir se ve como negativo en el Excel, igual que TOTAL A PAGAR/MONTO A RENDIR en pantalla");

  const choferesSheet = wb.getWorksheet("Choferes");
  const choferesRows = [];
  choferesSheet.eachRow((r) => choferesRows.push(r.values));
  const chHeaderIdx = choferesRows.findIndex((r) => r[1] === "Chofer");
  assert.deepEqual(choferesRows[chHeaderIdx].slice(1), ["Chofer", "Base", "Premio Elite", "Total"]);
  assert.deepEqual(choferesRows[chHeaderIdx + 1].slice(1), ["Daniela Ancona", 300000, 0, 300000]);
  assert.deepEqual(choferesRows[chHeaderIdx + 2].slice(1), ["Adrian Fea", 48000, 900, 48900], "Total = Base + Premio Elite, nunca solo la base");
});
