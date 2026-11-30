// Sugerencias y errores. Se monta en /v2/feedback.
//
//   POST  /                  cualquier usuario logueado manda un reporte
//                            { kind: ERROR|SUGERENCIA, message, page?, viewport?, screenshot? (data URL) }
//   GET   /                  ?status=NUEVO|REVISADO|RESUELTO|DESCARTADO|TODOS&kind=  lista (db_access)
//   GET   /:id/screenshot    la captura adjunta (db_access)
//   PATCH /:id               { status?, admin_note? } (db_access)

const express = require("express");
const { can } = require("../../auth/permissions");
const svc = require("./feedbackService");
const http = require("../../utils/http");

function createRouter({ pool, adminGuard = can("sistema.monitoreo") }) {
  const router = express.Router();
  const id = http.parseId;
  const fail = (res, where, err) => http.sendError(res, err, { where: `${where} /v2/feedback` });

  router.post("/", async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ ok: false, error: "No autenticado" });
    try {
      const report = await svc.createReport(pool, req.user, req.body, req.headers["user-agent"]);
      res.status(201).json({ ok: true, report });
    } catch (err) {
      fail(res, "POST", err);
    }
  });

  router.get("/", adminGuard, async (req, res) => {
    try {
      const status = req.query.status ? String(req.query.status) : "NUEVO";
      const kind = req.query.kind ? String(req.query.kind) : undefined;
      res.json({ ok: true, ...(await svc.listReports(pool, { status, kind, limit: req.query.limit })) });
    } catch (err) {
      fail(res, "GET", err);
    }
  });

  router.get("/:id/screenshot", adminGuard, async (req, res) => {
    const reportId = id(req.params.id);
    if (!reportId) return res.status(400).json({ ok: false, error: "id inválido" });
    try {
      const shot = await svc.getScreenshot(pool, reportId);
      res.set("Content-Type", shot.type);
      res.set("Cache-Control", "private, max-age=3600");
      res.send(shot.data);
    } catch (err) {
      fail(res, "GET screenshot", err);
    }
  });

  router.patch("/:id", adminGuard, async (req, res) => {
    const reportId = id(req.params.id);
    if (!reportId) return res.status(400).json({ ok: false, error: "id inválido" });
    try {
      res.json({ ok: true, report: await svc.updateReport(pool, reportId, req.body, req.user) });
    } catch (err) {
      fail(res, "PATCH", err);
    }
  });

  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool });
module.exports.createRouter = createRouter;
