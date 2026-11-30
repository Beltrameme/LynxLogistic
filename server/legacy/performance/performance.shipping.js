// Clasificación del UNIVERSO de envío (Flex normal / Flex Turbo / No Flex /
// Unknown) — dimensión SEPARADA del resultado operacional
// (DELIVERED/DELAYED/RESCHEDULED/ABSENT/OTHER, ver performance.classification.js).
// No mezclar: esta función solo dice "a qué programa pertenece el envío",
// nunca "cómo salió la entrega".
//
// Evidencia (auditoría de solo lectura sobre `excel_envios` local, rango
// 21/08/2026-27/08/2026, 11.374 filas reales de Lightdata/Excel legacy):
//
//   `metodo_envio` NO sirve para distinguir Flex/Turbo/No Flex: son nombres
//   de velocidad de Mercado Envíos genéricos ("Prioritario a domicilio",
//   "Express a domicilio", "Estándar a domicilio") que aparecen indistintamente
//   en filas que sabemos Flex. Ninguno de esos tres valores contiene "flex"
//   ni "turbo" en el texto.
//
//   `origen` SÍ separa limpio, con mapeo 1:1 confirmado contra el dataset
//   real (no una muestra — el conteo por origen reconcilia exacto con el
//   total del período):
//     'ML'       (9892 filas) -> Flex normal (Mercado Envíos Flex; la
//                                 operación de esta cuenta ES un partner de
//                                 entrega Flex de MercadoLibre)
//     'ML TURBO' (398 filas)  -> Flex/Turbo — coincide 100% con
//                                 metodo_envio='Prioritario' (sin "a
//                                 domicilio"), nunca se mezcla con 'ML'
//     'Directo'  (806 filas)  -> No Flex (cliente que despacha directo,
//                                 nunca pasa por MercadoLibre;
//                                 metodo_envio siempre vacío acá)
//     'TNube'    (277 filas)  -> No Flex (canal TiendaNube, otro
//                                 marketplace; metodo_envio siempre vacío)
//     cualquier otro valor    -> UNKNOWN, NUNCA forzado a No Flex. En el
//                                 dataset auditado existe exactamente 1 caso:
//                                 origen='mercadolibre' (minúscula — no es
//                                 'ML'), numero_tracking='TEST-LIGHTDATA-001',
//                                 nombre_cuenta='Cuenta Test': una fila de
//                                 prueba, no un patrón real de producción.
const ORIGIN_CLASSIFICATION = {
  ML: { universe: "FLEX", mode: "FLEX_NORMAL" },
  "ML TURBO": { universe: "FLEX", mode: "FLEX_TURBO" },
  DIRECTO: { universe: "NON_FLEX", mode: null },
  TNUBE: { universe: "NON_FLEX", mode: null },
};

const SHIPPING_TYPES = ["all", "flex", "turbo", "non_flex"];

function normalizeOrigen(value) {
  return String(value || "").trim().toUpperCase();
}

// Única función que decide el universo de UNA fila. No repetir este
// if/includes en controller/service/frontend — todo el módulo consulta acá.
function classifyShippingUniverse(row) {
  const key = normalizeOrigen(row.origen);
  if (!key) {
    return { universe: "UNKNOWN", mode: null, reason: "origen_vacio" };
  }
  const known = ORIGIN_CLASSIFICATION[key];
  if (!known) {
    return { universe: "UNKNOWN", mode: null, reason: "origen_no_reconocido" };
  }
  return { universe: known.universe, mode: known.mode, reason: null };
}

// Decide si una fila YA clasificada (classifyShippingUniverse) entra en el
// `shippingType` pedido por query param. "all" incluye TODO, UNKNOWN
// incluido — así el total bajo "Todos" sigue reconciliando contra el total
// legacy del período (ver dataQuality.unknownShippingUniverse).
function matchesShippingType(shipping, shippingType) {
  switch (shippingType) {
    case "flex":
      return shipping.universe === "FLEX" && shipping.mode === "FLEX_NORMAL";
    case "turbo":
      return shipping.universe === "FLEX" && shipping.mode === "FLEX_TURBO";
    case "non_flex":
      return shipping.universe === "NON_FLEX";
    case "all":
    default:
      return true;
  }
}

module.exports = {
  SHIPPING_TYPES,
  classifyShippingUniverse,
  matchesShippingType,
};
