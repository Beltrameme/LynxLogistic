// Ciclo operativo del envío (dónde está físicamente el bulto para Lynx).
//
// Vive en delivery_status.ops_status y cada cambio deja una fila en
// delivery_ops_events. Es independiente de status_ml (lo que dice Mercado
// Libre): el poller nunca escribe acá, y acá nunca se escribe status_ml.
//
// Recibe un `db` con .query() (pool o client en transacción).

// Resolución de tarifa Dropoff (ver informe "LYNX — Multi-Warehouse,
// Dropoffs, Pickers y Estanterías", PR 5): se usa SOLO para congelar
// reception_fee_amount en transition(), nunca se le agregan reglas
// económicas acá -- toda la lógica de tarifa vive en dropoffTariffService.
const dropoffTariff = require("../warehouse/dropoffTariffService");
// Fase 5 (Webhooks salientes): único punto que persiste CUALQUIER cambio de
// ops_status (ver comentario del archivo) -- por eso alcanza con encolar
// acá para cubrir a TODOS los callers (Mobile, coordinación, cancelación,
// automatizaciones), sin tocar ninguno de ellos individualmente.
const { enqueueWebhookRecompute } = require("./webhookQueue");

const OPS = {
  ENTERED: "ENTERED",
  COLLECTED: "COLLECTED",
  ARRIVED_WAREHOUSE: "ARRIVED_WAREHOUSE",
  SHELVED: "SHELVED",
  ASSIGNED_TO_ROUTE: "ASSIGNED_TO_ROUTE",
  OUT_FOR_DELIVERY: "OUT_FOR_DELIVERY",
  DELIVERED: "DELIVERED",
  NOT_DELIVERED: "NOT_DELIVERED",
  CANCELLED: "CANCELLED",
};

// "api" (ver Fase 0 de la auditoría "LYNX — Master Plan: External API 2.0"):
// una Store cancelando su propio Delivery vía Store Token. Necesita su
// propio source para que delivery_ops_events.source diga la verdad de quién
// lo disparó -- nunca se etiqueta como "system" (eso implica automático) ni
// como "admin" (implica un operador interno).
const SOURCES = new Set(["scanner", "driver_app", "admin", "system", "api"]);
const TERMINAL = new Set([OPS.DELIVERED, OPS.CANCELLED]);

// Transiciones permitidas. Cancelar se puede desde cualquier estado no terminal.
//
// ARRIVED_WAREHOUSE/SHELVED -> COLLECTED (ver informe "LYNX — Multi-Warehouse,
// Dropoffs, Pickers y Estanterías", PR 4): colecta de un Driver desde un
// Dropoff donde el Delivery ya fue recepcionado. El grafo solo dice que la
// transición EXISTE -- la autorización real (de qué Dropoff, para qué
// parada) vive en assertCollectible() más abajo, nunca se infiere de que
// esta arista exista.
const NEXT = {
  ENTERED:           [OPS.COLLECTED, OPS.ARRIVED_WAREHOUSE],
  COLLECTED:         [OPS.ARRIVED_WAREHOUSE, OPS.OUT_FOR_DELIVERY],          // turbo salta la planta
  ARRIVED_WAREHOUSE: [OPS.SHELVED, OPS.ASSIGNED_TO_ROUTE, OPS.COLLECTED],
  SHELVED:           [OPS.ASSIGNED_TO_ROUTE, OPS.ARRIVED_WAREHOUSE, OPS.COLLECTED],
  // sacar de una ruta; NOT_DELIVERED = se canceló el recorrido con la carga ya en manos del chofer
  ASSIGNED_TO_ROUTE: [OPS.OUT_FOR_DELIVERY, OPS.SHELVED, OPS.ARRIVED_WAREHOUSE, OPS.NOT_DELIVERED],
  OUT_FOR_DELIVERY:  [OPS.DELIVERED, OPS.NOT_DELIVERED, OPS.ARRIVED_WAREHOUSE], // vuelve sin intento (ruta cancelada)
  NOT_DELIVERED:     [OPS.ARRIVED_WAREHOUSE, OPS.OUT_FOR_DELIVERY, OPS.ASSIGNED_TO_ROUTE], // vuelve a planta, o reintenta (queda con el chofer)
  DELIVERED:         [],
  CANCELLED:         [],
};

class OpsTransitionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "OpsTransitionError";
    this.statusCode = 409;
    Object.assign(this, details);
  }
}

function canTransition(from, to) {
  if (!NEXT[from] || !OPS[to]) return false;
  if (from === to) return false;
  if (to === OPS.CANCELLED) return !TERMINAL.has(from);
  return NEXT[from].includes(to);
}

async function currentOps(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
    [deliveryId]
  );
  return rows[0]?.ops_status ?? null;
}

// Cambia el estado operativo validando la transición y dejando el evento.
// Devuelve { from, to }. Lanza OpsTransitionError si no está permitida.
// warehouseId (ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", PR 3): EN QUÉ Warehouse ocurrió este cambio, cuando
// corresponde (recepción física) -- null para transiciones que no son de
// un Warehouse puntual (ej. salida a reparto). Append-only: cada evento
// queda con el warehouse_id de SU momento, nunca se reescribe.
async function transition(db, deliveryId, to, { source, actor = null, routeId = null, routeStopId = null, notes = null, warehouseId = null } = {}) {
  if (!SOURCES.has(source)) throw new Error(`source inválido: ${source}`);
  const from = await currentOps(db, deliveryId);
  if (from === null) throw new OpsTransitionError(`El envío ${deliveryId} no tiene fila de estado`, { deliveryId });
  if (!canTransition(from, to)) {
    throw new OpsTransitionError(`Transición no permitida: ${from} → ${to}`, { deliveryId, from, to });
  }
  // Protección CENTRAL de ARRIVED_WAREHOUSE/SHELVED -> COLLECTED (ver informe
  // "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste
  // "Protección central de transiciones"): se garantiza ACÁ, en el único
  // punto que persiste la transición -- no alcanza con que recordOutcome()
  // la valide antes de llamar, porque un futuro caller podría no hacerlo.
  // No aplica a ENTERED -> COLLECTED (colecta de Store, intacta).
  if (to === OPS.COLLECTED && (from === OPS.ARRIVED_WAREHOUSE || from === OPS.SHELVED)) {
    await assertDropoffCollection(db, deliveryId, routeStopId);
  }
  await db.query(
    `UPDATE public.delivery_status
        SET ops_status = $2, ops_status_at = NOW(), ops_updated_by = $3, updated_at = NOW()
      WHERE delivery_id = $1`,
    [deliveryId, to, actor ?? source]
  );
  // La estantería es UBICACIÓN física: un bulto que sale a la calle, o que
  // un Driver retira de un Dropoff (PR 4), ya no está en ninguna. Se limpia
  // acá para que «qué hay en la estantería» y el inventario digan la
  // verdad; el evento conserva de dónde salió -- nunca se borra historial,
  // solo la ubicación ACTUAL.
  if (to === OPS.OUT_FOR_DELIVERY || to === OPS.COLLECTED) {
    await db.query(`UPDATE public.delivery_status SET shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);
  }
  // Snapshot de tarifa Dropoff (ver informe "LYNX — Multi-Warehouse,
  // Dropoffs, Pickers y Estanterías", PR 5): se resuelve y congela EN LA
  // MISMA transacción que inserta el evento -- nunca una escritura
  // separada después. CROSSDOCK nunca genera tarifa (resolveReceptionFee
  // devuelve applicable=false). Sin tarifa configurada, amount queda NULL
  // a propósito -- nunca 0 implícito -- y la recepción sigue igual.
  let receptionFeeAmount = null;
  if (to === OPS.ARRIVED_WAREHOUSE && warehouseId != null) {
    const fee = await dropoffTariff.resolveReceptionFee(db, warehouseId);
    if (fee.applicable) receptionFeeAmount = fee.amount;
  }
  await db.query(
    `INSERT INTO public.delivery_ops_events
       (delivery_id, from_status, to_status, route_id, route_stop_id, source, actor, notes, warehouse_id, reception_fee_amount)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [deliveryId, from, to, routeId, routeStopId, source, actor, notes, warehouseId, receptionFeeAmount]
  );
  await enqueueWebhookRecompute(db, deliveryId);
  return { from, to };
}

// Mercado Libre reportó un estado. Solo los TERMINALES cierran el ciclo
// operativo solos (decisión 2 del modelo); cualquier otra diferencia queda
// para un operador. Devuelve el cambio hecho o null.
const ML_TERMINAL = { delivered: OPS.DELIVERED, cancelled: OPS.CANCELLED };

// status_ml guarda el valor crudo (código actual: shipped) o el traducido
// (código anterior a ago-2026: En camino). Cualquier comparación pasa por
// acá para no volver a tropezar con las dos formas.
const ML_SHIPPED_VALUES = ["shipped", "En camino"];
const ML_CLOSED_VALUES = ["delivered", "cancelled", "not_delivered", "Entregado", "Cancelado", "No entregado"];
const mlShipped = (s) => ML_SHIPPED_VALUES.includes(s);
const mlClosed = (s) => ML_CLOSED_VALUES.includes(s);

// Un envío que gobierna LightData (cuenta LightData, sin cuenta de Mercado
// Libre propia en Lynx): su status_ml no lo lee Lynx de Mercado Libre, lo
// informa LightData (integrations/lightdata/repository.isLightdataGoverned).
// `d` = alias SQL de deliveries.
const LIGHTDATA_GOVERNED_SQL = (d) =>
  `(${d}.usuario_ml_id IS NULL AND EXISTS (SELECT 1 FROM public.account_data acc_ld WHERE acc_ld.id = ${d}.account_id AND acc_ld.provider = 'lightdata'))`;

// Aviso «el Flex no figura En camino» (10-nov): solo con evidencia. Lo que
// lee Lynx de Mercado Libre es confirmado (como siempre); lo que informa
// LightData se avisa diciendo la fuente; sin estado de LightData no se sabe
// nada y no se avisa (no es un error que podamos verificar). null = sin aviso.
function flexNotShippedNotice({ tracking, statusMl, lightdata = false }) {
  if (mlShipped(statusMl) || mlClosed(statusMl)) return null;
  if (lightdata && !statusMl) return null;
  const ref = tracking ?? "";
  return lightdata
    ? { source: "lightdata", message: `Según LightData, el Flex ${ref} figura «${statusMl}» en Mercado Libre, no «En camino»` }
    : { source: "mercadolibre", message: `El Flex ${ref} figura «${statusMl ?? "sin estado"}» en Mercado Libre, no «En camino»` };
}

// Corre fn(conexión) en una transacción. Con un Pool (el poller de Mercado
// Libre, el escaneo) abre la suya; con un client, el que llama ya tiene la
// transacción abierta y se usa tal cual. Sin esto, el cierre por proveedor
// eran escrituras sueltas y su FOR UPDATE no trababa nada.
async function withTx(db, fn) {
  if (typeof db.connect !== "function" || typeof db.release === "function") return fn(db);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

// `opts` identifica al proveedor que informó (por defecto Mercado Libre vía
// su poller). LightData lo usa para los envíos que gobierna sin OAuth: la
// regla de cierre es la misma, cambia solo quién queda registrado.
// El poller de Mercado Libre la llama con el pool: abre su transacción.
async function reconcileFromProvider(db, deliveryId, mlStatus, { actor = "poller", providerLabel = "Mercado Libre", outcomeBy = "mercadolibre" } = {}) {
  const to = ML_TERMINAL[mlStatus];
  if (!to) return null;
  return withTx(db, async (tx) => {
    const from = await currentOps(tx, deliveryId);
    if (from === null || TERMINAL.has(from)) return null;
    // CANCELLED se acepta desde cualquier estado; DELIVERED también, porque el
    // proveedor es la fuente de verdad del hecho comercial.
    await tx.query(
      `UPDATE public.delivery_status
          SET ops_status = $2, ops_status_at = NOW(), ops_updated_by = 'system', updated_at = NOW()
        WHERE delivery_id = $1`,
      [deliveryId, to]
    );
    await tx.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, notes)
       VALUES ($1,$2,$3,'system',$5,$4)`,
      [deliveryId, from, to, `Cierre automático: ${providerLabel} informó ${mlStatus}`, actor]
    );
    // La parada de reparto que tenía este envío sin resultado se cierra con lo
    // que informó el provider: en Flex el «entregado» nunca lo marca el chofer.
    // Solo la que sigue viva: una liberada (recorrido cancelado o cerrado) no
    // se entregó, y marcarla dejaba la cobranza dos veces en el Baúl.
    if (to === OPS.DELIVERED) {
      const live = await tx.query(
        `UPDATE public.route_stop_deliveries
            SET outcome = 'DELIVERED', outcome_at = NOW(), outcome_by = $2,
                notes = COALESCE(notes, $3)
          WHERE delivery_id = $1 AND outcome IS NULL AND released_at IS NULL`,
        [deliveryId, outcomeBy, `Entrega informada por ${providerLabel}`]
      );
      // El recorrido se cerró antes de que el proveedor confirmara (un Flex que
      // el chofer entregó y ML informó tarde): la entrega es de la ÚLTIMA fila
      // de entrega del envío, si es de un recorrido completado y quedó sin
      // resultado. Una de un recorrido cancelado nunca: no se entregó en ese
      // recorrido. En un Turbo la última fila del envío es la del retiro (se
      // crea al colectar, después de la de entrega): por eso solo DELIVERY.
      if (!live.rowCount) {
        await tx.query(
          `UPDATE public.route_stop_deliveries rsd
              SET outcome = 'DELIVERED', outcome_at = NOW(), outcome_by = $2,
                  notes = COALESCE(rsd.notes, $3)
             FROM public.route_stops rs JOIN public.routes r ON r.id = rs.route_id
            WHERE rs.id = rsd.route_stop_id AND rsd.outcome IS NULL AND rs.type = 'DELIVERY' AND r.status = 'COMPLETED'
              AND rsd.id = (SELECT max(x.id) FROM public.route_stop_deliveries x JOIN public.route_stops xs ON xs.id = x.route_stop_id
                             WHERE x.delivery_id = $1 AND xs.type = 'DELIVERY')`,
          [deliveryId, outcomeBy, `Entrega informada por ${providerLabel} después del cierre del recorrido`]
        );
      }
    }
    await enqueueWebhookRecompute(tx, deliveryId);
    return { from, to };
  });
}

/* ---------- salir de un recorrido ---------- */

// Dónde queda un envío que sale de un recorrido sin resultado (cancelado,
// cerrado o quitado), según dónde está FÍSICAMENTE. La prueba de que el
// chofer lo tiene en la mano es `route_stop_deliveries.loaded_at` (lo marcan
// el escaneo y la confirmación de carga por conteo), no el estado del
// recorrido. `prevFrom` = desde dónde entró al recorrido (from_status del
// último evento → ASSIGNED_TO_ROUTE). Devuelve null si no se toca, o
// { to, holder: true } cuando vuelve al Baúl del chofer que ya lo tenía.
//   - en la calle (OUT_FOR_DELIVERY): NOT_DELIVERED en este recorrido, es
//     decir, en el Baúl de su chofer;
//   - un no entregado que había entrado desde el Baúl (entra cargado): vuelve
//     al Baúl de quien lo tenía, atado a SU recorrido. Atado a este, si el
//     recorrido sigue abierto (se quitó mientras se arma) y después se
//     reasigna o se desasigna, el Baúl lo pasaba al chofer nuevo o a nadie;
//   - retirado (loaded): NOT_DELIVERED en este recorrido;
//   - sin retirar: si conserva la estantería, SHELVED; si no, ARRIVED_WAREHOUSE;
//   - lo demás (ENTERED o COLLECTED de un Turbo, ya recibido en planta,
//     cerrado) no se toca.
function placeAfterRoute({ opsStatus, routeType, loaded = false, prevFrom = null, shelfId = null }) {
  if (opsStatus === OPS.OUT_FOR_DELIVERY) return { to: OPS.NOT_DELIVERED };
  if (opsStatus !== OPS.ASSIGNED_TO_ROUTE) return null;
  if (prevFrom === OPS.NOT_DELIVERED) return { to: OPS.NOT_DELIVERED, holder: true };
  if (loaded && routeType !== "TURBO") return { to: OPS.NOT_DELIVERED };
  return { to: shelfId != null ? OPS.SHELVED : OPS.ARRIVED_WAREHOUSE };
}

// Último «no entregado» con recorrido: dice en el Baúl de quién está el
// paquete (la misma definición que baulService.parcelsPending).
async function lastNotDelivered(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT e.route_id::int AS route_id, e.route_stop_id::int AS route_stop_id, r.driver_id::int AS driver_id
       FROM public.delivery_ops_events e JOIN public.routes r ON r.id = e.route_id
      WHERE e.delivery_id = $1 AND e.to_status = 'NOT_DELIVERED' AND e.route_id IS NOT NULL
      ORDER BY e.id DESC LIMIT 1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// Chofer que tiene un NOT_DELIVERED (null si no está en el Baúl de nadie).
async function holderDriverId(db, deliveryId) {
  return (await lastNotDelivered(db, deliveryId))?.driver_id ?? null;
}

// Saca un envío de un recorrido y lo deja donde está físicamente (ver
// placeAfterRoute). La usan cancelar y completar el recorrido y quitar un
// envío; el que llama ya liberó o borró su fila. Devuelve lo que hizo
// ({ delivery_id, to, driver_id, shelf_id }) para el resumen, o null.
async function leaveRoute(db, { deliveryId, routeId, routeStopId = null, routeType, driverId = null, loaded = false, source, actor = null, reason }) {
  const { rows } = await db.query(
    `SELECT ops_status, shelf_id::int AS shelf_id FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
    [deliveryId]
  );
  if (!rows.length) return null;
  const { ops_status: opsStatus, shelf_id: shelfId } = rows[0];
  let prevFrom = null;
  if (opsStatus === OPS.ASSIGNED_TO_ROUTE) {
    const prev = await db.query(
      `SELECT from_status FROM public.delivery_ops_events
        WHERE delivery_id = $1 AND to_status = 'ASSIGNED_TO_ROUTE' ORDER BY at DESC, id DESC LIMIT 1`,
      [deliveryId]
    );
    prevFrom = prev.rows[0]?.from_status ?? null;
  }
  const place = placeAfterRoute({ opsStatus, routeType, loaded, prevFrom, shelfId });
  if (!place) return null;

  if (place.to === OPS.NOT_DELIVERED) {
    // Al Baúl: el de este recorrido, o el del chofer que ya lo tenía.
    const back = place.holder ? await lastNotDelivered(db, deliveryId) : null;
    const notes = place.holder ? `${reason}: vuelve al Baúl de quien lo tenía` : `${reason}: sigue con el chofer hasta que un picker lo reciba`;
    await transition(db, deliveryId, OPS.NOT_DELIVERED, {
      source, actor, notes,
      routeId: place.holder ? back?.route_id ?? null : routeId,
      routeStopId: place.holder ? back?.route_stop_id ?? null : routeStopId,
    });
    await db.query(`UPDATE public.delivery_status SET shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);
    return { delivery_id: deliveryId, to: place.to, driver_id: place.holder ? back?.driver_id ?? null : driverId, shelf_id: null };
  }
  // warehouseId explícito (ver auditoría previa a PR 6, PR 5.1): sin esto,
  // transition() lo default-ea a null y el nuevo evento ARRIVED_WAREHOUSE/
  // SHELVED queda sin Warehouse, corrompiendo lastReceivedWarehouseId() para
  // cualquier lectura posterior mientras el bulto siga sin estantear.
  const warehouseId = await lastReceivedWarehouseId(db, deliveryId);
  await transition(db, deliveryId, place.to, { source, actor, routeId, routeStopId, notes: `${reason}: sigue en el depósito`, warehouseId });
  return { delivery_id: deliveryId, to: place.to, driver_id: null, shelf_id: place.to === OPS.SHELVED ? shelfId : null };
}

// Último Warehouse donde se registró una recepción física (ARRIVED_WAREHOUSE)
// para este Delivery -- dato HISTÓRICO, no custodia actual (ver informe
// "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste
// "Custodia física actual"): después de un COLLECTED válido, esta función
// sigue devolviendo el Dropoff que lo recibió -- es correcto para
// trazabilidad ("¿quién lo recepcionó la última vez?"), pero NUNCA se debe
// usar para decidir quién lo tiene AHORA (para eso, currentCustodyWarehouseId).
async function lastReceivedWarehouseId(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT warehouse_id::int AS warehouse_id FROM public.delivery_ops_events
      WHERE delivery_id = $1 AND to_status = $2 ORDER BY at DESC, id DESC LIMIT 1`,
    [deliveryId, OPS.ARRIVED_WAREHOUSE]
  );
  return rows[0]?.warehouse_id ?? null;
}

// Warehouse que tiene FÍSICAMENTE el Delivery en este momento -- dato
// OPERATIVO, distinto de lastReceivedWarehouseId() (ver mismo informe,
// ajuste "Custodia física actual"). Null apenas el Delivery sale de
// cualquier Warehouse (COLLECTED, OUT_FOR_DELIVERY, DELIVERED, etc.) -- un
// Dropoff que ya lo entregó a un Driver deja de tener custodia, aunque su
// evento de recepción siga en el historial para siempre.
//
// Fuente: delivery_status.shelf_id en vivo cuando está seteado (ASSIGNED_TO_
// ROUTE todavía no lo saca del estante físicamente, solo lo reserva -- sigue
// contando como custodia); si está ARRIVED_WAREHOUSE pero todavía sin
// estantear, cae al último evento de llegada (la única fuente posible en esa
// ventana angosta). Cualquier otro ops_status: null, no está en ningún nodo.
async function currentCustodyWarehouseId(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT ds.ops_status, sh.warehouse_id::int AS shelf_warehouse_id
       FROM public.delivery_status ds
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
      WHERE ds.delivery_id = $1`,
    [deliveryId]
  );
  if (!rows.length) return null;
  const { ops_status, shelf_warehouse_id } = rows[0];
  if (shelf_warehouse_id != null) return shelf_warehouse_id;
  if (ops_status === OPS.ARRIVED_WAREHOUSE) return lastReceivedWarehouseId(db, deliveryId);
  return null;
}

// Garantiza que una colecta ARRIVED_WAREHOUSE/SHELVED -> COLLECTED tenga
// contexto real de Dropoff: una parada de colecta (route_stop_pickups) con
// origen Warehouse, cuyo Warehouse coincide con la custodia ACTUAL del
// Delivery. Vive en opsService (no en routeService) y se llama desde DENTRO
// de transition() -- es el punto central que persiste la transición, no
// algo que cada caller deba acordarse de pre-validar (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste "Protección
// central de transiciones").
async function assertDropoffCollection(db, deliveryId, routeStopId) {
  if (!routeStopId) {
    throw new OpsTransitionError(
      `no se puede colectar directamente desde ${OPS.ARRIVED_WAREHOUSE}/${OPS.SHELVED} sin una parada de colecta válida`,
      { deliveryId }
    );
  }
  const pick = await db.query(`SELECT warehouse_id::int AS warehouse_id FROM public.route_stop_pickups WHERE route_stop_id = $1`, [routeStopId]);
  if (!pick.rows.length || pick.rows[0].warehouse_id == null) {
    throw new OpsTransitionError(`la parada ${routeStopId} no es una colecta con origen Dropoff`, { deliveryId, routeStopId });
  }
  const custodyId = await currentCustodyWarehouseId(db, deliveryId);
  if (custodyId !== pick.rows[0].warehouse_id) {
    throw new OpsTransitionError(`el envío ${deliveryId} no está bajo custodia de ese Warehouse`, { deliveryId, custodyId, expected: pick.rows[0].warehouse_id });
  }
}

// Única fuente de la regla "¿se puede colectar ESTE Delivery, desde ESTE
// origen?" -- compartida por TODOS los callers presentes y futuros que
// quieran transicionar a COLLECTED, para que ninguno re-derive la regla
// ad-hoc (ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", PR 4, punto 11). `origin` es { storeId } o { warehouseId },
// exactamente uno -- nunca ambos, nunca ninguno. Chequeo de ESTADO, hecho
// ANTES de llamar a transition() para dar un error temprano con mejor
// mensaje -- transition()/assertDropoffCollection() vuelven a validar la
// custodia igual, esto nunca es la única barrera (ajuste "Protección
// central de transiciones": nunca "solamente en recordOutcome()").
//
//  - Store: igual que siempre, solo desde ENTERED (una colecta de Store no
//    tiene sentido si el Delivery ya pasó por un Warehouse).
//  - Dropoff: solo desde ARRIVED_WAREHOUSE o SHELVED (contempla ambos, ver
//    punto 4), Y el Delivery tiene que estar bajo custodia ACTUAL de ESE
//    Warehouse puntual.
async function assertCollectible(db, deliveryId, currentOpsStatus, origin) {
  if (origin?.storeId != null) {
    if (currentOpsStatus !== OPS.ENTERED) {
      throw new OpsTransitionError(`el envío está ${currentOpsStatus}: no se puede colectar desde la tienda`, { deliveryId, from: currentOpsStatus });
    }
    return;
  }
  if (origin?.warehouseId != null) {
    if (![OPS.ARRIVED_WAREHOUSE, OPS.SHELVED].includes(currentOpsStatus)) {
      throw new OpsTransitionError(`el envío está ${currentOpsStatus}: no se puede colectar desde el Dropoff`, { deliveryId, from: currentOpsStatus });
    }
    const custodyId = await currentCustodyWarehouseId(db, deliveryId);
    if (custodyId !== origin.warehouseId) {
      throw new OpsTransitionError(`el envío ${deliveryId} no está bajo custodia de ese Warehouse`, { deliveryId, custodyId, expected: origin.warehouseId });
    }
    return;
  }
  throw new Error("assertCollectible: origin inválido, se requiere storeId o warehouseId");
}

async function events(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT id::int AS id, from_status, to_status, route_id::int AS route_id, route_stop_id::int AS route_stop_id,
            source, actor, notes, at, warehouse_id::int AS warehouse_id, reception_fee_amount
       FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY at, id`,
    [deliveryId]
  );
  return rows;
}

module.exports = {
  OPS, NEXT, TERMINAL, ML_TERMINAL, ML_SHIPPED_VALUES, ML_CLOSED_VALUES, mlShipped, mlClosed, LIGHTDATA_GOVERNED_SQL, flexNotShippedNotice,
  OpsTransitionError, canTransition, transition, reconcileFromProvider, withTx, events,
  lastReceivedWarehouseId, currentCustodyWarehouseId, assertCollectible, assertDropoffCollection,
  placeAfterRoute, leaveRoute, holderDriverId,
};
