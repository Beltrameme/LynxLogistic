// Rutas HTTP del depósito. Se montan en /v2/warehouse con verifyToken adelante.
//
// ABM/listados de estanterías piden warehouse_access O db_access (ver
// informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 2
// ajuste 1): warehouse_access es la capacidad operativa de planta (la
// puede llevar un ADMIN o un DRIVER, definición de Nico, 9-sep); db_access
// es Sistema → Warehouses administrando las estanterías de CUALQUIER
// Warehouse desde el detalle, sin necesitar además warehouse_access. Son
// dos caminos de entrada a la MISMA acción, nunca una capacidad nueva.
//
// /misplaced, /flex/not-shipped y /deliveries/:id/label[.svg] (bandejas e
// impresión desde planta) siguen exclusivamente con warehouse_access -- no
// son "administrar estanterías", quedan fuera de este ajuste.
//
// Aislamiento de Warehouse (/shelves, /shelf-for, /misplaced -- ver informe
// "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 3, ajuste de
// seguridad): un Picker NUNCA puede leer otro Warehouse cambiando
// ?warehouse_id= -- 403 si no coincide con el suyo (resolveWarehouseId()
// abajo). Un ADMIN sin perfil Picker (ej. con db_access) sigue pudiendo
// pedir cualquier Warehouse explícito, para Sistema → Warehouses. Un DRIVER
// con warehouse_access nunca elige por query, siempre cae en el default.
//
// Aislamiento de ESTANTERÍA por :id (mismo informe, ajuste "aislamiento
// completo de estanterías entre Warehouses"): los 6 endpoints que reciben
// un :id de estantería directo (PUT/DELETE /shelves/:id, GET/PUT .../
// postal-codes, PUT .../zones, GET .../label, GET .../deliveries) pasan
// por requireShelfOwnership() -- un Picker no puede operar una estantería
// de otro Warehouse aunque le ponga el id a mano en la URL, sin importar
// qué diga el warehouse_id de la estantería (nunca se confía en eso para
// autorizar, se compara contra SU asignación real).
//
// /receive y /deliveries/:id/shelf (recepción y reubicación física de un
// bulto) piden perfil Picker con Warehouse asignado, sin cambios --
// deliberadamente MÁS estricto, nunca se afloja con db_access: ver
// requirePickerWarehouse() en auth/roles.js.
//
//   GET    /shelves                     estanterías del depósito (?warehouse_id=)
//   POST   /shelves                     crear { code, name, sort_order? }
//   PUT    /shelves/:id                 editar { name?, sort_order?, active? }
//   DELETE /shelves/:id                 borrar (vacía y que no sea «Sin clasificar»)
//   GET    /shelves/:id/postal-codes    el mapa de CP
//   PUT    /shelves/:id/postal-codes    reemplazar el mapa { codes, add_missing? } (solo lo cargado a mano)
//   GET    /zones                       zonas de CP para vincular (el ABM está en /v2/zones)
//   PUT    /shelves/:id/zones           zonas vinculadas { zone_ids:[...] } (reemplaza; sincroniza el mapa)
//   GET    /shelves/:id/drivers         choferes habituales de la estantería (sugieren el chofer del reparto)
//   PUT    /shelves/:id/drivers         { driver_ids:[...] } (reemplaza)
//   GET    /shelves/:id/label           etiqueta con QR (?format=svg para imprimir)
//   GET    /shelves/:id/deliveries      qué hay en la estantería
//   GET    /shelf-for/:postalCode       a qué estantería iría un CP (sorteo); ?lat=&lng= prueba también el polígono
//   GET    /misplaced                   bandeja: estanteado donde no le toca
//   POST   /lookup                      «Consultar»: a qué estantería le toca un paquete y en cuál está { qr } (solo lectura)
//   POST   /receive                     recepción en planta { qr } | { tracking } (ML, LightData o Lynx)
//                                        + colecta_route_id?: la colecta que se está recibiendo (Colectas en vivo, Control 3)
//   GET    /colectas?date=              colectas del día para elegir cuál se recibe (con lo recibido por parada)
//   POST   /move                      mover escaneando { qr, shelf_qr } | { qr, shelf_id }
//   PUT    /deliveries/:id/shelf        mover a otra estantería { shelf_id } | { shelf_qr }

const express = require("express");
const { pool } = require("../../config/database");
const { requirePickerWarehouse, resolvePickerWarehouseId, assignedWarehouseId, ROLES } = require("../../auth/roles");
const { can, hasAny } = require("../../auth/permissions");
const svc = require("./shelfService");
const recv = require("./receiveService");
const recep = require("../routes/receptionService");
const pasadas = require("../routes/pasadasService");
const { RouteError } = require("../routes/routeService");
const labels = require("../delivery/labelService");
const geo = require("../delivery/geoService");
const zones = require("../zones/zoneService");
const driverLinks = require("../zones/driverLinks");
const ops = require("../delivery/opsService");
const { saveDelivery, updateDeliveryMLStatus } = require("../../utils/mercadolibre");
const scan = require("../scan/resolveScan");
const lookup = require("./lookupService");
// Adaptador TRANSITORIO: registra la etiqueta de LightData en el resolvedor
// de escaneo (envíos que Current no conoce y están en Legacy). Al retirar
// LightData se borra esta línea.
require("../../integrations/lightdata");

const scanDeps = { saveDelivery, updateDeliveryMLStatus };

const router = express.Router();
// Depósito por permisos (un permiso por tarea, ver auth/permissions.js):
//   deposito.ver          bandejas de planta (mal ubicados, Flex sin despachar) y etiquetas
//   shelfView / shelfAdmin  ver / administrar estanterías. Además del permiso
//                         siguen entrando con db_access (Sistema → Depósitos
//                         administra las estanterías de cualquier depósito).
//   pickerReceive         recibir, mover y ubicar: permiso deposito.recibir Y
//                         un depósito activo asignado. Nunca se afloja con db_access.
const permit = can("deposito.ver");
// Quien administra los depósitos (depositos.gestionar) también ve y administra
// sus estanterías, aunque no esté asignado a ninguno: es lo que antes daba la
// casilla de datos sola.
const shelfView = can("deposito.ver", "depositos.gestionar");
const shelfAdmin = can("deposito.estanterias", "depositos.gestionar");
const pickerReceive = requirePickerWarehouse("deposito.recibir");

function fail(res, err) {
  const known = err instanceof RouteError || err instanceof svc.ShelfError || err instanceof zones.ZoneError || err instanceof geo.GeoError || err instanceof recv.ReceiveError || err instanceof ops.OpsTransitionError || err instanceof driverLinks.DriverLinkError;
  if (!known) console.error("❌ /v2/warehouse", err);
  const body = { ok: false, error: known ? err.message : "Error en el depósito" };
  if (err.unknown) body.unknown = err.unknown;
  if (err.conflicts) body.conflicts = err.conflicts;
  if (err.deliveries !== undefined) body.deliveries = err.deliveries;
  return res.status(known ? err.statusCode : 500).json(body);
}

// Ejecuta fn(client) dentro de una transacción y responde con el resultado.
async function withTx(res, fn, okStatus = 200) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    client.release();
    client = null;
    return res.status(okStatus).json({ ok: true, ...result });
  } catch (err) {
    // Si el ROLLBACK falla, la conexión ya está rota: no hay nada que
    // deshacer, se libera igual y se responde con el error original.
    try { await client?.query("ROLLBACK"); } catch { /* conexión rota: ya no hay qué deshacer */ }
    client?.release?.();
    return fail(res, err);
  }
}

const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// Resuelve warehouse_id para endpoints sin :id en la URL -- ver informe
// "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 3 y su
// ajuste de seguridad "Aislamiento de Warehouse en endpoints de consulta".
//
// 1) Picker (ADMIN con profile='PICKER' y Warehouse activo asignado):
//    SIEMPRE su propio Warehouse. Un ?warehouse_id= explícito que no
//    coincida con el suyo es acceso cruzado -- 403, nunca se resuelve en
//    silencio aunque el valor sea válido para OTRO Warehouse.
// 2) ADMIN sin perfil Picker (ej. con db_access, Sistema → Warehouses):
//    ?warehouse_id= explícito gana -- sigue parametrizado para administrar
//    cualquier Warehouse. Sin el parámetro, el default de siempre.
// 3) Cualquier otro rol que llegue acá (ej. DRIVER con warehouse_access,
//    capacidad heredada -- ver cabecera del archivo): nunca elige Warehouse
//    por query, siempre el default. Ya no hay manera de que un DRIVER
//    consulte un Warehouse puntual distinto cambiando el parámetro.
async function resolveWarehouseId(req) {
  const explicit = req.query.warehouse_id ? id(req.query.warehouse_id) : null;

  if (req.user?.rol === ROLES.ADMIN) {
    const pickerWarehouseId = await resolvePickerWarehouseId(req);
    if (pickerWarehouseId) {
      if (explicit && explicit !== pickerWarehouseId) {
        throw new recv.ReceiveError("No podés consultar otro Warehouse: tenés uno asignado", 403);
      }
      return pickerWarehouseId;
    }
    if (explicit) return explicit;
    // Sin elegir: el depósito propio si tiene uno, si no el de siempre.
    return (await assignedWarehouseId(req)) ?? svc.defaultWarehouseId(pool);
  }

  return svc.defaultWarehouseId(pool);
}

// Aislamiento de estantería por Warehouse (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste "aislamiento
// completo de estanterías entre Warehouses"): las rutas de arriba validan
// warehouse_id recibido por QUERY/BODY; estas de acá toman un :id de
// estantería directamente -- sin esta validación, un Picker podía leer u
// operar CUALQUIER estantería con solo cambiar el id en la URL, sin pasar
// nunca por warehouse_id. Única fuente de esta regla, compartida por los 6
// endpoints que reciben :id de estantería (nunca se repite por endpoint):
//
// 1) Picker: la estantería DEBE ser de su propio Warehouse -- 403 si no,
//    sin importar qué capacidad tenga (nunca se confía en el warehouse_id
//    de la estantería para autorizar: se compara contra SU asignación).
// 2) ADMIN sin perfil Picker (db_access, u otro perfil): sin restricción,
//    administra estanterías de cualquier Warehouse -- Sistema → Warehouses
//    intacto.
// 3) Cualquier otro rol (DRIVER con warehouse_access, capacidad heredada):
//    nunca accede a una estantería fuera del Warehouse default -- mismo
//    criterio que resolveWarehouseId(), ahora también por :id.
function requireShelfOwnership() {
  return async (req, res, next) => {
    try {
      const shelfId = id(req.params.id);
      if (!shelfId) return res.status(400).json({ ok: false, error: "id inválido" });
      const shelf = await svc.getShelf(pool, shelfId);

      if (req.user?.rol === ROLES.ADMIN) {
        const pickerWarehouseId = await resolvePickerWarehouseId(req);
        if (pickerWarehouseId && shelf.warehouse_id !== pickerWarehouseId) {
          return res.status(403).json({ ok: false, error: "Esa estantería no pertenece a tu Warehouse" });
        }
      } else {
        const defaultId = await svc.defaultWarehouseId(pool);
        if (shelf.warehouse_id !== defaultId) {
          return res.status(403).json({ ok: false, error: "Esa estantería no pertenece a tu Warehouse" });
        }
      }

      req.shelf = shelf;
      next();
    } catch (err) {
      return fail(res, err);
    }
  };
}
const shelfOwnership = requireShelfOwnership();

// Armar un reparto elige por estantería: también pasa recorridos.gestionar.
router.get("/shelves", can("deposito.ver", "recorridos.gestionar", "depositos.gestionar"), async (req, res) => {
  try {
    const warehouseId = await resolveWarehouseId(req);
    if (!warehouseId) return res.status(400).json({ ok: false, error: "warehouse_id inválido" });
    res.json({ ok: true, warehouse_id: warehouseId, shelves: await svc.listShelves(pool, warehouseId) });
  } catch (err) { fail(res, err); }
});

// Quién puede elegir en qué Warehouse crea una estantería (ver informe
// "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste "POST
// /shelves"): un Picker SIEMPRE crea en el suyo propio (un warehouse_id
// explícito distinto es acceso cruzado, 403). Un ADMIN con db_access (sin
// ser Picker) puede elegir cualquiera, para Sistema → Warehouses. Un ADMIN
// con SOLO warehouse_access (sin db_access, sin ser Picker) -- o cualquier
// otro rol que llegue acá, ej. DRIVER -- NO obtiene administración global
// solo por esa capacidad: un warehouse_id explícito es 403; sin él, cae en
// el default de siempre (createShelf() lo resuelve, compatibilidad con
// Larrazabal intacta).
async function resolveWarehouseIdForCreate(req, explicitId) {
  if (req.user?.rol === ROLES.ADMIN) {
    const pickerWarehouseId = await resolvePickerWarehouseId(req);
    if (pickerWarehouseId) {
      if (explicitId && explicitId !== pickerWarehouseId) {
        throw new recv.ReceiveError("No podés crear una estantería en otro Warehouse: tenés uno asignado", 403);
      }
      return pickerWarehouseId;
    }
    if (await hasAny(req.user, "depositos.gestionar")) {
      return explicitId; // null -> createShelf() cae en el default
    }
  }
  if (explicitId) {
    throw new recv.ReceiveError("No tenés permiso para crear una estantería en un Warehouse específico", 403);
  }
  return null;
}

router.post("/shelves", shelfAdmin, (req, res) =>
  withTx(res, async (client) => {
    const b = req.body ?? {};
    const warehouseId = await resolveWarehouseIdForCreate(req, b.warehouse_id ? id(b.warehouse_id) : null);
    return { shelf: await svc.createShelf(client, {
      warehouse_id: warehouseId,
      code: b.code, name: b.name, sort_order: b.sort_order,
    }) };
  }, 201)
);

router.put("/shelves/:id", shelfAdmin, shelfOwnership, (req, res) =>
  withTx(res, async (client) => {
    const shelfId = id(req.params.id);
    if (!shelfId) throw new svc.ShelfError("id inválido");
    const b = req.body ?? {};
    return { shelf: await svc.updateShelf(client, shelfId, { name: b.name, sort_order: b.sort_order, active: b.active }) };
  })
);

router.delete("/shelves/:id", shelfAdmin, shelfOwnership, (req, res) =>
  withTx(res, async (client) => {
    const shelfId = id(req.params.id);
    if (!shelfId) throw new svc.ShelfError("id inválido");
    return svc.deleteShelf(client, shelfId);
  })
);

router.get("/shelves/:id/postal-codes", shelfView, shelfOwnership, async (req, res) => {
  try {
    const shelfId = id(req.params.id);
    if (!shelfId) return res.status(400).json({ ok: false, error: "id inválido" });
    await svc.getShelf(pool, shelfId);
    // postal_codes = el mapa entero (lo que usa el sorteo); manual/from_zones/zones lo separan
    const map = await zones.shelfMap(pool, shelfId);
    res.json({ ok: true, postal_codes: await svc.postalCodesOf(pool, shelfId), ...map });
  } catch (err) { fail(res, err); }
});

router.get("/zones", shelfView, async (_req, res) => {
  try { res.json({ ok: true, zones: await zones.listZones(pool) }); } catch (err) { fail(res, err); }
});

// Vincula zonas a la estantería: sus CP pasan a la estantería y los maneja la
// zona. Informa lo agregado, lo quitado, lo adoptado (estaba a mano), lo
// movido de otra estantería y los paquetes ya estanteados que quedaron lejos.
router.put("/shelves/:id/zones", shelfAdmin, shelfOwnership, (req, res) =>
  withTx(res, async (client) => {
    const shelfId = id(req.params.id);
    if (!shelfId) throw new svc.ShelfError("id inválido");
    return zones.setShelfZones(client, shelfId, req.body?.zone_ids, { actor: req.user?.username ?? req.user?.id });
  })
);

// Choferes habituales: no asignan nada, solo se sugieren al armar el reparto
// (si la configuración de zonas lo pide).
router.get("/shelves/:id/drivers", shelfView, shelfOwnership, async (req, res) => {
  const shelfId = id(req.params.id);
  if (!shelfId) return res.status(400).json({ ok: false, error: "id inválido" });
  try { res.json({ ok: true, drivers: await driverLinks.shelfDrivers(pool, shelfId) }); } catch (err) { fail(res, err); }
});

router.put("/shelves/:id/drivers", shelfAdmin, shelfOwnership, (req, res) =>
  withTx(res, async (client) => {
    const shelfId = id(req.params.id);
    if (!shelfId) throw new svc.ShelfError("id inválido");
    return { drivers: await driverLinks.setShelfDrivers(client, shelfId, req.body?.driver_ids, { actor: req.user?.username ?? req.user?.id }) };
  })
);

// Reemplaza el mapa entero, como la carga de tarifas. Informa qué no se pudo
// leer, qué no está en el catálogo, de dónde se movió cada CP y cuántos
// paquetes ya estanteados quedaron descolocados: nada se mueve solo.
router.put("/shelves/:id/postal-codes", shelfAdmin, shelfOwnership, (req, res) =>
  withTx(res, async (client) => {
    const shelfId = id(req.params.id);
    if (!shelfId) throw new svc.ShelfError("id inválido");
    const b = req.body ?? {};
    return svc.replacePostalCodes(client, shelfId, b.codes, { addMissing: b.add_missing === true });
  })
);

// ?format=svg devuelve la etiqueta lista para imprimir; sin eso, JSON.
router.get("/shelves/:id/label", shelfView, shelfOwnership, async (req, res) => {
  try {
    const shelfId = id(req.params.id);
    if (!shelfId) return res.status(400).json({ ok: false, error: "id inválido" });
    const label = await svc.shelfLabel(pool, shelfId);
    if (String(req.query.format) === "svg") {
      res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
      return res.send(label.svg);
    }
    res.json({ ok: true, label });
  } catch (err) { fail(res, err); }
});

router.get("/shelves/:id/deliveries", shelfView, shelfOwnership, async (req, res) => {
  try {
    const shelfId = id(req.params.id);
    if (!shelfId) return res.status(400).json({ ok: false, error: "id inválido" });
    const shelf = await svc.getShelf(pool, shelfId);
    res.json({ ok: true, shelf, deliveries: await svc.shelfContents(pool, shelfId, { limit: req.query.limit }) });
  } catch (err) { fail(res, err); }
});

// Para probar el mapa sin un bulto en la mano: a qué estantería iría este CP
// (y, con ?lat=&lng=, ese punto: si cae en un polígono, gana el polígono).
router.get("/shelf-for/:postalCode", shelfView, async (req, res) => {
  try {
    const warehouseId = await resolveWarehouseId(req);
    const norm = geo.normalizePostalCode(req.params.postalCode);
    const shelf = await svc.shelfForDelivery(pool, warehouseId, { postalCodeNorm: norm, lat: req.query.lat, lng: req.query.lng });
    res.json({ ok: true, postal_code_norm: norm, shelf });
  } catch (err) { fail(res, err); }
});

// «Consultar» (app del picker): escaneás un paquete y dice a qué estantería
// le toca ir, en cuál está y si su ubicación es dudosa. Solo lectura: no da
// de alta envíos que Lynx no tiene, no consulta el estado a Mercado Libre ni
// guarda el QR leído. Es POST porque el QR de ML es un JSON: no va en la URL.
router.post("/lookup", shelfView, async (req, res) => {
  const b = req.body ?? {};
  try {
    const warehouseId = await resolveWarehouseId(req);
    const found = await scan.resolveScan(pool, b.qr ?? b.code ?? b.tracking, { allowImport: false, refreshStatus: false, keepQr: false });
    res.json({ ok: true, ...(await lookup.lookupDelivery(pool, { deliveryId: found.deliveryId, warehouseId })) });
  } catch (err) {
    if (scan.sendScanError(res, err)) return;
    fail(res, err);
  }
});

/* ---------- recepción en planta ---------- */

// Un escaneo, siete verificaciones. Identificar el bulto es del resolvedor
// único (current/scan/resolveScan.js): QR de ML, etiqueta de LightData o de
// Lynx, todos al mismo Delivery. Lo que habla con Mercado Libre o LightData
// (alta, estado) corre ANTES de la transacción: son llamadas lentas con su
// propia conexión. Ninguna alerta frena el ingreso.
router.post("/receive", pickerReceive, async (req, res) => {
  const b = req.body ?? {};
  // Colectas en vivo · Control 3: con colecta_route_id, el paquete recibido se
  // atribuye a la parada de esa colecta de su misma tienda (evidencia
  // ESCANEO_COLECTA). Sin él, solo se atribuye si el chofer lo escaneó al
  // retirarlo (ESCANEO_TIENDA). La recepción en sí no cambia en nada.
  let colectaRouteId = null;
  if (b.colecta_route_id !== undefined && b.colecta_route_id !== null && b.colecta_route_id !== "") {
    colectaRouteId = Number(b.colecta_route_id);
    if (!Number.isInteger(colectaRouteId) || colectaRouteId <= 0) return res.status(400).json({ ok: false, error: "colecta_route_id inválido" });
    try {
      const r = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.routes WHERE id = $1 AND type = 'PICKUP'`, [colectaRouteId]);
      if (!r.rows.length) return res.status(404).json({ ok: false, error: "la colecta elegida no existe" });
      const mine = await resolvePickerWarehouseId(req);
      const destino = r.rows[0].warehouse_id ?? null;
      if (mine && destino !== null && destino !== mine) return res.status(403).json({ ok: false, error: "esa colecta va a otro depósito" });
    } catch (err) { return fail(res, err); }
  }
  let found;
  try {
    found = await scan.resolveScan(pool, b.qr ?? b.code ?? b.tracking, { deps: scanDeps });
  } catch (err) {
    if (scan.sendScanError(res, err)) return;
    return fail(res, err);
  }
  // «Recepcionar» sin colecta, A PEDIDO del cliente (avisar_colecta: true, lo
  // manda la app del picker desde el 3-dic-2026): si el paquete es de una
  // colecta de hoy y nada lo va a sumar solo, se frena y se ofrecen esas
  // colectas (409 COLECTA_PENDIENTE). Quien no lo pide (el panel, las apps
  // viejas) recibe como siempre; el «Recibir igual» de la app es reenviar sin
  // pedirlo. Si el control falla, la recepción sigue como siempre.
  if (!colectaRouteId && b.avisar_colecta === true) {
    try {
      const colectas = await recep.colectasPendientesParaEscaneo(pool, { deliveryId: found.deliveryId, warehouseId: req.pickerWarehouseId ?? null });
      if (colectas.length) {
        const error = colectas.length === 1
          ? `Este paquete es de la colecta ${colectas[0].name}: recibilo en esa colecta para que se cuente.`
          : `Este paquete es de una colecta de hoy${colectas[0].store_name ? ` de ${colectas[0].store_name}` : ""}: recibilo en su colecta para que se cuente.`;
        return res.status(409).json({ ok: false, code: "COLECTA_PENDIENTE", error, delivery_id: found.deliveryId, colectas });
      }
    } catch (err) {
      console.error("❌ /v2/warehouse/receive: control de colecta pendiente", err);
    }
  }
  // La reconsulta de dirección a Mercado Libre también va antes de la
  // transacción: adentro corría con el lock de delivery_status tomado.
  const refreshGeo = await recv.prefetchGeo(pool, found.deliveryId, { actor: req.user.username });

  return withTx(res, async (client) => {
    const result = await recv.receive(client, {
      deliveryId: found.deliveryId, actor: req.user.username, ml: { ...found.ml, refreshGeo },
      warehouseId: req.pickerWarehouseId,
    });
    // La atribución nunca bloquea la recepción: corre en un savepoint y, si
    // falla por algo inesperado, se deshace solo ella y el paquete queda
    // recibido igual (sin atribuir; coordinación lo puede asignar después).
    const who = { deliveryId: found.deliveryId, actor: req.user.username, warehouseId: req.pickerWarehouseId };
    let colecta;
    await client.query("SAVEPOINT colecta_atribucion");
    try {
      colecta = colectaRouteId
        ? await recep.attributeScan(client, { ...who, routeId: colectaRouteId })
        : await recep.attributeFromStoreScan(client, who);
      await client.query("RELEASE SAVEPOINT colecta_atribucion");
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT colecta_atribucion");
      console.error("❌ /v2/warehouse/receive: atribución a colecta", err);
      colecta = { status: "ERROR", text: "no se pudo registrar a qué colecta pertenece: la recepción quedó hecha", route_id: colectaRouteId };
    }
    return { ...result, colecta };
  });
});

router.get("/colectas", pickerReceive, async (req, res) => {
  const date = String(req.query.date ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: "date requerido (AAAA-MM-DD)" });
  try {
    // Solo las que van a su depósito, o sin destino cargado (RUT-09).
    const mine = await resolvePickerWarehouseId(req);
    const todas = await recep.colectasParaRecepcion(pool, date);
    // Pasada de la tienda (1 de 2) y las que faltan ese día: se calculan con
    // TODAS las colectas, no solo las de este depósito (la otra pasada puede ir a otro).
    await pasadas.marcarPasadasRecepcion(pool, date, todas);
    const colectas = todas.filter((c) => !mine || c.warehouse_id === null || c.warehouse_id === mine);
    res.json({ ok: true, date, colectas });
  } catch (err) { fail(res, err); }
});

// Mover escaneando: el paquete (cualquier etiqueta) y después la estantería.
// Mismo movimiento que PUT /deliveries/:id/shelf, sin tener que saber el id.
router.post("/move", pickerReceive, async (req, res) => {
  const b = req.body ?? {};
  let found;
  try {
    found = await scan.resolveScan(pool, b.qr ?? b.code, { allowImport: false, refreshStatus: false });
  } catch (err) {
    if (scan.sendScanError(res, err)) return;
    return fail(res, err);
  }
  return withTx(res, async (client) =>
    recv.moveToShelf(client, found.deliveryId, {
      shelfId: b.shelf_id ? id(b.shelf_id) : null,
      shelfQr: b.shelf_qr ?? null,
      actor: req.user.username,
      warehouseId: req.pickerWarehouseId,
    })
  );
});

// Mover un bulto a mano: se escanea el paquete y después la estantería.
router.put("/deliveries/:id/shelf", pickerReceive, (req, res) =>
  withTx(res, async (client) => {
    const deliveryId = id(req.params.id);
    if (!deliveryId) throw new recv.ReceiveError("id inválido");
    const b = req.body ?? {};
    return recv.moveToShelf(client, deliveryId, {
      shelfId: b.shelf_id ? id(b.shelf_id) : null,
      shelfQr: b.shelf_qr ?? null,
      actor: req.user.username,
      warehouseId: req.pickerWarehouseId,
    });
  })
);

// Bandeja: bultos estanteados donde no les toca por su código postal.
router.get("/misplaced", permit, async (req, res) => {
  try {
    const warehouseId = await resolveWarehouseId(req);
    if (!warehouseId) return res.status(400).json({ ok: false, error: "warehouse_id inválido" });
    res.json({ ok: true, warehouse_id: warehouseId, deliveries: await svc.misplacedTray(pool, warehouseId, { limit: req.query.limit }) });
  } catch (err) { fail(res, err); }
});

// Bandeja: Flex que salieron de la tienda y Mercado Libre no muestra «En camino».
router.get("/flex/not-shipped", permit, async (req, res) => {
  try { res.json({ ok: true, deliveries: await recv.flexNotShippedTray(pool, { limit: req.query.limit }) }); }
  catch (err) { fail(res, err); }
});

/* ------------------------------------------------------------------
 * ETIQUETA DEL BULTO, DESDE LA PLANTA
 * ------------------------------------------------------------------
 * La otra mitad de la etiqueta propia: el bulto llegó sin nada pegado (el
 * vendedor no la imprimió, o se despegó en el camino) y el depósito la imprime
 * acá mismo. Mismo servicio y mismo código que la del vendedor: si el envío ya
 * tenía uno, se reimprime ese y no se genera otro.
 *
 * Va con `permit` (warehouse_access) y no con rol: la imprime quien trabaja en
 * el depósito, sea admin o el chofer con la capacidad.
 */
router.post("/deliveries/:id/label", permit, async (req, res) => {
  try {
    return res.json({ ok: true, label: await labels.labelFor(pool, req.params.id) });
  } catch (err) {
    return res.status(err.statusCode ?? 500).json({ ok: false, error: err.message });
  }
});

// ?bulto=N (1-based, opcional) -- mismo criterio que /v2/deliveries/:id/
// label.svg y la externa (ver labelService.js): sin el parámetro se sirve
// el bulto 1. Nunca recalcula bultos acá -- labelFor() ya devuelve los N
// SVG (uno por cantidad_bultos), esto solo elige cuál de la lista servir.
router.get("/deliveries/:id/label.svg", permit, async (req, res) => {
  try {
    const label = await labels.labelFor(pool, req.params.id);
    const svgs = label.svgs ?? [label.svg];
    const bulto = Math.min(Math.max(Number(req.query.bulto) || 1, 1), svgs.length);
    return res.type("image/svg+xml").send(svgs[bulto - 1]);
  } catch (err) {
    return res.status(err.statusCode ?? 500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
