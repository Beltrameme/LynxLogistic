// Rutas HTTP del chofer que escanea y se lleva. Se montan en /v2/driver con
// verifyToken adelante.
//
//   POST /claim                  { qr } (o code / tracking) escanear un paquete = aceptarlo y retirarlo
//   POST /shelf-claim/preview    { qr } QR de estantería: qué hay y qué se puede llevar (no escribe)
//   POST /shelf-claim            { qr, delivery_ids? } confirmar el conjunto (sin lista = todo lo que puede)
//
// Cualquier etiqueta sirve (ML, LightData o Lynx): la resuelve el resolvedor
// único, igual que la recepción del depósito.

const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles } = require("../../auth/roles");
const claims = require("../routes/claimService");
const routeSvc = require("../routes/routeService");
const ops = require("../delivery/opsService");
const scan = require("../scan/resolveScan");
const { saveDelivery, updateDeliveryMLStatus } = require("../../utils/mercadolibre");
require("../../integrations/lightdata"); // registra la etiqueta de LightData (TRANSITORIO)

const scanDeps = { saveDelivery, updateDeliveryMLStatus };

function createRouter({ pool: db = pool, deps = scanDeps } = {}) {
  const router = express.Router();

  function fail(res, err) {
    if (scan.sendScanError(res, err)) return;
    const known = err instanceof claims.ClaimError || err instanceof routeSvc.RouteError || err instanceof ops.OpsTransitionError;
    if (!known) console.error("❌ /v2/driver", err);
    const body = { ok: false, error: known ? err.message : "Error al tomar el paquete" };
    if (err.code) body.code = err.code;
    if (err.route_id) body.route_id = err.route_id;
    if (err.ops_status) body.ops_status = err.ops_status;
    if (err.skipped) body.skipped = err.skipped;
    return res.status(known ? err.statusCode : 500).json(body);
  }

  async function withTx(res, fn) {
    let client;
    try {
      client = await db.connect();
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      client.release();
      client = null;
      return res.json({ ok: true, ...result });
    } catch (err) {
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

  // Escanear un paquete: lo resuelve (y si Current no lo conoce lo trae,
  // como la recepción), y lo suma al recorrido de escaneo del chofer.
  async function claimByScan(req, res, raw) {
    const driverId = await requireDriver(req, res); if (!driverId) return;
    let found;
    try {
      found = await scan.resolveScan(db, raw, { deps });
    } catch (err) { return fail(res, err); }
    return withTx(res, async (client) => {
      const r = await claims.claimDelivery(client, { driverId, deliveryId: found.deliveryId, actor: req.user.username });
      return { ...r, via: found.via, ml: found.ml };
    });
  }

  router.post("/claim", allowRoles("DRIVER"), (req, res) => {
    const b = req.body ?? {};
    return claimByScan(req, res, b.qr ?? b.code ?? b.tracking);
  });

  const shelfToken = (raw) => {
    const token = claims.parseShelfQr(raw);
    if (!token) { const e = new claims.ClaimError("El QR escaneado no es de una estantería", 400, "NOT_A_SHELF"); throw e; }
    return token;
  };

  router.post("/shelf-claim/preview", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res); if (!driverId) return;
    try {
      res.json({ ok: true, ...(await claims.shelfPreview(db, { driverId, shelfToken: shelfToken(req.body?.qr) })) });
    } catch (err) { fail(res, err); }
  });

  router.post("/shelf-claim", allowRoles("DRIVER"), async (req, res) => {
    const driverId = await requireDriver(req, res); if (!driverId) return;
    let token;
    try { token = shelfToken(req.body?.qr); } catch (err) { return fail(res, err); }
    const ids = Array.isArray(req.body?.delivery_ids) ? req.body.delivery_ids : null;
    return withTx(res, async (client) =>
      claims.shelfClaim(client, { driverId, shelfToken: token, deliveryIds: ids, actor: req.user.username })
    );
  });

  router.claimByScan = claimByScan;
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
