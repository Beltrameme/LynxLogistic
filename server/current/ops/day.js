// Operación del día. Se monta en /v2/ops.
//
//   GET /day?date=AAAA-MM-DD   el resumen del día (hoy si no se manda fecha)
//   GET /deliveries/:id/history  dónde está un envío y todo lo que le pasó
//   GET /map-layers?date=        capas del mapa de choferes en vivo (tiendas,
//                                depósitos, zonas y paradas del día)
//
// El resumen pide el permiso operacion.ver y las capas choferes.ver_mapa
// (quien tiene db_access conserva los dos); el historial de un envío pide
// envios.ver, o warehouse_access (planta) hasta que se migre Depósito.
// allowRoles("ADMIN") solo mira el rol del token: un admin con la ficha
// desactivada seguía entrando. Los guardias se inyectan en las pruebas
// (adminGuard reemplaza a los dos de lectura).

const express = require("express");
const { allowRoles, requireAdminPermit } = require("../../auth/roles");
const { can, canOr } = require("../../auth/permissions");
const svc = require("./dayService");
const hist = require("./historyService");
const layers = require("./mapLayersService");
const { todayAr } = require("../routes/claimService");
const http = require("../../utils/http");

const BAD_DATE = "fecha inválida: se espera AAAA-MM-DD";

// Sin ?date=, hoy en Buenos Aires (claimService.todayAr), explícito: con la
// zona del proceso, un servidor en UTC mostraba desde las 21 h las paradas
// de mañana.
function createRouter({
  pool, today = todayAr,
  adminGuard,
  dayGuard = adminGuard ?? can("operacion.ver"), layersGuard = adminGuard ?? can("choferes.ver_mapa"),
  historyGuard = can("envios.ver", "deposito.ver"),
}) {
  const router = express.Router();
  // ?date= que no es un día real (2026-02-31) es 400 acá: antes llegaba a la
  // base y volvía como 500 con el mensaje crudo de Postgres.
  const dateOf = (req, res) => {
    if (!req.query.date) return today();
    const day = http.parseDay(req.query.date);
    if (!day) res.status(400).json({ ok: false, error: BAD_DATE });
    return day;
  };
  router.get("/day", allowRoles("ADMIN"), dayGuard, async (req, res) => {
    const fecha = dateOf(req, res); if (!fecha) return;
    try {
      res.json({ ok: true, ...(await svc.resumenDelDia(pool, fecha)) });
    } catch (err) {
      http.sendError(res, err, { where: "GET /v2/ops/day" });
    }
  });
  router.get("/map-layers", allowRoles("ADMIN"), layersGuard, async (req, res) => {
    const fecha = dateOf(req, res); if (!fecha) return;
    try {
      res.json({ ok: true, ...(await layers.mapLayers(pool, fecha)) });
    } catch (err) {
      http.sendError(res, err, { where: "GET /v2/ops/map-layers" });
    }
  });
  router.get("/deliveries/:id/history", allowRoles("ADMIN"), historyGuard, async (req, res) => {
    if (!http.parseId(req.params.id)) return res.status(400).json({ ok: false, error: "id inválido" });
    try {
      const h = await hist.historialDeEnvio(pool, req.params.id);
      if (!h) return res.status(404).json({ ok: false, error: "envío inexistente" });
      res.json({ ok: true, ...h });
    } catch (err) {
      http.sendError(res, err, { where: "GET /v2/ops/deliveries/:id/history" });
    }
  });
  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool });
module.exports.createRouter = createRouter;
