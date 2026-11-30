// Rutas del material del asistente para el panel (Sistema › Asistente). Se
// montan en /v2/assistant/admin con verifyToken adelante; solo el
// Administrador Total. Las reglas del asistente no se tocan desde acá.
//
//   GET    /material                      { published, draft, stats, limits }  (sin nada publicado: los archivos, status "files")
//   PUT    /material/draft                { documents:[{ title, body, enabled }], note? } → { draft, stats }
//   DELETE /material/draft                → { discarded }
//   POST   /material/publish              → { published }                       409 NO_DRAFT
//   POST   /material/test                 { question, documents? } → { answer, escalated, usage, latency_ms }
//                                         (sin documents: el borrador, o lo publicado; no se guarda ni cuenta para el límite)
//   GET    /material/versions             → { versions }
//   POST   /material/versions/:id/restore → { draft, stats }                    404 NOT_FOUND
//   GET    /derivacion                    → { user_ids, admin_totals }  a quién deriva el de internos (vacío = todos los Administradores Totales)
//   PUT    /derivacion                    { user_ids } → lo mismo
//
// Todas las de /material llevan ?audience=chofer|interno (sin él, chofer): el
// material del asistente de la app del chofer o el de los usuarios internos.

const express = require("express");
const { can } = require("../../auth/permissions");
const material = require("./material");
const svc = require("./assistantService");
const derivacion = require("./derivacion");
const prompt = require("./prompt");
const { AssistantError } = require("./errors");

function createRouter({ pool, makeClient = null, config = null }) {
  const router = express.Router();
  const user = (req) => req.user?.username ?? null;
  const cfg = () => config ?? svc.configFromEnv();

  function fail(res, err) {
    if (!(err instanceof AssistantError)) {
      console.error("❌ /v2/assistant/admin", err);
      return res.status(500).json({ ok: false, error: "Error interno" });
    }
    if (err.status >= 500) console.error("⚠️ /v2/assistant/admin", err.code, err.message, err.cause?.message ?? "");
    return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
  }

  // Por perfil pasa el Administrador total, como siempre; por rol, quien tenga el permiso.
  router.use(can("asistente.gestionar"));

  // El público del material: ?audience= (o audience en el cuerpo). Uno que no
  // existe es un 400, no el de choferes por las dudas.
  router.use("/material", (req, res, next) => {
    const a = req.query?.audience ?? req.body?.audience ?? "chofer";
    if (!prompt.AUDIENCES.includes(a)) return res.status(400).json({ ok: false, error: "público inválido", code: "BAD_VALUE" });
    req.audience = a;
    next();
  });

  router.get("/material", async (req, res) => {
    try {
      const a = req.audience;
      const { published, draft } = await material.current(pool, a);
      res.json({
        ok: true, audience: a, published, draft, limits: material.LIMITS,
        stats: { published: material.stats(published.documents, a), draft: draft ? material.stats(draft.documents, a) : null },
      });
    } catch (err) { fail(res, err); }
  });

  router.put("/material/draft", async (req, res) => {
    try {
      const draft = await material.saveDraft(pool, { documents: req.body?.documents, note: req.body?.note, user: user(req), audience: req.audience });
      res.json({ ok: true, draft, stats: material.stats(draft.documents, req.audience) });
    } catch (err) { fail(res, err); }
  });

  router.delete("/material/draft", async (req, res) => {
    try { res.json({ ok: true, discarded: await material.discardDraft(pool, req.audience) }); }
    catch (err) { fail(res, err); }
  });

  router.post("/material/publish", async (req, res) => {
    try { res.json({ ok: true, published: await material.publish(pool, { user: user(req), audience: req.audience }) }); }
    catch (err) { fail(res, err); }
  });

  router.post("/material/test", async (req, res) => {
    try {
      const q = req.body?.question;
      if (typeof q !== "string" || !q.trim()) throw new AssistantError("escribí una pregunta para probar", 400, "EMPTY");
      if (q.length > svc.MAX_PREGUNTA) throw new AssistantError(`la pregunta es muy larga (máximo ${svc.MAX_PREGUNTA} caracteres)`, 400, "TOO_LONG");
      let docs;
      if (req.body?.documents != null) docs = material.validateDocuments(req.body.documents);
      else {
        const { published, draft } = await material.current(pool, req.audience);
        docs = (draft ?? published).documents;
      }
      const c = cfg();
      if (!c.apiKey || !makeClient) throw new AssistantError("el asistente todavía no está configurado", 503, "DISABLED");
      const t0 = Date.now();
      const r = await makeClient(c)({ system: material.systemPromptFrom(docs, req.audience), messages: [{ role: "user", content: q.trim() }] });
      const reply = r.stop_reason === "refusal" ? { text: svc.textos(req.audience).rechazo, escalated: true } : svc.parseReply(r.text);
      res.json({ ok: true, answer: svc.sinFormato(reply.text).trim(), escalated: reply.escalated, usage: r.usage, model: r.model, latency_ms: Date.now() - t0 });
    } catch (err) { fail(res, err); }
  });

  router.get("/material/versions", async (req, res) => {
    try { res.json({ ok: true, versions: await material.listVersions(pool, 30, req.audience) }); }
    catch (err) { fail(res, err); }
  });

  router.post("/material/versions/:id/restore", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: "versión inválida", code: "BAD_VALUE" });
    try {
      const draft = await material.restore(pool, id, { user: user(req), audience: req.audience });
      res.json({ ok: true, draft, stats: material.stats(draft.documents, req.audience) });
    } catch (err) { fail(res, err); }
  });

  router.get("/derivacion", async (req, res) => {
    try { res.json({ ok: true, ...(await derivacion.settings(pool)) }); }
    catch (err) { fail(res, err); }
  });

  router.put("/derivacion", async (req, res) => {
    try { res.json({ ok: true, ...(await derivacion.saveSettings(pool, { user_ids: req.body?.user_ids, user: user(req) })) }); }
    catch (err) { fail(res, err); }
  });

  return router;
}

const { pool } = require("../../config/database");
const { makeClient } = require("./assistant");

module.exports = createRouter({ pool, makeClient });
module.exports.createRouter = createRouter;
