// Mapeo ops_status/label_printed_at/intento real -> public_status (Fase 0,
// extendido en la integración con el MVP operativo -- Problema A). Extraído
// de current/seller/external.js en Fase 5 (Webhooks salientes) para que
// opsService.js, delivery.js, el poller de Mercado Libre, LightData y el
// worker de webhooks lean exactamente la misma regla -- nunca una segunda
// interpretación de qué es "el estado público" de un Delivery. external.js
// sigue siendo quien arma la respuesta HTTP; esta es la única fuente de la
// REGLA.
const PUBLIC_STATUS_MAP = {
  COLLECTED: "PICKED_UP",
  ARRIVED_WAREHOUSE: "PICKED_UP",
  SHELVED: "PICKED_UP",
  ASSIGNED_TO_ROUTE: "ASSIGNED",
  OUT_FOR_DELIVERY: "OUT_FOR_DELIVERY",
  DELIVERED: "DELIVERED",
  CANCELLED: "CANCELLED",
};

// ops_status=NOT_DELIVERED dice CUSTODIA ("sin entregar, en poder del
// chofer") -- lo deja tanto un intento real fallido (attempted=true) COMO
// cerrar o cancelar un recorrido con el paquete todavía retirado, sin que
// el chofer haya llegado siquiera a intentar la entrega. Sin distinguir los
// dos casos (ver delivery/attempt.js), se reportaría un intento fallido que
// nunca ocurrió.
function publicStatusOf(opsStatus, labelPrintedAt, attempted) {
  if (opsStatus === "ENTERED" || opsStatus == null) {
    return labelPrintedAt != null ? "TO_PICKUP" : "READY_TO_PRINT";
  }
  if (opsStatus === "NOT_DELIVERED") {
    return attempted ? "FAILED_ATTEMPT" : "OUT_FOR_DELIVERY";
  }
  return PUBLIC_STATUS_MAP[opsStatus] ?? "READY_TO_PRINT";
}

module.exports = { PUBLIC_STATUS_MAP, publicStatusOf };
