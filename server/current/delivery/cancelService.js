// Cancelación lógica de un Delivery por su propia Store (ver auditoría "LYNX
// — Master Plan: External API 2.0", Fase 0, sección 4.3 — tres rondas de
// revisión sobre el diseño de concurrencia antes de este archivo; extendido
// en Fase 3.6 para Turbo, ver bloque de abajo).
//
// Regla de negocio final: solo es cancelable un Delivery en ops_status
// ENTERED. No es "antes del retiro por un chofer" -- es "antes de que Lynx
// haya tomado custodia física por CUALQUIER vía", incluido el drop-off
// directo de la propia Store en un Warehouse (ENTERED -> ARRIVED_WAREHOUSE
// sin pasar por COLLECTED). ENTERED es la única garantía estructural de eso:
// nunca aparece como destino en opsService.NEXT, así que una vez que un
// Delivery sale de ahí, no vuelve. Esta línea NO cambió en Fase 3.6 -- sigue
// siendo la única regla dura, para STANDARD y para TURBO por igual.
//
// Para una ruta NO-Turbo, un Delivery ENTERED nunca puede tener una fila
// viva en route_stop_deliveries (routeService.opsAllowedToAttach exige
// ARRIVED_WAREHOUSE/SHELVED/NOT_DELIVERED) -- el orphanCheck de abajo sigue
// siendo una aserción defensiva para ese caso, nunca limpieza silenciosa.
//
// Para una ruta TURBO sí es esperable y legítimo (opsAllowedToAttach('TURBO')
// incluye ENTERED, y Turbo nunca transiciona a ASSIGNED_TO_ROUTE -- ver
// routeService.js, confirmado leyendo el código, no asumido): un Turbo puede
// tener una oferta pendiente o ya aceptada por un chofer mientras sigue
// ENTERED, porque custodia física y asignación son cosas distintas. Fase
// 3.6 agrega un bloque específico para ese caso -- ver cancelTurboRoute.
const opsService = require("./opsService");
const nativeTwin = require("../../integrations/lightdata/nativeTwin");
const routeSvc = require("../routes/routeService");
const { NotifyUser } = require("../../utils/notify");
const { OPS } = opsService;

class CancelError extends Error {
  constructor(message, statusCode = 409, details = {}) {
    super(message);
    this.name = "CancelError";
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

const BLOCKED_STATUSES = new Set([
  OPS.COLLECTED,
  OPS.OUT_FOR_DELIVERY,
  OPS.DELIVERED,
  OPS.NOT_DELIVERED,
  OPS.CANCELLED,
]);

function blockedMessage(opsStatus) {
  if (opsStatus === OPS.CANCELLED) return "Este envío ya fue cancelado";
  return "Lynx ya retiró este envío (custodia física transferida): no se puede cancelar por API, contactar a soporte para la devolución";
}

// Fase 3.6: cancela la ruta/despacho Turbo vivo de un Delivery (si existe),
// DENTRO de la misma transacción/lock de cancelByStore. Reutiliza
// textualmente las piezas ya existentes y probadas en producción -- nunca
// una segunda implementación de "cancelar un Turbo":
//   - routeSvc.transitionRoute(..., 'CANCELLED') -- mismo mecanismo que ya
//     usa el botón de cancelación genérico del admin. Ya confirmado seguro
//     para un Delivery ENTERED: ops.leaveRoute no transiciona nada (Turbo
//     nunca pasa por ASSIGNED_TO_ROUTE), así que custodia queda intacta.
//   - El UPDATE de turbo_dispatches y el SUPERSEDED de route_offers son las
//     mismas sentencias que ya usan reconcileTurboRoute/closeTurboRoute en
//     turboDispatchService.js -- se reutilizan tal cual, no se importa esa
//     función (no es un entry point seguro para llamar suelta, requiere el
//     mismo baile de locks que ya se hace acá).
//
// Orden de locks, A PROPÓSITO el mismo que usa acceptOffer (routes ->
// turbo_dispatches) para esos dos casos: routes FOR UPDATE, después
// turbo_dispatches FOR UPDATE. Esto es lo que hace que una cancelación y
// una aceptación concurrentes se serialicen de verdad -- sin este lock
// compartido, podrían "ganar" las dos a la vez (cancelByStore ya sostiene
// delivery_status, que acceptOffer nunca toca, así que por sí solo ese
// lock NO alcanza para esta carrera en particular).
async function cancelTurboRoute(client, deliveryId, { actor, reason } = {}) {
  const live = await client.query(
    `SELECT td.route_id::int AS route_id
       FROM public.turbo_dispatches td
       JOIN public.routes r ON r.id = td.route_id
      WHERE td.delivery_id = $1 AND td.status <> 'CANCELLED' AND r.status NOT IN ('CANCELLED', 'COMPLETED')`,
    [deliveryId]
  );
  if (!live.rows.length) return { notifyUserId: null };
  const routeId = live.rows[0].route_id;

  // Mismo primer lock que acceptOffer (turboDispatchService.js:978).
  const routeRow = await client.query(
    `SELECT status, driver_id::int AS driver_id FROM public.routes WHERE id = $1 FOR UPDATE`,
    [routeId]
  );
  const route = routeRow.rows[0];
  // Mismo segundo lock que acceptOffer (loadDispatch con lock:true).
  const dispatchRow = await client.query(
    `SELECT status FROM public.turbo_dispatches WHERE route_id = $1 FOR UPDATE`,
    [routeId]
  );
  const dispatchStatus = dispatchRow.rows[0]?.status ?? null;

  // Re-chequeo bajo lock: alguien (un admin, o la otra punta de una carrera
  // que perdimos) ya lo canceló mientras esperábamos este lock -- idempotente,
  // nunca un error (routeTransitionError tira "ya está CANCELLED" si se
  // llama transitionRoute dos veces sobre el mismo estado).
  if (!route || route.status === "CANCELLED" || dispatchStatus === "CANCELLED") {
    return { notifyUserId: null };
  }

  await routeSvc.transitionRoute(client, routeId, "CANCELLED", {
    actor,
    source: "api",
  });
  await client.query(
    `UPDATE public.turbo_dispatches SET status = 'CANCELLED', updated_at = NOW() WHERE route_id = $1`,
    [routeId]
  );
  await client.query(
    `UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = NOW() WHERE route_id = $1 AND response IS NULL`,
    [routeId]
  );

  let notifyUserId = null;
  if (route.driver_id) {
    const driver = await client.query(`SELECT user_id::int AS user_id FROM public.driver_data WHERE id = $1`, [route.driver_id]);
    notifyUserId = driver.rows[0]?.user_id ?? null;
  }
  return { notifyUserId };
}

// `db` es el pool (nunca se abre la transacción hasta acá adentro).
async function cancelByStore(db, deliveryId, storeId, { actor, reason = null } = {}) {
  const result = await opsService.withTx(db, async (client) => {
    // 1. Ownership -- store_id e is_turbo son inmutables para un Delivery
    //    ya creado, no hace falta lock para leerlos.
    const d = await client.query(
      `SELECT id, is_turbo FROM public.deliveries WHERE id = $1 AND store_id = $2`,
      [deliveryId, storeId]
    );
    if (!d.rows.length) {
      throw new CancelError("No existe ese envío", 404);
    }
    const isTurbo = d.rows[0].is_turbo;

    // 2. El lock central de toda la operación -- mismo lock que ya usaba
    //    STANDARD desde Fase 0, sin cambios. No es el único lock que puede
    //    tomar esta función (ver cancelTurboRoute para el caso Turbo), pero
    //    es el que decide la línea dura de custodia para los dos casos.
    const st = await client.query(
      `SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
      [deliveryId]
    );
    const opsStatus = st.rows[0]?.ops_status ?? null;

    if (opsStatus === null || BLOCKED_STATUSES.has(opsStatus)) {
      throw new CancelError(blockedMessage(opsStatus), 409, { ops_status: opsStatus });
    }
    // Envío de la API que LightData ya colectó (hay gemelo), aunque la
    // conciliación todavía no lo haya movido: el paquete ya no está en la
    // tienda, así que no se cancela por la API.
    if (opsStatus === OPS.ENTERED && await nativeTwin.lightdataHas(client, deliveryId)) {
      throw new CancelError("El paquete ya fue retirado: la cancelación se gestiona con Lynx", 409, { ops_status: "COLLECTED" });
    }
    if (opsStatus !== OPS.ENTERED) {
      // No debería llegar nunca acá (solo quedan ARRIVED_WAREHOUSE/SHELVED/
      // ASSIGNED_TO_ROUTE, todos ya bloqueados arriba por no ser ENTERED) --
      // guard explícito en vez de un "else" implícito, para que un estado
      // nuevo que se agregue al grafo el día de mañana nunca se cuele acá
      // sin decisión expresa.
      throw new CancelError(blockedMessage(opsStatus), 409, { ops_status: opsStatus });
    }

    let notifyUserId = null;
    if (isTurbo) {
      // Turbo: una reserva de ruta viva mientras ENTERED es esperable (oferta
      // pendiente o ya aceptada, custodia todavía no transferida) -- se
      // limpia, nunca se bloquea como si fuera una violación de invariante.
      ({ notifyUserId } = await cancelTurboRoute(client, deliveryId, { actor, reason }));
    } else {
      // STANDARD: aserción defensiva, no una suposición -- confirmar bajo el
      // mismo lock que de verdad no hay ninguna reserva de ruta viva. Si
      // esto alguna vez no se cumple siendo ENTERED y no-Turbo, es un bug
      // real en otro lado -- se corta con un error claro, nunca con una
      // limpieza silenciosa.
      const orphanCheck = await client.query(
        `SELECT 1 FROM public.route_stop_deliveries
          WHERE delivery_id = $1 AND outcome IS NULL AND released_at IS NULL LIMIT 1`,
        [deliveryId]
      );
      if (orphanCheck.rows.length) {
        throw new CancelError(
          "Este envío está reservado en un recorrido: no se puede cancelar por API, contactar a un admin",
          409
        );
      }
    }

    // 4. Cancela bajo el mismo lock sostenido desde el paso 2.
    await opsService.transition(client, deliveryId, OPS.CANCELLED, {
      source: "api",
      actor,
      notes: reason,
    });
    return { deliveryId, notifyUserId };
  });

  // Aviso al chofer que tenía el Turbo asignado -- best-effort, nunca puede
  // romper la cancelación ya confirmada (mismo principio que ya rige en
  // dispatchWithPool.js para cualquier aviso post-commit).
  if (result.notifyUserId) {
    try {
      await NotifyUser(result.notifyUserId, {
        type: "ROUTE_UPDATED",
        recipient: "DRIVER",
        title: `El Turbo del envío #${deliveryId} fue cancelado`,
        body: "La tienda canceló el envío antes de que lo retiraras.",
        data: { deliveryId },
      });
    } catch (err) {
      console.error("⚠️ Error avisando al chofer sobre cancelación de Turbo:", err?.message ?? err);
    }
  }
  return result.deliveryId;
}

module.exports = { cancelByStore, CancelError };
