// Exportador Excel de Liquidaciones > Choferes. Mismos principios que
// liquidacionesExport.js (Clientes): presenta datos YA calculados, nunca
// recalcula. Reutiliza directamente los helpers genéricos de
// liquidacionesExport.js (styleHeaderRow/autoWidth/safeSheetName/
// sendWorkbook/setDateCell/setMoneyCell/setTextCell) — nunca una segunda
// implementación de esa lógica.
//
// Estructura (ver informe "LYNX — Driver Daily Performance + Premios
// Elite"): una hoja "Resumen" + una hoja POR DÍA (Viernes..Jueves), igual
// que el detalle del Driver en el frontend — nunca una sola hoja plana.
// Cada hoja de día es la fuente de verdad de ESE día (ya congelado si
// cerró, en vivo si es hoy) — nunca se re-agrega nada acá, solo se
// presenta lo que Driver Daily Performance ya decidió.
//
// Solo conceptos de la liquidación del Driver (ver auditoría Fase 1.5 —
// "Excel de Liquidaciones", aclaración "precios internos/Mercado Libre"):
// Base, Premio Elite, Total — nunca precio Store, precio ML ni margen.
//
// Localidad NO se expone acá (a diferencia del Excel de Store): el dato no
// está hoy en el pipeline de Driver Daily Performance/driver_daily_snapshot
// — agregarlo requeriría tocar ese módulo y, para días ya congelados, una
// migración de columna. Queda documentado como REQUIERE BACKEND (ver
// auditoría Fase 1.5), fuera del alcance SIMPLE de este cambio.
const ExcelJS = require("exceljs");
const {
  sendWorkbook, sendZip, setDateCell, setMoneyCell, setTextCell, setBoolCell,
  styleHeaderRow, autoWidth, LYNX_DARK, LYNX_ACCENT_SOFT, DANGER_SOFT,
} = require("../liquidaciones/liquidacionesExport");

// Columnas (ver "LYNX — Bloque final de correcciones", ítem 6): se
// quitaron Método de envío/Turbo/Doble (información que el chofer no
// necesita en esta planilla) y se agregó Same Day — indica si ESTE envío
// pertenece a la ventana Same Day del driver/día que se está mostrando
// (ver auditoría "LYNX — Reasignación Same Day"), nunca una comparación
// simple de fechas.
const DAY_HEADERS = [
  "Fecha colecta", "Tracking", "Tienda", "Destinatario", "Dirección", "CP",
  "Zona", "Estado", "Same Day", "Base", "Premio Elite",
  "Total", "Estado Premio", "Motivo Premio", "Causante Pérdida Global",
];
// Gris neutro para la fila de evidencia (ver auditoría "LYNX — Reasignación
// Same Day"): nunca es un pago vigente, se distingue de un vistazo de las
// filas económicas reales — distinto del verde (cumplimiento Elite) y del
// rojo (causante) que ya existían.
const EVIDENCE_NEUTRAL = "FFE3E3E3";

// ELITE_STATUS_LABEL: código corto para "Estado Premio" (columna interna/
// compacta) — ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto
// 5-6: "No elegible"/"No pagable" quedan eliminados como EXPLICACIÓN
// VISIBLE, que ahora vive en "Motivo Premio" (columna 14, ver
// describeEliteReason más abajo) — este mapa es solo el código corto,
// nunca la explicación.
const ELITE_STATUS_LABEL = {
  AWARDED: "Ganado",
  LOST: "Perdido",
  NOT_ELIGIBLE: "Sin premio",
  UNPRICED: "Sin precio",
  TURBO: "Turbo",
  NON_FLEX: "No Flex",
};

// Mismo texto que categorizeEliteReason en
// src/components/liquidaciones/DriverDetailModal.tsx — modal y Excel
// deben decir lo mismo (ver punto 6: wording consistente). Nadie/
// Reprogramado ya no distinguen 21-23 de post-23 (el motor dejó de
// escalar por hora), pero el match sigue tolerando el texto viejo
// "después de las 23:00" para no romper la lectura de semanas ya
// congeladas con el motor anterior.
const ORIGEN_DISPLAY = { TN: "Tienda Nube", Woo: "WooCommerce" };
function nonFlexReasonText(origen) {
  const display = (origen && ORIGEN_DISPLAY[origen]) || origen || "origen desconocido";
  return `Envío no Flex — ${display}`;
}
const TURBO_REASON_TEXT = "Envío Turbo — fuera de medición Elite";

function describeEliteReason(d) {
  if (d.elite_status === "TURBO") return TURBO_REASON_TEXT;
  if (d.elite_status === "NON_FLEX") return nonFlexReasonText(d.origen);
  const reason = d.elite_reason;
  if (!reason) return "";
  if (reason === "Entregado antes de las 21:00") return "Elite — Entregado antes de las 21:00";
  if (reason === "Entregado entre las 21:00 y las 22:59") return "Bien — Entregado entre 21:00 y 22:59";
  if (reason === "Nadie en el domicilio antes de las 21:00") return "Bien — Nadie antes de las 21:00";
  if (reason.startsWith("Nadie en el domicilio")) return "Regular — Cerrado como Nadie post 21";
  if (reason === "Reprogramado antes de las 21:00") return "Bien — Reprogramado antes de las 21:00";
  if (reason.startsWith("Reprogramado")) return "Regular — Envío reprogramado post 21";
  if (reason === "Entregado después de las 23:00") return "Demorado — Entregado después de las 23:00";
  if (reason.startsWith("En camino")) return "Demorado — En camino a las 23:00";
  if (reason.startsWith("Más de")) return "Demora — demasiados envíos cerrados como Nadie/Reprogramado post 21";
  // Fallback honesto: Demorado/Cancelado/Rechazado/etc. se muestran tal
  // cual los devuelve el backend, nunca se inventa una categoría nueva.
  return reason;
}

// Fila de detalle de UN envío dentro de la hoja de un día: SIEMPRE el
// resultado ya calculado (congelado si el día cerró). Un envío pendiente
// exporta "Base"/"Total" vacíos, NUNCA $0 — una fila de EVIDENCIA (ver
// auditoría "LYNX — Reasignación Same Day") también los exporta vacíos,
// pero NUNCA es "pendiente": es intencional, nunca es un pago vigente.
// Highlights: verde = cumplimiento Elite individual (ganado o
// individualmente exitoso aunque el día se perdió por otro envío), rojo =
// causante real de la pérdida global, gris = evidencia histórica no
// pagable — nunca se mezclan.
function writeDayRow(sheet, d) {
  const isEvidence = d.is_elite_evidence_only === true;
  const row = sheet.addRow([]);
  setDateCell(row.getCell(1), d.fecha_colecta);
  setTextCell(row.getCell(2), d.tracking);
  row.getCell(3).value = d.store_name || "";
  row.getCell(4).value = d.destinatario || "";
  row.getCell(5).value = d.direccion || "";
  setTextCell(row.getCell(6), d.cp);
  row.getCell(7).value = d.tier || "";
  row.getCell(8).value = d.estado || "";
  // Same Day (ver auditoría "LYNX — Reasignación Same Day"): ¿este envío
  // pertenece a la ventana Same Day del driver/día que se está mostrando?
  // Nunca una comparación simple de fechas — la fila económica de un
  // envío reasignado trae same_day=false aunque su fecha_colecta sea la
  // misma que la del día que se está exportando.
  setBoolCell(row.getCell(9), d.same_day !== false);
  setMoneyCell(row.getCell(10), d.base_price);
  setMoneyCell(row.getCell(11), d.elite_bonus || null);
  setMoneyCell(row.getCell(12), d.final_price);
  row.getCell(13).value = d.elite_status ? ELITE_STATUS_LABEL[d.elite_status] || d.elite_status : "";
  // Motivo Premio (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10",
  // punto 5-6): explicación VISIBLE, ya no el texto crudo de
  // elite_reason ni "No elegible"/"No pagable" — describeEliteReason
  // mapea a la misma taxonomía que el modal (Elite/Bien/Regular/
  // Demorado/no Flex/Turbo). Un envío LOST-pero-exitoso exporta su
  // propio hecho positivo ("Elite — Entregado antes de las 21:00"),
  // nunca el motivo ajeno del causante — consistente con columna 15
  // (Causante Pérdida Global) marcando "No" para esa fila.
  row.getCell(14).value = describeEliteReason(d);
  // Causante Pérdida Global (columna nueva, mínima): "Sí" solo para el/los
  // envío(s) que realmente dispararon la pérdida del día — distingue de un
  // vistazo, sin abrir el Resumen, quién fue y quién solo quedó sin premio
  // por arrastre. El resto de la info (motivo global, lista completa de
  // causantes) ya vive en la hoja Resumen (writeResumenSheet más abajo).
  row.getCell(15).value = d.elite_is_causante ? "Sí" : "";

  if (d.elite_status === "AWARDED") row.getCell(13).fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_ACCENT_SOFT } };
  if (d.elite_status === "LOST" && !d.elite_is_causante) row.getCell(13).fill = { type: "pattern", pattern: "solid", fgColor: { argb: LYNX_ACCENT_SOFT } }; // individualmente exitoso, mismo highlight que Ganado
  if (d.elite_is_causante) row.getCell(15).fill = { type: "pattern", pattern: "solid", fgColor: { argb: DANGER_SOFT } };

  // Evidencia histórica: gris sobre las columnas económicas (Base/Premio/
  // Total) — nunca pisa el verde/rojo de Estado Premio/Causante, que
  // siguen contando la verdad Elite real de este driver ese día.
  if (isEvidence) {
    for (const col of [10, 11, 12]) {
      row.getCell(col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: EVIDENCE_NEUTRAL } };
    }
  }

  row.eachCell({ includeEmpty: true }, (cell) => {
    cell.border = { bottom: { style: "hair", color: { argb: "FFE0E0E0" } } };
  });
}

function safeSheetName(name, usedNames) {
  let base = String(name || "Hoja").replace(/[:\\/?*[\]]/g, " ").trim().slice(0, 31) || "Hoja";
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

// Orden pedido (ver informe "LYNX — Driver Daily Performance + Premios
// Elite", ajuste "Resumen semanal"): cabecera, resumen POR DÍA primero,
// TOTAL BASE / TOTAL PREMIOS / TOTAL GENERAL al final. Título Lynx +
// período + chofer + envíos, mismo criterio que el resumen de Store (ver
// auditoría Fase 1.5, "Resumen superior") — sin mezclar economía Store.
function writeResumenSheet(sheet, { driverName, period, summary, days }) {
  const titleRow = sheet.addRow(["LYNX · LIQUIDACIÓN CHOFER"]);
  titleRow.font = { bold: true, size: 14, color: { argb: LYNX_DARK } };
  const nameRow = sheet.addRow([driverName]);
  nameRow.font = { bold: true, size: 12 };
  sheet.addRow([`Período: ${period.fromDisplay} → ${period.toDisplay}`]);
  sheet.addRow([`Envíos: ${summary.deliveries}`]);

  if (summary.unresolvedDeliveries > 0) {
    const warnRow = sheet.addRow([
      `Hay ${summary.unresolvedDeliveries} envío(s) de este período sin precio asignado todavía — no están incluidos en el total.`,
    ]);
    warnRow.font = { bold: true, color: { argb: "FFB00020" } };
  }

  sheet.addRow([]);
  const headerRow = sheet.addRow(["Día", "Envíos", "Base", "Premios", "Total"]);
  styleHeaderRow(headerRow);
  for (const day of days) {
    const row = sheet.addRow([day.dayLabel + (day.closed ? "" : " (en curso)"), day.totals.deliveries]);
    setMoneyCell(row.getCell(3), day.totals.base);
    setMoneyCell(row.getCell(4), day.totals.premios);
    setMoneyCell(row.getCell(5), day.totals.total);
  }

  sheet.addRow([]);
  const totalsRows = [
    ["TOTAL BASE", summary.totalReparto],
    ["TOTAL PREMIOS", summary.premioElite],
    ["TOTAL GENERAL", summary.totalFinal],
  ];
  if (summary.colecta !== null) totalsRows.push(["Colecta", summary.colecta]);
  totalsRows.forEach((r) => {
    const row = sheet.addRow([r[0]]);
    setMoneyCell(row.getCell(2), r[1]);
    row.getCell(1).font = { bold: true };
    row.getCell(2).font = { bold: true };
  });

  autoWidth(sheet);
}

// Orden de presentación Flex -> Flex Turbo -> Tienda Nube -> Directo ->
// Otros (ver "LYNX — Correcciones finales antes de cerrar FASE B", sección
// 3): SOLO dentro de Liquidaciones (este Excel + DriverDetailModal.tsx) —
// explícitamente retractado para Lista Legacy. Campos reales existentes
// (origen/is_turbo), nunca inferidos de texto. Dentro de cada balde se
// conserva el orden que `day.deliveries` ya trae (sort estable) — nunca
// se recalculan totales ni se toca ningún campo económico/Elite, es
// puramente el orden en que se escriben las filas.
function originBucket(d) {
  if (d.origen === "MercadoLibre" && !d.is_turbo) return 0; // Flex
  if (d.origen === "MercadoLibre" && d.is_turbo) return 1; // Flex Turbo
  if (d.origen === "TN") return 2; // Tienda Nube
  if (d.origen === "Directo") return 3; // Directo
  return 4; // Otros — siempre último
}
function sortByOriginBucket(deliveries) {
  return [...deliveries].sort((a, b) => originBucket(a) - originBucket(b));
}

// Veredicto Elite del día (GANADO/PERDIDO + motivo si corresponde) — mismo
// criterio que deriveDayEliteVerdict en driverLiquidaciones.service.js,
// para que el chofer entienda de un vistazo por qué ganó o perdió, sin
// tener que leer fila por fila.
function writeDaySheet(sheet, day) {
  const subtitle = sheet.addRow([day.dayLabel + (day.closed ? "" : " — todavía en curso, no definitivo")]);
  subtitle.font = { bold: true, color: { argb: LYNX_DARK } };
  sheet.addRow([]);

  const headerRowNumber = sheet.rowCount + 1;
  const headerRow = sheet.addRow(DAY_HEADERS);
  styleHeaderRow(headerRow);
  for (const d of sortByOriginBucket(day.deliveries)) {
    writeDayRow(sheet, d);
  }
  sheet.autoFilter = { from: { row: headerRowNumber, column: 1 }, to: { row: headerRowNumber, column: DAY_HEADERS.length } };
  sheet.views = [{ state: "frozen", xSplit: 0, ySplit: headerRowNumber }];

  sheet.addRow([]);
  const totalsRow = sheet.addRow(["", "", "", "", "", "", "", "", "Totales"]);
  setMoneyCell(totalsRow.getCell(10), day.totals.base);
  setMoneyCell(totalsRow.getCell(11), day.totals.premios);
  setMoneyCell(totalsRow.getCell(12), day.totals.total);
  totalsRow.font = { bold: true };

  if (day.eliteStatus) {
    sheet.addRow([]);
    const verdictRow = sheet.addRow(["Premio Elite", day.eliteStatus === "GANADO" ? "✅ GANADO" : "❌ PERDIDO"]);
    verdictRow.font = { bold: true };
    if (day.eliteReason) {
      sheet.addRow(["Motivo (del día completo)", day.eliteReason]);
    }
    if (day.eliteCausantes && day.eliteCausantes.length > 0) {
      const label = day.eliteCausantes.length === 1 ? "Envío causante" : `Envíos causantes (${day.eliteCausantes.length})`;
      sheet.addRow([label, day.eliteCausantes.map((c) => `${c.tracking || c.lightdata_id} (${c.store_name || "sin Store"})`).join(" · ")]);
    }
  }

  autoWidth(sheet);
}

// Un chofer: hoja "Resumen" + una hoja por día (Viernes..Jueves), en ese
// orden — mismo criterio que el detalle del Driver en el frontend.
function buildDriverWorkbook({ driverName, period, summary, days }) {
  const workbook = new ExcelJS.Workbook();
  const usedNames = new Set();

  const resumenSheet = workbook.addWorksheet(safeSheetName("Resumen", usedNames));
  writeResumenSheet(resumenSheet, { driverName, period, summary, days });

  for (const day of days) {
    const sheet = workbook.addWorksheet(safeSheetName(day.dayLabel, usedNames));
    writeDaySheet(sheet, day);
  }

  return workbook;
}

module.exports = {
  buildDriverWorkbook,
  sendWorkbook,
  sendZip,
};
