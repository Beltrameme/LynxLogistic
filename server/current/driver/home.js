// Domicilio del chofer. Se monta en /v2/driver-home.
//
//   GET  /me              chofer: su domicilio
//   PUT  /me              chofer: { address, latitude, longitude } (address: null lo borra)
//   GET  /geo/search      chofer o admin: ?direccion=&localidad= candidatos para ubicarlo
//                         (con tope por usuario: cada búsqueda gasta cuota de LocationIQ)
//   GET  /                admin (user_access, db_access o el permiso choferes.ver_mapa): domicilios de los choferes activos
//   GET  /:driverId       admin (ídem): el de un chofer (inicio/fin del recorrido)
//   PUT  /:driverId       admin (user_access): lo carga o corrige desde la ficha

const express = require("express");
const { allowRoles } = require("../../auth/roles");
const { can, canIfAdmin } = require("../../auth/permissions");
const { resolveDriver } = require("./locationService");
const geocode = require("../delivery/geocoding/geocodeService");
const svc = require("./homeService");
const http = require("../../utils/http");

// Búsquedas por usuario: el chofer prueba algunas variantes de su dirección
// y listo; esto frena un script o un botón apretado sin parar.
const SEARCH_MAX = 30;
const SEARCH_WINDOW_MS = 10 * 60 * 1000;

function createRouter({
  pool, readGuard = can("choferes.ver_mapa", "recorridos.gestionar", "usuarios.choferes"), writeGuard = can("usuarios.choferes"),
  searchAddress = geocode.searchAddress,
  searchLimit = http.perUserLimit({ max: SEARCH_MAX, windowMs: SEARCH_WINDOW_MS, message: "Hiciste muchas búsquedas seguidas. Probá de nuevo en unos minutos." }),
}) {
  const router = express.Router();
  const id = http.parseId;
  const fail = (res, where, err) => http.sendError(res, err, { where: `${where} /v2/driver-home`, known: [geocode.GeocodeError] });

  const me = async (req, res) => {
    const driver = await resolveDriver(pool, req.user);
    if (!driver) res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
    return driver;
  };

  router.get("/me", allowRoles("DRIVER"), async (req, res) => {
    try {
      const driver = await me(req, res);
      if (driver) res.json({ ok: true, home: await svc.getHome(pool, driver.driverId) });
    } catch (err) { fail(res, "GET me", err); }
  });

  router.put("/me", allowRoles("DRIVER"), async (req, res) => {
    try {
      const driver = await me(req, res);
      if (driver) res.json({ ok: true, home: await svc.setHome(pool, driver.driverId, req.body, req.user.username) });
    } catch (err) { fail(res, "PUT me", err); }
  });

  // El buscador de direcciones del ruteo pide warehouse_access; un chofer no
  // lo tiene, así que el domicilio usa este, acotado a Argentina. Sin
  // ?localidad=, «calle y número, localidad» se separa en la última coma
  // (ver svc.splitAddressQuery).
  router.get("/geo/search", allowRoles("DRIVER", "ADMIN"), canIfAdmin("choferes.ver_mapa", "recorridos.gestionar", "usuarios.choferes"), searchLimit, async (req, res) => {
    try {
      const { direccion, localidad } = svc.splitAddressQuery(req.query.direccion, req.query.localidad);
      const candidates = await searchAddress({
        direccion,
        localidad,
        codigoPostal: req.query.codigo_postal,
      });
      res.json({
        ok: true,
        candidates: candidates.slice(0, 5).map((c) => ({
          latitude: c.latitude, longitude: c.longitude, displayName: c.displayName,
          address: c.address, locality: c.locality, province: c.province, confidence: c.confidence,
        })),
      });
    } catch (err) { fail(res, "GET geo/search", err); }
  });

  router.get("/", readGuard, async (req, res) => {
    try {
      res.json({ ok: true, homes: await svc.listHomes(pool) });
    } catch (err) { fail(res, "GET", err); }
  });

  router.get("/:driverId", readGuard, async (req, res) => {
    const driverId = id(req.params.driverId);
    if (!driverId) return res.status(400).json({ ok: false, error: "driverId inválido" });
    try {
      res.json({ ok: true, home: await svc.getHome(pool, driverId) });
    } catch (err) { fail(res, "GET :driverId", err); }
  });

  router.put("/:driverId", writeGuard, async (req, res) => {
    const driverId = id(req.params.driverId);
    if (!driverId) return res.status(400).json({ ok: false, error: "driverId inválido" });
    try {
      res.json({ ok: true, home: await svc.setHome(pool, driverId, req.body, req.user.username) });
    } catch (err) { fail(res, "PUT :driverId", err); }
  });

  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool });
module.exports.createRouter = createRouter;
module.exports.SEARCH_MAX = SEARCH_MAX;
