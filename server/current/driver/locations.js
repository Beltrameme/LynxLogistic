// Rutas de ubicación de choferes. Se montan en /v2/driver-locations con
// verifyToken adelante (index.js), así que req.user ya es el JWT decodificado.
//
//   POST /                    chofer: sube una o varias posiciones (lote)
//                             (+ `tracking` {mode,error,at}: diagnóstico del teléfono)
//   GET  /last                admin (choferes.ver_mapa): última posición de todos (?active_minutes=)
//   GET  /me/last             chofer: su propia última posición
//   GET  /me/policy           chofer: si su GPS va prendido ahora (franja horaria)
//   GET  /config              admin (choferes.ver_mapa o choferes.configurar_gps): la franja horaria del GPS
//   PUT  /config              admin (choferes.configurar_gps): { activo, desde: "HH:MM", hasta: "HH:MM" }
//   GET  /:driverId/last      admin (choferes.ver_mapa): última posición de un chofer
//   GET  /:driverId/history   admin (choferes.ver_mapa): recorrido (?from=&to=&limit=)
//
// createRouter({ pool, adminGuard, minIntervalS, now }) permite inyectar la
// base, el guardia de las rutas de admin, el raleo y el reloj de la franja
// (pruebas); el export por defecto usa el pool real, como el resto de los
// routers del proyecto, y el raleo de DRIVER_POSITIONS_MIN_INTERVAL_S.
//
// El GPS de los choferes pide un permiso (quien tiene db_access los conserva):
// allowRoles solo mira el rol del token, y un PICKER o un admin con la ficha
// desactivada veían la posición y el recorrido de todos. Ver el mapa no
// alcanza para cambiar el horario del GPS: eso es choferes.configurar_gps.
// adminGuard (pruebas) reemplaza a los tres guardias.

const express = require("express");
const { allowRoles } = require("../../auth/roles");
const { can } = require("../../auth/permissions");
const svc = require("./locationService");
const gps = require("./gpsPolicy");

function parseDriverId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseOptionalDate(value) {
  if (value === undefined || value === "") return null;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function createRouter({
  pool, adminGuard,
  viewGuard = adminGuard ?? can("choferes.ver_mapa"),
  configReadGuard = adminGuard ?? can("choferes.ver_mapa", "choferes.configurar_gps"),
  configWriteGuard = adminGuard ?? can("choferes.configurar_gps"),
  minIntervalS = process.env.DRIVER_POSITIONS_MIN_INTERVAL_S, now = () => new Date() }) {
  const router = express.Router();
  const minMs = svc.minIntervalMs(minIntervalS);

  router.post("/", allowRoles("DRIVER"), async (req, res) => {
    try {
      const driver = await svc.resolveDriver(pool, req.user);
      if (!driver) {
        return res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
      }

      // Diagnóstico del seguimiento (modo/error en el teléfono). Se guarda
      // antes de validar el lote y aunque falle: es lo que explica por qué un
      // chofer no reporta, así que tiene que llegar incluso sin posiciones.
      const tracking = svc.parseTracking(req.body);
      if (tracking) {
        try {
          await svc.saveTrackingStatus(pool, driver.driverId, tracking);
        } catch (err) {
          console.error("[driver-locations] diagnóstico no guardado:", err.message);
        }
      }

      const available = typeof req.body?.available === "boolean" ? req.body.available : null;
      const parsed = svc.parseBatch(req.body);

      // Solo disponibilidad, sin posiciones (fin de jornada con el buffer
      // vacío): se actualiza el espejo legacy y listo.
      if (parsed.error === "sin posiciones" && available !== null) {
        await svc.syncLegacyStatus(pool, driver.username, null, available);
        return res.status(200).json({ ok: true, driver_id: driver.driverId, accepted: 0, duplicated: 0, rejected: [], available });
      }
      if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
      if (!parsed.accepted.length) {
        return res.status(422).json({ ok: false, error: "Ninguna posición válida", rejected: parsed.rejected });
      }

      // Franja horaria (gpsPolicy.js): lo grabado fuera de la franja se
      // descarta, salvo que el chofer tenga un recorrido o un Turbo en curso.
      // Lo que se grabó dentro y llega tarde (buffer) se guarda, y también lo
      // de afuera grabado antes de que terminara un recorrido (`fin`): el
      // último tramo sale en el lote que llega después de «Completar». Si AHORA
      // está fuera, la respuesta suma `tracking` y la app apaga el
      // seguimiento; el APK viejo no lo lee, pero igual deja de llenar la base.
      const at = now();
      const config = await gps.getConfig(pool);
      const fuera = (t) => !gps.insideWindow(t, config);
      const deAfuera = parsed.accepted.filter((p) => fuera(p.recorded_at));
      const { activo: recorrido, fin } = fuera(at) || deAfuera.length
        ? await gps.routeFlags(pool, driver.driverId, { now: at, since: deAfuera[0]?.recorded_at ?? null })
        : { activo: false, fin: null };
      const policy = gps.gpsPolicy(at, config, recorrido);
      const enFranja = recorrido
        ? parsed.accepted
        : parsed.accepted.filter((p) => !fuera(p.recorded_at) || (fin !== null && p.recorded_at <= fin));

      // Raleo (ver thinPositions): lo que se descarta, por el raleo o por la
      // franja, se informa como `duplicated`, igual que lo que ya estaba
      // guardado. La respuesta no cambia de forma y la app saca el lote entero
      // de su buffer como antes, sin reintentar.
      const storedTimes = await svc.storedTimesAround(pool, driver.driverId, enFranja, minMs);
      const stored = await svc.storePositions(pool, driver.driverId, svc.thinPositions(enFranja, storedTimes, minMs));

      // Espejo hacia legacy.driver_status con la última posición REAL del
      // chofer (un lote atrasado del buffer no la pisa). Si falla no invalida
      // lo ya guardado, pero se informa en la respuesta y en el log.
      let legacySynced = true;
      try {
        const last = await svc.lastPositionOf(pool, driver.driverId);
        await svc.syncLegacyStatus(pool, driver.username, last, available);
      } catch (err) {
        legacySynced = false;
        console.error("[driver-locations] legacy.driver_status no actualizado:", err.message);
      }

      return res.status(200).json({
        ok: true,
        driver_id: driver.driverId,
        accepted: stored.inserted,
        duplicated: parsed.accepted.length - stored.inserted,
        rejected: parsed.rejected,
        last_recorded_at: parsed.accepted[parsed.accepted.length - 1].recorded_at,
        legacy_synced: legacySynced,
        ...(policy.activo ? {} : { tracking: policy }),
      });
    } catch (err) {
      console.error("❌ POST /v2/driver-locations", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get("/last", allowRoles("ADMIN"), viewGuard, async (req, res) => {
    try {
      const raw = req.query.active_minutes;
      const activeMinutes = raw === undefined || raw === "" ? null : Number(raw);
      if (activeMinutes !== null && !(Number.isInteger(activeMinutes) && activeMinutes > 0)) {
        return res.status(400).json({ ok: false, error: "active_minutes debe ser un entero positivo" });
      }
      const drivers = await svc.lastPositions(pool, { activeMinutes });
      return res.json({ ok: true, drivers });
    } catch (err) {
      console.error("❌ GET /v2/driver-locations/last", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get("/me/last", allowRoles("DRIVER"), async (req, res) => {
    try {
      const driver = await svc.resolveDriver(pool, req.user);
      if (!driver) return res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
      const position = await svc.lastPositionOf(pool, driver.driverId);
      return res.json({ ok: true, position });
    } catch (err) {
      console.error("❌ GET /v2/driver-locations/me/last", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // La app la consulta al abrirse, al volver a primer plano y al recibir un
  // push: con `activo` vuelve a prender el seguimiento; sin él, lo apaga y
  // muestra «GPS en pausa hasta las `reanuda_a`».
  router.get("/me/policy", allowRoles("DRIVER"), async (req, res) => {
    try {
      const driver = await svc.resolveDriver(pool, req.user);
      if (!driver) return res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
      const tracking = await gps.policyFor(pool, driver.driverId, now());
      return res.json({ ok: true, tracking });
    } catch (err) {
      console.error("❌ GET /v2/driver-locations/me/policy", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get("/config", allowRoles("ADMIN"), configReadGuard, async (_req, res) => {
    try {
      return res.json({ ok: true, config: await gps.getConfig(pool) });
    } catch (err) {
      console.error("❌ GET /v2/driver-locations/config", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.put("/config", allowRoles("ADMIN"), configWriteGuard, async (req, res) => {
    const parsed = gps.validateConfig(req.body);
    if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
    try {
      const config = await gps.saveConfig(pool, parsed.config, { actor: req.user?.username ?? req.user?.id ?? null });
      return res.json({ ok: true, config });
    } catch (err) {
      console.error("❌ PUT /v2/driver-locations/config", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get("/:driverId/last", allowRoles("ADMIN"), viewGuard, async (req, res) => {
    const driverId = parseDriverId(req.params.driverId);
    if (!driverId) return res.status(400).json({ ok: false, error: "driverId inválido" });
    try {
      const position = await svc.lastPositionOf(pool, driverId);
      if (!position) return res.status(404).json({ ok: false, error: "Sin posiciones para ese chofer" });
      return res.json({ ok: true, position });
    } catch (err) {
      console.error("❌ GET /v2/driver-locations/:driverId/last", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get("/:driverId/history", allowRoles("ADMIN"), viewGuard, async (req, res) => {
    const driverId = parseDriverId(req.params.driverId);
    if (!driverId) return res.status(400).json({ ok: false, error: "driverId inválido" });
    const from = parseOptionalDate(req.query.from);
    const to = parseOptionalDate(req.query.to);
    if (from === undefined || to === undefined) {
      return res.status(400).json({ ok: false, error: "from/to deben ser fechas ISO" });
    }
    try {
      const positions = await svc.history(pool, driverId, { from, to, limit: req.query.limit });
      return res.json({ ok: true, driver_id: driverId, count: positions.length, positions });
    } catch (err) {
      console.error("❌ GET /v2/driver-locations/:driverId/history", err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool });
module.exports.createRouter = createRouter;
