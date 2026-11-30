// Fase 5 (Webhooks salientes) -- fase 2 del diseño en 3 pasos (ver sql,
// bloque "Fase 5"): drena delivery_webhook_pending y recalcula public_status
// con datos YA confirmados (después del commit que encoló la marca -- nunca
// dentro de esa misma transacción, ver webhookQueue.js).
//
// Fase 7.1 (corrección P0, certificación de Fase 7): el diseño original
// solo miraba el estado ACTUAL del Delivery en cada recompute -- si varias
// transiciones reales ocurrían entre dos corridas del job, se perdían las
// intermedias y el primer evento quedaba mal etiquetado ('delivery.created'
// con el Delivery ya DELIVERED). La corrección RECORRE `delivery_ops_events`
// desde el último punto ya procesado (delivery_status.
// last_processed_ops_event_id) y emite un evento por cada cambio real de
// public_status en esa secuencia, no solo el del estado final. Nunca un
// segundo motor de estados: es un fold puro sobre datos que YA existían,
// usando la misma publicStatusOf() de siempre.
//
// Por qué alcanza con delivery_ops_events (verificado, no asumido): la
// única ambigüedad real de publicStatusOf() además de ops_status es
// "attempted" cuando ops_status=NOT_DELIVERED. Los dos ÚNICOS call sites
// que transicionan a NOT_DELIVERED (routeService.recordOutcome y
// opsService.leaveRoute, grep exhaustivo de OPS.NOT_DELIVERED) SIEMPRE
// pasan el route_stop_id exacto cuyo route_stop_deliveries.outcome se
// escribe en la MISMA transacción -- así que "attempted en ESE momento" se
// reconstruye con precisión por fila, vía ese route_stop_id, sin ambigüedad
// de qué intento es cuál aunque haya habido varios. ops_status NUNCA se
// vuelve NOT_DELIVERED por un cambio de status_ml (el poller de ML solo
// llama reconcileFromProvider para estados TERMINALES) -- así que
// status_ml nunca necesita historial propio: alcanza con una revisión
// final "en vivo" después de recorrer los eventos, igual que ya hacía el
// diseño anterior, para no perder un cambio de status_ml que no generó
// ninguna fila nueva en delivery_ops_events. label_printed_at solo importa
// mientras ops_status sigue ENTERED (ninguna fila real de
// delivery_ops_events lo pisa) -- un único chequeo virtual antes de la
// primera transición real alcanza, nunca hace falta un historial de esa
// columna tampoco.
const { publicStatusOf } = require("./publicStatus");
const { isAttempted, lastDeliveryOutcomeSql, ATTEMPT_OUTCOMES } = require("./attempt");

// Único lugar que decide qué event_type sale de cada public_status --
// nunca duplica: un cambio da UN evento, el más específico que aplique.
// previousPublicStatus===null significa "todavía nunca se notificó nada
// de este Delivery" -- es exactamente la primera vez, así que es
// 'delivery.created', con el public_status REAL de ese instante (casi
// siempre READY_TO_PRINT, nunca el estado en el que esté el Delivery el
// día que el job finalmente corre).
const EVENT_TYPE_BY_PUBLIC_STATUS = {
  DELIVERED: "delivery.delivered",
  FAILED_ATTEMPT: "delivery.failed_attempt",
  CANCELLED: "delivery.cancelled",
};
function eventTypeFor(publicStatus, previousPublicStatus) {
  if (previousPublicStatus === null) return "delivery.created";
  return EVENT_TYPE_BY_PUBLIC_STATUS[publicStatus] ?? "delivery.status_changed";
}

function buildPayload(eventType, occurredAt, data) {
  return { event_type: eventType, version: "1", occurred_at: occurredAt.toISOString(), data };
}

async function loadDeliveryForWebhook(client, deliveryId) {
  const { rows } = await client.query(
    `SELECT d.id, d.account_id, d.lynx_code, d.external_reference,
            ds.created_at, ds.ops_status, ds.label_printed_at, ds.status_ml,
            ds.last_notified_public_status, ds.last_processed_ops_event_id,
            ${lastDeliveryOutcomeSql("d.id")} AS last_delivery_outcome,
            dsv.code AS service_code
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.delivery_promises dp ON dp.delivery_id = d.id
       LEFT JOIN public.delivery_services dsv ON dsv.id = dp.service_id
      WHERE d.id = $1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// "attempted", reconstruido para UNA fila puntual de delivery_ops_events
// (to_status=NOT_DELIVERED), nunca con el "último outcome general" -- el
// route_stop_id de ESA fila es el que de verdad corresponde a ESE momento
// (ver cabecera del archivo). Sin route_stop_id (el caso "holder" de
// leaveRoute sin un route_stop resoluble): default conservador, sin
// intento -- nunca se inventa un FAILED_ATTEMPT que no se puede probar.
async function attemptedForOpsEvent(client, deliveryId, routeStopId) {
  if (routeStopId == null) return false;
  const { rows } = await client.query(
    `SELECT outcome FROM public.route_stop_deliveries WHERE route_stop_id = $1 AND delivery_id = $2`,
    [routeStopId, deliveryId]
  );
  return ATTEMPT_OUTCOMES.includes(rows[0]?.outcome ?? "");
}

// Arma la secuencia ORDENADA de public_status por los que pasó este
// Delivery desde el último recompute -- nunca solo el final. Devuelve
// { checkpoints: [{publicStatus, at}], lastProcessedOpsEventId }.
async function buildCheckpoints(client, deliveryId, row) {
  const checkpoints = [];

  const { rows: events } = await client.query(
    `SELECT id, to_status, route_stop_id, at FROM public.delivery_ops_events
      WHERE delivery_id = $1 AND id > $2
      ORDER BY id ASC`,
    [deliveryId, row.last_processed_ops_event_id ?? 0]
  );

  // Primera vez que se procesa este Delivery (nunca antes hubo
  // last_notified_public_status): el PRIMER checkpoint tiene que ser la
  // creación real -- READY_TO_PRINT en ese instante, nunca el estado en el
  // que esté el día que el job corre (ver criterio de éxito, punto 1).
  if (row.last_notified_public_status === null) {
    checkpoints.push({ publicStatus: "READY_TO_PRINT", at: row.created_at });
  }
  // TO_PICKUP es virtual (label_printed_at mientras sigue ENTERED). Va
  // también cuando ya se notificó READY_TO_PRINT (antes solo la primera vez:
  // si la etiqueta se imprimía y el paquete se colectaba entre dos
  // recálculos, TO_PICKUP no salía nunca). Solo si la impresión es ANTERIOR
  // al primer cambio operativo nuevo: impresa después de colectar no es una
  // etapa del envío, y saldría con fecha posterior a PICKED_UP.
  const pendingFromStart = row.last_notified_public_status === null || row.last_notified_public_status === "READY_TO_PRINT";
  let printedBeforeFirstEvent = true;
  if (pendingFromStart && row.label_printed_at != null && events.length) {
    // En SQL y no con Date de JS: delivery_ops_events.at es TIMESTAMP sin
    // zona y en JS se interpreta con la zona del proceso, no la de la base.
    const { rows: cmp } = await client.query(
      `SELECT ds.label_printed_at <= e.at AS ok
         FROM public.delivery_status ds, public.delivery_ops_events e
        WHERE ds.delivery_id = $1 AND e.id = $2`,
      [deliveryId, events[0].id]
    );
    printedBeforeFirstEvent = !!cmp[0]?.ok;
  }
  if (pendingFromStart && row.label_printed_at != null && printedBeforeFirstEvent) {
    checkpoints.push({ publicStatus: "TO_PICKUP", at: row.label_printed_at });
  }
  let lastProcessedOpsEventId = row.last_processed_ops_event_id ?? null;
  for (const e of events) {
    const attempted = e.to_status === "NOT_DELIVERED"
      ? await attemptedForOpsEvent(client, deliveryId, e.route_stop_id)
      : false; // irrelevante para publicStatusOf salvo en la rama NOT_DELIVERED
    checkpoints.push({ publicStatus: publicStatusOf(e.to_status, row.label_printed_at, attempted), at: e.at });
    lastProcessedOpsEventId = e.id;
  }

  // Chequeo final "en vivo": status_ml puede cambiar SIN insertar una fila
  // nueva en delivery_ops_events (ver cabecera) -- si eso movió "attempted"
  // mientras ops_status sigue NOT_DELIVERED, tiene que verse reflejado,
  // igual que ya lo hacía el diseño anterior para el único caso que cubría.
  const liveAttempted = isAttempted({ lastOutcome: row.last_delivery_outcome, statusMl: row.status_ml });
  checkpoints.push({ publicStatus: publicStatusOf(row.ops_status, row.label_printed_at, liveAttempted), at: new Date() });

  return { checkpoints, lastProcessedOpsEventId };
}

// Emite (o no) los eventos para UN Delivery, dentro de la transacción que
// el caller ya abrió -- puede ser más de uno por llamada (ver cabecera).
// Devuelve { emitted, publicStatus, events: [...] }. Nunca lanza por "no
// cambió nada", solo por errores reales.
async function recomputeAndEmit(client, deliveryId) {
  const row = await loadDeliveryForWebhook(client, deliveryId);
  if (!row) return { emitted: 0, publicStatus: null, events: [] };

  const { checkpoints, lastProcessedOpsEventId } = await buildCheckpoints(client, deliveryId, row);

  let running = row.last_notified_public_status;
  const emittedEvents = [];
  for (const cp of checkpoints) {
    if (cp.publicStatus === running) continue; // dedup real: nunca el mismo public_status dos veces seguidas
    const eventType = eventTypeFor(cp.publicStatus, running);
    const data = {
      delivery_id: String(deliveryId),
      lynx_code: row.lynx_code,
      external_reference: row.external_reference,
      service_code: row.service_code,
      previous_status: running,
      public_status: cp.publicStatus,
    };
    const evt = await client.query(
      `INSERT INTO public.webhook_events
         (delivery_id, account_id, event_type, public_status, previous_public_status, payload, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [deliveryId, row.account_id, eventType, cp.publicStatus, running,
       JSON.stringify(buildPayload(eventType, cp.at, data)), cp.at]
    );
    const eventId = evt.rows[0].id;

    // Solo las suscripciones de ESTE account_id, activas, que pidieron ESTE
    // event_type -- sin account_id (Delivery sin integrador, p.ej. alta
    // manual), no hay a quién repartirle, el evento queda igual en
    // webhook_events (auditoría), simplemente sin filas en webhook_deliveries.
    if (row.account_id != null) {
      await client.query(
        `INSERT INTO public.webhook_deliveries (event_id, subscription_id)
           SELECT $1, s.id FROM public.store_webhook_subscriptions s
            WHERE s.account_id = $2 AND s.active = TRUE AND $3 = ANY(s.events)
         ON CONFLICT (event_id, subscription_id) DO NOTHING`,
        [eventId, row.account_id, eventType]
      );
    }

    emittedEvents.push({ eventId, eventType, publicStatus: cp.publicStatus, previousPublicStatus: running });
    running = cp.publicStatus;
  }

  await client.query(
    `UPDATE public.delivery_status SET last_notified_public_status = $2, last_processed_ops_event_id = $3 WHERE delivery_id = $1`,
    [deliveryId, running, lastProcessedOpsEventId]
  );
  return { emitted: emittedEvents.length, publicStatus: running, events: emittedEvents };
}

// Drena delivery_webhook_pending por tandas. FOR UPDATE SKIP LOCKED: varias
// instancias del backend pueden correr este job a la vez sin pisarse ni
// duplicar trabajo (mismo criterio que routeAutoCloseJob.js).
async function processPendingRecomputes(pool, { batchSize = 200, log = console } = {}) {
  const { rows: pending } = await pool.query(
    `SELECT delivery_id::int AS delivery_id FROM public.delivery_webhook_pending ORDER BY created_at LIMIT $1`,
    [batchSize]
  );
  let processed = 0, emitted = 0;
  for (const { delivery_id: deliveryId } of pending) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Primero el envío, con el MISMO lock que toma toda escritura que le
      // cambia el estado (opsService.transition, markFirstRequest, la
      // conciliación, el cambio manual): mientras se recalcula, ninguna puede
      // colarse. Antes se tomaba solo la marca de pendiente: un cambio que
      // entraba en el medio encolaba contra la marca ya existente (ON
      // CONFLICT DO NOTHING), el DELETE final la borraba y su evento no salía
      // nunca. Ocupado = lo está escribiendo alguien: vuelve en la próxima
      // vuelta. Sin fila de estado no hay nada que esperar.
      const ds = await client.query(
        `SELECT 1 FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE SKIP LOCKED`,
        [deliveryId]
      );
      if (!ds.rows.length) {
        const exists = await client.query(`SELECT 1 FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
        if (exists.rows.length) {
          await client.query("ROLLBACK");
          continue;
        }
      }
      // La marca se toma (y se borra) ANTES de leer: lo que se encole después
      // de este COMMIT es una marca nueva para la vuelta siguiente.
      const taken = await client.query(
        `DELETE FROM public.delivery_webhook_pending WHERE delivery_id = $1 RETURNING delivery_id`,
        [deliveryId]
      );
      if (!taken.rows.length) {
        await client.query("ROLLBACK");
        continue;
      }
      const result = await recomputeAndEmit(client, deliveryId);
      await client.query("COMMIT");
      processed++;
      emitted += result.emitted;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      log.error(`[webhooks] error recalculando delivery ${deliveryId}: ${err.message}`);
    } finally {
      client.release();
    }
  }
  return { processed, emitted };
}

module.exports = { eventTypeFor, buildPayload, loadDeliveryForWebhook, recomputeAndEmit, processPendingRecomputes };
