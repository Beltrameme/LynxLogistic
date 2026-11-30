// El chofer escanea y se lleva: escanear un paquete (o el QR de una
// estantería y confirmar el conjunto) equivale a ACEPTARLO y RETIRARLO
// (Nico, 18-oct: «El escaneo iniciado por el propio driver puede equivaler a
// aceptar y retirar. No agreguemos pasos obligatorios innecesarios»).
//
// Lo escaneado va a un recorrido de reparto del chofer, del día, armado por
// escaneo (route_dispatches.kind = 'SCAN'): si no tiene uno abierto, se crea.
// El chofer no tiene depósito: puede retirar de cualquiera, y cada paquete
// registra de cuál salió (route_stop_deliveries.load_warehouse_id).
//
// Escanear es la evidencia de retiro: el paquete queda «cargado»
// (loaded_at) y sale de la estantería. El recorrido armado así queda LOADED
// sin pedir el conteo del depósito (el chofer escaneó cada uno).
//
// Reemplaza a «Asignarme» (PUT /v2/deliveries/self-assign), que escribía
// deliveries.driver_id y nunca funcionó.

const routeSvc = require("./routeService");
const ops = require("../delivery/opsService");
const shelves = require("../warehouse/shelfService");

class ClaimError extends Error {
  constructor(message, statusCode = 409, code = undefined, details = {}) {
    super(message);
    this.name = "ClaimError";
    this.statusCode = statusCode;
    if (code) this.code = code;
    Object.assign(this, details);
  }
}

// La fecha operativa es la de Buenos Aires, no la del servidor (que corre en UTC).
const { todayAr } = require("../utils/argentina");

// Desde dónde se puede retirar: lo que está en un depósito. NOT_DELIVERED
// solo si es del mismo chofer (reintento): un paquete en manos de otro
// chofer pasa primero por el depósito.
const CLAIMABLE = new Set([ops.OPS.ARRIVED_WAREHOUSE, ops.OPS.SHELVED, ops.OPS.NOT_DELIVERED]);

async function openRouteOf(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT r.id::int AS route_id, r.status, r.driver_id::int AS driver_id, r.type, rsd.id::int AS rsd_id,
            rsd.loaded_at, rs.id::int AS stop_id
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE rsd.delivery_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL
        AND r.status NOT IN ('COMPLETED','CANCELLED')
      ORDER BY r.id DESC LIMIT 1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// El recorrido abierto del día que el chofer armó escaneando ($1 chofer, $2 fecha).
const OPEN_SCAN_ROUTE =
  `SELECT r.id::int AS id FROM public.routes r
     JOIN public.route_dispatches d ON d.route_id = r.id AND d.kind = 'SCAN'
    WHERE r.driver_id = $1 AND r.type = 'DELIVERY' AND r.scheduled_date = $2::date
      AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS')
    ORDER BY r.id DESC LIMIT 1`;

// Los repartos abiertos del día del chofer ($1 chofer, $2 fecha): se traban
// antes que el envío (orden recorrido → envío), porque un paquete puede ir a
// cualquiera de ellos (el de escaneo o, al retomar uno del Baúl, otro suyo).
const OPEN_DELIVERY_ROUTES =
  `SELECT r.id FROM public.routes r
    WHERE r.driver_id = $1 AND r.type = 'DELIVERY' AND r.scheduled_date = $2::date
      AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS')
    ORDER BY r.id`;

// Retomar un paquete del propio Baúl (10-nov): el chofer lo tiene en la mano
// (NOT_DELIVERED de un recorrido suyo, p. ej. cerrado a la medianoche), así
// que no pasa por el depósito. Va a un reparto suyo de hoy que esté abierto
// (primero el que está en la calle, después el de escaneo, después el más
// nuevo) o, si no tiene, al de escaneo de siempre (scanRouteFor lo crea).
// Espera el candado del chofer ya tomado.
async function resumeRouteFor(db, driverId, { actor, now }) {
  const { rows } = await db.query(
    `SELECT r.id::int AS id FROM public.routes r
       LEFT JOIN public.route_dispatches d ON d.route_id = r.id AND d.kind = 'SCAN'
      WHERE r.driver_id = $1 AND r.type = 'DELIVERY' AND r.scheduled_date = $2::date
        AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS')
      ORDER BY (r.status = 'IN_PROGRESS') DESC, (d.route_id IS NOT NULL) DESC, r.id DESC
      LIMIT 1`,
    [driverId, todayAr(now)]
  );
  if (rows.length) return { routeId: rows[0].id, created: false };
  return scanRouteFor(db, driverId, { actor, now });
}

// Recorrido del día armado por escaneo, o uno nuevo. Un candado por chofer
// evita que dos escaneos simultáneos creen dos recorridos.
async function scanRouteFor(db, driverId, { actor, now }) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('lynx-scan-route'), $1)`, [driverId]);
  const date = todayAr(now);
  const { rows } = await db.query(OPEN_SCAN_ROUTE, [driverId, date]);
  if (rows.length) return { routeId: rows[0].id, created: false };
  const route = await routeSvc.createRoute(db, {
    type: "DELIVERY", scheduled_date: date, created_by: actor, notes: "Armado por escaneo del chofer",
  });
  await db.query(
    `INSERT INTO public.route_dispatches (route_id, kind, status, offered_by, created_at, updated_at) VALUES ($1, 'SCAN', 'ASSIGNED', $2, $3, $3)`,
    [route.id, actor, now]
  );
  await routeSvc.assignDriver(db, route.id, driverId, { actor });
  return { routeId: route.id, created: true };
}

// Marca el paquete como retirado por el chofer: sale de la estantería (toda
// salida física la limpia) y queda de qué depósito salió.
async function markLoaded(db, { rsdId, deliveryId, actor, warehouseId, now }) {
  await db.query(
    `UPDATE public.route_stop_deliveries SET loaded_at = COALESCE(loaded_at, $2), loaded_by = COALESCE(loaded_by, $3),
            load_warehouse_id = COALESCE(load_warehouse_id, $4)
      WHERE id = $1`,
    [rsdId, now, actor, warehouseId]
  );
  await db.query(`UPDATE public.delivery_status SET shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);
}

// Si el chofer escaneó TODOS los paquetes del recorrido, la carga está
// confirmada paquete por paquete: no hace falta el conteo del depósito ni el
// del chofer. Queda LOADED, listo para salir. (Un recorrido armado por
// escaneo siempre cumple esto; uno ofrecido, cuando terminó de retirar.)
async function syncLoadFromScans(db, routeId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n, count(rsd.loaded_at)::int AS loaded
       FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY' AND rsd.released_at IS NULL`,
    [routeId]
  );
  const { n, loaded } = rows[0];
  if (!n || loaded !== n) return false;
  await db.query(
    `UPDATE public.routes SET load_expected_count = $2, load_confirmed_count = $2,
            status = CASE WHEN status = 'ASSIGNED' THEN 'LOADED' ELSE status END, updated_at = NOW()
      WHERE id = $1 AND status IN ('ASSIGNED','LOADED')`,
    [routeId, n]
  );
  return true;
}

// Un paquete. `db` = transacción abierta. Devuelve { route, delivery_id, result }
// con result = 'claimed' (nuevo) | 'resumed' (retomado de su propio Baúl, sin
// pasar por el depósito) | 'loaded' (ya era suyo, ahora retirado) |
// 'already' (ya lo tenía retirado). Con `withRoute: false` devuelve
// `route_id` en vez del recorrido completo (el retiro de una estantería lo
// arma una sola vez al final).
async function claimDelivery(db, { driverId, deliveryId, actor = null, now = new Date() }, { withRoute = true } = {}) {
  const done = async (routeId, result) => (withRoute
    ? { route: await routeSvc.getRoute(db, routeId), delivery_id: deliveryId, result }
    : { route_id: routeId, delivery_id: deliveryId, result });
  // Orden de candados de los recorridos: recorrido → parada → envío. Iniciar
  // o cancelar el recorrido traban en ese orden; trabar acá primero el envío
  // hacía deadlock si el chofer escaneaba un paquete de su recorrido mientras
  // lo iniciaba. El recorrido se lee sin candado, se traba, y con el envío ya
  // trabado se vuelve a mirar (pudo cerrarse o liberarse en el medio).
  const seen = await openRouteOf(db, deliveryId);
  const seenNow = seen && (await db.query(`SELECT status FROM public.routes WHERE id = $1 FOR UPDATE`, [seen.route_id])).rows[0];
  if (!seen || ["COMPLETED", "CANCELLED"].includes(seenNow?.status)) {
    // Paquete nuevo: va a un reparto del chofer (el de escaneo o, si lo retoma
    // del Baúl, otro suyo de hoy), que se traban antes que el envío (con el
    // candado del chofer, el mismo que toma scanRouteFor). Trabando el envío
    // primero, «Sumar paquetes» del panel a ese recorrido con el mismo paquete
    // hacía deadlock. También si su recorrido se cerró mientras se escaneaba
    // (el cierre de medianoche): entonces se retoma del Baúl.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('lynx-scan-route'), $1)`, [driverId]);
    await db.query(`${OPEN_DELIVERY_ROUTES} FOR UPDATE OF r`, [driverId, todayAr(now)]);
  }
  const st = await db.query(
    `SELECT ops_status, shelf_id::int AS shelf_id FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
    [deliveryId]
  );
  if (!st.rows.length) throw new ClaimError(`El envío ${deliveryId} no tiene estado en Lynx`, 404, "NOT_FOUND");
  const status = st.rows[0].ops_status;
  const custody = await ops.currentCustodyWarehouseId(db, deliveryId);

  const open = await openRouteOf(db, deliveryId);
  if (open && open.route_id !== seen?.route_id) {
    throw new ClaimError("El paquete cambió de recorrido mientras se escaneaba: escanealo de nuevo", 409, "RETRY", { route_id: open.route_id });
  }
  if (open) {
    if (open.driver_id !== driverId) {
      const who = open.driver_id ? "asignado a otro chofer" : "reservado para otro recorrido";
      throw new ClaimError(`Este paquete está ${who} (recorrido #${open.route_id}). Si te lo tenés que llevar, pedíselo al coordinador.`, 409, "RESERVED", { route_id: open.route_id });
    }
    // Ya es suyo (se lo ofrecieron, o lo agregaron a su recorrido): escanearlo
    // es retirarlo.
    if (open.loaded_at) return done(open.route_id, "already");
    await markLoaded(db, { rsdId: open.rsd_id, deliveryId, actor, warehouseId: custody, now });
    if (open.status === "IN_PROGRESS" && status === ops.OPS.ASSIGNED_TO_ROUTE) {
      await ops.transition(db, deliveryId, ops.OPS.OUT_FOR_DELIVERY, { source: "driver_app", actor, routeId: open.route_id, routeStopId: open.stop_id, notes: "retirado por escaneo del chofer" });
    }
    await syncLoadFromScans(db, open.route_id);
    return done(open.route_id, "loaded");
  }

  if (ops.TERMINAL.has(status)) throw new ClaimError(`El envío está ${status === "DELIVERED" ? "entregado" : "cancelado"}: no sale a reparto`, 409, "CLOSED", { ops_status: status });
  if (!CLAIMABLE.has(status)) {
    throw new ClaimError(`El envío todavía no está en un depósito (${status}): primero lo tiene que recibir un picker`, 409, "NOT_IN_WAREHOUSE", { ops_status: status });
  }
  if (status === ops.OPS.NOT_DELIVERED && (await ops.holderDriverId(db, deliveryId)) !== driverId) {
    throw new ClaimError("Este paquete lo tiene otro chofer: tiene que pasar por el depósito antes de volver a salir", 409, "HELD_BY_DRIVER", { ops_status: status });
  }

  // Un no entregado que es suyo (lo dice el chequeo de arriba): lo retoma de
  // su Baúl, a un reparto suyo de hoy. Lo demás va al recorrido de escaneo.
  const resumed = status === ops.OPS.NOT_DELIVERED;
  const { routeId } = resumed ? await resumeRouteFor(db, driverId, { actor, now }) : await scanRouteFor(db, driverId, { actor, now });
  const route = await routeSvc.loadRoute(db, routeId, { lock: true });
  const stopId = await routeSvc.addStop(db, routeId, { type: "DELIVERY", delivery_ids: [deliveryId], notes: resumed ? "retomado del Baúl por el chofer" : "escaneado por el chofer" }, { actor, allowOpen: true });
  const rsd = await db.query(`SELECT id::int AS id FROM public.route_stop_deliveries WHERE route_stop_id = $1 AND delivery_id = $2`, [stopId, deliveryId]);
  await markLoaded(db, { rsdId: rsd.rows[0].id, deliveryId, actor, warehouseId: custody, now });
  if (route.status === "IN_PROGRESS") {
    await ops.transition(db, deliveryId, ops.OPS.OUT_FOR_DELIVERY, { source: "driver_app", actor, routeId, routeStopId: stopId, notes: "retirado por escaneo del chofer" });
  }
  await syncLoadFromScans(db, routeId);
  return done(routeId, resumed ? "resumed" : "claimed");
}

/* ---------- QR de estantería ---------- */

// Qué hay en la estantería y qué se puede llevar el chofer. No escribe nada.
async function shelfPreview(db, { driverId, shelfToken }) {
  const sh = await db.query(
    `SELECT s.id::int AS id, s.code, s.name, s.active, s.warehouse_id::int AS warehouse_id, w.name AS warehouse_name
       FROM public.warehouse_shelves s JOIN public.warehouses w ON w.id = s.warehouse_id
      WHERE s.qr_token::text = $1`,
    [shelfToken]
  );
  if (!sh.rows.length) throw new ClaimError("Esa estantería no existe", 404, "SHELF_NOT_FOUND");
  const shelf = sh.rows[0];
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking::text AS tracking, d.lynx_code, d.nombre_destinatario AS receiver, d.direccion,
            COALESCE(d.postal_code_norm, d.codigo_postal) AS postal_code, d.is_turbo, ds.ops_status,
            o.route_id::int AS open_route_id, o.driver_id::int AS open_route_driver_id
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
       LEFT JOIN LATERAL (
         SELECT r.id AS route_id, r.driver_id FROM public.route_stop_deliveries rsd
           JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
           JOIN public.routes r ON r.id = rs.route_id
          WHERE rsd.delivery_id = d.id AND rsd.outcome IS NULL AND rsd.released_at IS NULL
            AND r.status NOT IN ('COMPLETED','CANCELLED')
          LIMIT 1) o ON true
      WHERE ds.shelf_id = $1
      ORDER BY d.id`,
    [shelf.id]
  );
  const eligible = [];
  const excluded = [];
  for (const d of rows) {
    let reason = null;
    if (ops.TERMINAL.has(d.ops_status)) reason = d.ops_status === "DELIVERED" ? "Entregado" : "Cancelado: va a devoluciones";
    else if (d.open_route_id && d.open_route_driver_id !== driverId) reason = `Reservado en el recorrido #${d.open_route_id}`;
    else if (!d.open_route_id && !CLAIMABLE.has(d.ops_status)) reason = `Estado ${d.ops_status}`;
    const item = { id: d.id, tracking: d.tracking, lynx_code: d.lynx_code, receiver: d.receiver, direccion: d.direccion, postal_code: d.postal_code, is_turbo: !!d.is_turbo };
    if (reason) excluded.push({ ...item, reason }); else eligible.push(item);
  }
  return {
    shelf: { id: shelf.id, code: shelf.code, name: shelf.name, active: shelf.active, warehouse_id: shelf.warehouse_id, warehouse_name: shelf.warehouse_name },
    eligible, excluded,
  };
}

// Confirmar el conjunto: el chofer se lleva los que eligió de la lista (por
// defecto, todos los que puede). Lo que cambió entre la vista y la
// confirmación (otro lo tomó) se informa sin frenar el resto.
async function shelfClaim(db, { driverId, shelfToken, deliveryIds = null, actor = null, now = new Date() }) {
  const preview = await shelfPreview(db, { driverId, shelfToken });
  if (!preview.shelf.active) throw new ClaimError(`La estantería ${preview.shelf.code} está desactivada`, 409, "SHELF_INACTIVE");
  const allowed = new Map(preview.eligible.map((d) => [d.id, d]));
  const wanted = Array.isArray(deliveryIds) && deliveryIds.length ? [...new Set(deliveryIds.map(Number))] : [...allowed.keys()];
  const claimed = [];
  const skipped = [];
  let routeId = null;
  for (const id of wanted) {
    if (!allowed.has(id)) {
      const ex = preview.excluded.find((e) => e.id === id);
      skipped.push({ id, reason: ex ? ex.reason : "No está en esta estantería" });
      continue;
    }
    await db.query(`SAVEPOINT shelf_claim`);
    try {
      const r = await claimDelivery(db, { driverId, deliveryId: id, actor, now }, { withRoute: false });
      await db.query(`RELEASE SAVEPOINT shelf_claim`);
      routeId = r.route_id;
      claimed.push({ id, result: r.result });
    } catch (err) {
      await db.query(`ROLLBACK TO SAVEPOINT shelf_claim`);
      if (!(err instanceof ClaimError || err instanceof routeSvc.RouteError || err instanceof ops.OpsTransitionError)) throw err;
      skipped.push({ id, reason: err.message });
    }
  }
  if (!claimed.length) throw new ClaimError("No había nada para llevarse de esta estantería", 409, "NOTHING_TO_CLAIM", { skipped });
  // El recorrido una sola vez, ya con todo lo retirado: armarlo por cada
  // paquete crecía con el cuadrado (ver getRoute).
  const route = await routeSvc.getRoute(db, routeId);
  return { shelf: preview.shelf, route, claimed, skipped };
}

module.exports = { ClaimError, CLAIMABLE, todayAr, claimDelivery, shelfPreview, shelfClaim, syncLoadFromScans, parseShelfQr: shelves.parseShelfQr };
