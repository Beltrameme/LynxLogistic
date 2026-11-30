"use strict";
const { classifyShippingUniverse } = require("../performance/performance.shipping");
const { isRealTurbo } = require("../liquidaciones/pricing.service");

// Recibe un envío normalizado por controlTower.source.js y lo adapta a la
// forma que esperan los clasificadores compartidos con Performance.
function classifyTowerShipping(shipment) {
  let row = { origen: shipment.origin, turbo: shipment.turbo };
  const origin = String(row.origen || "")
    .trim()
    .toUpperCase();
  // La respuesta actual de Lightdata usa estos nombres. Mantenerlos en el
  // adaptador de la Torre evita cambiar los criterios de Performance.
  if (origin === "MERCADOLIBRE") row = { ...row, origen: "ML" };
  if (["TN", "SHOPIFY", "VTEX", "WOO"].includes(origin)) {
    return { universe: "NON_FLEX", mode: null, reason: null };
  }
  // Compatibilidad con los snapshots de la torre anterior: MLTURBO era un
  // alias de ML TURBO. El universo desconocido sigue siendo desconocido.
  const shipping = classifyShippingUniverse(origin === "MLTURBO" ? { ...row, origen: "ML TURBO" } : row);
  if (shipping.universe !== "FLEX") return shipping;
  // El campo turbo de la versión reciente es la autoridad cuando existe.
  // Sólo para filas viejas sin ese campo se conserva el modo por origen.
  if (String(row.turbo ?? "").trim()) return { ...shipping, mode: isRealTurbo(row) ? "FLEX_TURBO" : "FLEX_NORMAL" };
  return shipping;
}

module.exports = { classifyTowerShipping };
