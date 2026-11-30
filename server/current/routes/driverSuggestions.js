// Rutas HTTP del chofer sugerido por zona. Se montan en /v2/route-suggestions
// con verifyToken adelante; ver la sugerencia pide recorridos.ver y armar
// borradores, recorridos.gestionar (quien tiene db_access conserva los dos).
//
//   GET  /routes/:id   chofer sugerido para un reparto (ranking por cantidad
//                      de envíos; { mode, link, total, without_driver, drivers })
//   POST /drafts       { scheduled_date, warehouse_id? } — solo con
//                      driver_mode = drafts: un reparto PLANNED por chofer
//                      sugerido, sin asignar ni avisar
//
// Ver driverSuggestion.js. La configuración vive en /v2/zones/settings.

const express = require("express");
const { pool } = require("../../config/database");
const { can } = require("../../auth/permissions");
const svc = require("./driverSuggestion");
const { RouteError } = require("./routeService");
const ops = require("../delivery/opsService");

const router = express.Router();

function fail(res, err) {
  const known = err instanceof RouteError || err instanceof ops.OpsTransitionError;
  if (!known) console.error("❌ /v2/route-suggestions", err);
  return res.status(known ? err.statusCode : 500).json({ ok: false, error: err.message });
}

const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

router.get("/routes/:id", can("recorridos.ver"), async (req, res) => {
  const routeId = id(req.params.id);
  if (!routeId) return res.status(400).json({ ok: false, error: "id inválido" });
  try { res.json({ ok: true, ...(await svc.suggestForRoute(pool, routeId)) }); } catch (err) { fail(res, err); }
});

router.post("/drafts", can("recorridos.gestionar"), async (req, res) => {
  const b = req.body ?? {};
  if (!b.scheduled_date || Number.isNaN(Date.parse(b.scheduled_date))) return res.status(400).json({ ok: false, error: "scheduled_date inválida" });
  const warehouseId = b.warehouse_id == null || b.warehouse_id === "" ? null : id(b.warehouse_id);
  if (b.warehouse_id != null && b.warehouse_id !== "" && !warehouseId) return res.status(400).json({ ok: false, error: "warehouse_id inválido" });
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await svc.buildDrafts(client, { scheduled_date: b.scheduled_date, warehouse_id: warehouseId, actor: req.user?.username ?? null });
    await client.query("COMMIT");
    client.release();
    client = null;
    return res.status(201).json({ ok: true, ...result });
  } catch (err) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    return fail(res, err);
  }
});

module.exports = router;
