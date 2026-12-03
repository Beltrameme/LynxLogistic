// Planes guardados del planificador. Se monta en /v2/planning. Solo lectura
// y solo para el perfil Admin Total.
//
//   GET /plans            últimos días (?limit=30, máximo 90), sin el detalle de recorridos
//   GET /plans/:date      un día (AAAA-MM-DD): la respuesta del motor y las dos mediciones

const express = require("express");
const { requireProfile, PROFILES } = require("../../auth/roles");
const store = require("./planStore");

function createRouter({ pool, guardado = store }) {
  const router = express.Router();
  router.use(requireProfile(PROFILES.ADMIN_TOTAL));

  router.get("/plans", async (req, res) => {
    const n = Number(req.query.limit ?? 30);
    const limite = Number.isInteger(n) && n > 0 ? Math.min(n, 90) : 30;
    try {
      res.json({ ok: true, plans: await guardado.listar(pool, limite) });
    } catch (err) {
      console.error("❌ GET /v2/planning/plans", err);
      res.status(500).json({ ok: false, error: "No se pudieron leer los planes" });
    }
  });

  router.get("/plans/:date", async (req, res) => {
    const fecha = String(req.params.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(fecha))) {
      return res.status(400).json({ ok: false, error: "Fecha inválida (AAAA-MM-DD)" });
    }
    try {
      const plan = await guardado.leer(pool, fecha);
      if (!plan) return res.status(404).json({ ok: false, error: "No hay plan para ese día" });
      res.json({ ok: true, plan });
    } catch (err) {
      console.error("❌ GET /v2/planning/plans/:date", err);
      res.status(500).json({ ok: false, error: "No se pudo leer el plan" });
    }
  });

  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool });
module.exports.createRouter = createRouter;
