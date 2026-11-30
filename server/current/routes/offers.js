// Rutas HTTP de las ofertas para el chofer, un solo lugar para todas: las del
// Turbo y las nuevas (un paquete, un recorrido armado o una estantería que el
// admin le ofrece). Se montan en /v2/offers con verifyToken adelante.
//
//   GET  /mine                   ofertas pendientes para mí (cada una con `kind`: TURBO, ADMIN, SHELF)
//   POST /:routeId/accept        el primero que acepta se lo queda
//   POST /:routeId/decline
//
// Las rutas viejas /v2/turbo/offers/* siguen andando para la app actual.

const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles } = require("../../auth/roles");
const offerSvc = require("./offerService");
const turboSvc = require("../turbo/turboDispatchService");
const { TurboError } = require("../turbo/turboConfigService");
const routeSvc = require("./routeService");
const { outbox } = require("../utils/outbox");

function createRouter({ pool: db = pool, notify = null, notifyAdmins = null } = {}) {
  const router = express.Router();

  function fail(res, err) {
    const known = err instanceof offerSvc.OfferError || err instanceof TurboError || err instanceof routeSvc.RouteError;
    if (!known) console.error("❌ /v2/offers", err);
    const body = { ok: false, error: err.message };
    if (err.code) body.code = err.code;
    return res.status(known ? err.statusCode : 500).json(body);
  }

  // Transacción con avisos al final: lo que el servicio quiera avisar sale
  // recién después del COMMIT.
  async function withTx(res, fn) {
    let client;
    const box = outbox({ notify, notifyAdmins });
    try {
      client = await db.connect();
      await client.query("BEGIN");
      const result = await fn(client, box);
      await client.query("COMMIT");
      client.release();
      client = null;
      const { notifications, ...body } = result ?? {};
      box.add(notifications);
      res.json({ ok: true, ...body });
      await box.flush();
    } catch (err) {
      box.discard();
      try { await client?.query("ROLLBACK"); } catch {}
      client?.release?.();
      return fail(res, err);
    }
  }

  async function driverOf(user) {
    const { rows } = await db.query(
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
  const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

  router.get("/mine", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res); if (!driverId) return;
    try {
      const turbo = (await turboSvc.pendingOffersFor(db, driverId)).map((o) => ({ ...o, kind: "TURBO" }));
      const others = await offerSvc.pendingOffersFor(db, driverId);
      const offers = [...turbo, ...others].sort((a, b) => new Date(b.offered_at) - new Date(a.offered_at));
      res.json({ ok: true, offers });
    } catch (err) { fail(res, err); }
  });

  router.post("/:routeId/accept", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res); if (!driverId) return;
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    return withTx(res, async (client, box) => {
      if (await offerSvc.isTurbo(client, routeId)) {
        return turboSvc.acceptOffer(client, routeId, driverId, { notify: box.notify, notifyAdmins: box.notifyAdmins, actor: req.user.username });
      }
      return offerSvc.acceptOffer(client, routeId, driverId, { actor: req.user.username });
    });
  });

  router.post("/:routeId/decline", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res); if (!driverId) return;
    const routeId = id(req.params.routeId);
    if (!routeId) return res.status(400).json({ ok: false, error: "routeId inválido" });
    return withTx(res, async (client, box) => {
      if (await offerSvc.isTurbo(client, routeId)) {
        return turboSvc.declineOffer(client, routeId, driverId, { notify: box.notify, notifyAdmins: box.notifyAdmins });
      }
      return offerSvc.declineOffer(client, routeId, driverId);
    });
  });

  return router;
}

const { NotifyUser, NotifyAdminsByProfile } = require("../../utils/notify");
const notifyAdmins = (message) => NotifyAdminsByProfile(["COORDINADOR", "ADMIN_TOTAL"], message, { permissions: ["turbo.despachar"] });

module.exports = createRouter({ notify: NotifyUser, notifyAdmins });
module.exports.createRouter = createRouter;
module.exports.notifyAdmins = notifyAdmins;
