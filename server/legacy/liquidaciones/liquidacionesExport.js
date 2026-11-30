// Exportador Excel de Liquidaciones > Clientes. Presenta datos que YA
// vienen calculados por liquidaciones.service.js/pricing.service.js — acá
// no se recalcula ningún precio, solo se formatea (misma regla que la UI:
// una sola fuente de verdad para los números, ver informe de la iteración).
//
// El Excel del cliente es un documento COMERCIAL + de conciliación, no un
// panel interno: expone únicamente conceptos que forman parte de la
// liquidación comercial del Store (ver auditoría Fase 1.5 — "Excel de
// Liquidaciones", aclaración "precios internos/Mercado Libre") — nunca
// precio chofer, costo logístico interno, margen ni ganancia. "Estado" acá
// es SIEMPRE el estado OPERATIVO real del envío (legacy.envios.estado, vía
// LightData) — "Valorizado" no es un estado del envío, es un estado del
// proceso financiero de Lynx, y nunca se expone así.
//
// Reutiliza el patrón de estilo ya usado en server/legacy/data.js
// (POST /client/print, GET /admin/print): ExcelJS, streamed directo a la
// response con Content-Disposition. No existe generación de PDF
// reutilizable en el repo — por eso esta etapa es Excel-only (ver reporte).
const ExcelJS = require("exceljs");
const archiver = require("archiver");
const { parseFechaEstado } = require("../performance/performance.periods");

// Identidad visual Lynx (ver src/app/theme/tokens.ts — mismos valores que
// usa la UI, no una paleta nueva inventada para el Excel).
const LYNX_DARK = "FF101114";
const LYNX_SURFACE_ALT = "FF1A1C21";
const LYNX_TEXT = "FFF2F2EE";
const LYNX_ACCENT = "FFD1A14A";
const LYNX_ACCENT_SOFT = "FFF4E6C8";
const DANGER_SOFT = "FFF6DAD8";

const MONEY_FMT = '$ #,##0.00;[RED]-$ #,##0.00';
const DATE_FMT = "dd/mm/yyyy hh:mm";
const TEXT_FMT = "@";

const DETAIL_HEADERS = [
  "Fecha colecta", "Fecha estado", "Tracking", "Destinatario", "Dirección", "CP",
  "Localidad", "Zona", "Estado", "Chofer", "Método de envío", "Turbo", "Doble",
  "Precio", "Cobranzas",
];

// Construye un Date "naive" (sin huso) con los dígitos de pared de
// Argentina ya resueltos por parseFechaEstado (ver auditoría Fase 1.5 —
// "Fechas y horarios"): usar Date.UTC con esos mismos números hace que
// ExcelJS escriba un serial de fecha cuyo dd/mm/yyyy hh:mm, al abrirse en
// Excel (que no tiene noción de huso horario), sea EXACTAMENTE lo que
// muestra Lynx — verificado con un round-trip real antes de aplicar esto.
// Nunca se reimplementa el parseo de timezone: se reutiliza parseFechaEstado.
function toExcelDateTime(raw) {
  const parsed = parseFechaEstado(raw);
  if (!parsed) return null;
  const [y, m, d] = parsed.dateKey.split("-").map(Number);
  const hour = parsed.hour ?? 0;
  const minute = parsed.minute ?? 0;
  return new Date(Date.UTC(y, m - 1, d, hour, minute));
}

function setDateCell(cell, raw) {
  const date = toExcelDateTime(raw);
  if (!date) {
    cell.value = "";
    return;
  }
  cell.value = date;
  cell.numFmt = DATE_FMT;
}

// Texto forzado (numFmt "@"): blinda Tracking/CP contra que Excel los
// interprete como número (notación científica/truncado) — ver auditoría
// Fase 1.5, "Tracking y CP".
function setTextCell(cell, value) {
  cell.value = value || value === 0 ? String(value) : "";
  cell.numFmt = TEXT_FMT;
}

// Número real + formato moneda — nunca un string "$ X" (ver auditoría Fase
// 1.5, "Formatos"). Un envío pendiente deja la celda vacía, NUNCA $0 (ver
// pricing.service.js).
function setMoneyCell(cell, value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    cell.value = "";
    return;
  }
  cell.value = Number(value);
  cell.numFmt = MONEY_FMT;
}

function setBoolCell(cell, value) {
  cell.value = value ? "Sí" : "No";
}

function styleHeaderRow(row) {
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: LYNX_TEXT } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_DARK } };
    cell.border = { top: { style: "thin" }, left: { style: "thin" }, bottom: { style: "thin" }, right: { style: "thin" } };
    cell.alignment = { vertical: "middle", horizontal: "center" };
  });
  row.height = 20;
}

function autoWidth(sheet) {
  sheet.columns.forEach((col) => {
    let max = 10;
    col.eachCell?.({ includeEmpty: true }, (cell) => {
      const raw = cell.value instanceof Date ? DATE_FMT : cell.value;
      const len = raw?.toString().length || 0;
      if (len > max) max = len;
    });
    col.width = Math.min(max + 2, 60);
  });
}

// Fila de detalle: SIEMPRE consume el resultado ya calculado (nunca
// recalcula precio/turbo). Un envío pendiente exporta "Precio" vacío,
// NUNCA $0 (ver pricing.service.js). Highlights con significado (ver
// auditoría Fase 1.5, "Highlights"): Turbo/Doble/Cobranzas>0/override de
// precio manual — solo sobre datos ya resueltos, sin reglas nuevas.
function writeDetailRow(sheet, d) {
  const row = sheet.addRow([]);
  setDateCell(row.getCell(1), d.fecha_colecta);
  setDateCell(row.getCell(2), d.fecha_estado);
  setTextCell(row.getCell(3), d.tracking);
  row.getCell(4).value = d.destinatario || "";
  row.getCell(5).value = d.direccion || "";
  setTextCell(row.getCell(6), d.cp);
  row.getCell(7).value = (d.localidad || "").trim();
  row.getCell(8).value = d.tier || "";
  row.getCell(9).value = d.estado || "";
  row.getCell(10).value = d.driver_name || d.cadete || "";
  row.getCell(11).value = d.metodo_envio || "";
  setBoolCell(row.getCell(12), d.is_turbo);
  setBoolCell(row.getCell(13), d.is_double);
  setMoneyCell(row.getCell(14), d.final_price);
  setMoneyCell(row.getCell(15), d.cobranza);

  if (d.is_turbo) row.getCell(12).fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_ACCENT_SOFT } };
  if (d.is_double) row.getCell(13).fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_ACCENT_SOFT } };
  if (d.manual_price !== null && d.manual_price !== undefined) row.getCell(14).fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_ACCENT_SOFT } };
  if (d.cobranza) row.getCell(15).fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_ACCENT_SOFT } };

  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.border = { bottom: { style: "hair", color: { argb: "FFE0E0E0" } } };
  });
}

// Bloque de resumen arriba de cada hoja de cliente: título Lynx + período +
// entidad + cantidad de envíos + totales — para que alguien abra el
// archivo y en pocos segundos entienda qué liquidación está mirando (ver
// auditoría Fase 1.5, "Resumen superior"). Sin descuento visible cuando es
// 0% (evita preguntas comerciales innecesarias) y sin presentar nunca un
// total parcial sin avisar de los pendientes. Solo conceptos de la
// liquidación COMERCIAL del Store — nunca precio/costo interno.
//
// Cobranzas (ver informe "Nueva respuesta LightData"): dinero del Seller
// cobrado en la entrega, SIEMPRE resta de "Total liquidación". Si las
// cobranzas superan la liquidación, se muestra "Monto a rendir" en vez de
// "Total a pagar" — nunca un número negativo (ver liquidaciones.service.js).
function writeSummaryBlock(sheet, { storeName, period, summary }) {
  const titleRow = sheet.addRow(["LYNX · LIQUIDACIÓN STORE"]);
  titleRow.font = { bold: true, size: 14, color: { argb: LYNX_DARK } };
  const nameRow = sheet.addRow([storeName]);
  nameRow.font = { bold: true, size: 12 };
  sheet.addRow([`Período: ${period.fromDisplay} — ${period.toDisplay}`]);
  sheet.addRow([`Envíos: ${summary.deliveries}`]);
  sheet.addRow([]);

  const totalsStart = sheet.rowCount + 1;
  const boldRows = [];
  if (summary.discount > 0) {
    const discountPct = Math.round(summary.discount * 1000) / 10;
    boldRows.push(["Subtotal", summary.subtotalBeforeDiscount]);
    boldRows.push([`Descuento ${discountPct}%`, -summary.discountAmount]);
  }
  boldRows.push(["Total liquidación", summary.total]);
  if (summary.cobranzaTotal > 0) {
    boldRows.push(["Cobranzas", -summary.cobranzaTotal]);
  }
  boldRows.push([summary.settleType === "MONTO_A_RENDIR" ? "Monto a rendir" : "Total a pagar", summary.netAmount]);

  boldRows.forEach((r) => {
    const row = sheet.addRow([r[0]]);
    setMoneyCell(row.getCell(2), r[1]);
    row.getCell(1).font = { bold: true };
    row.getCell(2).font = { bold: true };
  });
  for (let i = 0; i < boldRows.length; i++) {
    sheet.getRow(totalsStart + i).getCell(2).alignment = { horizontal: "right" };
  }

  if (summary.unresolvedDeliveries > 0) {
    const warnRow = sheet.addRow([
      `Hay ${summary.unresolvedDeliveries} envío(s) de este período sin precio asignado todavía — no están incluidos en el total.`,
    ]);
    warnRow.font = { bold: true, color: { argb: "FFB00020" } };
  }
  sheet.addRow([]);
}

function writeDetailTable(sheet, deliveries) {
  const headerRowNumber = sheet.rowCount + 1;
  const headerRow = sheet.addRow(DETAIL_HEADERS);
  styleHeaderRow(headerRow);
  for (const d of deliveries) {
    writeDetailRow(sheet, d);
  }
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: DETAIL_HEADERS.length } };
  sheet.views = [{ state: "frozen", xSplit: 0, ySplit: headerRowNumber }];
}

// Nombre de hoja válido para Excel: máx 31 caracteres, sin : \ / ? * [ ].
function safeSheetName(name, usedNames) {
  let base = String(name || "Store").replace(/[:\\/?*[\]]/g, " ").trim().slice(0, 31) || "Store";
  let candidate = base;
  let i = 2;
  while (usedNames.has(candidate)) {
    const suffix = ` (${i})`;
    candidate = base.slice(0, 31 - suffix.length) + suffix;
    i += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

// Un cliente: una sola hoja (resumen arriba, detalle de envíos abajo).
// Mismo helper que usa cada hoja individual dentro del export masivo
// (writeSummaryBlock/writeDetailTable) — nunca hay una segunda versión de
// esta lógica (ver informe de la iteración).
function buildClienteWorkbook({ storeName, period, summary, deliveries }) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(safeSheetName(storeName, new Set()));
  writeSummaryBlock(sheet, { storeName, period, summary });
  writeDetailTable(sheet, deliveries);
  autoWidth(sheet);
  return workbook;
}

// Dashboard de Liquidaciones (ver informe "Liquidaciones — Cierre de la
// semana", Parte 4): UN Excel, dos hojas — Stores y Choferes. Cada columna
// es exactamente lo que ya se calcula en otro lado, nunca un número nuevo:
// "Total liquidación" de Stores es netAmount (ya con descuento y cobranza
// aplicados, ver liquidaciones.service.js/summarizeDeliveries — el mismo
// signo que se ve en pantalla: negativo si es Monto a rendir). "Total" de
// Choferes es totalFinal = totalReparto + premioElite (ver informe "LYNX —
// Última ronda de Liquidaciones — bug Premio Elite").
function buildDashboardWorkbook({ period, stores, drivers }) {
  const workbook = new ExcelJS.Workbook();

  const storesSheet = workbook.addWorksheet("Stores");
  storesSheet.addRow([`Liquidaciones — Stores — Semana WYN ${period.fromDisplay} → ${period.toDisplay}`]).font = { bold: true };
  storesSheet.addRow([]);
  styleHeaderRow(storesSheet.addRow(["Store", "Total liquidación"]));
  for (const s of stores) {
    const row = storesSheet.addRow([s.storeName]);
    setMoneyCell(row.getCell(2), s.settleType === "MONTO_A_RENDIR" ? -s.netAmount : s.netAmount);
  }
  autoWidth(storesSheet);

  const choferesSheet = workbook.addWorksheet("Choferes");
  choferesSheet.addRow([`Liquidaciones — Choferes — Semana WYN ${period.fromDisplay} → ${period.toDisplay}`]).font = { bold: true };
  choferesSheet.addRow([]);
  styleHeaderRow(choferesSheet.addRow(["Chofer", "Base", "Premio Elite", "Total"]));
  for (const d of drivers) {
    const row = choferesSheet.addRow([d.driverName || d.lightdataUsername]);
    setMoneyCell(row.getCell(2), d.totalReparto);
    setMoneyCell(row.getCell(3), d.premioElite || 0);
    setMoneyCell(row.getCell(4), d.totalFinal);
  }
  autoWidth(choferesSheet);

  return workbook;
}

const CAJA_HEADERS = ["Tracking", "Store", "Fecha", "Monto Cobranza", "Estado"];

function writeCajaRow(sheet, e) {
  const row = sheet.addRow([]);
  setTextCell(row.getCell(1), e.tracking);
  row.getCell(2).value = e.store_name || "";
  setDateCell(row.getCell(3), e.fecha_colecta);
  setMoneyCell(row.getCell(4), e.cobranza);
  row.getCell(5).value = e.estado || "";
}

// Caja (ver informe "Sprint Operativo — cierre", Parte 5): SOLO envíos con
// cobranza — nunca liquidación (sin precio, sin descuento, sin total). Una
// sola hoja, sin agrupar por Store.
function buildCajaWorkbook({ period, envios }) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Caja");
  sheet.addRow([`Caja — Semana WYN ${period.fromDisplay} → ${period.toDisplay}`]).font = { bold: true };
  sheet.addRow([`Envíos con cobranza: ${envios.length}`]).font = { bold: true };
  sheet.addRow([]);
  const headerRow = sheet.addRow(CAJA_HEADERS);
  styleHeaderRow(headerRow);
  for (const e of envios) writeCajaRow(sheet, e);
  autoWidth(sheet);
  return workbook;
}

async function sendWorkbook(res, workbook, filename) {
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename=${filename}`);
  await workbook.xlsx.write(res);
  res.end();
}

// Nombre de archivo único dentro del ZIP: mismo criterio de desambiguación
// que safeSheetName (nombres repetidos/normalizados), sin el límite de 31
// caracteres de Excel — es un nombre de archivo, no de hoja.
function uniqueFilename(name, usedNames) {
  let base = String(name || "archivo").replace(/[\\/:*?"<>|]/g, " ").trim() || "archivo";
  let candidate = base;
  let i = 2;
  while (usedNames.has(candidate)) {
    candidate = `${base} (${i})`;
    i += 1;
  }
  usedNames.add(candidate);
  return candidate;
}

// Masivo = ZIP con un .xlsx por entidad, cada uno generado por la MISMA
// función que la descarga individual (buildClienteWorkbook/buildDriverWorkbook,
// pasadas por el caller en `entries`) — nunca una segunda implementación del
// contenido del Excel (ver informe "Sprint Operativo — cierre", Parte 3).
// Streamea directo a la response (archiver + pipe), sin bufferear el ZIP
// completo en memoria.
async function sendZip(res, filename, entries) {
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename=${filename}`);

  const archive = archiver("zip", { zlib: { level: 9 } });
  const finished = new Promise((resolve, reject) => {
    archive.on("error", reject);
    res.on("finish", resolve);
    res.on("error", reject);
  });
  archive.pipe(res);

  const usedNames = new Set();
  for (const { name, workbook } of entries) {
    const buffer = await workbook.xlsx.writeBuffer();
    archive.append(Buffer.from(buffer), { name: `${uniqueFilename(name, usedNames)}.xlsx` });
  }

  await archive.finalize();
  await finished;
}

module.exports = {
  toExcelDateTime,
  setDateCell,
  setTextCell,
  setMoneyCell,
  setBoolCell,
  styleHeaderRow,
  autoWidth,
  buildClienteWorkbook,
  buildCajaWorkbook,
  buildDashboardWorkbook,
  sendWorkbook,
  sendZip,
  LYNX_DARK,
  LYNX_SURFACE_ALT,
  LYNX_TEXT,
  LYNX_ACCENT,
  LYNX_ACCENT_SOFT,
  DANGER_SOFT,
  MONEY_FMT,
  DATE_FMT,
};
