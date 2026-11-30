// Rutas HTTP del Turbo automático. Se montan en /v2/turbo con verifyToken adelante.
//
// Administración: cada ruta pide un permiso (auth/permissions.js), ya no la
// casilla db_access. Quien tiene db_access conserva los tres de Turbo.
//   turbo.ver         Hoy en vivo: /live, /live/driver, /today
//   turbo.despachar   despachos: lista, ofertas, reofrecer, asignar, ofrecer, despachar
//   turbo.configurar  parámetros, franjas y choferes por tienda
// /today y la lista de despachos las usan además Choferes en vivo y
// Operación del día, así que aceptan también el permiso de esas pantallas.
//   GET  /config                       parámetros del despacho
//   PUT  /config                       { active?, radius_km?, promise_hours?, position_max_age_minutes?,
//                                        rings?: [{ radius_km, ring_size, offer_timeout_seconds }] (1 a 5, del más chico al más grande),
//                                        store_driver_radius_km?, store_offer_timeout_seconds? (null = igual que el anillo 1) }
//   PUT  /config/vista                 { vivo_popup?: acordeon|dos_pasos, vivo_lista?: linea|tienda|tabla }
//                                      la vista de Turbo · En vivo, la misma para todos (solo Administrador Total)
//   GET  /windows                      franjas horarias
//   PUT  /windows                      { windows:[{ weekday, starts_at, ends_at, deliver_by, active? }] } (reemplaza todas)
//   GET  /windows/suggest?starts_at=   deliver_by sugerido para una franja nueva
//   GET  /stores                       tiendas (id y nombre) para elegir en «choferes por tienda»
//   GET  /store-drivers                tiendas con choferes asignados para el Turbo
//   GET  /store-drivers/:storeId       los choferes asignados de una tienda, en orden
//   PUT  /store-drivers/:storeId       { driver_ids:[...] } (reemplaza la lista; el orden es la prioridad)
//   GET  /dispatches?status=&date=     despachos (en oferta, asignados, escalados, cancelados)
//   GET  /dispatches/:routeId          detalle (admin, o el DRIVER dueño del recorrido)
//   GET  /dispatches/:routeId/offers   a quién se le ofreció y qué contestó
//   POST /dispatches/:routeId/reoffer  volver a ofrecer (recorrido todavía PLANNED)
//   POST /dispatches                   { delivery_id } despachar a mano un turbo que quedó sin recorrido
//   POST /dispatches/manual            { delivery_id, driver_id, expected_driver_id } asignar a mano (409 si cambió el chofer)
//   POST /dispatches/offer             { delivery_id, driver_id } ofrecérselo a un chofer (lo acepta o rechaza en la app)
//
// Tienda (SELLER):
//   GET  /seller/scheduled             sus Turbos programados para otro día (para no entregarlos antes)
//
// Chofer (DRIVER):
//   GET  /offers/mine                  ofertas pendientes para mí
//   POST /offers/:routeId/accept       el primero que acepta se lo queda (409 CAP_REACHED / NOT_FEASIBLE si no le entra)
//   POST /offers/:routeId/decline
//   GET  /groups/mine?date=            mis grupos del día (un retiro por tienda) y cuántos Turbos llevo contra el tope
//   GET  /groups/:id                   el grupo con sus Turbos, sus tiendas y la hora estimada de cada parada
//   POST /groups/:id/start             comenzar: inicia cada Turbo asignado del grupo
//   POST /groups/:id/stores/:storeId/arrive   «Llegué» a la tienda (la parada de retiro de cada Turbo de esa tienda)
//   POST /groups/:id/stores/:storeId/done     «Cerrar retiro»
//   POST /groups/:id/collect           { route_id } «Colecté» el paquete de ese Turbo
//   POST /groups/:id/complete          terminar los Turbos del grupo con todas sus paradas cerradas
//   POST /groups/:id/move              { route_id, to_group_id } pasar un Turbo a otro grupo mío (null: separarlo en uno nuevo)
//   GET  /scheduled/available          Turbos de otro día sin chofer («Turbos de mañana»): cualquiera los toma antes
//   POST /scheduled/:routeId/claim     «Lo tomo» uno de esos (con el tope de su turno de ese día)
//   POST /offers/lote/:groupId/accept  aceptar un lote entero (todos sus Turbos o ninguno)
//   POST /offers/lote/:groupId/decline

const express = require("express");
const { allowRoles } = require("../../auth/roles");
const { can, hasAny } = require("../../auth/permissions");
const cfgSvc = require("./turboConfigService");
const rules = require("./turboRules");
const svc = require("./turboDispatchService");
const today = require("./turboTodayService");
const liveSvc = require("./turboLiveService");
const groupSvc = require("./turboGroupService");
const loteSvc = require("./turboLoteService");
const storeDrivers = require("./storeTurboDriversService");
const routeSvc = require("../routes/routeService");
const { outbox } = require("../utils/outbox");

function createRouter({ pool, notify = null, notifyAdmins = null }) {
  const router = express.Router();
  // Los avisos de una petición se encolan en su `box` y salen después del
  // COMMIT (antes salían adentro de la transacción, con los candados tomados).
  const deps = (box) => ({ notify: box?.notify ?? notify, notifyAdmins: box?.notifyAdmins ?? notifyAdmins });

  async function withTx(res, fn, okStatus = 200) {
    let client;
    const box = outbox({ notify, notifyAdmins });
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const result = await fn(client, box);
      await client.query("COMMIT");
      client.release();
      client = null;
      res.status(okStatus).json({ ok: true, ...result });
      await box.flush();
    } catch (err) {
      box.discard();
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      return fail(res, err);
    }
  }

  // Los errores previstos (los de los servicios, que traen su statusCode 4xx)
  // salen con su texto y su código. Cualquier otro (Postgres, un bug) queda
  // entero en el log y al panel o a la app le llega solo «Error interno»: el
  // texto de la base no sale de acá.
  function fail(res, err) {
    const status = Number(err?.statusCode);
    const known = err instanceof cfgSvc.TurboError || err instanceof routeSvc.RouteError || (status >= 400 && status < 500);
    if (!known) {
      console.error("❌ /v2/turbo", err);
      return res.status(500).json({ ok: false, error: "Error interno" });
    }
    const body = { ok: false, error: err.message };
    if (err.code) body.code = err.code;
    if (err.errors) body.errors = err.errors;
    return res.status(err.statusCode).json(body);
  }

  // Un id es un entero positivo que se puede representar exacto: uno más
  // grande (100000000000000000000) llegaba a Postgres como bigint fuera de
  // rango y volvía un 500.
  const id = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

  // Una sola conexión por pedido para las pantallas que se refrescan solas
  // (/today, /live y la ficha del chofer): sus diez o más consultas se encolan
  // en el mismo cliente en vez de tomar cada una su conexión del pool (un
  // /live ocupaba 9 a la vez, cada diez segundos y por cada coordinador).
  async function conCliente(fn) {
    const client = await pool.connect();
    try { return await fn(client); } finally { client.release(); }
  }

  async function driverOf(user) {
    const { rows } = await pool.query(
      `SELECT id::int AS id FROM public.driver_data WHERE user_id = $1 AND active IS DISTINCT FROM false LIMIT 1`,
      [user.id]
    );
    return rows[0]?.id ?? null;
  }
  const requireDriver = async (req, res) => {
    const driverId = await driverOf(req.user);
    if (!driverId) res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
    return driverId;
  };

  /* ---------- administración ---------- */

  router.get("/config", can("turbo.ver", "turbo.despachar", "turbo.configurar"), async (_req, res) => {
    try { res.json({ ok: true, config: await cfgSvc.getConfig(pool) }); } catch (err) { fail(res, err); }
  });

  router.put("/config", can("turbo.configurar"), (req, res) =>
    withTx(res, async (client) => ({ config: await cfgSvc.updateConfig(client, req.body ?? {}, { actor: req.user.id }) }))
  );

  // La vista de Turbo · En vivo es la misma para todos los que la usan. La
  // cambia quien configura Turbo: el coordinador de Turbo y los Administradores
  // totales (decisión del 19-nov-2026; antes, solo el perfil Administrador total).
  // Llega a las pantallas con /live.
  router.put("/config/vista", can("turbo.configurar"), (req, res) =>
    withTx(res, async (client) => ({ config: await cfgSvc.updateVista(client, req.body ?? {}, { actor: req.user.id }) }))
  );

  router.get("/windows", can("turbo.configurar"), async (_req, res) => {
    try { res.json({ ok: true, windows: await cfgSvc.listWindows(pool) }); } catch (err) { fail(res, err); }
  });

  router.put("/windows", can("turbo.configurar"), (req, res) =>
    withTx(res, async (client) => {
      const rows = Array.isArray(req.body?.windows) ? req.body.windows : null;
      if (!rows) throw new cfgSvc.TurboError("windows debe ser una lista", 400, "BAD_WINDOWS");
      return { windows: await cfgSvc.replaceWindows(client, rows, { actor: req.user.id }) };
    })
  );

  router.get("/windows/suggest", can("turbo.configurar"), async (req, res) => {
    try {
      const startsAt = String(req.query.starts_at ?? "");
      const s = await cfgSvc.windowSuggestion(pool, startsAt);
      // Sin sugerencia hay dos motivos distintos y conviene no confundirlos:
      // la hora está mal escrita, o es válida pero el vencimiento caería
      // después de la medianoche (y una franja no puede cruzarla).
      if (!s.deliver_by) {
        if (rules.toMinutes(startsAt) === null) {
          return res.status(400).json({ ok: false, error: "starts_at inválido (HH:MM)" });
        }
        return res.json({
          ok: true, ...s,
          nota: `una franja que arranca a las ${startsAt} vencería después de la medianoche: cargá el vencimiento a mano`,
        });
      }
      res.json({ ok: true, ...s });
    } catch (err) { fail(res, err); }
  });

  // Las tiendas para el selector de «choferes por tienda»: solo id, nombre y
  // si está activa. GET /v2/stores devuelve la ficha entera de cada tienda y
  // pide db_access; quien solo configura Turbo no necesita ver eso.
  router.get("/stores", can("turbo.configurar"), async (_req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id::int AS id, nombre_fantasia, active FROM public.store_data ORDER BY nombre_fantasia`
      );
      res.json({ ok: true, stores: rows });
    } catch (err) { fail(res, err); }
  });

  router.get("/store-drivers", can("turbo.configurar"), async (_req, res) => {
    try { res.json({ ok: true, stores: await storeDrivers.listAll(pool) }); } catch (err) { fail(res, err); }
  });

  router.get("/store-drivers/:storeId", can("turbo.configurar"), async (req, res) => {
    const storeId = id(req.params.storeId);
    if (!storeId) return res.status(400).json({ ok: false, error: "storeId inválido" });
    try { res.json({ ok: true, drivers: await storeDrivers.listForStore(pool, storeId) }); } catch (err) { fail(res, err); }
  });

  router.put("/store-drivers/:storeId", can("turbo.configurar"), (req, res) => {
    const storeId = id(req.params.storeId);
    if (!storeId) return res.status(400).json({ ok: false, error: "storeId inválido" });
    return withTx(res, async (client) => ({
      drivers: await storeDrivers.replaceForStore(client, storeId, req.body?.driver_ids, { actor: req.user.username ?? req.user.id }),
    }));
  });

  router.get("/dispatches", can("turbo.despachar", "operacion.ver"), async (req, res) => {
    try {
      const dispatches = await svc.listDispatches(pool, { status: req.query.status || null, date: req.query.date || null });
      res.json({ ok: true, dispatches });
    } catch (err) { fail(res, err); }
  });

  // Turbos de hoy, en vivo: una fila por ENVÍO Turbo del día con su estado
  // real (envío + recorrido), tenga o no despacho automático. Es la pantalla
  // que el coordinador deja abierta; la de despachos es para intervenir.
  router.get("/today", can("turbo.ver", "choferes.ver_mapa"), async (req, res) => {
    try { res.json({ ok: true, ...(await conCliente((c) => today.listToday(c, { date: req.query.date || null }))) }); }
    catch (err) { fail(res, err); }
  });

  // El mapa en vivo del coordinador: tiendas, Turbos, ofertas, choferes y
  // anillos en una sola llamada (se refresca cada diez segundos).
  router.get("/live", can("turbo.ver"), async (_req, res) => {
    try { res.json({ ok: true, ...(await conCliente((c) => liveSvc.live(c))) }); } catch (err) { fail(res, err); }
  });

  // La ficha de un chofer en el mapa en vivo: quién es, dónde está y qué hizo hoy.
  router.get("/live/driver/:driverId", can("turbo.ver"), async (req, res) => {
    const driverId = id(req.params.driverId);
    if (!driverId) return res.status(400).json({ ok: false, error: "driverId inválido" });
    try { res.json({ ok: true, ...(await conCliente((c) => liveSvc.driverDay(c, driverId))) }); }
    catch (err) { if (err.statusCode === 404) return res.status(404).json({ ok: false, error: err.message }); fail(res, err); }
  });

  // Detalle: lo ve un admin con permiso de Turbo, o el chofer al que le quedó
  // asignado el recorrido (la app lo usa para mostrar tienda y vencimiento).
  router.get("/dispatches/:routeId", allowRoles("ADMIN", "DRIVER"), async (req, res) => {
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    try {
      const dispatch = await svc.dispatchDetail(pool, routeId);
      if (!dispatch) return res.status(404).json({ ok: false, error: "no es un despacho turbo" });
      if (req.user.rol === "ADMIN") {
        if (!(await hasAny(req.user, "turbo.ver", "turbo.despachar"))) return res.status(403).json({ ok: false, error: "Sin permiso para ver despachos Turbo" });
      } else {
        const driverId = await driverOf(req.user);
        if (!driverId || dispatch.driver_id !== driverId) return res.status(403).json({ ok: false, error: "Este turbo no es tuyo" });
      }
      res.json({ ok: true, dispatch });
    } catch (err) { fail(res, err); }
  });

  router.get("/dispatches/:routeId/offers", can("turbo.despachar"), async (req, res) => {
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    try {
      const dispatch = await svc.loadDispatch(pool, routeId);
      if (!dispatch) return res.status(404).json({ ok: false, error: "no es un despacho turbo" });
      res.json({ ok: true, dispatch, offers: await svc.offersOf(pool, routeId) });
    } catch (err) { fail(res, err); }
  });

  router.post("/dispatches/:routeId/reoffer", can("turbo.despachar"), (req, res) => {
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    return withTx(res, async (client, box) => svc.reoffer(client, routeId, { ...deps(box), actor: req.user.username }));
  });

  // Asignación a mano sin despacho vivo: crea el recorrido y asigna, sin las
  // reglas del automático (radio, franja, elegibilidad). La usa el mapa en vivo.
  router.post("/dispatches/manual", can("turbo.despachar"), (req, res) => {
    const deliveryId = id(req.body?.delivery_id);
    const driverId = id(req.body?.driver_id);
    if (!deliveryId || !driverId) return res.status(400).json({ ok: false, error: "delivery_id y driver_id son obligatorios" });
    // El chofer que el panel vio en el Turbo (null: ninguno): si cambió, 409.
    // Es obligatorio: sin la clave, 400 EXPECTED_REQUIRED (assignManual).
    const hasExpected = Object.prototype.hasOwnProperty.call(req.body ?? {}, "expected_driver_id");
    const rawExpected = hasExpected ? req.body.expected_driver_id : undefined;
    const expectedDriverId = rawExpected === undefined || rawExpected === null ? rawExpected : id(rawExpected);
    if (hasExpected && rawExpected !== null && !expectedDriverId) return res.status(400).json({ ok: false, error: "expected_driver_id inválido" });
    return withTx(res, async (client, box) => svc.assignManual(client, { deliveryId, driverId, expectedDriverId }, { ...deps(box), actor: req.user.username }), 201);
  });

  // Ofrecer un Turbo a un chofer que eligió el coordinador (Turbo · En vivo):
  // no lo asigna, el chofer lo acepta o lo rechaza en la app. Sin despacho
  // vivo, lo crea; con un chofer ya asignado, 409.
  router.post("/dispatches/offer", can("turbo.despachar"), (req, res) => {
    const deliveryId = id(req.body?.delivery_id);
    const driverId = id(req.body?.driver_id);
    if (!deliveryId || !driverId) return res.status(400).json({ ok: false, error: "delivery_id y driver_id son obligatorios" });
    return withTx(res, async (client, box) => svc.offerToDriver(client, { deliveryId, driverId }, { ...deps(box), actor: req.user.username }));
  });

  router.post("/dispatches", can("turbo.despachar"), (req, res) => {
    const deliveryId = id(req.body?.delivery_id);
    if (!deliveryId) return res.status(400).json({ ok: false, error: "delivery_id inválido" });
    return withTx(res, async (client, box) => svc.dispatchTurbo(client, { deliveryId, force: req.body?.force === true }, { ...deps(box), actor: req.user.username }), 201);
  });

  /* ---------- tienda ---------- */

  router.get("/seller/scheduled", allowRoles("SELLER"), async (req, res) => {
    try { res.json({ ok: true, turbos: await today.scheduledForSeller(pool, req.user.id) }); } catch (err) { fail(res, err); }
  });

  /* ---------- chofer ---------- */

  router.get("/offers/mine", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    try { res.json({ ok: true, offers: await svc.pendingOffersFor(pool, driverId) }); } catch (err) { fail(res, err); }
  });

  router.post("/offers/:routeId/accept", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    return withTx(res, async (client, box) => svc.acceptOffer(client, routeId, driverId, { ...deps(box), actor: req.user.username }));
  });

  router.post("/offers/:routeId/decline", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    return withTx(res, async (client, box) => svc.declineOffer(client, routeId, driverId, { ...deps(box), actor: req.user.username }));
  });

  /* ---------- Turbos de mañana y lotes ---------- */

  router.get("/scheduled/available", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    try { res.json({ ok: true, turbos: await svc.availableScheduled(pool, driverId) }); } catch (err) { fail(res, err); }
  });

  router.post("/scheduled/:routeId/claim", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    return withTx(res, async (client, box) => svc.claimScheduled(client, routeId, driverId, { ...deps(box), actor: req.user.username }));
  });

  for (const [action, fn] of [["accept", loteSvc.acceptLote], ["decline", loteSvc.declineLote]]) {
    router.post(`/offers/lote/:groupId/${action}`, allowRoles("DRIVER"), async (req, res) => {
      const driverId = await requireDriver(req, res);
      if (!driverId) return;
      const groupId = id(req.params.groupId);
      if (!groupId) return res.status(400).json({ ok: false, error: "groupId inválido" });
      return withTx(res, async (client, box) => fn(client, groupId, driverId, { ...deps(box), actor: req.user.username }));
    });
  }

  /* ---------- grupos del chofer ---------- */

  router.get("/groups/mine", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    try { res.json({ ok: true, ...(await conCliente((c) => groupSvc.groupsForDriver(c, driverId, req.query.date || null))) }); } catch (err) { fail(res, err); }
  });

  router.get("/groups/:id", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    const groupId = id(req.params.id);
    if (!groupId) return res.status(400).json({ ok: false, error: "id inválido" });
    try { res.json({ ok: true, group: await conCliente((c) => groupSvc.groupDetail(c, groupId, { driverId })) }); } catch (err) { fail(res, err); }
  });

  const groupAction = (fn) => async (req, res) => {
    const driverId = await requireDriver(req, res);
    if (!driverId) return;
    const groupId = id(req.params.id);
    if (!groupId) return res.status(400).json({ ok: false, error: "id inválido" });
    return withTx(res, async (client) => fn(client, groupId, driverId, req, { actor: req.user.username }));
  };
  router.post("/groups/:id/start", allowRoles("DRIVER"), groupAction((c, g, d, _req, o) => groupSvc.startGroup(c, g, d, o)));
  router.post("/groups/:id/complete", allowRoles("DRIVER"), groupAction((c, g, d, _req, o) => groupSvc.completeGroup(c, g, d, o)));
  router.post("/groups/:id/move", allowRoles("DRIVER"), groupAction((c, g, d, req, o) => {
    const routeId = id(req.body?.route_id);
    if (!routeId) throw new cfgSvc.TurboError("route_id es obligatorio", 400, "BAD_VALUE");
    const raw = req.body?.to_group_id;
    const to = raw === null || raw === undefined ? null : id(raw);
    if (raw != null && !to) throw new cfgSvc.TurboError("to_group_id inválido", 400, "BAD_VALUE");
    return groupSvc.moveTurbo(c, g, routeId, to, d, o);
  }));
  router.post("/groups/:id/collect", allowRoles("DRIVER"), groupAction((c, g, d, req, o) => {
    const routeId = id(req.body?.route_id);
    if (!routeId) throw new cfgSvc.TurboError("route_id es obligatorio", 400, "BAD_VALUE");
    return groupSvc.collect(c, g, routeId, d, o);
  }));
  for (const [action, to] of [["arrive", "ARRIVED"], ["done", "DONE"]]) {
    router.post(`/groups/:id/stores/:storeId/${action}`, allowRoles("DRIVER"), groupAction((c, g, d, req, o) => {
      const storeId = id(req.params.storeId);
      if (!storeId) throw new cfgSvc.TurboError("storeId inválido", 400, "BAD_VALUE");
      return groupSvc.storeAction(c, g, storeId, to, d, o);
    }));
  }

  return router;
}

const { pool } = require("../../config/database");
const { NotifyUser, NotifyAdminsByProfile } = require("../../utils/notify");
const notifyAdmins = (message) => NotifyAdminsByProfile(["COORDINADOR", "ADMIN_TOTAL"], message, { permissions: ["turbo.despachar"] });

module.exports = createRouter({ pool, notify: NotifyUser, notifyAdmins });
module.exports.createRouter = createRouter;
module.exports.notifyAdmins = notifyAdmins;
