// Ofertas de recorridos con aceptación del chofer, para cualquier envío.
//
// Es el mecanismo del Turbo generalizado (Nico, 17-oct: «reutilizar ese
// patrón para todos los envíos, no crear un mecanismo paralelo»): un
// recorrido de 1 o N paquetes se ofrece en route_offers a uno o más choferes,
// el primero que acepta se lo queda (candado sobre el recorrido +
// assignDriver solo desde PLANNED), el resto queda SUPERSEDED. Lo que cambia
// es la POLÍTICA de a quién ofrecer: el Turbo la decide por anillos de
// cercanía (turboDispatchService); acá la decide el admin, o una estantería.
//
// takeOffer() es el núcleo común: lo usan el Turbo y las ofertas de acá.
//
// Los avisos NO salen desde adentro de la transacción: cada función devuelve
// `notifications` y el caller los manda después del COMMIT (si la
// transacción falla, nadie recibe el aviso de una oferta que no existe).

const routeSvc = require("./routeService");

class OfferError extends Error {
  constructor(message, statusCode = 400, code = undefined) {
    super(message);
    this.name = "OfferError";
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

const KINDS = ["ADMIN", "SHELF", "SCAN"];
// Recorridos que ya no se ofrecen ni se aceptan.
const CLOSED_ROUTE = ["CANCELLED", "COMPLETED"];
const DEFAULT_EXPIRES_MINUTES = 30;
const MAX_EXPIRES_MINUTES = 24 * 60;

const nowOf = (opts) => (opts?.now instanceof Date ? opts.now : opts?.now ? new Date(opts.now) : new Date());

/* =========================
   Núcleo común (Turbo y genérico)
   ========================= */

// Toma la oferta de `driverId` sobre `routeId`. El caller ya bloqueó el
// recorrido y validó su propio despacho. `makeError(msg, status, code)` deja
// que cada caller lance su clase de error (TurboError, OfferError) con los
// mismos códigos: NOT_OFFERED, NOT_OFFERING, TAKEN, EXPIRED.
async function takeOffer(db, routeId, driverId, { now = new Date(), actor = null, makeError = (m, s, c) => new OfferError(m, s, c), notOfferedText = "este recorrido no te fue ofrecido" } = {}) {
  const offer = await db.query(
    `SELECT id::int AS id, response, expires_at FROM public.route_offers WHERE route_id = $1 AND driver_id = $2`,
    [routeId, driverId]
  );
  const o = offer.rows[0];
  if (!o) throw makeError(notOfferedText, 409, "NOT_OFFERED");
  // El recorrido se mira antes que la oferta: uno cancelado o terminado ya no
  // se toma, ni siquiera como reintento de una oferta ya aceptada.
  const current = (await db.query(`SELECT status, driver_id::int AS driver_id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId])).rows[0];
  if (current && CLOSED_ROUTE.includes(current.status)) throw makeError("el recorrido ya no está disponible", 409, "NOT_OFFERING");
  if (o.response === "ACCEPTED") return { already: true, route: await routeSvc.getRoute(db, routeId) };
  // Las ofertas se crean solo sobre recorridos sin chofer (PLANNED). Si alguien
  // lo asignó a mano mientras la oferta seguía abierta, ya no se toma (antes
  // assignDriver reasignaba el ASSIGNED y el que aceptaba pisaba al elegido):
  // vale solo si quedó para este mismo chofer.
  if (current && current.status !== "PLANNED") {
    if (current.driver_id !== Number(driverId)) throw makeError("ya lo tomó otro chofer", 409, "TAKEN");
    await db.query(`UPDATE public.route_offers SET response = 'ACCEPTED', responded_at = $2 WHERE id = $1`, [o.id, now]);
    await db.query(`UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [routeId, now]);
    return { already: false, route: await routeSvc.getRoute(db, routeId) };
  }
  if (o.response === "SUPERSEDED") throw makeError("ya lo tomó otro chofer", 409, "TAKEN");
  if (o.response) throw makeError(`ya contestaste esta oferta (${o.response})`, 409, "NOT_OFFERED");
  if (new Date(o.expires_at) < now) {
    await db.query(`UPDATE public.route_offers SET response = 'EXPIRED', responded_at = $2 WHERE id = $1`, [o.id, now]);
    throw makeError("la oferta venció", 409, "EXPIRED");
  }
  let route;
  try {
    route = await routeSvc.assignDriver(db, routeId, driverId, { actor });
  } catch (err) {
    if (err instanceof routeSvc.RouteError) throw makeError("ya lo tomó otro chofer", 409, "TAKEN");
    throw err;
  }
  await db.query(`UPDATE public.route_offers SET response = 'ACCEPTED', responded_at = $2 WHERE id = $1`, [o.id, now]);
  await db.query(`UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [routeId, now]);
  return { already: false, route };
}

/* =========================
   Lecturas
   ========================= */

async function loadDispatch(db, routeId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT route_id::int AS route_id, kind, status, offered_by, offer_expires_at, shelf_id::int AS shelf_id, created_at, updated_at
       FROM public.route_dispatches WHERE route_id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [routeId]
  );
  return rows[0] ?? null;
}

async function isTurbo(db, routeId) {
  const { rows } = await db.query(`SELECT 1 FROM public.turbo_dispatches WHERE route_id = $1`, [routeId]);
  return rows.length > 0;
}

// Resumen de lo que se ofrece: cantidad de paquetes, de qué depósitos y
// estanterías salen, y los primeros destinos (para la tarjeta de la app).
async function routeSummary(db, routeId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS deliveries,
            array_remove(array_agg(DISTINCT sh.code), NULL) AS shelves,
            array_remove(array_agg(DISTINCT w.name), NULL) AS warehouses,
            (array_agg(dr.address ORDER BY rs.sequence))[1:3] AS first_addresses
       FROM public.route_stops rs
       JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id
       JOIN public.delivery_status ds ON ds.delivery_id = rsd.delivery_id
       LEFT JOIN public.route_stop_dropoffs dr ON dr.route_stop_id = rs.id
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
       LEFT JOIN public.warehouses w ON w.id = sh.warehouse_id
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY'`,
    [routeId]
  );
  return rows[0];
}

async function activeDriverUsers(db, driverIds) {
  const { rows } = await db.query(
    `SELECT dd.id::int AS driver_id, dd.user_id::int AS user_id
       FROM public.driver_data dd
      WHERE dd.id = ANY($1::int[]) AND dd.active IS DISTINCT FROM false`,
    [driverIds]
  );
  return rows;
}

/* =========================
   Ofrecer
   ========================= */

// Ofrece un recorrido PLANNED (sin chofer) a los choferes elegidos. Volver a
// ofrecer a alguien que ya la tenía le reabre la oferta con el plazo nuevo.
async function offerRoute(db, routeId, { driverIds, expiresMinutes = DEFAULT_EXPIRES_MINUTES, actor = null, kind = "ADMIN", shelfId = null, now = new Date() } = {}) {
  if (!KINDS.includes(kind) || kind === "SCAN") throw new OfferError(`tipo de oferta inválido: ${kind}`, 400, "BAD_KIND");
  const ids = [...new Set((Array.isArray(driverIds) ? driverIds : []).map(Number))];
  if (!ids.length || ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new OfferError("driver_ids: elegí al menos un chofer", 400, "NO_DRIVERS");
  const minutes = Number(expiresMinutes);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_EXPIRES_MINUTES) {
    throw new OfferError(`expires_minutes debe estar entre 1 y ${MAX_EXPIRES_MINUTES}`, 400, "BAD_EXPIRES");
  }

  const route = await routeSvc.loadRoute(db, routeId, { lock: true });
  if (route.type !== "DELIVERY") throw new OfferError("solo se ofrecen recorridos de reparto (el Turbo tiene su despacho)", 400, "NOT_DELIVERY");
  if (route.status !== "PLANNED") throw new OfferError(`el recorrido está ${route.status}: se ofrece mientras no tiene chofer`, 409, "NOT_PLANNED");
  if (await isTurbo(db, routeId)) throw new OfferError("es un turbo: se ofrece desde su despacho", 409, "TURBO");
  const summary = await routeSummary(db, routeId);
  if (!summary.deliveries) throw new OfferError("el recorrido no tiene paquetes", 409, "EMPTY_ROUTE");

  const drivers = await activeDriverUsers(db, ids);
  const missing = ids.filter((d) => !drivers.some((r) => r.driver_id === d));
  if (missing.length) throw new OfferError(`choferes inexistentes o inactivos: ${missing.join(", ")}`, 400, "BAD_DRIVERS");

  const expiresAt = new Date(now.getTime() + minutes * 60_000);
  await db.query(
    `INSERT INTO public.route_dispatches (route_id, kind, status, offered_by, offer_expires_at, shelf_id, created_at, updated_at)
     VALUES ($1, $2, 'OFFERING', $3, $4, $5, $6, $6)
     ON CONFLICT (route_id) DO UPDATE SET kind = EXCLUDED.kind, status = 'OFFERING', offered_by = EXCLUDED.offered_by,
           offer_expires_at = EXCLUDED.offer_expires_at, shelf_id = COALESCE(EXCLUDED.shelf_id, route_dispatches.shelf_id), updated_at = EXCLUDED.updated_at`,
    [routeId, kind, actor, expiresAt, shelfId, now]
  );
  const offers = [];
  for (const d of drivers) {
    const { rows } = await db.query(
      `INSERT INTO public.route_offers (route_id, driver_id, ring, offered_at, expires_at, source, offered_by)
       VALUES ($1, $2, 1, $3, $4, $5, $6)
       ON CONFLICT (route_id, driver_id) DO UPDATE SET offered_at = EXCLUDED.offered_at, expires_at = EXCLUDED.expires_at,
             response = NULL, responded_at = NULL, source = EXCLUDED.source, offered_by = EXCLUDED.offered_by
       RETURNING id::int AS id`,
      [routeId, d.driver_id, now, expiresAt, kind, actor]
    );
    offers.push({ id: rows[0].id, driver_id: d.driver_id, user_id: d.user_id, expires_at: expiresAt });
  }

  const what = summary.deliveries === 1 ? "1 paquete" : `${summary.deliveries} paquetes`;
  const from = summary.shelves?.length ? ` (${summary.shelves.join(", ")})` : "";
  const notifications = offers.map((o) => ({
    userId: o.user_id,
    message: {
      type: "ROUTE_OFFER", recipient: "DRIVER", title: "Recorrido ofrecido",
      body: `Recorrido #${routeId}: ${what}${from}. Aceptalo antes de que venza.`,
      data: { routeId, offerId: o.id, deliveries: summary.deliveries, shelves: summary.shelves ?? [], warehouses: summary.warehouses ?? [], expires_at: o.expires_at, kind },
    },
  }));
  return { dispatch: await loadDispatch(db, routeId), offers, notifications };
}

/* =========================
   Respuesta del chofer
   ========================= */

async function acceptOffer(db, routeId, driverId, { now = new Date(), actor = null } = {}) {
  const route = (await db.query(`SELECT status, driver_id::int AS driver_id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId])).rows[0];
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch || dispatch.kind === "SCAN") throw new OfferError("ese recorrido no está en oferta", 404, "NOT_OFFERED");
  if (route && CLOSED_ROUTE.includes(route.status)) throw new OfferError("el recorrido ya no está disponible", 409, "NOT_OFFERING");
  // Si el recorrido es de este mismo chofer (lo aceptó y reintenta con mala
  // señal, o se lo asignaron a mano) se contesta igual.
  if (dispatch.status === "ASSIGNED") {
    if (route?.driver_id === Number(driverId)) return { route: await routeSvc.getRoute(db, routeId), dispatch, already: true };
    throw new OfferError("ya lo tomó otro chofer", 409, "TAKEN");
  }
  if (dispatch.status !== "OFFERING") throw new OfferError(`el recorrido ya no está en oferta (${dispatch.status})`, 409, "NOT_OFFERING");
  const r = await takeOffer(db, routeId, driverId, { now, actor: actor ?? "oferta" });
  if (!r.already) await db.query(`UPDATE public.route_dispatches SET status = 'ASSIGNED', updated_at = $2 WHERE route_id = $1`, [routeId, now]);
  return { route: r.route, dispatch: { ...dispatch, status: "ASSIGNED" }, already: r.already };
}

async function declineOffer(db, routeId, driverId, { now = new Date() } = {}) {
  await db.query(`SELECT id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId]);
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch) throw new OfferError("ese recorrido no está en oferta", 404, "NOT_OFFERED");
  const upd = await db.query(
    `UPDATE public.route_offers SET response = 'DECLINED', responded_at = $3 WHERE route_id = $1 AND driver_id = $2 AND response IS NULL RETURNING id`,
    [routeId, driverId, now]
  );
  if (!upd.rows.length) throw new OfferError("no tenés una oferta pendiente de este recorrido", 409, "NOT_OFFERED");
  const closed = await closeIfNoLiveOffers(db, dispatch, { now });
  return { dispatch: closed.dispatch, notifications: closed.notifications };
}

// Sin ofertas vivas: la oferta venció. A diferencia del Turbo no hay anillos
// que recorrer; se avisa a los coordinadores para que decidan.
async function closeIfNoLiveOffers(db, dispatch, { now = new Date() } = {}) {
  if (dispatch.status !== "OFFERING") return { dispatch, notifications: [] };
  const live = await db.query(`SELECT 1 FROM public.route_offers WHERE route_id = $1 AND response IS NULL AND expires_at >= $2 LIMIT 1`, [dispatch.route_id, now]);
  if (live.rows.length) return { dispatch, notifications: [] };
  await db.query(`UPDATE public.route_offers SET response = 'EXPIRED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [dispatch.route_id, now]);
  const { rows } = await db.query(
    `UPDATE public.route_dispatches SET status = 'EXPIRED', updated_at = $2 WHERE route_id = $1 AND status = 'OFFERING'
     RETURNING route_id::int AS route_id, kind, status`,
    [dispatch.route_id, now]
  );
  if (!rows.length) return { dispatch: await loadDispatch(db, dispatch.route_id), notifications: [] };
  return {
    dispatch: { ...dispatch, status: "EXPIRED" },
    notifications: [{
      admins: true,
      message: {
        type: "ALERTA", recipient: "ADMIN", title: "Recorrido sin chofer",
        body: `Nadie aceptó el recorrido #${dispatch.route_id}: volvé a ofrecerlo o asignalo a mano.`,
        data: { routeId: dispatch.route_id, kind: dispatch.kind },
      },
    }],
  };
}

// El reloj de las ofertas: vence las ofertas pasadas de plazo y cierra los
// despachos que se resolvieron por otro lado (asignación a mano, cancelación).
// Cada despacho va en su SAVEPOINT, como en el Turbo: uno que falla siempre no
// frena a los demás en cada pasada.
async function tick(db, { now = new Date() } = {}) {
  const out = { checked: 0, expired: 0, closed: 0, errors: 0, notifications: [] };
  const { rows } = await db.query(
    `SELECT d.route_id::int AS route_id, r.status AS route_status
       FROM public.route_dispatches d JOIN public.routes r ON r.id = d.route_id
      WHERE d.status = 'OFFERING' ORDER BY d.created_at`
  );
  for (const row of rows) {
    out.checked++;
    const sp = `oferta_${row.route_id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      let notifications = [];
      const dispatch = await loadDispatch(db, row.route_id, { lock: true });
      if (dispatch?.status === "OFFERING") {
        if (row.route_status !== "PLANNED") {
          const status = row.route_status === "CANCELLED" ? "CANCELLED" : "ASSIGNED";
          await db.query(`UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [row.route_id, now]);
          await db.query(`UPDATE public.route_dispatches SET status = $2, updated_at = $3 WHERE route_id = $1`, [row.route_id, status, now]);
          out.closed++;
        } else {
          const r = await closeIfNoLiveOffers(db, dispatch, { now });
          if (r.dispatch.status === "EXPIRED") out.expired++;
          notifications = r.notifications;
        }
      }
      await db.query(`RELEASE SAVEPOINT ${sp}`);
      out.notifications.push(...notifications);
    } catch (err) {
      out.errors++;
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[ofertas] despacho ${row.route_id}:`, err?.message ?? err);
    }
  }
  return out;
}

/* =========================
   Para la app
   ========================= */

async function pendingOffersFor(db, driverId, { now = new Date() } = {}) {
  const { rows } = await db.query(
    `SELECT o.id::int AS id, o.route_id::int AS route_id, o.source, o.offered_at, o.expires_at, d.kind, r.scheduled_date
       FROM public.route_offers o
       JOIN public.route_dispatches d ON d.route_id = o.route_id
       JOIN public.routes r ON r.id = o.route_id
      WHERE o.driver_id = $1 AND o.response IS NULL AND o.expires_at >= $2 AND d.status = 'OFFERING' AND r.status = 'PLANNED'
      ORDER BY o.offered_at DESC`,
    [driverId, now]
  );
  const out = [];
  for (const r of rows) {
    const s = await routeSummary(db, r.route_id);
    out.push({
      ...r, kind: r.kind, deliveries: s.deliveries, shelves: s.shelves ?? [], warehouses: s.warehouses ?? [],
      first_addresses: s.first_addresses ?? [], seconds_left: Math.max(0, Math.round((new Date(r.expires_at) - now) / 1000)),
    });
  }
  return out;
}

async function offersOf(db, routeId) {
  const { rows } = await db.query(
    `SELECT o.id::int AS id, o.driver_id::int AS driver_id, o.source, o.offered_by, o.offered_at, o.expires_at, o.response, o.responded_at,
            TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS driver_name
       FROM public.route_offers o
       JOIN public.driver_data dd ON dd.id = o.driver_id
       LEFT JOIN public.users u ON u.id = dd.user_id
      WHERE o.route_id = $1 ORDER BY o.offered_at, o.id`,
    [routeId]
  );
  return rows;
}

module.exports = {
  OfferError, KINDS, DEFAULT_EXPIRES_MINUTES,
  takeOffer, loadDispatch, isTurbo, routeSummary,
  offerRoute, acceptOffer, declineOffer, closeIfNoLiveOffers, tick, pendingOffersFor, offersOf,
};
