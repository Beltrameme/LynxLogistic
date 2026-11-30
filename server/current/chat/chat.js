// Rutas del chat interno. Se montan en /v2/chat con verifyToken adelante.
// Usuarios: ADMIN (charlas de a uno y, si es del equipo interno, los chats de
// choferes y tiendas), DRIVER (su charla fija con Lynx) y SELLER (el chat de
// cada tienda suya, solo desde la web). Cada pedido de un ADMIN lo marca en
// línea (chatService.touchPresence).
//
//   GET  /inbox                              { conversations, is_team, unread_total }
//   GET  /unread                             { unread_total }
//   GET  /conversations/:id/messages?before= { conversation, messages, has_more }
//   POST /conversations/:id/messages         { body, reply_to_message_id? } → { message }  400 EMPTY/TOO_LONG/BAD_REPLY
//   POST /conversations/:id/read             { message_id? } → { last_read_message_id }
//   GET  /drivers?q=                         (equipo) choferes activos, para abrir su charla
//   POST /drivers/:id/conversation           (equipo) abre o retoma la charla con ese chofer (:id = users.id)
//   GET  /stores?q=                          (equipo) tiendas activas, para abrir su chat
//   POST /stores/:id/conversation            (equipo, o un seller de esa tienda) abre o retoma el chat de la tienda (:id = store_data.id)
//   GET  /people?q=                          (ADMIN) directorio de usuarios internos, con en línea
//   POST /direct                             (ADMIN) { user_id } → { conversation_id } de a uno
//   POST /handoff                            { assistant_message_id } (chofer) → { conversation_id, title }
//   POST /handoff/interno                    (ADMIN) { assistant_message_id, user_id } → { conversation_id } deriva al chat de a uno
//
// Una charla que el usuario no puede ver responde 404, igual que una inexistente.

const express = require("express");
const { allowRoles } = require("../../auth/roles");
const svc = require("./chatService");
const { ChatError } = require("./errors");

const id = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

function fail(res, err, where = "/v2/chat") {
  if (!(err instanceof ChatError)) {
    console.error(`❌ ${where}`, err);
    return res.status(500).json({ ok: false, error: "Error interno" });
  }
  return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
}

function createRouter({ pool, notify = null }) {
  const router = express.Router();
  router.use(allowRoles("ADMIN", "DRIVER", "SELLER"));
  router.use((req, res, next) => {
    if (req.user.rol === "ADMIN") svc.touchPresence(pool, req.user.id).catch((err) => console.error("[chat] en línea:", err?.message ?? err));
    next();
  });

  const withId = (handler) => async (req, res) => {
    const n = id(req.params.id);
    if (!n) return res.status(400).json({ ok: false, error: "id inválido", code: "BAD_VALUE" });
    try { await handler(req, res, n); } catch (err) { fail(res, err); }
  };

  router.get("/inbox", async (req, res) => {
    try { res.json({ ok: true, ...(await svc.inbox(pool, req.user)) }); } catch (err) { fail(res, err); }
  });

  router.get("/unread", async (req, res) => {
    try { res.json({ ok: true, unread_total: await svc.unreadTotal(pool, req.user) }); } catch (err) { fail(res, err); }
  });

  router.get("/conversations/:id/messages", withId(async (req, res, n) => {
    const before = req.query.before == null ? null : id(req.query.before);
    if (req.query.before != null && !before) return res.status(400).json({ ok: false, error: "before inválido", code: "BAD_VALUE" });
    res.json({ ok: true, ...(await svc.messages(pool, req.user.id, n, { before, limit: req.query.limit })) });
  }));

  router.post("/conversations/:id/messages", withId(async (req, res, n) => {
    // reply_to_message_id es el único campo de la cita que viene del
    // cliente: el autor y el texto citados siempre los arma el server
    // (chatService.resolveReply), nunca lo que mande el body.
    const raw = req.body?.reply_to_message_id;
    const replyToMessageId = raw == null ? null : id(raw);
    if (raw != null && !replyToMessageId) return res.status(400).json({ ok: false, error: "reply_to_message_id inválido", code: "BAD_VALUE" });
    const message = await svc.send(pool, req.user, n, req.body?.body, { notify, replyToMessageId });
    res.json({ ok: true, message });
  }));

  router.post("/conversations/:id/read", withId(async (req, res, n) => {
    const raw = req.body?.message_id;
    const mid = raw == null ? null : id(raw);
    if (raw != null && !mid) return res.status(400).json({ ok: false, error: "message_id inválido", code: "BAD_VALUE" });
    res.json({ ok: true, ...(await svc.markRead(pool, req.user.id, n, mid)) });
  }));

  router.get("/drivers", allowRoles("ADMIN"), async (req, res) => {
    try { res.json({ ok: true, ...(await svc.drivers(pool, req.user.id, req.query.q)) }); } catch (err) { fail(res, err); }
  });

  router.post("/drivers/:id/conversation", allowRoles("ADMIN"), withId(async (req, res, n) => {
    res.json({ ok: true, ...(await svc.openDriver(pool, req.user.id, n)) });
  }));

  router.get("/stores", allowRoles("ADMIN"), async (req, res) => {
    try { res.json({ ok: true, ...(await svc.stores(pool, req.user.id, req.query.q)) }); } catch (err) { fail(res, err); }
  });

  router.post("/stores/:id/conversation", allowRoles("ADMIN", "SELLER"), withId(async (req, res, n) => {
    res.json({ ok: true, ...(await svc.openStore(pool, req.user.id, n)) });
  }));

  router.get("/people", allowRoles("ADMIN"), async (req, res) => {
    try { res.json({ ok: true, ...(await svc.people(pool, req.user.id, req.query.q)) }); } catch (err) { fail(res, err); }
  });

  router.post("/direct", allowRoles("ADMIN"), async (req, res) => {
    const other = id(req.body?.user_id);
    if (!other) return res.status(400).json({ ok: false, error: "user_id inválido", code: "BAD_VALUE" });
    try { res.json({ ok: true, ...(await svc.openDirect(pool, req.user.id, other)) }); } catch (err) { fail(res, err); }
  });

  // El asistente de internos deriva a una persona: { assistant_message_id, user_id }.
  router.post("/handoff/interno", allowRoles("ADMIN"), async (req, res) => {
    const mid = id(req.body?.assistant_message_id);
    const other = id(req.body?.user_id);
    if (!mid) return res.status(400).json({ ok: false, error: "assistant_message_id inválido", code: "BAD_VALUE" });
    if (!other) return res.status(400).json({ ok: false, error: "user_id inválido", code: "BAD_VALUE" });
    try { res.json({ ok: true, ...(await svc.handoffInterno(pool, req.user, mid, other, { notify })) }); } catch (err) { fail(res, err); }
  });

  router.post("/handoff", allowRoles("DRIVER"), async (req, res) => {
    const mid = id(req.body?.assistant_message_id);
    if (!mid) return res.status(400).json({ ok: false, error: "assistant_message_id inválido", code: "BAD_VALUE" });
    try { res.json({ ok: true, ...(await svc.handoff(pool, req.user, mid, { notify })) }); } catch (err) { fail(res, err); }
  });

  return router;
}

module.exports = { createRouter, fail };
