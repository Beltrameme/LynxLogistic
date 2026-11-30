// ¿Hubo un intento de entrega fallido, o el paquete solo quedó con el chofer?
//
// ops_status NOT_DELIVERED dice CUSTODIA: «sin entregar, en poder del chofer»
// (lo deja el chofer al registrar «No pude entregar», y también cerrar o
// cancelar un recorrido con el paquete retirado: ops.leaveRoute). El INTENTO
// lo dice el resultado, nunca el estado:
//   - el chofer registró NOT_DELIVERED o RETURNED en el ÚLTIMO paso del envío
//     por un reparto (su fila de route_stop_deliveries más reciente, de una
//     parada DELIVERY, sea del chofer que sea), o
//   - Mercado Libre informó not_delivered (status_ml, crudo o traducido).
// Con varios recorridos o choferes manda el último paso: un intento de ayer
// no convierte en intento el cierre de hoy sin resultado; un reintento
// escaneado de nuevo empieza un paso nuevo sin resultado (attempted = false)
// hasta que el chofer registre otro.

const ATTEMPT_OUTCOMES = ["NOT_DELIVERED", "RETURNED"];
const ML_NOT_DELIVERED = ["not_delivered", "No entregado"];

// Resultado de la fila de reparto más reciente del envío. `deliveryId` es una
// expresión SQL (p. ej. "ds.delivery_id").
const lastDeliveryOutcomeSql = (deliveryId) =>
  `(SELECT x.outcome FROM public.route_stop_deliveries x
      JOIN public.route_stops xs ON xs.id = x.route_stop_id
     WHERE x.delivery_id = ${deliveryId} AND xs.type = 'DELIVERY'
     ORDER BY x.id DESC LIMIT 1)`;

// Booleano SQL: `deliveryId` y `statusMl` son expresiones SQL.
const attemptedSql = (deliveryId, statusMl) =>
  `(COALESCE(${statusMl}, '') IN (${ML_NOT_DELIVERED.map((s) => `'${s}'`).join(",")})
    OR COALESCE(${lastDeliveryOutcomeSql(deliveryId)}, '') IN (${ATTEMPT_OUTCOMES.map((s) => `'${s}'`).join(",")}))`;

// Lo mismo en JS, con el último resultado ya leído.
function isAttempted({ lastOutcome = null, statusMl = null } = {}) {
  return ML_NOT_DELIVERED.includes(statusMl ?? "") || ATTEMPT_OUTCOMES.includes(lastOutcome ?? "");
}

module.exports = { ATTEMPT_OUTCOMES, ML_NOT_DELIVERED, lastDeliveryOutcomeSql, attemptedSql, isAttempted };
