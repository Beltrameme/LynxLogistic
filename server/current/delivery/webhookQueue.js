// Fase 5 (Webhooks salientes): marca liviana "recalculá el public_status de
// este Delivery", escrita DENTRO de la MISMA transacción que cualquier
// escritura que pueda cambiarlo. Nunca calcula nada acá -- ver
// webhookEvents.js para por qué (recordOutcome escribe route_stop_
// deliveries.outcome DESPUÉS de transicionar a NOT_DELIVERED, misma
// transacción: calcular public_status en este punto podría leer evidencia
// de intento todavía no escrita).
//
// Un Delivery con varias escrituras encadenadas (p.ej. COLLECTED seguido de
// OUT_FOR_DELIVERY en el mismo Turbo) solo necesita UNA fila pendiente --
// ON CONFLICT DO NOTHING, nunca se acumulan duplicados.
async function enqueueWebhookRecompute(db, deliveryId) {
  await db.query(
    `INSERT INTO public.delivery_webhook_pending (delivery_id) VALUES ($1)
     ON CONFLICT (delivery_id) DO NOTHING`,
    [deliveryId]
  );
}

module.exports = { enqueueWebhookRecompute };
