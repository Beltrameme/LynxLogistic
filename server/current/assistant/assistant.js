// Rutas del asistente de ayuda. Se montan en /v2/assistant con verifyToken adelante.
//
// Chofer (DRIVER) y usuarios internos (ADMIN: coordinación, depósito,
// liquidaciones, administración). Cada uno con su material y sus reglas; el de
// internos, en vez de WhatsApp, trae `derivar_a` (los Administradores Totales a
// los que puede escribirles por el chat: POST /v2/chat/handoff/interno).
//   GET  /status                   { enabled, daily_limit, remaining_today, whatsapp_url }
//   GET  /conversations/latest     el último hilo con sus mensajes (null si no hay)
//   POST /messages                 { message, conversation_id? } → la respuesta del asistente
//                                  { conversation_id, message:{ id, content, escalated }, whatsapp_url, remaining_today }
//                                  400 EMPTY/TOO_LONG · 404 NOT_FOUND · 429 DAILY_LIMIT · 503 DISABLED/MODEL_*
//
// La consulta al modelo puede tardar varios segundos: no se hace dentro de una
// transacción (cada INSERT va por su lado, con el pool).

const express = require("express");
const { allowRoles } = require("../../auth/roles");
const svc = require("./assistantService");
const { AssistantError } = require("./errors");
const { ACTIVE_ADMIN } = require("../chat/chatAccess");

function createRouter({ pool, callModel = null, makeClient = null, config = null }) {
  const router = express.Router();
  const deps = (req) => ({
    callModel,
    makeClient,
    config: config ?? svc.configFromEnv(),
    username: req.user?.username ?? null,
  });
  const id = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

  function fail(res, err) {
    if (!(err instanceof AssistantError)) {
      console.error("❌ /v2/assistant", err);
      return res.status(500).json({ ok: false, error: "Error interno" });
    }
    if (err.status >= 500) console.error("⚠️ /v2/assistant", err.code, err.message, err.cause?.message ?? "");
    return res.status(err.status).json({ ok: false, error: err.message, code: err.code, retryable: err.retryable || undefined });
  }

  router.use(allowRoles("DRIVER", "ADMIN"));
  const audience = (req) => (req.user?.rol === "DRIVER" ? "chofer" : "interno");
  // Un ADMIN con su ficha de admin desactivada no es un usuario interno activo.
  router.use(async (req, res, next) => {
    if (req.user.rol !== "ADMIN") return next();
    try {
      const { rows } = await pool.query(`SELECT 1 FROM public.users u WHERE u.id = $1 AND ${ACTIVE_ADMIN("u")}`, [req.user.id]);
      if (!rows.length) return res.status(403).json({ ok: false, error: "Acceso denegado" });
      next();
    } catch (err) { fail(res, err); }
  });

  router.get("/status", async (req, res) => {
    try { res.json({ ok: true, ...(await svc.status(pool, { userId: req.user.id, audience: audience(req) }, deps(req))) }); }
    catch (err) { fail(res, err); }
  });

  router.get("/conversations/latest", async (req, res) => {
    try { res.json({ ok: true, conversation: await svc.latestConversation(pool, { userId: req.user.id, audience: audience(req) }) }); }
    catch (err) { fail(res, err); }
  });

  router.post("/messages", async (req, res) => {
    const raw = req.body?.conversation_id;
    const conversationId = raw == null ? null : id(raw);
    if (raw != null && !conversationId) return res.status(400).json({ ok: false, error: "conversation_id inválido", code: "BAD_VALUE" });
    try {
      const out = await svc.ask(pool, {
        userId: req.user.id, username: req.user.username ?? null, conversationId, text: req.body?.message, audience: audience(req),
      }, deps(req));
      res.json({ ok: true, ...out });
    } catch (err) { fail(res, err); }
  });

  return router;
}

const { pool } = require("../../config/database");
const { createClaudeClient } = require("./claudeClient");
// Un cliente por configuración (modelo y clave), creado al primer uso.
let cliente = null;
let clave = null;
function makeClient(cfg) {
  const k = `${cfg.apiKey}|${cfg.model}|${cfg.effort}`;
  if (!cliente || clave !== k) { cliente = createClaudeClient({ apiKey: cfg.apiKey, model: cfg.model, effort: cfg.effort }); clave = k; }
  return cliente;
}

module.exports = createRouter({ pool, makeClient });
// Lo usa también «Probar» del panel (assistantAdmin.js).
module.exports.makeClient = makeClient;
module.exports.createRouter = createRouter;
