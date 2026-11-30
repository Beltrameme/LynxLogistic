// Fase 6 (Tracking público) -- único endpoint sin Store Token ni sesión de
// toda la External API. Expone lo mínimo para que el destinatario de un
// envío vea su estado, nunca para administrar nada ni para enumerar
// Deliveries (ver trackingToken.js para el diseño del token en sí).
const express = require("express");
const router = express.Router();
const { pool } = require("../../config/database");
const { resolveTrackingToken } = require("./trackingToken");
const { publicTrackingRateLimit } = require("./publicTrackingRateLimit");
const { publicStatusOf } = require("./publicStatus");
const { isAttempted, lastDeliveryOutcomeSql } = require("./attempt");
const { getPersistedPromise, toPublicPromiseJson } = require("./promiseService");

// Mismo shape de columnas que webhookEvents.loadDeliveryForWebhook (Fase 5)
// -- se repite acá (no se importa) porque esa función toma un deliveryId
// ya resuelto y vive en un módulo que closeó Fase 5; este archivo parte de
// un token, no de un id, así que necesita su propio JOIN de todos modos.
async function loadDeliveryForTracking(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT d.id, d.lynx_code,
            ds.ops_status, ds.label_printed_at, ds.status_ml, ds.updated_at, ds.created_at,
            -- Fase 7 (certificación): completed_at SOLO lo escribe el escaneo
            -- real del chofer (routeService.recordOutcome) -- confirmado que
            -- opsService.reconcileFromProvider() (cierre vía Mercado Libre/
            -- Flex) transiciona a DELIVERED SIN tocar esa columna, dejándola
            -- NULL para ese camino real. Se cae al último
            -- delivery_ops_events.to_status='DELIVERED' como respaldo -- esa
            -- tabla sí la escriben TODOS los caminos que llegan a DELIVERED.
            COALESCE(ds.completed_at, (
              SELECT e.at FROM public.delivery_ops_events e
               WHERE e.delivery_id = d.id AND e.to_status = 'DELIVERED'
               ORDER BY e.id DESC LIMIT 1
            )) AS completed_at,
            ${lastDeliveryOutcomeSql("d.id")} AS last_delivery_outcome,
            dsv.code AS service_code
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.delivery_promises dp ON dp.delivery_id = d.id
       LEFT JOIN public.delivery_services dsv ON dsv.id = dp.service_id
      WHERE d.id = $1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// Cronología pública: reutiliza webhook_events (Fase 5), que ya llega
// deduplicado por diseño (recomputeAndEmit no inserta si el public_status
// no cambió de verdad). Esa tabla solo se puebla cuando corre el job de
// recálculo (WEBHOOKS_JOB_ENABLED) -- si nunca corrió para este Delivery,
// no hay fila, y el caller cae al fallback de "solo estado actual" (ver
// sección 8 del diseño de Fase 6: "si el historial no permite obtener una
// secuencia confiable, mostrar únicamente el estado actual y los hitos
// verificables" -- exactamente este caso, no es un bug).
async function loadTimeline(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT event_type, public_status, occurred_at
       FROM public.webhook_events
      WHERE delivery_id = $1
      ORDER BY id ASC`,
    [deliveryId]
  );
  return rows;
}

function buildPublicPayload(row, timelineRows) {
  const attempted = isAttempted({ lastOutcome: row.last_delivery_outcome, statusMl: row.status_ml });
  const publicStatus = publicStatusOf(row.ops_status, row.label_printed_at, attempted);

  const timeline = timelineRows.length
    ? timelineRows.map((e) => ({ public_status: e.public_status, event_type: e.event_type, occurred_at: e.occurred_at }))
    : [{ public_status: publicStatus, event_type: null, occurred_at: row.updated_at ?? row.created_at }];

  const lastEventAt = timelineRows.length ? timelineRows[timelineRows.length - 1].occurred_at : null;
  const lastUpdatedAt = lastEventAt && row.updated_at
    ? (new Date(lastEventAt) > new Date(row.updated_at) ? lastEventAt : row.updated_at)
    : (row.updated_at ?? lastEventAt ?? row.created_at);

  return {
    lynx_code: row.lynx_code,
    service_code: row.service_code ?? null,
    public_status: publicStatus,
    delivered_at: publicStatus === "DELIVERED" ? row.completed_at : null,
    last_updated_at: lastUpdatedAt,
    timeline,
  };
}

// Token inválido, inexistente o revocado -> siempre el mismo 404 genérico.
// Nunca distinguir el motivo: eso le daría a un atacante una señal para
// diferenciar "formato mal" de "token real pero revocado" (enumeración).
function notFound(res) {
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex");
  return res.status(404).json({ ok: false, error: "No encontramos ese seguimiento" });
}

router.get("/:token", publicTrackingRateLimit(), async (req, res) => {
  try {
    const deliveryId = await resolveTrackingToken(pool, req.params.token);
    if (!deliveryId) return notFound(res);

    const row = await loadDeliveryForTracking(pool, deliveryId);
    if (!row) return notFound(res); // Delivery borrado -- el token cascadeó, no debería llegar acá nunca

    const timelineRows = await loadTimeline(pool, deliveryId);
    const promiseRow = await getPersistedPromise(pool, deliveryId);
    const promise = promiseRow ? toPublicPromiseJson(promiseRow.service_code, promiseRow) : null;

    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    return res.status(200).json({ ok: true, tracking: { ...buildPublicPayload(row, timelineRows), promise } });
  } catch (error) {
    console.error("❌ Error en tracking público:", error.message);
    res.set("Cache-Control", "no-store");
    return res.status(500).json({ ok: false, error: "No se pudo obtener el seguimiento en este momento" });
  }
});

module.exports = router;
