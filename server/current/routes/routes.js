// Rutas HTTP de recorridos. Se montan en /v2/routes con verifyToken adelante.
//
// Administración (ADMIN con db_access):
//   GET    /                          lista (?date=&driver_id=&status=&type=)
//   POST   /                          crear con paradas; { driver_id? } lo asigna en la misma transacción (colectas eventuales: type PICKUP, sin template_id)
//   GET    /:id                       detalle (admin o el chofer asignado)
//   POST   /:id/stops                 agregar parada
//   PUT    /:id/stops/order           reordenar { stop_ids: [...] } (con chofer, se le avisa)
//   DELETE /:id/stops/:stopId         quitar una parada de entrega entera (todos sus envíos, en una transacción)
//   DELETE /:id/stops/:stopId/deliveries/:deliveryId   sacar un envío
//   PUT    /:id/driver                { driver_id } (null = desasignar)
//   PUT    /:id/expected-count        { load_expected_count } (carga que contó el depósito)
//   PUT    /:id/status                { status } (típicamente CANCELLED)
//   POST   /:id/request-confirmation  pide confirmación de ESE recorrido (fecha operativa elegida); resetea a pendiente y avisa al chofer
//   GET    /en-vivo                   Colectas → En vivo: colectas + paradas + los tres controles por parada de una fecha (?date=)
//   GET    /en-vivo/tiendas/:storeId  detalle consolidado de una tienda en la fecha (?date=): colectas, hechos de la tienda, línea de tiempo
//   POST   /:id/stops/:stopId/declaracion/corregir  { count, expected_count, motivo, anular_conciliacion?, reabrir_recepcion?, reaprobar? } (coordinación)
//   PUT    /:id/stops/:stopId/declare-count           { count, expected_count?, motivo? } chofer (Mobile) o coordinación (Web)
//   GET    /:id/stops/:stopId/declaraciones           historial de declaraciones (Coordinador/Admin Total)
//   GET    /:id/stops/:stopId/recepcion               recepción física: recibido, paquetes, sin atribuir, historial (+ Picker)
//   POST   /:id/stops/:stopId/recepcion/cerrar        { observacion?, recibido_esperado? } confirmación explícita de finalización (+ Picker)
//   POST   /:id/stops/:stopId/recepcion/reabrir       { motivo }
//   POST   /:id/stops/:stopId/recepcion/atribuir      { delivery_ids, motivo } atribución manual con evidencia de ingreso
//   POST   /:id/stops/:stopId/recepcion/desatribuir   { delivery_id, motivo }
//   GET    /:id/stops/:stopId/recepcion/atribuir-todos  vista previa de la atribución en bloque de los sin atribuir
//   POST   /:id/stops/:stopId/recepcion/atribuir-todos  { esperado, huella, motivo } confirma lo de la vista previa (409 si cambió)
//   POST   /conciliacion/preview       { fecha | route_id | route_stop_ids } vista previa de solo lectura, no reserva saldo
//   POST   /conciliacion/confirmar     { fecha | route_id | route_stop_ids } aprueba cada elegible (reutiliza aprobar() de Etapa 1)
//   GET    /:id/stops/:stopId/conciliacion            estado vigente + saldo recalculado + historial (Coordinador/Admin Total)
//   POST   /:id/stops/:stopId/conciliacion/aprobar     { expected_declared? } aprueba (cantidad = la declarada, nunca un monto a mano)
//   POST   /:id/stops/:stopId/conciliacion/diferencia  { observacion, expected_declared? } marca diferencia, no consume saldo
//   POST   /:id/stops/:stopId/conciliacion/anular      { motivo } anula una decisión vigente, libera el saldo
//   POST   /from-shelf                { shelf_id, scheduled_date?, driver_ids?, expires_minutes? } reparto con toda una estantería (y ofrecerlo)
//   DELETE /:id                       elimina una colecta que todavía no tuvo actividad (si la tuvo: 409, se cancela)
//   POST   /:id/offer                 { driver_ids, expires_minutes? } ofrecer a choferes (el primero que acepta se lo queda)
//   GET    /:id/offers                a quién se le ofreció y qué contestó
//   POST   /:id/deliveries            { delivery_ids } | { codes } sumar paquetes (también cargado o en la calle)
//   GET    /attachable                también ?shelf_ids=1,2&warehouse_ids=3 (varias estanterías y depósitos)
//   POST   /street/matrix             { points: [{lat,lng}] } tiempos y km por calle entre todos (para ordenar)
//   POST   /street/shape              { points } recorrido por calle en ese orden (para dibujarlo)
//
// Chofer (DRIVER, solo sobre recorridos asignados a él):
//   GET    /mine                      mis recorridos (?date=, hoy por defecto)
//   GET    /by-qr/:token              recorrido por el QR
//   PUT    /:id/confirm-load          { load_confirmed_count } → LOADED o discrepancia
//   PUT    /:id/confirmation          { response: ACCEPTED | DECLINED }  ¿puede hacer la ronda de mañana?
//   PUT    /:id/start                 ASSIGNED/LOADED → IN_PROGRESS
//   PUT    /:id/complete              IN_PROGRESS → COMPLETED
//   GET    /:id/plan/places           depósito del recorrido y domicilio del chofer (para elegir inicio y fin)
//   POST   /:id/plan/preview          { start, end, first_stop_id?, last_stop_id? } orden propuesto (no guarda)
//   GET    /:id/plan/shape            trazado por calles en el orden guardado: { route_id, stop_ids, missing_stop_ids,
//                                     shapes (polylines, precisión 6), precision, km, seconds }; solo el chofer del recorrido
//   POST   /:id/plan/shape-preview    { stop_ids } lo mismo en el orden pedido, sin guardarlo (todas las paradas,
//                                     una vez cada una: 400 si se repite o no son ids; 409 ROUTE_CHANGED si no coinciden)
//   PUT    /:id/stops/driver-order    { stop_ids, expected_stop_ids } guarda el orden (solo reparto, lo visitado no se mueve)
//   PUT    /:id/stops/:stopId/arrive | /done | /skip   { notes? }
//   PUT    /:id/stops/:stopId/notes  { notes } observación del chofer (driver_notes; vacío la borra), con el recorrido en curso
//   PUT    /:id/stops/:stopId/store-ready
//   PUT    /:id/stops/:stopId/declare-count   { count } cantidad que declara haber retirado de esa parada (contrato para Mobile, todavía no consumido)
//   POST   /:id/stops/:stopId/outcomes   { delivery_id, outcome, notes?, payment_method?, collected_amount?, closure?, return_item? }
//          (los cuatro últimos son del Baúl, solo en entregas: ver current/baul/baulService.js)
//          Si Mercado Libre o LightData ya la cerraron, DELIVERED guarda solo la declaración (también con el
//          recorrido COMPLETED): stop.late_declaration = true; repetir lo mismo da already = true; otra cosa,
//          409 ALREADY_DECLARED; una cobranza ya rendida, 409 ALREADY_SETTLED
//   GET    /:id/stops/:stopId/pending    envíos sin colectar de la parada (Store o Dropoff)

const express = require("express");
const { allowRoles, resolvePickerWarehouseId } = require("../../auth/roles");
const { can, effectivePermissions } = require("../../auth/permissions");
const svc = require("./routeService");
const conc = require("./conciliacionService");
const recep = require("./receptionService");
const coord = require("./coordinacionService");
const pasadas = require("./pasadasService");
const ops = require("../delivery/opsService");
const tpl = require("./templateService");
const offerSvc = require("./offerService");
const claims = require("./claimService");
const scan = require("../scan/resolveScan");
const { outbox } = require("../utils/outbox");
const street = require("./streetRoutingService");
const plan = require("./routePlanService");

// Segundos que tienen que pasar para volver a pedirle la confirmación a un
// chofer que todavía no contestó (ver templateService.requestConfirmation).
const CONFIRMATION_REQUEST_MIN_SECONDS = Number(process.env.ROUTE_CONFIRMATION_REQUEST_MIN_SECONDS ?? 60);

function createRouter({ pool, notifyAdmins = null, notify = null, adminGuard = null, confirmationDeadlineHour = Number(process.env.ROUTE_CONFIRMATION_DEADLINE_HOUR ?? 7) }) {
  const router = express.Router();
  // Lo que el panel y la app ven de la confirmación, calculado al leer.
  const decorate = (rows) => rows.map((r) => ({ ...r, confirmation_state: tpl.confirmationState(r, { deadlineHour: confirmationDeadlineHour }) }));

  // Ejecuta fn(client) dentro de una transacción y responde con el resultado.
  // Los avisos que devuelva (`notifications`) salen después del COMMIT.
  // Avisos al asignar una colecta (PICKUP) a mano: PUT /:id/driver y POST / con
  // driver_id. Sin cambio de chofer no hay nada que avisar. Al chofer nuevo:
  // si es una ronda fija de hoy o mañana, la confirmación (confirmAfterCommit,
  // la manda notifyRoute después del COMMIT); si no, PICKUP_ASSIGNED. Al
  // anterior, que la perdió. Reparto y Turbo no avisan en esta asignación.
  async function pickupAssignmentNotices(client, route, previousDriverId, driverId) {
    const out = { confirmAfterCommit: null, notifications: [] };
    if (route.type !== "PICKUP" || previousDriverId === driverId) return out;
    const soon = route.template_id && [tpl.argentinaTodayKey(), tpl.argentinaTomorrowKey()].includes(route.scheduled_date);
    if (driverId && soon) out.confirmAfterCommit = route.id;
    if (driverId && !soon) {
      const userId = await svc.driverUserId(client, driverId);
      if (userId) {
        out.notifications.push({
          userId,
          message: {
            type: "PICKUP_ASSIGNED", recipient: "DRIVER", title: "Colecta asignada",
            body: `Se te asignó el recorrido de colecta #${route.id}. Confirmá si podés hacerla.`,
            data: { routeId: route.id },
          },
        });
      }
    }
    if (previousDriverId) {
      const prevUserId = await svc.driverUserId(client, previousDriverId);
      if (prevUserId) {
        out.notifications.push({
          userId: prevUserId,
          message: {
            type: "PICKUP_REASSIGNED", recipient: "DRIVER", title: "Ya no tenés esta colecta",
            body: `El recorrido de colecta #${route.id} se reasignó.`,
            data: { routeId: route.id },
          },
        });
      }
    }
    return out;
  }

  async function withTx(res, fn, okStatus = 200) {
    let client;
    const box = outbox({ notify, notifyAdmins });
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      client.release();
      client = null;
      const { notifications, ...body } = result ?? {};
      box.add(notifications);
      res.status(okStatus).json({ ok: true, ...body });
      await box.flush();
    } catch (err) {
      box.discard();
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      return fail(res, err);
    }
  }

  function fail(res, err) {
    if (scan.sendScanError(res, err)) return;
    const known = err instanceof svc.RouteError || err instanceof ops.OpsTransitionError || err instanceof offerSvc.OfferError || err instanceof street.StreetRoutingError;
    if (!known) console.error("❌ /v2/routes", err);
    const status = known ? err.statusCode : 500;
    // Un error inesperado no manda su texto (el de Postgres, un TypeError):
    // queda en el registro.
    if (!known) return res.status(500).json({ ok: false, error: "Error en el recorrido" });
    const body = { ok: false, error: err.message };
    if (err.deliveryId !== undefined) body.delivery_id = err.deliveryId;
    if (err.ops_status !== undefined) body.ops_status = err.ops_status;
    if (err.delivery_ids !== undefined) body.delivery_ids = err.delivery_ids;
    if (err.stop_ids !== undefined) body.stop_ids = err.stop_ids;
    if (err.code) body.code = err.code;
    if (err.current !== undefined) body.current = err.current;
    if (err.preview !== undefined) body.preview = err.preview;
    if (err.recibido !== undefined) body.recibido = err.recibido;
    return res.status(status).json(body);
  }

  const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const badId = (res, what) => res.status(400).json({ ok: false, error: `${what} inválido` });

  // El chofer sale del token: users.id → driver_data.id.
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
  // El día operativo es el de Buenos Aires: con UTC, después de las 21 h el
  // chofer dejaba de ver los recorridos del día.
  const today = () => claims.todayAr();
  const idList = (v) => {
    if (v === undefined || v === null || v === "") return null;
    const list = String(v).split(",").map((x) => id(x.trim()));
    return list.every(Boolean) ? list : undefined;
  };

  /* ---------- permisos por tipo de recorrido ---------- */
  // Repartos, colectas y Turbo comparten estas rutas; lo que cambia es el
  // tipo del recorrido. Cada módulo abre solo lo suyo: un rol de Colectas no
  // toca un reparto ni al revés. Quien tiene db_access conserva todos estos
  // permisos (puente heredado), así que por casillas nada cambia.
  // `adminGuard` (pruebas sin base) reemplaza a todos los guardias de permiso.
  const VIEW = {
    DELIVERY: ["recorridos.ver"],
    PICKUP: ["colectas.ver", "colectas.fijas"],
    TURBO: ["turbo.ver", "turbo.despachar"],
  };
  const MANAGE = {
    DELIVERY: ["recorridos.gestionar"],
    PICKUP: ["colectas.gestionar"],
    TURBO: ["turbo.despachar"],
  };
  // Asignar el chofer de una colecta también se hace desde Colectas fijas.
  const ASSIGN = { ...MANAGE, PICKUP: ["colectas.gestionar", "colectas.fijas"] };
  const MODULE_KEYS = ["recorridos.ver", "recorridos.gestionar", "colectas.ver", "colectas.gestionar", "colectas.fijas"];

  const permissionsOf = async (req) => (req.permissions ??= await effectivePermissions(req.user));
  const deny = (res, keys) => res.status(403).json({ ok: false, error: `Permiso '${keys.join(" o ")}' requerido` });
  const guardError = (res, err) => {
    // Ante un error se niega: nunca se deja pasar por no poder verificar.
    console.error("❌ Error verificando permisos:", err.message);
    return res.status(500).json({ ok: false, error: "Error verificando permisos" });
  };
  // Con el tipo dado pide los permisos de ese tipo; sin tipo (o con uno que
  // no existe, que la ruta rechaza después) alcanza con el de cualquiera.
  const keysFor = (table, type) => table[type] ?? [...new Set(Object.values(table).flat())];
  // El tipo sale del pedido (?type= o body.type).
  const typeGuard = (table, typeOf) => adminGuard ?? (async (req, res, next) => {
    try {
      const list = await permissionsOf(req);
      const keys = keysFor(table, typeOf(req));
      return keys.some((k) => list.includes(k)) ? next() : deny(res, keys);
    } catch (err) { return guardError(res, err); }
  });
  // El tipo sale del recorrido de la URL. Si no existe, la ruta responde su 404.
  const routeGuard = (table) => adminGuard ?? (async (req, res, next) => {
    try {
      const list = await permissionsOf(req);
      const routeId = id(req.params.id);
      let type = null;
      if (routeId) {
        const { rows } = await pool.query(`SELECT type FROM public.routes WHERE id = $1`, [routeId]);
        type = rows[0]?.type ?? null;
      }
      const keys = keysFor(table, type);
      return keys.some((k) => list.includes(k)) ? next() : deny(res, keys);
    } catch (err) { return guardError(res, err); }
  });
  // La lista: cada uno ve solo los tipos de sus módulos (req.routeTypes).
  const listGuard = adminGuard ?? (async (req, res, next) => {
    try {
      const list = await permissionsOf(req);
      const allowed = svc.ROUTE_TYPES.filter((t) => VIEW[t].some((k) => list.includes(k)));
      const asked = req.query.type ? String(req.query.type) : null;
      if (!allowed.length) return deny(res, keysFor(VIEW, asked));
      if (asked && VIEW[asked] && !allowed.includes(asked)) return deny(res, VIEW[asked]);
      req.routeTypes = allowed;
      return next();
    } catch (err) { return guardError(res, err); }
  });
  const permit = (...keys) => adminGuard ?? can(...keys);

  /* ---------- administración ---------- */

  router.get("/", listGuard, async (req, res) => {
    try {
      const all = await svc.listRoutes(pool, {
        date: req.query.date || null,
        driverId: req.query.driver_id ? id(req.query.driver_id) : null,
        status: req.query.status || null,
        type: req.query.type || null,
      });
      const routes = all.filter((r) => (req.routeTypes ?? svc.ROUTE_TYPES).includes(r.type));
      res.json({ ok: true, routes: decorate(routes) });
    } catch (err) { fail(res, err); }
  });

  // `driver_id` es opcional y, si viene, se asigna en la MISMA transacción
  // que crea el recorrido y sus paradas (ver informe "LYNX — Colectas:
  // aprobación arquitectónica y plan de implementación", Etapa A, punto 1):
  // createRoute() no lo acepta -- sigue sirviendo igual para reparto/Turbo
  // sin tocar su contrato -- esto solo compone createRoute + assignDriver
  // sobre el mismo client, así que si falla asignar el chofer, la creación
  // entera (recorrido + paradas) se revierte también.
  router.post("/", typeGuard(MANAGE, (req) => req.body?.type), (req, res) =>
    withTx(res, async (client) => {
      const b = req.body ?? {};
      let route = await svc.createRoute(client, {
        type: b.type, warehouse_id: b.warehouse_id ?? null, scheduled_date: b.scheduled_date,
        capacity: b.capacity ?? null, notes: b.notes ?? null, created_by: req.user.username, stops: Array.isArray(b.stops) ? b.stops : [],
      });
      let notifications = [];
      if (b.driver_id !== undefined && b.driver_id !== null) {
        const driverId = id(b.driver_id);
        if (!driverId) throw new svc.RouteError("driver_id inválido", 400);
        route = await svc.assignDriver(client, route.id, driverId, { actor: req.user.username });
        // Crear la colecta ya con chofer es una asignación como cualquier otra:
        // antes no avisaba a nadie y el chofer se enteraba al abrir la app.
        ({ notifications } = await pickupAssignmentNotices(client, route, null, driverId));
      }
      return { route, notifications };
    }, 201)
  );

  // La lista de choferes la usan también los despachos y la configuración de Turbo.
  router.get("/drivers", permit("turbo.despachar", "turbo.configurar", "zonas.gestionar", ...MODULE_KEYS), async (_req, res) => {
    try { res.json({ ok: true, drivers: await svc.activeDrivers(pool) }); } catch (err) { fail(res, err); }
  });

  // Tiendas para armar paradas: solo lo que las pantallas de Recorridos y
  // Colectas muestran. La lista completa (/v2/stores) trae la ficha entera de
  // cada tienda y sigue pidiendo db_access.
  router.get("/stores", permit(...MODULE_KEYS), async (_req, res) => {
    try {
      const { rows } = await pool.query(`SELECT * FROM public.store_data ORDER BY nombre_fantasia`);
      res.json({
        ok: true,
        stores: rows.map((r) => ({
          id: Number(r.id), nombre_fantasia: r.nombre_fantasia, direccion: r.direccion ?? null, codigo_postal: r.codigo_postal ?? null,
          localidad: r.localidad ?? null, cliente: r.cliente ?? null,
          latitude: r.latitude ?? null, longitude: r.longitude ?? null, active: r.active,
        })),
      });
    } catch (err) { fail(res, err); }
  });

  // Ruteo por calles (Valhalla, detrás del servidor). Sin VALHALLA_URL o con
  // Valhalla caído responde 503 y la web vuelve a la línea recta.
  router.post("/street/matrix", permit("choferes.ver_mapa", "recorridos.ver"), async (req, res) => {
    try { res.json({ ok: true, ...(await street.streetMatrix(req.body?.points)) }); } catch (err) { fail(res, err); }
  });
  router.post("/street/shape", permit("choferes.ver_mapa", "recorridos.ver"), async (req, res) => {
    try { res.json({ ok: true, ...(await street.streetShape(req.body?.points)) }); } catch (err) { fail(res, err); }
  });

  // envíos aptos para un recorrido del tipo pedido (?type=DELIVERY|TURBO),
  // opcionalmente los que están en una estantería (?shelf_id=)
  router.get("/attachable", typeGuard(MANAGE, (req) => String(req.query.type ?? "DELIVERY")), async (req, res) => {
    const type = String(req.query.type ?? "DELIVERY");
    if (!svc.ROUTE_TYPES.includes(type)) return res.status(400).json({ ok: false, error: "type inválido" });
    const shelfId = req.query.shelf_id ? id(req.query.shelf_id) : null;
    if (req.query.shelf_id && !shelfId) return badId(res, "shelf_id");
    const shelfIds = idList(req.query.shelf_ids);
    const warehouseIds = idList(req.query.warehouse_ids);
    if (shelfIds === undefined) return badId(res, "shelf_ids");
    if (warehouseIds === undefined) return badId(res, "warehouse_ids");
    try {
      res.json({ ok: true, type, shelf_id: shelfId, deliveries: await svc.attachableDeliveries(pool, type, { limit: req.query.limit, shelfId, shelfIds, warehouseIds }) });
    } catch (err) { fail(res, err); }
  });

  // Toda una estantería en un reparto; con driver_ids, además se ofrece.
  router.post("/from-shelf", permit("recorridos.gestionar"), (req, res) => {
    const b = req.body ?? {};
    const shelfId = id(b.shelf_id);
    if (!shelfId) return badId(res, "shelf_id");
    return withTx(res, async (client) => {
      const made = await svc.createRouteFromShelf(client, { shelfId, scheduledDate: b.scheduled_date || today(), actor: req.user.username });
      if (!Array.isArray(b.driver_ids) || !b.driver_ids.length) return made;
      const offered = await offerSvc.offerRoute(client, made.route.id, {
        driverIds: b.driver_ids, expiresMinutes: b.expires_minutes ?? offerSvc.DEFAULT_EXPIRES_MINUTES, actor: req.user.username, kind: "SHELF", shelfId,
      });
      return { ...made, dispatch: offered.dispatch, offers: offered.offers, notifications: offered.notifications };
    }, 201);
  });

  // chofer: sus recorridos (antes de /:id para que "mine" no se lea como id)
  router.get("/mine", allowRoles("DRIVER"), async (req, res) => {
    try {
      const driverId = await requireDriver(req, res); if (!driverId) return;
      const routes = await svc.listRoutes(pool, { driverId, date: req.query.date || today(), hideRetired: true });
      res.json({ ok: true, driver_id: driverId, date: req.query.date || today(), routes: decorate(routes) });
    } catch (err) { fail(res, err); }
  });

  // Colectas → En vivo: antes de /:id para que "en-vivo" no se lea como id.
  // Solo lectura de lo ya declarado/confirmado. La conciliación contra un
  // conteo de Current es un flujo aparte (conciliacionService.js, más
  // abajo) -- esta decisión reemplaza la anterior, documentada en el
  // informe "LYNX — Colectas: declaración de cantidades y En vivo", que
  // en su momento quedó deliberadamente sin diseño; el informe "LYNX —
  // Colectas: cierre funcional" la completa.
  router.get("/en-vivo", permit("colectas.ver"), async (req, res) => {
    const date = req.query.date || today();
    // tiendas: pasadas esperadas por cliente y si quedó completo (pasadasService).
    try {
      const routes = await svc.enVivoSummary(pool, date);
      res.json({ ok: true, date, routes, tiendas: await pasadas.tiendasDelDia(pool, date, routes) });
    } catch (err) { fail(res, err); }
  });

  // Detalle consolidado de una tienda (store_id) en la fecha: sus colectas,
  // los hechos de la tienda una sola vez y la línea de tiempo de los tres
  // controles. Solo lectura; mismo permiso que En vivo.
  router.get("/en-vivo/tiendas/:storeId", permit("colectas.ver"), async (req, res) => {
    const storeId = id(req.params.storeId); if (!storeId) return badId(res, "storeId");
    const date = req.query.date || today();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: "fecha inválida: se espera AAAA-MM-DD" });
    try { res.json({ ok: true, tienda: await coord.storeDay(pool, storeId, date) }); } catch (err) { fail(res, err); }
  });

  // Conciliación masiva -- Etapa 2 (reutiliza conc.aprobar() de Etapa 1
  // tal cual, nunca duplica sus reglas). Antes de /:id por el mismo
  // motivo que "en-vivo". body: { fecha } (por jornada) | { route_id }
  // (por recorrido) | { route_stop_ids } (selección explícita) -- una
  // sola de las tres.
  async function resolveCandidateIds(body) {
    if (Array.isArray(body?.route_stop_ids) && body.route_stop_ids.length) {
      const ids = body.route_stop_ids.map((v) => id(v)).filter(Boolean);
      if (ids.length !== body.route_stop_ids.length) throw new svc.RouteError("route_stop_ids inválido", 400);
      return ids;
    }
    if (body?.route_id !== undefined) {
      const routeId = id(body.route_id); if (!routeId) throw new svc.RouteError("route_id inválido", 400);
      return conc.stopsPorRecorrido(pool, routeId);
    }
    if (body?.fecha !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.fecha)) throw new svc.RouteError("fecha inválida: se espera AAAA-MM-DD", 400);
      return conc.stopsPorJornada(pool, body.fecha);
    }
    throw new svc.RouteError("se requiere fecha, route_id o route_stop_ids", 400);
  }

  router.post("/conciliacion/preview", permit("colectas.conciliar"), async (req, res) => {
    try {
      const stopIds = await resolveCandidateIds(req.body);
      res.json({ ok: true, preview: await conc.previewMasivo(pool, stopIds) });
    } catch (err) { fail(res, err); }
  });

  router.post("/conciliacion/confirmar", permit("colectas.conciliar"), async (req, res) => {
    try {
      const stopIds = await resolveCandidateIds(req.body);
      res.json({ ok: true, resultado: await conc.confirmarMasivo(pool, stopIds, { actor: req.user.username }) });
    } catch (err) { fail(res, err); }
  });

  const DETAIL_EXTRA = ["deposito.ver", "deposito.recibir", "deposito.baul"];
  router.get("/by-qr/:token", allowRoles("ADMIN", "DRIVER"), async (req, res) => {
    try {
      const route = await svc.routeByQr(pool, req.params.token);
      if (!route) return res.status(404).json({ ok: false, error: "QR desconocido" });
      // Un ADMIN, lo mismo que para el detalle (GET /:id): el permiso de ver
      // ese tipo de recorrido o uno de Depósito.
      if (req.user.rol !== "DRIVER" && !adminGuard) {
        const view = keysFor(VIEW, route.type ?? null);
        const list = await permissionsOf(req);
        if (![...view, ...DETAIL_EXTRA].some((k) => list.includes(k))) return deny(res, view);
      }
      if (req.user.rol === "DRIVER") {
        const driverId = await requireDriver(req, res); if (!driverId) return;
        if (route.driver_id !== driverId) return res.status(403).json({ ok: false, error: "Este recorrido no está asignado a vos" });
      }
      res.json({ ok: true, route });
    } catch (err) { fail(res, err); }
  });

  // El chofer, el suyo. Un ADMIN, con el permiso de ver ese tipo de recorrido
  // o con uno de Depósito (la recepción abre el detalle de la colecta; se
  // afina cuando Depósito pase a permisos). Antes lo leía cualquier ADMIN.
  router.get("/:id", allowRoles("ADMIN", "DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    try {
      if (req.user.rol !== "DRIVER" && !adminGuard) {
        const { rows } = await pool.query(`SELECT type FROM public.routes WHERE id = $1`, [routeId]);
        const view = keysFor(VIEW, rows[0]?.type ?? null);
        const list = await permissionsOf(req);
        if (![...view, ...DETAIL_EXTRA].some((k) => list.includes(k))) return deny(res, view);
      }
      const route = await svc.getRoute(pool, routeId);
      if (req.user.rol === "DRIVER") {
        const driverId = await requireDriver(req, res); if (!driverId) return;
        if (route.driver_id !== driverId) return res.status(403).json({ ok: false, error: "Este recorrido no está asignado a vos" });
      }
      // GET /v2/routes y /mine ya lo decoran (ver decorate() arriba); a este
      // le faltaba — la pantalla de detalle (web y mobile) no veía si la
      // colecta estaba confirmada, solo la lista.
      res.json({ ok: true, route: decorate([route])[0] });
    } catch (err) { fail(res, err); }
  });

  // Elimina de verdad una colecta que todavía no tuvo actividad (ver
  // svc.deleteRoute). Si ya tuvo, responde 409 con los motivos: se cancela.
  router.delete("/:id", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    return withTx(res, async (client) => {
      const deleted = await svc.deleteRoute(client, routeId, { actor: req.user.username, source: "admin" });
      const notifications = [];
      const userId = await svc.driverUserId(client, deleted.driver_id);
      if (userId) {
        notifications.push({
          userId,
          message: {
            type: "PICKUP_REASSIGNED", recipient: "DRIVER", title: "Ya no tenés esta colecta",
            body: `La colecta #${deleted.id} se eliminó.`,
            data: { routeId: deleted.id, deleted: true },
          },
        });
      }
      return { deleted, notifications };
    });
  });

  router.post("/:id/stops", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    return withTx(res, async (client) => {
      const stopId = await svc.addStop(client, routeId, req.body ?? {}, { actor: req.user.username });
      await svc.markManualEdit(client, routeId);
      return { stop_id: stopId, route: await svc.getRoute(client, routeId) };
    }, 201);
  });

  router.put("/:id/stops/order", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const ids = Array.isArray(req.body?.stop_ids) ? req.body.stop_ids.map(id) : [];
    if (!ids.length || ids.some((x) => x === null)) return res.status(400).json({ ok: false, error: "stop_ids debe ser una lista de ids" });
    return withTx(res, async (client) => {
      const route = await svc.reorderStops(client, routeId, ids, { actor: req.user.username });
      if (route.order_changed) await svc.markManualEdit(client, routeId);
      // Mismo aviso que al sumar paquetes: el chofer ya asignado ve el orden nuevo.
      const notifications = route.order_changed
        ? await svc.driverUpdateNotifications(client, route, { body: `Cambió el orden de las paradas de tu recorrido #${routeId}.`, data: { reordered: true } })
        : [];
      return { route, notifications };
    });
  });

  router.delete("/:id/stops/:stopId", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id), stopId = id(req.params.stopId);
    if (!routeId || !stopId) return badId(res, "id");
    return withTx(res, async (client) => {
      const route = await svc.removeStop(client, routeId, stopId, { actor: req.user.username });
      await svc.markManualEdit(client, routeId);
      // Mismo aviso que al sumar paquetes o reordenar: el chofer ya asignado
      // no sale a buscar una parada que no existe más.
      const notifications = await svc.driverUpdateNotifications(client, route, {
        body: `Se quitó una parada de tu recorrido #${routeId}.`, data: { removed_stop_id: stopId },
      });
      return { route, notifications };
    });
  });

  router.delete("/:id/stops/:stopId/deliveries/:deliveryId", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id), stopId = id(req.params.stopId), deliveryId = id(req.params.deliveryId);
    if (!routeId || !stopId || !deliveryId) return badId(res, "id");
    return withTx(res, async (client) => {
      const route = await svc.detachDelivery(client, routeId, stopId, deliveryId, { actor: req.user.username });
      const notifications = await svc.driverUpdateNotifications(client, route, {
        body: `Se quitó 1 paquete de tu recorrido #${routeId}.`, data: { removed: [deliveryId] },
      });
      return { route, notifications };
    });
  });

  // Ofrecer el recorrido (un paquete o muchos, de una o varias estanterías y
  // depósitos) a uno o más choferes: el mismo mecanismo que el Turbo.
  router.post("/:id/offer", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const b = req.body ?? {};
    return withTx(res, async (client) => offerSvc.offerRoute(client, routeId, {
      driverIds: b.driver_ids, expiresMinutes: b.expires_minutes ?? offerSvc.DEFAULT_EXPIRES_MINUTES, actor: req.user.username, kind: "ADMIN",
    }));
  });

  router.get("/:id/offers", routeGuard(VIEW), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    try {
      res.json({ ok: true, dispatch: await offerSvc.loadDispatch(pool, routeId), offers: await offerSvc.offersOf(pool, routeId) });
    } catch (err) { fail(res, err); }
  });

  // Sumar paquetes a un reparto abierto, por id o escaneando (cualquier
  // etiqueta). Si ya tiene chofer, se le avisa.
  router.post("/:id/deliveries", routeGuard(MANAGE), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const b = req.body ?? {};
    const ids = Array.isArray(b.delivery_ids) ? b.delivery_ids.map(Number) : [];
    try {
      for (const code of Array.isArray(b.codes) ? b.codes : []) {
        ids.push((await scan.resolveScan(pool, code, { allowImport: false, refreshStatus: false })).deliveryId);
      }
    } catch (err) { return fail(res, err); }
    return withTx(res, async (client) => {
      const r = await svc.addDeliveries(client, routeId, ids, { actor: req.user.username });
      const n = r.added.length;
      const notifications = await svc.driverUpdateNotifications(client, r.route, {
        body: `Se ${n === 1 ? "sumó 1 paquete" : `sumaron ${n} paquetes`} a tu recorrido #${routeId}. Escanealos al retirarlos.`,
        data: { added: r.added },
      });
      return { ...r, notifications };
    });
  });

  // Colecta (PICKUP) asignada o reasignada a mano: avisa al chofer nuevo y,
  // si había otro, le avisa que la perdió. Reparto y Turbo no cambian de
  // comportamiento acá (siguen sin aviso en esta asignación directa; el
  // reparto se ofrece, el turbo tiene su propio despacho). Ver informe
  // "LYNX — auditoría final colectas", Etapa 1.
  // Colecta habitual de hoy o de mañana (10-nov): un solo aviso, el de la
  // confirmación (ROUTE_CONFIRMATION por notifyRoute → claimAndNotify, después
  // del COMMIT). Antes salía PICKUP_ASSIGNED y al minuto el job mandaba la
  // confirmación. Si el proveedor falla, el aviso queda pendiente
  // (driver_notified_at NULL) y lo reintentan los jobs de colectas. Una
  // eventual, o una habitual de más adelante, sigue con PICKUP_ASSIGNED.
  router.put("/:id/driver", routeGuard(ASSIGN), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const raw = req.body?.driver_id;
    const driverId = raw === null || raw === undefined ? null : id(raw);
    if (raw !== null && raw !== undefined && driverId === null) return badId(res, "driver_id");
    let confirmAfterCommit = null;
    const result = await withTx(res, async (client) => {
      const before = await svc.loadRoute(client, routeId);
      const previousDriverId = before.driver_id;
      const route = await svc.assignDriver(client, routeId, driverId, { actor: req.user.username });
      const notice = await pickupAssignmentNotices(client, route, previousDriverId, driverId);
      confirmAfterCommit = notice.confirmAfterCommit;
      const notifications = notice.notifications;
      return { route, notifications };
    });
    if (confirmAfterCommit && res.statusCode === 200 && notify) {
      try { await tpl.notifyRoute(pool, confirmAfterCommit, { notify }); }
      catch (err) { console.error("❌ /v2/routes driver (aviso de confirmación):", err?.message ?? err); }
    }
    return result;
  });

  router.put("/:id/expected-count", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    return withTx(res, async (client) => ({ route: await svc.setExpectedCount(client, routeId, Number(req.body?.load_expected_count)) }));
  });

  router.put("/:id/status", routeGuard(MANAGE), (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    return withTx(res, async (client) => ({ route: await svc.transitionRoute(client, routeId, String(req.body?.status ?? ""), { actor: req.user.username, source: "admin" }) }));
  });

  // Pide confirmación de un solo recorrido (el de la fecha operativa
  // elegida en pantalla) -- no toca otros días ni la asignación habitual.
  // El reseteo va en transacción propia; el aviso corre aparte, después del
  // commit, con el mismo mecanismo que ya usa el resto del módulo
  // (claimAndNotify vía notifyRoute, su propia transacción con SKIP LOCKED).
  router.post("/:id/request-confirmation", routeGuard(MANAGE), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    // Pedido repetido (ver requestConfirmation): 409 con el motivo, sin
    // tocar nada ni volver a avisar.
    let justRequested = false;
    const result = await withTx(res, async (client) => {
      const out = await tpl.requestConfirmation(client, [routeId], { actor: req.user.username, minIntervalSeconds: CONFIRMATION_REQUEST_MIN_SECONDS });
      const dup = out.skipped.find((x) => x.code === "JUST_REQUESTED");
      if (dup) { justRequested = true; throw new svc.RouteError(`A este chofer ${dup.reason}. Esperá un minuto antes de volver a pedirla.`, 409); }
      return out;
    });
    if (res.statusCode === 200 && !justRequested && notify) {
      try { await tpl.notifyRoute(pool, routeId, { notify }); }
      catch (err) { console.error("❌ /v2/routes request-confirmation (aviso):", err?.message ?? err); }
    }
    return result;
  });

  /* ---------- chofer ---------- */

  router.put("/:id/confirm-load", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => {
      const r = await svc.confirmLoad(client, routeId, Number(req.body?.load_confirmed_count), { actor: req.user.username, driverId });
      return { loaded: r.ok, discrepancy: r.discrepancy, route: r.route };
    });
  });

  // ¿Puede hacer la ronda? Se contesta desde la app la noche anterior.
  router.put("/:id/confirmation", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({
      route: await tpl.setConfirmation(client, routeId, { driverId, response: req.body?.response, actor: req.user.username, notifyAdmins }),
    }));
  });

  const driverRouteTransition = (to) => async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({ route: await svc.transitionRoute(client, routeId, to, { actor: req.user.username, source: "driver_app", driverId }) }));
  };
  router.put("/:id/start", allowRoles("DRIVER"), driverRouteTransition("IN_PROGRESS"));
  router.put("/:id/complete", allowRoles("DRIVER"), driverRouteTransition("COMPLETED"));

  // Ruteador del chofer (ver routePlanService): lugares, propuesta y guardar.
  router.get("/:id/plan/places", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    try { res.json({ ok: true, ...(await plan.places(pool, routeId, driverId)) }); } catch (err) { fail(res, err); }
  });
  router.post("/:id/plan/preview", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    try { res.json({ ok: true, ...(await plan.preview(pool, routeId, driverId, req.body ?? {})) }); } catch (err) { fail(res, err); }
  });
  // El trazado para el mapa del chofer: solo su recorrido y con los puntos del
  // servidor. /street/shape y /street/matrix siguen siendo del panel (db_access).
  router.get("/:id/plan/shape", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    try { res.json({ ok: true, ...(await plan.shape(pool, routeId, driverId)) }); } catch (err) { fail(res, err); }
  });
  router.post("/:id/plan/shape-preview", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    const stopIds = req.body?.stop_ids ?? [];
    try { res.json({ ok: true, ...(await plan.shape(pool, routeId, driverId, { stopIds })) }); } catch (err) { fail(res, err); }
  });
  router.put("/:id/stops/driver-order", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({ route: await plan.saveDriverOrder(client, routeId, driverId, req.body ?? {}) }));
  });

  const driverStopTransition = (to) => async (req, res) => {
    const stopId = id(req.params.stopId); if (!stopId) return badId(res, "stopId");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({ stop: await svc.transitionStop(client, stopId, to, { actor: req.user.username, driverId, notes: req.body?.notes ?? null }) }));
  };
  router.put("/:id/stops/:stopId/arrive", allowRoles("DRIVER"), driverStopTransition("ARRIVED"));
  router.put("/:id/stops/:stopId/done", allowRoles("DRIVER"), driverStopTransition("DONE"));
  router.put("/:id/stops/:stopId/skip", allowRoles("DRIVER"), driverStopTransition("SKIPPED"));
  // Observación del chofer en la parada (driver_notes), sin tocar el estado ni `notes`.
  router.put("/:id/stops/:stopId/notes", allowRoles("DRIVER"), async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const stopId = id(req.params.stopId); if (!stopId) return badId(res, "stopId");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({
      stop: await svc.saveDriverNotes(client, routeId, stopId, req.body?.notes ?? null, { actor: req.user.username, driverId }),
    }));
  });

  router.put("/:id/stops/:stopId/store-ready", allowRoles("DRIVER"), async (req, res) => {
    const stopId = id(req.params.stopId); if (!stopId) return badId(res, "stopId");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({ stop: await svc.markStoreReady(client, stopId, { driverId }) }));
  });

  // Control 1 · cantidad retirada de esta parada (PICKUP). Un solo contrato
  // para Mobile (chofer, source MOBILE) y Web (coordinación, source WEB):
  //   { count: entero >= 0, expected_count?: número | null, motivo?: texto }
  // expected_count: lo que la pantalla tenía a la vista (si cambió, 409
  // DECLARATION_CHANGED con `current`). Mobile puede seguir mandando solo
  // { count }. Coordinación = perfil COORDINADOR o ADMIN_TOTAL.
  const coordinacion = permit("colectas.conciliar");
  const driverOrCoordinacion = (req, res, next) => (req.user?.rol === "DRIVER" ? next() : coordinacion(req, res, next));
  router.put("/:id/stops/:stopId/declare-count", allowRoles("DRIVER", "ADMIN"), driverOrCoordinacion, async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const stopId = id(req.params.stopId); if (!stopId) return badId(res, "stopId");
    const count = Number(req.body?.count);
    if (!Number.isInteger(count) || count < 0) return res.status(400).json({ ok: false, error: "count debe ser un entero >= 0" });
    let expectedCount;
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "expected_count")) {
      const e = req.body.expected_count;
      if (e !== null && !(Number.isInteger(e) && e >= 0)) return res.status(400).json({ ok: false, error: "expected_count debe ser null o un entero >= 0" });
      expectedCount = e;
    }
    const opts = { routeId, actor: req.user.username, userId: req.user.id ?? null, expectedCount, motivo: req.body?.motivo ?? null };
    if (req.user.rol === "DRIVER") {
      const driverId = await requireDriver(req, res); if (!driverId) return;
      return withTx(res, async (client) => ({ stop: await svc.declareStopCount(client, stopId, count, { ...opts, driverId, source: "MOBILE" }) }));
    }
    return withTx(res, async (client) => ({ stop: await svc.declareStopCount(client, stopId, count, { ...opts, source: "WEB" }) }));
  });

  // Corrección guiada (coordinación): anular la conciliación y/o reabrir la
  // recepción solo si se pide explícitamente, corregir y opcionalmente volver
  // a aprobar, todo en una transacción (ver coordinacionService.js).
  router.post("/:id/stops/:stopId/declaracion/corregir", coordinacion, async (req, res) => {
    const routeId = id(req.params.id); if (!routeId) return badId(res, "id");
    const stopId = id(req.params.stopId); if (!stopId) return badId(res, "stopId");
    const b = req.body ?? {};
    if (!Number.isInteger(b.count) || b.count < 0) return res.status(400).json({ ok: false, error: "count debe ser un entero >= 0" });
    if (!Number.isInteger(b.expected_count)) return res.status(400).json({ ok: false, error: "expected_count requerido" });
    return withTx(res, async (client) => coord.corregirDeclaracion(client, stopId, {
      routeId, count: b.count, expectedCount: b.expected_count, motivo: b.motivo,
      anularConciliacion: b.anular_conciliacion === true, reabrirRecepcion: b.reabrir_recepcion === true, reaprobar: b.reaprobar === true,
      actor: req.user.username, userId: req.user.id ?? null,
    }));
  });

  router.get("/:id/stops/:stopId/declaraciones", coordinacion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    try {
      await stopOfRoute(pool, p.routeId, p.stopId);
      res.json({ ok: true, history: await svc.declarationHistory(pool, p.stopId) });
    } catch (err) { fail(res, err); }
  });

  // Control 3 · recepción física de la parada (ver receptionService.js). La
  // recepción en sí es POST /v2/warehouse/receive; acá se consulta lo
  // atribuido, se cierra/reabre y coordinación corrige atribuciones.
  //   GET  /:id/stops/:stopId/recepcion               contadores, paquetes, sin atribuir, historial
  //   POST /:id/stops/:stopId/recepcion/cerrar        { observacion? } (obligatoria si hay diferencia)
  //   POST /:id/stops/:stopId/recepcion/reabrir       { motivo }
  //   POST /:id/stops/:stopId/recepcion/atribuir      { delivery_ids, motivo }
  //   POST /:id/stops/:stopId/recepcion/desatribuir   { delivery_id, motivo }
  const recepcion = permit("colectas.recibir");
  async function stopOfRoute(db, routeId, stopId) {
    const { rows } = await db.query(`SELECT route_id::int AS route_id FROM public.route_stops WHERE id = $1`, [stopId]);
    if (!rows.length || rows[0].route_id !== routeId) throw new svc.RouteError("la parada no pertenece a este recorrido", 404);
  }
  // Quien está limitado a su depósito (Picker, o con depósito asignado y sin
  // administrar depósitos) recibe solo las colectas que van a ese depósito.
  // Una colecta sin destino cargado sigue abierta, como siempre (auditoría
  // 19-nov, RUT-09).
  async function assertColectaDeMiDeposito(db, req, routeId) {
    const mine = await resolvePickerWarehouseId(req);
    if (!mine) return;
    const { rows } = await db.query(`SELECT warehouse_id::int AS warehouse_id FROM public.routes WHERE id = $1`, [routeId]);
    const destino = rows[0]?.warehouse_id ?? null;
    if (destino !== null && destino !== mine) throw new svc.RouteError("esa colecta va a otro depósito", 403);
  }
  const ids = (req, res) => {
    const routeId = id(req.params.id); if (!routeId) { badId(res, "id"); return null; }
    const stopId = id(req.params.stopId); if (!stopId) { badId(res, "stopId"); return null; }
    return { routeId, stopId };
  };

  const optInt = (v) => (v === undefined || v === null || v === "" ? null : Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : NaN);
  router.get("/:id/stops/:stopId/recepcion", recepcion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const limit = optInt(req.query.limit); const offset = optInt(req.query.offset);
    if (Number.isNaN(limit) || Number.isNaN(offset)) return res.status(400).json({ ok: false, error: "limit/offset inválidos" });
    try {
      await stopOfRoute(pool, p.routeId, p.stopId);
      await assertColectaDeMiDeposito(pool, req, p.routeId);
      res.json({ ok: true, reception: await recep.getReception(pool, p.stopId, { limit: limit ?? undefined, offset: offset ?? undefined }) });
    } catch (err) { fail(res, err); }
  });
  // Confirmación explícita de finalización. recibido_esperado (opcional) =
  // lo que veía quien confirma; si cambió, 409 RECEPTION_CHANGED.
  router.post("/:id/stops/:stopId/recepcion/cerrar", recepcion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const recibidoEsperado = optInt(req.body?.recibido_esperado);
    if (Number.isNaN(recibidoEsperado)) return res.status(400).json({ ok: false, error: "recibido_esperado inválido" });
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      await assertColectaDeMiDeposito(client, req, p.routeId);
      return { reception: await recep.closeReception(client, p.stopId, { actor: req.user.username, observacion: req.body?.observacion ?? null, recibidoEsperado }) };
    });
  });
  // Atribución en bloque de los sin atribuir (solo coordinación): vista previa
  // de solo lectura y confirmación con { esperado, huella, motivo }.
  router.get("/:id/stops/:stopId/recepcion/atribuir-todos", coordinacion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    try {
      await stopOfRoute(pool, p.routeId, p.stopId);
      res.json({ ok: true, preview: await recep.previewBulkAttribution(pool, p.stopId) });
    } catch (err) { fail(res, err); }
  });
  router.post("/:id/stops/:stopId/recepcion/atribuir-todos", coordinacion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const esperado = optInt(req.body?.esperado);
    if (!esperado) return res.status(400).json({ ok: false, error: "esperado requerido (la cantidad de la vista previa)" });
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { resultado: await recep.attributeAllUnattributed(client, p.stopId, { esperado, huella: req.body?.huella, motivo: req.body?.motivo, actor: req.user.username }) };
    });
  });
  router.post("/:id/stops/:stopId/recepcion/reabrir", coordinacion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { reception: await recep.reopenReception(client, p.stopId, { actor: req.user.username, motivo: req.body?.motivo }) };
    });
  });
  router.post("/:id/stops/:stopId/recepcion/atribuir", coordinacion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const list = Array.isArray(req.body?.delivery_ids) ? req.body.delivery_ids.map((v) => id(v)) : null;
    if (!list || !list.length || list.some((v) => !v)) return res.status(400).json({ ok: false, error: "delivery_ids inválido" });
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { resultado: await recep.attributeManual(client, p.stopId, { deliveryIds: list, motivo: req.body?.motivo, actor: req.user.username }) };
    });
  });
  router.post("/:id/stops/:stopId/recepcion/desatribuir", coordinacion, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const deliveryId = id(req.body?.delivery_id); if (!deliveryId) return badId(res, "delivery_id");
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { resultado: await recep.unattribute(client, p.stopId, { deliveryId, motivo: req.body?.motivo, actor: req.user.username }) };
    });
  });

  // Conciliación administrativa contra Current -- Etapa 1 (solo
  // individual; ver informe "LYNX — Colectas: cierre funcional"). Mismo
  // perfil que Reportes Operativos, nunca una capacidad booleana nueva.
  // Toda acción de conciliación verifica que la parada sea de la colecta de
  // la URL (stopOfRoute, el mismo chequeo que recepción). expected_declared
  // (opcional) = la cantidad declarada que veía el coordinador: el servicio la
  // compara con la fila ya bloqueada; si cambió, 409 DECLARATION_CHANGED.
  const conciliador = permit("colectas.conciliar");
  const expectedDeclared = (req, res) => {
    const v = optInt(req.body?.expected_declared);
    if (Number.isNaN(v)) { res.status(400).json({ ok: false, error: "expected_declared inválido" }); return NaN; }
    return v;
  };
  router.get("/:id/stops/:stopId/conciliacion", conciliador, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    try {
      await stopOfRoute(pool, p.routeId, p.stopId);
      res.json({ ok: true, reconciliation: await conc.getReconciliation(pool, p.stopId) });
    } catch (err) { fail(res, err); }
  });

  router.post("/:id/stops/:stopId/conciliacion/aprobar", conciliador, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const expected = expectedDeclared(req, res); if (Number.isNaN(expected)) return;
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { reconciliation: await conc.aprobar(client, p.stopId, { actor: req.user.username, expectedDeclared: expected }) };
    });
  });

  router.post("/:id/stops/:stopId/conciliacion/diferencia", conciliador, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    const expected = expectedDeclared(req, res); if (Number.isNaN(expected)) return;
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { reconciliation: await conc.marcarDiferencia(client, p.stopId, { actor: req.user.username, observacion: req.body?.observacion, expectedDeclared: expected }) };
    });
  });

  router.post("/:id/stops/:stopId/conciliacion/anular", conciliador, async (req, res) => {
    const p = ids(req, res); if (!p) return;
    return withTx(res, async (client) => {
      await stopOfRoute(client, p.routeId, p.stopId);
      return { reconciliation: await conc.anular(client, p.stopId, { actor: req.user.username, motivo: req.body?.motivo }) };
    });
  });

  router.post("/:id/stops/:stopId/outcomes", allowRoles("DRIVER"), async (req, res) => {
    const stopId = id(req.params.stopId), deliveryId = id(req.body?.delivery_id);
    if (!stopId) return badId(res, "stopId");
    if (!deliveryId) return badId(res, "delivery_id");
    const driverId = await requireDriver(req, res); if (!driverId) return;
    return withTx(res, async (client) => ({
      stop: await svc.recordOutcome(client, stopId, deliveryId, String(req.body?.outcome ?? ""), {
        actor: req.user.username, driverId, notes: req.body?.notes ?? null,
        declaration: {
          payment_method: req.body?.payment_method, collected_amount: req.body?.collected_amount,
          closure: req.body?.closure, return_item: req.body?.return_item,
        },
      }),
    }));
  });

  router.get("/:id/stops/:stopId/pending", allowRoles("ADMIN", "DRIVER"), async (req, res) => {
    const stopId = id(req.params.stopId); if (!stopId) return badId(res, "stopId");
    try {
      const stop = await svc.getStop(pool, stopId);
      if (!stop) return res.status(404).json({ ok: false, error: "Parada inexistente" });
      if (stop.type !== "PICKUP") return res.status(400).json({ ok: false, error: "Solo una parada de retiro tiene envíos pendientes" });
      if (req.user.rol !== "DRIVER" && !adminGuard) {
        const pend = ["colectas.ver", "colectas.recibir", "deposito.recibir"];
        if (!(await permissionsOf(req)).some((k) => pend.includes(k))) return deny(res, pend);
      }
      if (req.user.rol === "DRIVER") {
        const driverId = await requireDriver(req, res); if (!driverId) return;
        const route = await svc.getRoute(pool, stop.route_id);
        if (route.driver_id !== driverId) return res.status(403).json({ ok: false, error: "Este recorrido no está asignado a vos" });
      }
      // Origen Store: pendientes por ENTERED en la tienda (como siempre).
      // Origen Dropoff (PR 6): pendientes por custodia física real -- misma
      // noción que opsService.currentCustodyWarehouseId(), nunca por lo que
      // diga la ficha del Warehouse.
      if (stop.store_id) {
        return res.json({ ok: true, store_id: stop.store_id, deliveries: await svc.pendingAtStore(pool, stop.store_id) });
      }
      res.json({ ok: true, warehouse_id: stop.warehouse_id, deliveries: await svc.pendingAtWarehouse(pool, stop.warehouse_id) });
    } catch (err) { fail(res, err); }
  });

  return router;
}

module.exports = createRouter({ pool: require("../../config/database").pool, notifyAdmins: require("../../utils/notify").NotifyAllAdmins, notify: require("../../utils/notify").NotifyUser });
module.exports.createRouter = createRouter;