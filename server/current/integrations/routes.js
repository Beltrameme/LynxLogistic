// Excepciones de integración (permanente, sirve para cualquier proveedor).
//   GET /v2/integrations/exceptions?provider=&reason=&limit=   las abiertas
//   PUT /v2/integrations/exceptions/:id                { status: RESOLVED | IGNORED }
// Pantalla: Sistema → LightData (src/pages/LightdataMonitorPage.tsx).

const express = require("express");
const { pool } = require("../../config/database");
const { can } = require("../../auth/permissions");
const exceptions = require("./integrationExceptions");
const { SCHEMA_MISSING, isSchemaMissing } = require("./schemaMissing");

const router = express.Router();
const permit = can("sistema.monitoreo");

router.get("/exceptions", permit, async (req, res) => {
  try {
    const provider = req.query.provider ? String(req.query.provider) : null;
    const reason = req.query.reason ? String(req.query.reason) : null;
    res.json({ ok: true, exceptions: await exceptions.listOpen(pool, { provider, reason, limit: req.query.limit }) });
  } catch (err) {
    if (isSchemaMissing(err)) return res.status(503).json(SCHEMA_MISSING);
    console.error("❌ /v2/integrations/exceptions", err);
    res.status(500).json({ ok: false, error: "No se pudieron leer las excepciones" });
  }
});

router.put("/exceptions/:id", permit, async (req, res) => {
  const id = Number(req.params.id);
  const status = String(req.body?.status ?? "");
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: "id inválido" });
  if (!["RESOLVED", "IGNORED"].includes(status)) return res.status(400).json({ ok: false, error: "status tiene que ser RESOLVED o IGNORED" });
  try {
    const { rows } = await pool.query(
      `UPDATE public.integration_exceptions SET status = $2, resolved_at = NOW(), resolved_by = $3
        WHERE id = $1 AND status = 'OPEN' RETURNING id::int AS id, status`,
      [id, status, req.user?.username ?? String(req.user?.id ?? "admin")]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: "No hay una excepción abierta con ese id" });
    res.json({ ok: true, exception: rows[0] });
  } catch (err) {
    console.error("❌ PUT /v2/integrations/exceptions/:id", err);
    res.status(500).json({ ok: false, error: "No se pudo actualizar la excepción" });
  }
});

module.exports = router;
