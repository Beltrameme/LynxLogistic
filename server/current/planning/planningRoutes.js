// Planes del planificador. Se monta en /v2/planning. Solo para el perfil
// Admin Total.
//
//   GET  /plans            últimos días (?limit=30, máximo 90), sin el detalle de recorridos
//   GET  /plans/:date      un día (AAAA-MM-DD): la respuesta del motor y las dos mediciones
//   POST /plans/:date/run  calcula (o vuelve a calcular) el plan de un día ya pasado.
//                          Responde 202 enseguida; el resultado se consulta con GET.

const express = require("express");
const { requireProfile, PROFILES } = require("../../auth/roles");
const store = require("./planStore");
const { planificarDia } = require("./planningJob");
const { planificar, configDesdeEntorno } = require("./motorClient");
const { argentinaNowParts } = require("../../legacy/performance/performance.periods");

const fechaValida = (f) => /^\d{4}-\d{2}-\d{2}$/.test(f) && !Number.isNaN(Date.parse(f));

// `motor`: función (formulario) -> respuesta, o null si no está configurado.
function createRouter({ pool, guardado = store, motor = null, calcular = planificarDia, ahora = () => new Date() }) {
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
    if (!fechaValida(fecha)) return res.status(400).json({ ok: false, error: "Fecha inválida (AAAA-MM-DD)" });
    try {
      const plan = await guardado.leer(pool, fecha);
      if (!plan) return res.status(404).json({ ok: false, error: "No hay plan para ese día" });
      res.json({ ok: true, plan });
    } catch (err) {
      console.error("❌ GET /v2/planning/plans/:date", err);
      res.status(500).json({ ok: false, error: "No se pudo leer el plan" });
    }
  });

  router.post("/plans/:date/run", async (req, res) => {
    const fecha = String(req.params.date);
    if (!fechaValida(fecha)) return res.status(400).json({ ok: false, error: "Fecha inválida (AAAA-MM-DD)" });
    if (fecha >= argentinaNowParts(ahora()).dateKey) return res.status(400).json({ ok: false, error: "Solo se planifican días ya cerrados" });
    if (!motor) return res.status(503).json({ ok: false, error: "El motor no está configurado (PLANNING_MOTOR_URL)" });
    try {
      await guardado.cerrarColgados(pool);
      if (!(await guardado.reservar(pool, fecha, { rehacer: true }))) {
        return res.status(409).json({ ok: false, error: "Ese día ya se está calculando" });
      }
    } catch (err) {
      console.error("❌ POST /v2/planning/plans/:date/run", err);
      return res.status(500).json({ ok: false, error: "No se pudo iniciar el cálculo" });
    }
    // El cálculo tarda varios minutos: sigue en segundo plano y deja el resultado en la tabla.
    calcular(pool, fecha, { motor, guardado, reservado: true }).catch((err) => console.error(`[planificador] ${fecha}:`, err?.message ?? err));
    res.status(202).json({ ok: true, fecha, status: guardado.ESTADOS.CALCULANDO });
  });

  return router;
}

const motorCfg = configDesdeEntorno();
module.exports = createRouter({
  pool: require("../../config/database").pool,
  motor: motorCfg ? (problem) => planificar(problem, motorCfg) : null,
});
module.exports.createRouter = createRouter;
