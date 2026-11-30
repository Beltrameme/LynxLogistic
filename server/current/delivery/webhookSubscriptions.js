// Fase 5 (Webhooks salientes) -- administración de suscripciones. NO es
// una pantalla web (fuera de alcance de esta fase): un endpoint admin
// reproducible y auditable alcanza para el MVP (ver diseño, sección 5).
// Nunca expone `secret` después de crearlo -- ni en el alta se devuelve
// dos veces, ni ningún GET/list lo incluye jamás.
const express = require("express");
const router = express.Router();
const { pool } = require("../../config/database");
const { can } = require("../../auth/permissions");
const { assertSafeWebhookUrl, WebhookUrlError } = require("../delivery/webhookSecurity");
const { requeueWebhookDelivery } = require("../delivery/webhookDispatch");
const crypto = require("crypto");

const VALID_EVENTS = [
  "delivery.created", "delivery.status_changed", "delivery.delivered",
  "delivery.failed_attempt", "delivery.cancelled",
];

// Crea una suscripción para UN account_id (el integrador, no la Store
// entera -- ver diseño, "identidad del integrador"). El secret se genera
// acá (nunca lo elige el caller): se devuelve UNA sola vez, en esta
// respuesta, y no se puede volver a consultar después.
router.post("/", can("integraciones.api"), async (req, res) => {
  const { account_id, url, events } = req.body ?? {};
  const accountId = Number(account_id);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ ok: false, error: "account_id inválido" });
  }
  if (!Array.isArray(events) || !events.length || !events.every((e) => VALID_EVENTS.includes(e))) {
    return res.status(400).json({ ok: false, error: `events debe ser un array no vacío, con valores de: ${VALID_EVENTS.join(", ")}` });
  }
  try {
    await assertSafeWebhookUrl(url, { allowInsecure: process.env.WEBHOOK_ALLOW_INSECURE === "true" });
  } catch (err) {
    if (err instanceof WebhookUrlError) return res.status(400).json({ ok: false, error: err.message });
    throw err;
  }
  const account = await pool.query(`SELECT id FROM public.account_data WHERE id = $1 AND active = TRUE`, [accountId]);
  if (!account.rows.length) {
    return res.status(404).json({ ok: false, error: "account_id inexistente o inactivo" });
  }
  const secret = `whsec_${crypto.randomBytes(24).toString("hex")}`;
  const result = await pool.query(
    `INSERT INTO public.store_webhook_subscriptions (account_id, url, secret, events)
     VALUES ($1,$2,$3,$4) RETURNING id, account_id, url, events, active, created_at`,
    [accountId, url, secret, events]
  );
  return res.status(201).json({ ok: true, subscription: result.rows[0], secret });
});

// Lista las suscripciones de un account_id -- nunca el secret.
router.get("/", can("integraciones.api"), async (req, res) => {
  const accountId = Number(req.query.account_id);
  const where = Number.isInteger(accountId) && accountId > 0 ? "WHERE account_id = $1" : "";
  const result = await pool.query(
    `SELECT id, account_id, url, events, active, created_at, updated_at
       FROM public.store_webhook_subscriptions ${where} ORDER BY id`,
    where ? [accountId] : []
  );
  return res.status(200).json({ ok: true, subscriptions: result.rows });
});

router.put("/:id/active", can("integraciones.api"), async (req, res) => {
  const id = Number(req.params.id);
  const active = Boolean(req.body?.active);
  const result = await pool.query(
    `UPDATE public.store_webhook_subscriptions SET active = $2, updated_at = NOW() WHERE id = $1 RETURNING id, active`,
    [id, active]
  );
  if (!result.rows.length) return res.status(404).json({ ok: false, error: "Suscripción inexistente" });
  return res.status(200).json({ ok: true, subscription: result.rows[0] });
});

// Entregas de una suscripción -- para que un admin vea qué falló (sección
// "operación" del diseño: registro de entregas fallidas).
router.get("/:id/deliveries", can("integraciones.api"), async (req, res) => {
  const id = Number(req.params.id);
  const result = await pool.query(
    `SELECT wd.id, wd.status, wd.attempts, wd.next_attempt_at, wd.last_attempt_at,
            wd.last_status_code, wd.last_error, e.event_type, e.delivery_id, e.occurred_at
       FROM public.webhook_deliveries wd JOIN public.webhook_events e ON e.id = wd.event_id
      WHERE wd.subscription_id = $1 ORDER BY wd.id DESC LIMIT 200`,
    [id]
  );
  return res.status(200).json({ ok: true, deliveries: result.rows });
});

// Reenvío administrativo controlado (sección 7 del diseño): reabre UNA
// entrega DEAD/FAILED puntual. Nunca reintenta en masa desde este endpoint
// -- un reenvío a la vez, decisión explícita de un admin.
router.post("/deliveries/:id/retry", can("integraciones.api"), async (req, res) => {
  const id = Number(req.params.id);
  const requeued = await requeueWebhookDelivery(pool, id);
  if (!requeued) return res.status(404).json({ ok: false, error: "No existe, o no está en un estado que se pueda reenviar (DEAD/FAILED)" });
  return res.status(200).json({ ok: true, requeued: true });
});

module.exports = router;
