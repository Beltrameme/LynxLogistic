// Horarios de corte por tienda. Se monta en /v2/store-cutoffs.
//
//   GET /:storeId        horario semanal de la tienda
//   PUT /:storeId        { cutoffs: [{ weekday, window_seq?, cutoff_time, active? }] } reemplaza la semana
//
// Sin fila para un día = ese día no se colecta. Varias filas el mismo día
// (window_seq 1, 2, …) = varias pasadas.

const express = require("express");
const { requireAdminPermit, allowRoles, sellerOwnsStore } = require("../../auth/roles");
const { can, canIfAdmin } = require("../../auth/permissions");
const svc = require("./routeService");

function createRouter({ pool }) {
  const router = express.Router();
  const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

  router.get("/:storeId", allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar", "colectas.ver"), async (req, res) => {
    const storeId = id(req.params.storeId);
    if (!storeId) return res.status(400).json({ ok: false, error: "storeId inválido" });
    try {
      // Un SELLER solo puede ver el horario de sus propias tiendas.
      if (req.user.rol === "SELLER" && !(await sellerOwnsStore(pool, req.user.id, storeId))) {
        return res.status(403).json({ ok: false, error: "La tienda no pertenece a este vendedor" });
      }
      res.json({ ok: true, store_id: storeId, cutoffs: await svc.getCutoffs(pool, storeId) });
    } catch (err) {
      console.error("❌ GET /v2/store-cutoffs", err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.put("/:storeId", can("tiendas.gestionar"), async (req, res) => {
    const storeId = id(req.params.storeId);
    if (!storeId) return res.status(400).json({ ok: false, error: "storeId inválido" });
    let client;
    try {
      client = await pool.connect();
      const store = await client.query(`SELECT id FROM public.store_data WHERE id = $1`, [storeId]);
      if (!store.rows.length) { client.release(); return res.status(404).json({ ok: false, error: "Tienda inexistente" }); }
      await client.query("BEGIN");
      const cutoffs = await svc.replaceCutoffs(client, storeId, req.body?.cutoffs);
      await client.query("COMMIT");
      client.release();
      res.json({ ok: true, store_id: storeId, cutoffs });
    } catch (err) {
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      const status = err instanceof svc.RouteError ? err.statusCode : 500;
      if (status === 500) console.error("❌ PUT /v2/store-cutoffs", err);
      res.status(status).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool });
module.exports.createRouter = createRouter;
