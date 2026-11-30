// Rutas HTTP del Baúl del chofer. Se montan en /v2/baul con verifyToken adelante.
//
// Consulta (solo ADMIN, con warehouse_access o db_access: un DRIVER con
// warehouse_access, el operario de planta, no ve el Baúl de los choferes).
// Cada depósito tiene su picker: un picker ve solo lo de los recorridos de
// SU depósito; un ADMIN sin perfil Picker ve todo (o el de ?warehouse_id=).
//   GET  /                     un renglón por chofer con algo en el Baúl
//   GET  /drivers/:id          detalle: cobranzas, paquetes, lo que trae de vuelta, movimientos y
//                              to_verify (logística inversa pedida y entregada sin declarar: no suma)
//   GET  /me                   (DRIVER) el mismo detalle, del chofer del token
//   GET  /lookup?qr=|delivery_id=  qué tiene pendiente un envío (su etiqueta original): cobranza,
//                              paquete, algo que trae de vuelta o un retorno a verificar, de su depósito
//   GET  /to-return            envíos en el depósito para devolver a la tienda
//   GET  /config               desde cuándo cuenta el Baúl
//
// Rendición (Picker con Warehouse asignado; Nico, 17-oct: la registra el picker):
//   POST /drivers/:id/cash     { items: [{ rsd_id, method: CASH|TRANSFER, received_amount, notes? }], notes? }
//                              received_amount siempre (transferencia: lo acreditado, > 0); con
//                              diferencia contra lo esperado hace falta notes (400 DIFFERENCE_NEEDS_NOTE)
//   POST /drivers/:id/parcels  { qr | delivery_id, destination?: REENTREGA|DEVOLUCION|CANCELACION, notes? }
//                              un entregado con cobranza o cambio de este chofer: 409 DELIVERED_NOT_PARCEL
//                              un cancelado: destination TIENDA (por defecto) | ESTANTERIA + shelf_id; sigue CANCELLED
//   POST /drivers/:id/items    { rsd_id, kind?: CAMBIO|RECUPERO|VA_Y_VUELVE|OTRO, description? }
//                              sin declaración (a verificar): kind y description salen de la solicitud
//   (el picker solo rinde lo de recorridos de su depósito)
//
// Corrección (ADMIN con db_access):
//   POST /movements/:id/void          { reason }
//   GET  /config/preview?start_at=    cuánto pendiente quedaría afuera con esa fecha
//   PUT  /config                      { start_at: AAAA-MM-DD } (devuelve también left_out)
//   POST /to-return/:deliveryId/clear { reason }  quita la marca «devolver a la tienda»

const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles, requirePickerWarehouse, resolvePickerWarehouseId, ROLES } = require("../../auth/roles");
const { can } = require("../../auth/permissions");
const svc = require("./baulService");
const ops = require("../delivery/opsService");
const recv = require("../warehouse/receiveService");
const scan = require("../scan/resolveScan");
const http = require("../../utils/http");

const router = express.Router();
// warehouse_access también la lleva un DRIVER (CAPABILITY_PROFILES): sin el
// allowRoles, el operario de planta consultaba el Baúl de todos los choferes.
// Baúl por permisos: consultar (deposito.baul, o db_access como siempre),
// cargar (deposito.baul_operar + depósito asignado) y configurar o anular
// (deposito.baul_configurar).
// Quien configura el baúl también lo consulta (antes, la casilla de datos sola).
const view = [allowRoles(ROLES.ADMIN), can("deposito.baul", "deposito.baul_configurar")];
const admin = can("deposito.baul_configurar");
const picker = requirePickerWarehouse("deposito.baul_operar");

function fail(res, err) {
  if (scan.sendScanError(res, err)) return;
  // Un índice único del Baúl (dos pickers a la vez): ya estaba registrado.
  if (err?.code === "23505" && /^ux_baul_movements/.test(err.constraint ?? "")) {
    return res.status(409).json({ ok: false, error: "Eso ya se registró (lo acaba de cargar otro picker). Actualizá la pantalla." });
  }
  return http.sendError(res, err, {
    where: "/v2/baul", known: [ops.OpsTransitionError, recv.ReceiveError], message: "Error en el Baúl",
    fields: ["missing", "code", "cash", "items", "to_verify", "delivery_id"],
  });
}

async function withTx(res, fn) {
  try {
    return res.json({ ok: true, ...(await http.withTransaction(pool, fn)) });
  } catch (err) {
    return fail(res, err);
  }
}

const id = http.parseId;
const badId = (res, what) => res.status(400).json({ ok: false, error: `${what} inválido` });

// Depósito que puede consultar quien pide (null = todos). Solo llega un
// ADMIN (`view`). Mismo criterio que resolveWarehouseId() de
// current/warehouse/warehouse.js para el picker, salvo que un ADMIN sin
// perfil Picker sin ?warehouse_id= ve todos los depósitos. No se comparte
// el código con warehouse.js a propósito: ahí el ADMIN sin perfil cae en el
// depósito por defecto y un DRIVER también llega; acá no. Por eso cualquier
// otro rol se corta acá mismo, aunque `view` ya lo frena antes.
async function viewScope(req) {
  if (req.user?.rol !== ROLES.ADMIN) throw new svc.BaulError("Acceso denegado", 403);
  const explicit = req.query.warehouse_id ? id(req.query.warehouse_id) : null;
  const pickerWarehouseId = await resolvePickerWarehouseId(req);
  if (pickerWarehouseId) {
    if (explicit && explicit !== pickerWarehouseId) throw new svc.BaulError("No podés consultar otro depósito: tenés uno asignado", 403);
    return pickerWarehouseId;
  }
  return explicit;
}

router.get("/", view, async (req, res) => {
  try { res.json({ ok: true, ...(await svc.summary(pool, { warehouseId: await viewScope(req) })) }); } catch (err) { fail(res, err); }
});

router.get("/config", view, async (_req, res) => {
  try { res.json({ ok: true, config: await svc.getConfig(pool) }); } catch (err) { fail(res, err); }
});

router.get("/config/preview", admin, async (req, res) => {
  try { res.json({ ok: true, left_out: await svc.startAtPreview(pool, req.query.start_at) }); } catch (err) { fail(res, err); }
});

router.put("/config", admin, (req, res) =>
  withTx(res, async (client) => ({ config: await svc.setStartAt(client, req.body?.start_at, { actor: req.user.username }) }))
);

router.get("/to-return", view, async (req, res) => {
  try {
    res.json({ ok: true, deliveries: await svc.toReturn(pool, { warehouseId: await viewScope(req) }) });
  } catch (err) { fail(res, err); }
});

router.post("/to-return/:id/clear", admin, (req, res) => {
  const deliveryId = id(req.params.id); if (!deliveryId) return badId(res, "id");
  return withTx(res, (client) => svc.clearReturnDestination(client, deliveryId, { actor: req.user.username, reason: req.body?.reason }));
});

// El chofer ve su propio Baúl (la app): el chofer sale del token, nunca de
// un parámetro. Solo lectura; lo mismo que ve el picker de él, sin filtro de
// depósito. Mismo criterio de chofer activo que /v2/routes (requireDriver).
router.get("/me", allowRoles(ROLES.DRIVER), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id::int AS id FROM public.driver_data WHERE user_id = $1 AND active IS DISTINCT FROM false LIMIT 1`, [req.user.id]
    );
    if (!rows[0]) return res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
    res.json({ ok: true, ...(await svc.driverDetail(pool, rows[0].id)) });
  } catch (err) { fail(res, err); }
});

// Mismo escaneo que /parcels (cualquier etiqueta, sin alta ni consulta a
// Mercado Libre). Solo lectura.
router.get("/lookup", view, async (req, res) => {
  try {
    let deliveryId = id(req.query.delivery_id);
    if (!deliveryId) {
      const code = req.query.qr ?? req.query.code;
      if (!code) return res.status(400).json({ ok: false, error: "falta el envío (qr o delivery_id)" });
      deliveryId = (await scan.resolveScan(pool, String(code), { allowImport: false, refreshStatus: false })).deliveryId;
    }
    res.json({ ok: true, ...(await svc.lookup(pool, deliveryId, { warehouseId: await viewScope(req) })) });
  } catch (err) { fail(res, err); }
});

router.get("/drivers/:id", view, async (req, res) => {
  const driverId = id(req.params.id); if (!driverId) return badId(res, "id");
  try { res.json({ ok: true, ...(await svc.driverDetail(pool, driverId, { warehouseId: await viewScope(req) })) }); } catch (err) { fail(res, err); }
});

router.post("/drivers/:id/cash", picker, (req, res) => {
  const driverId = id(req.params.id); if (!driverId) return badId(res, "id");
  return withTx(res, (client) => svc.settleMoney(client, driverId, req.body?.items, {
    actor: req.user.username, warehouseId: req.pickerWarehouseId, notes: req.body?.notes ?? null,
  }));
});

// El paquete se escanea (cualquier etiqueta: ML, LightData, Lynx) o se elige
// de la lista. Sin alta ni consulta a Mercado Libre: tiene que estar en Lynx.
router.post("/drivers/:id/parcels", picker, async (req, res) => {
  const driverId = id(req.params.id); if (!driverId) return badId(res, "id");
  const b = req.body ?? {};
  let deliveryId = id(b.delivery_id);
  if (!deliveryId) {
    if (!b.qr && !b.code) return res.status(400).json({ ok: false, error: "falta el paquete (qr o delivery_id)" });
    try {
      deliveryId = (await scan.resolveScan(pool, b.qr ?? b.code, { allowImport: false, refreshStatus: false })).deliveryId;
    } catch (err) { return fail(res, err); }
  }
  // Si es una reentrega pasa por la recepción de Planta: la reconsulta de
  // dirección a Mercado Libre va acá, fuera de la transacción.
  const refreshGeo = await recv.prefetchGeo(pool, deliveryId, { actor: req.user.username });
  return withTx(res, (client) => svc.receiveParcel(client, driverId, deliveryId, {
    destination: b.destination ?? null, shelfId: b.shelf_id ?? null, actor: req.user.username, warehouseId: req.pickerWarehouseId, notes: b.notes ?? null,
    ml: { refreshGeo },
  }));
});

router.post("/drivers/:id/items", picker, (req, res) => {
  const driverId = id(req.params.id); if (!driverId) return badId(res, "id");
  const rsdId = id(req.body?.rsd_id); if (!rsdId) return badId(res, "rsd_id");
  return withTx(res, (client) => svc.receiveItem(client, driverId, rsdId, {
    kind: req.body?.kind ?? null, description: req.body?.description ?? null,
    actor: req.user.username, warehouseId: req.pickerWarehouseId,
  }));
});

router.post("/movements/:id/void", admin, (req, res) => {
  const movementId = id(req.params.id); if (!movementId) return badId(res, "id");
  return withTx(res, (client) => svc.voidMovement(client, movementId, { actor: req.user.username, reason: req.body?.reason }));
});

module.exports = router;
