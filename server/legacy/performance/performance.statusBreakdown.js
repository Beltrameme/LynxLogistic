// Taxonomía operacional GRANULAR para reporting/drill-down (auditoría
// 2026-09 sobre dataset real Flex, rango 21/08-27/08/2026 — ver informe de
// la iteración). Dimensión SEPARADA de "cumplimiento horario"
// (antes/después de 21, que sigue viviendo pura como hora en
// performance.service.js) — nunca se crean estados compuestos como
// "ENTREGADO_TARDE": un envío es (operationalStatus) + (antes/después de 21)
// como dos ejes independientes.
//
// CONSTRUIDA A PROPÓSITO PARA SER UNA PARTICIÓN COMPATIBLE de
// performance.classification.js (classifyEstado), NO un reemplazo: delivered
// / absent / rescheduled / delayed clasifican EXACTAMENTE las mismas filas
// en ambos lados. `correct` (=delivered sin incidencia) e `incorrect`
// (=incident) en performance.service.js NO cambian ni un envío al agregar
// este desglose — lo único que gana granularidad es lo que antes cae
// indistinto en "other": ahora se separa en CANCELLED / REJECTED /
// IN_PROGRESS / UNKNOWN real, en vez de un balde único.
//
// Evidencia (Flex, 21/08-27/08/2026, 9.892 filas): con estas 8 categorías,
// UNKNOWN = 0 — todo estado real observado en este período cae en una
// categoría con evidencia. Si Lightdata trae un estado nuevo en el futuro,
// cae acá en UNKNOWN (nunca silenciosamente en IN_PROGRESS ni en NON_FLEX):
// dataQuality.unknownStatusCount/Examples existen para detectarlo.
//
// PRECEDENCIA (primer match gana, igual que classifyEstado): un estado como
// "En camino reprogramado" contiene TANTO "en camino" COMO "reprogramado".
// Se resuelve como RESCHEDULED (no IN_PROGRESS) — no es un descubrimiento
// nuevo, es la MISMA precedencia que classifyEstado ya aplicaba para
// `incident`; mantenerla acá es lo que garantiza que
// ABSENT+RESCHEDULED+DELAYED (este módulo) == incorrect (classifyEstado)
// fila por fila.
const STATUS_KEYS = [
  "DELIVERED",
  "ABSENT",
  "RESCHEDULED",
  "DELAYED",
  "CANCELLED",
  "REJECTED",
  "IN_PROGRESS",
  "UNKNOWN",
];

// FINALIZADO: la operación sobre ese envío concluyó (con éxito o sin él).
// EN_CURSO: estado operativo conocido, todavía en tránsito.
// DESCONOCIDO: no sabemos qué es — nunca se fuerza a ninguna de las otras dos.
const STAGE_BY_STATUS = {
  DELIVERED: "FINALIZADO",
  ABSENT: "FINALIZADO",
  RESCHEDULED: "FINALIZADO",
  DELAYED: "FINALIZADO",
  CANCELLED: "FINALIZADO",
  REJECTED: "FINALIZADO",
  IN_PROGRESS: "EN_CURSO",
  UNKNOWN: "DESCONOCIDO",
};

// Grupos consultables vía `statusDetail` (drill-down, ver
// performance.controller.js): las 8 categorías granulares, más dos
// agregados de conveniencia que coinciden 1:1 con las cards ya existentes en
// la UI ("Envíos incorrectos" / "Sin clasificar"), para poder hacer click en
// esas cards sin inventar un tercer significado de "incorrecto".
const STATUS_DETAIL_GROUPS = {
  delivered: ["DELIVERED"],
  absent: ["ABSENT"],
  rescheduled: ["RESCHEDULED"],
  delayed: ["DELAYED"],
  cancelled: ["CANCELLED"],
  rejected: ["REJECTED"],
  inProgress: ["IN_PROGRESS"],
  unknown: ["UNKNOWN"],
  incorrect: ["ABSENT", "RESCHEDULED", "DELAYED"],
  other: ["CANCELLED", "REJECTED", "IN_PROGRESS", "UNKNOWN"],
};

function normalizeText(value) {
  return String(value || "").toLowerCase();
}

// Única función que decide el estado operacional granular de UNA fila.
//
// Guard de negación (ver informe "LYNX — Fase 1.5.1/1.5.2/1.5.4", hallazgo
// J.1): "No entregado" contiene literalmente el substring "entreg" (está
// adentro de "entregado"), así que sin este guard clasificaba como
// DELIVERED — lo opuesto de lo que el estado dice. Confirmado con evidencia
// real: 5 filas ya congeladas en driver_daily_snapshot con este error, 4
// con elite_status=AWARDED. No se traduce a una categoría nueva (no hay
// semántica confirmada para "no entregado" dentro de Same Day) — cae a
// UNKNOWN, auditable, nunca a una categoría inventada. Genérico ("no
// entreg", no un string exacto) para cubrir variantes razonables sin tener
// que listarlas a mano.
function classifyOperationalStatus(estado, estadoMl) {
  const combined = `${normalizeText(estado)} ${normalizeText(estadoMl)}`;

  let status;
  if (combined.includes("no entreg")) status = "UNKNOWN";
  else if (combined.includes("entreg")) status = "DELIVERED";
  else if (combined.includes("nadie")) status = "ABSENT";
  else if (combined.includes("reprogramado")) status = "RESCHEDULED";
  else if (combined.includes("demorado")) status = "DELAYED";
  else if (combined.includes("cancelado") || combined.includes("anulado")) status = "CANCELLED";
  else if (combined.includes("rechazado")) status = "REJECTED";
  else if (combined.includes("en camino")) status = "IN_PROGRESS";
  else status = "UNKNOWN";

  return { status, stage: STAGE_BY_STATUS[status] };
}

module.exports = {
  STATUS_KEYS,
  STAGE_BY_STATUS,
  STATUS_DETAIL_GROUPS,
  classifyOperationalStatus,
};
