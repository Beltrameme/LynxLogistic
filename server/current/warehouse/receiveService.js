// Recepción en planta: un escaneo, siete verificaciones, una respuesta que le
// dice al operador qué hacer con el bulto que tiene en la mano.
//
//   1. identificar el envío (QR de Mercado Libre o número de tracking);
//   2. validar o intentar resolver la geolocalización (una reconsulta a ML);
//   3. avisar si quedó pendiente de geolocalizar;
//   4. verificar el estado real en Mercado Libre, si es Flex;
//   5. alertar si un Flex colectado todavía no figura «En camino»;
//   6. indicar la estantería, o «Sin clasificar»;
//   7. registrar el ingreso operativo: ARRIVED_WAREHOUSE y después SHELVED.
//
// Ninguna alerta detiene el ingreso ni la salida (Nico, 9-sep): el problema
// se hace visible y queda en su bandeja, la operación sigue.
//
// Lo que habla con Mercado Libre (alta, reconsulta de dirección, estado del
// shipment) se inyecta en `ml` para que las pruebas no salgan a la red y para
// que el router lo corra ANTES de abrir la transacción: son llamadas lentas
// y con su propia conexión, no van adentro de un BEGIN.

const ops = require("../delivery/opsService");
const geo = require("../delivery/geoService");
const shelves = require("./shelfService");

class ReceiveError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.name = "ReceiveError";
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

/* ---------- reglas puras ---------- */

// El QR de la etiqueta de Mercado Libre trae JSON con id (= shipment/tracking),
// sender_id y hash_code. La app ya acepta también query-string y «un número
// largo»; acá se aceptan los mismos tres formatos para que el panel y la app
// lean lo mismo.
function parseMlQr(payload) {
  const s = String(payload ?? "").trim();
  if (!s) return null;

  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s);
      const id = j.id ?? j.shipment_id ?? j.shipping_id;
      if (id === undefined || id === null || !/^\d+$/.test(String(id))) return null;
      return { tracking: String(id), sender_id: j.sender_id != null ? String(j.sender_id) : null, hash_code: j.hash_code ?? null };
    } catch { return null; }
  }
  const qs = s.match(/(?:^|[?&])(?:id|shipment_id|shipping_id)=(\d+)/i);
  if (qs) {
    const sender = s.match(/(?:^|[?&])(?:sender_id|senderId)=(\d+)/i);
    return { tracking: qs[1], sender_id: sender ? sender[1] : null, hash_code: null };
  }
  if (/^\d{8,}$/.test(s)) return { tracking: s, sender_id: null, hash_code: null };
  return null;
}

// Estados operativos desde los que un escaneo en planta registra el ingreso.
// ASSIGNED_TO_ROUTE no: sacarlo de la ruta es una decisión del panel, no del
// escáner. SHELVED es «ya está acá».
const RECEIVABLE = new Set([
  ops.OPS.ENTERED, ops.OPS.COLLECTED, ops.OPS.ARRIVED_WAREHOUSE,
  ops.OPS.OUT_FOR_DELIVERY, ops.OPS.NOT_DELIVERED,
]);

const ALERT_TEXT = {
  GEO_PENDING:         "Falta confirmar la ubicación. Queda en Pendientes de geolocalización.",
  POSTAL_CODE_UNKNOWN: "El código postal no está en el catálogo. Va a «Sin clasificar».",
  FLEX_NOT_SHIPPED:    "Colectado, pero Mercado Libre todavía no lo muestra «En camino».",
  SHELF_MISMATCH:      "Ya estaba estanteado en otro lugar. Si lo movés, escaneá la estantería nueva.",
  IN_ROUTE:            "Está asignado a un recorrido. Para volver a estantearlo, sacalo del recorrido en el panel.",
  // Texto genérico; el que se muestra lo arma closedText() según el estado y quién lo cerró.
  CLOSED:              "Este envío está cerrado (entregado o cancelado): no vuelve a planta. Si trae una cobranza o un cambio, se rinde en el Baúl.",
  ML_UNREACHABLE:      "No se pudo consultar a Mercado Libre; se sigue con el último estado conocido.",
  RETURN_TO_STORE:     "Está marcado para devolver a la tienda (Baúl): no sale a reparto. Separalo; si la marca es un error, se quita en Baúl → Para devolver a la tienda.",
  ORPHAN_ROUTE:        "Figuraba asignado a un recorrido que ya se cerró: se reingresa a planta.",
  LEFT_ROUTE:          "Estaba en un recorrido abierto: se sacó.",
};
const alert = (code, extra = {}) => ({ code, text: ALERT_TEXT[code], ...extra });

// CLOSED dice qué pasó y quién lo cerró: antes decía «Mercado Libre ya cerró»
// también para un envío de LightData o uno cerrado a mano. El proveedor sale
// del evento de cierre automático (opsService.reconcileFromProvider).
async function closedText(db, deliveryId, status) {
  const { rows } = await db.query(
    `SELECT substring(notes FROM '^Cierre automático: (.+) informó') AS provider FROM public.delivery_ops_events
      WHERE delivery_id = $1 AND to_status = $2 ORDER BY id DESC LIMIT 1`,
    [deliveryId, status]
  );
  const by = rows[0]?.provider ?? null;
  if (status === ops.OPS.DELIVERED) {
    return { closed_by: by, text: `${by ? `${by} lo dio por entregado` : "Este envío ya está entregado"}: no vuelve a planta. Si el chofer trae una cobranza o un cambio, se rinde en el Baúl.` };
  }
  return { closed_by: by, text: `${by ? `${by} lo canceló` : "Este envío está cancelado"}: no vuelve a reparto. Si lo trae un chofer, recibilo en el Baúl.` };
}

/* ---------- el punto de control ---------- */

// El bulto entró a planta estando reservado en un recorrido abierto (en la
// calle, o un Turbo que todavía no lo retiró): ya está acá, así que la
// reserva se libera (vuelve a poder armarse y otro chofer lo puede retirar)
// y se avisa de qué recorrido salió. Un Turbo queda esperando algo que ya
// no está en la tienda: lo resuelve el coordinador.
async function leaveOpenRoutes(db, deliveryId) {
  const { rows } = await db.query(
    `UPDATE public.route_stop_deliveries rsd SET released_at = NOW()
       FROM public.route_stops rs JOIN public.routes r ON r.id = rs.route_id
      WHERE rs.id = rsd.route_stop_id AND rsd.delivery_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL
        AND r.status NOT IN ('COMPLETED','CANCELLED')
      RETURNING r.id::int AS route_id, r.type, r.driver_id::int AS driver_id`,
    [deliveryId]
  );
  const out = [];
  for (const r of rows) {
    const drv = r.driver_id ? await db.query(
      `SELECT concat_ws(' ', u.first_name, u.last_name) AS name, u.username FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.id = $1`,
      [r.driver_id]
    ) : { rows: [] };
    const who = drv.rows[0] ? `de ${drv.rows[0].name || drv.rows[0].username}` : "(sin chofer)";
    const turbo = r.type === "TURBO" ? " Es un Turbo: avisá al coordinador." : "";
    out.push(alert("LEFT_ROUTE", { route_id: r.route_id, route_type: r.type, driver_id: r.driver_id, text: `Estaba en el recorrido #${r.route_id} ${who}: se sacó.${turbo}` }));
  }
  return out;
}

// Su fila en un recorrido abierto (sin resultado ni liberar), o null.
// `loaded_at`: el chofer ya lo retiró (escaneado o contado al cargar).
async function openRouteRow(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT rsd.loaded_at FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE rsd.delivery_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL
        AND r.status NOT IN ('COMPLETED','CANCELLED')
      LIMIT 1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// Busca por el numero de Mercado Libre o por el id interno. Los bultos con
// etiqueta propia (`lynx_code`) NO tienen tracking, asi que el escaneo de esa
// etiqueta resuelve el id antes y entra por ahi.
async function loadForReceive(db, { tracking = null, deliveryId = null } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.usuario_ml_id, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            d.direccion, d.codigo_postal, d.postal_code_norm, d.tipo_envio, d.is_turbo,
            d.delivery_latitude, d.delivery_longitude,
            ds.ops_status, ds.status_ml, ds.geo_status, ds.shelf_id::int AS shelf_id, ds.return_destination,
            (pc.code IS NULL AND d.postal_code_norm IS NOT NULL) AS postal_unknown
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.postal_codes pc ON pc.code = d.postal_code_norm
      WHERE ($1::bigint IS NOT NULL AND d.tracking = $1::bigint)
         OR ($2::int    IS NOT NULL AND d.id      = $2::int)
      FOR UPDATE OF ds`,
    [tracking, deliveryId]
  );
  return rows[0] ?? null;
}

// Reconsulta de dirección a Mercado Libre ANTES de abrir la transacción de la
// recepción: adentro se hacía con el lock de delivery_status tomado. La
// consulta va sin transacción (fetchMlAddress, con su tope de tiempo) y solo
// guardar lo que trae abre una transacción corta. Devuelve la función
// `ml.refreshGeo` para receive(), que no sale a la red. Nunca falla: si
// Mercado Libre no responde, el envío sigue pendiente.
async function prefetchGeo(pool, deliveryId, { actor = null } = {}) {
  let result = null;
  let client;
  try {
    const { rows } = await pool.query(`SELECT geo_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    if (rows[0]?.geo_status === geo.GEO_STATUS.PENDING) {
      const f = await geo.fetchMlAddress(pool, deliveryId);
      if (!f.address) {
        result = { status: f.result.status, retried: false };
      } else {
        client = await pool.connect();
        await client.query("BEGIN");
        const r = await geo.applyMlAddress(client, deliveryId, f.address, { actor });
        await client.query("COMMIT");
        result = { status: r.status, retried: !!r.retried };
      }
    }
  } catch (err) {
    try { await client?.query("ROLLBACK"); } catch {}
    console.error("❌ recepción: reconsulta de dirección", err.message);
  } finally {
    client?.release?.();
  }
  return async () => result ?? { status: geo.GEO_STATUS.PENDING, retried: false };
}

// Recibe el bulto. `tracking` ya resuelto (el router parsea el QR y da de
// alta el envío si hace falta, fuera de la transacción). Devuelve la
// respuesta completa para la app y el panel.
async function receive(db, { tracking = null, deliveryId = null, actor = null, warehouseId = null, ml = {} } = {}) {
  const selector = { tracking, deliveryId };
  const d = await loadForReceive(db, selector);
  if (!d) throw new ReceiveError(`El envío ${tracking ?? deliveryId} no está en Lynx`, 404);
  const wid = warehouseId ?? (await shelves.defaultWarehouseId(db));
  const alerts = [];

  // 2 y 3 · geolocalización: si está pendiente, el resultado de la
  // reconsulta que el caller ya hizo fuera de esta transacción (prefetchGeo);
  // sin ella no se sale a Mercado Libre desde acá. Después se sigue.
  let geoOut = { status: d.geo_status, retried: false };
  if (d.geo_status === geo.GEO_STATUS.PENDING && ml.refreshGeo) {
    try {
      const r = await ml.refreshGeo(db, d.id);
      geoOut = { status: r.status, retried: !!r.retried };
    } catch (err) {
      console.error("❌ recepción: reconsulta de dirección", err.message);
      geoOut = { status: d.geo_status, retried: false };
    }
  }
  if (geoOut.status === geo.GEO_STATUS.PENDING) alerts.push(alert("GEO_PENDING"));

  // releer lo que la reconsulta pudo cambiar (CP, catálogo)
  const fresh = await loadForReceive(db, selector);
  if (fresh.postal_unknown) alerts.push(alert("POSTAL_CODE_UNKNOWN", { postal_code: fresh.postal_code_norm }));
  // Volvió para la tienda (Baúl) y entra por Planta: no se frena (ninguna
  // alerta frena), pero se avisa y queda escrito en el evento de ingreso.
  const toStore = fresh.return_destination === "TIENDA";
  if (toStore) alerts.push(alert("RETURN_TO_STORE"));
  const storeNote = toStore ? " · marcado para devolver a la tienda" : "";

  // 4 y 5 · Flex: el estado real lo dice Mercado Libre; Lynx solo lo lee
  let flex = { checked: false, status_ml: fresh.status_ml, expected: "En camino", ok: null };
  if (fresh.tipo_envio === "flex") {
    flex.checked = true;
    if (ml.statusUnreachable) alerts.push(alert("ML_UNREACHABLE"));
    // «En camino» o ya cerrado por Mercado Libre: nada que reclamar. Lo demás
    // (listo para enviar, pendiente, sin estado) es un Flex colectado que ML
    // todavía no vio salir. Solo con evidencia (ops.flexNotShippedNotice): de
    // un envío de LightData sin estado informado no se sabe nada (ok: null).
    flex.ok = ops.mlShipped(fresh.status_ml) || ops.mlClosed(fresh.status_ml);
    const lightdata = (await db.query(`SELECT ${ops.LIGHTDATA_GOVERNED_SQL("d")} AS ld FROM public.deliveries d WHERE d.id = $1`, [fresh.id])).rows[0]?.ld === true;
    const notice = ops.flexNotShippedNotice({ statusMl: fresh.status_ml, lightdata });
    if (!flex.ok && !notice) flex.ok = null;
    flex.source = lightdata ? "lightdata" : "mercadolibre";
    if (notice) {
      const extra = { status_ml: fresh.status_ml, source: notice.source };
      if (notice.source === "lightdata") extra.text = "Colectado, pero según LightData Mercado Libre todavía no lo muestra «En camino».";
      alerts.push(alert("FLEX_NOT_SHIPPED", extra));
    }
  }

  // 6 · estantería que le toca por el mapa de hoy (polígono, si no CP)
  const target = await shelves.shelfForDelivery(db, wid, {
    postalCodeNorm: fresh.postal_code_norm, lat: fresh.delivery_latitude, lng: fresh.delivery_longitude,
  });

  // 7 · registrar el ingreso
  const from = fresh.ops_status;
  const transitions = [];
  let already = false;
  let shelf = target;

  // Custodia ACTUAL antes de decidir qué hacer con el escaneo (ver informe
  // "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste
  // "Recepción posterior"): si el Delivery todavía está bajo custodia de
  // OTRO Warehouse (nunca salió de ahí por una colecta válida), este scanner
  // no puede aceptarlo como una recepción nueva -- hace falta COLLECTED
  // primero. No afecta el flujo de un solo depósito (ahí custody siempre
  // coincide con wid), ni reingresos legítimos (NOT_DELIVERED, COLLECTED,
  // etc. ya dejan custody en null antes de llegar acá).
  const custody = await ops.currentCustodyWarehouseId(db, fresh.id);
  const custodyElsewhere = custody !== null && custody !== wid;
  // ASSIGNED_TO_ROUTE sin recorrido abierto: quedó huérfano (un recorrido que
  // se cerró sin decidir dónde estaba el bulto). Nada más lo destraba: se
  // reingresa como cualquier recepción, con su alerta.
  // ASSIGNED_TO_ROUTE que el chofer ya retiró (escaneado, o contado al
  // cargar un reparto que todavía no salió): si entra por Planta es que lo
  // devolvió. Se recibe como lo que vuelve de la calle y sale del recorrido.
  // Antes daba IN_ROUTE («sacalo del recorrido en el panel»), que el panel no
  // puede con el reparto cargado, y al cancelar quedaba en el Baúl del chofer.
  const openRow = from === ops.OPS.ASSIGNED_TO_ROUTE ? await openRouteRow(db, fresh.id) : null;
  const orphan = from === ops.OPS.ASSIGNED_TO_ROUTE && !openRow;
  const returned = !!openRow?.loaded_at;

  if (ops.TERMINAL.has(from)) {
    alerts.push(alert("CLOSED", { ops_status: from, ...(await closedText(db, fresh.id, from)) }));
    shelf = null;
  } else if (from === ops.OPS.ASSIGNED_TO_ROUTE && !orphan && !returned) {
    alerts.push(alert("IN_ROUTE"));
    shelf = fresh.shelf_id ? await shelves.getShelf(db, fresh.shelf_id) : null;
  } else if (from === ops.OPS.SHELVED) {
    if (custodyElsewhere) {
      throw new ReceiveError(`El envío está bajo custodia de otro Warehouse: hace falta una colecta válida antes de recepcionarlo acá`, 409, { ops_status: from, custody_warehouse_id: custody });
    }
    // reescaneo EN EL MISMO Warehouse: informa dónde está, no lo mueve
    // (desplazamiento físico entre estanterías, nunca bloquea -- Nico, 9-sep).
    already = true;
    const current = fresh.shelf_id ? await shelves.getShelf(db, fresh.shelf_id) : null;
    if (current && current.id !== target.id) {
      alerts.push(alert("SHELF_MISMATCH", { current: current.code, suggested: target.code }));
      shelf = { ...current, unclassified: !!current.unclassified, suggested: target.code };
    } else if (!current) {
      // estanteado sin estantería registrada (dato viejo): se completa ahora
      await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = COALESCE(shelved_at, NOW()) WHERE delivery_id = $1`, [fresh.id, target.id]);
    }
  } else if (RECEIVABLE.has(from) || orphan || returned) {
    if ((from === ops.OPS.ARRIVED_WAREHOUSE || orphan) && custodyElsewhere) {
      throw new ReceiveError(`El envío está bajo custodia de otro Warehouse: hace falta una colecta válida antes de recepcionarlo acá`, 409, { ops_status: from, custody_warehouse_id: custody });
    }
    if (orphan) alerts.push(alert("ORPHAN_ROUTE"));
    if (from !== ops.OPS.ARRIVED_WAREHOUSE) {
      await ops.transition(db, fresh.id, ops.OPS.ARRIVED_WAREHOUSE, { source: "scanner", actor, notes: `recepción en planta${storeNote}`, warehouseId: wid });
      transitions.push(ops.OPS.ARRIVED_WAREHOUSE);
    }
    await ops.transition(db, fresh.id, ops.OPS.SHELVED, { source: "scanner", actor, notes: `estantería ${target.code}${storeNote}`, warehouseId: wid });
    transitions.push(ops.OPS.SHELVED);
    await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [fresh.id, target.id]);
    alerts.push(...(await leaveOpenRoutes(db, fresh.id)));
  } else {
    throw new ReceiveError(`El envío está ${from}: el escáner no sabe qué hacer con ese estado`, 409, { ops_status: from });
  }

  const to = transitions.length ? transitions[transitions.length - 1] : from;
  return {
    delivery: {
      id: fresh.id, tracking: fresh.tracking, store: fresh.store, receiver: fresh.receiver,
      direccion: fresh.direccion, postal_code: fresh.postal_code_norm ?? fresh.codigo_postal,
      tipo_envio: fresh.tipo_envio, is_turbo: !!fresh.is_turbo,
    },
    shelf: shelf ? { id: shelf.id, code: shelf.code, name: shelf.name, unclassified: !!shelf.unclassified, suggested: shelf.suggested ?? null } : null,
    ops: { from, to, transitions, already_here: already },
    geo: { status: geoOut.status, retried: geoOut.retried },
    flex,
    alerts,
  };
}

// Mover un bulto a mano: se escanea el paquete y después la estantería
// (o se elige en el panel). Solo lo que está físicamente en planta.
async function moveToShelf(db, deliveryId, { shelfId = null, shelfQr = null, actor = null, warehouseId = null } = {}) {
  let targetId = shelfId;
  if (!targetId && shelfQr) {
    const token = shelves.parseShelfQr(shelfQr);
    if (!token) throw new ReceiveError("El QR escaneado no es de una estantería");
    const { rows } = await db.query(`SELECT id::int AS id FROM public.warehouse_shelves WHERE qr_token::text = $1`, [token]);
    if (!rows.length) throw new ReceiveError("Esa estantería no existe", 404);
    targetId = rows[0].id;
  }
  if (!targetId) throw new ReceiveError("Falta la estantería destino");
  const target = await shelves.getShelf(db, targetId);
  if (!target.active) throw new ReceiveError(`La estantería ${target.code} está desactivada`, 409);
  // El Picker solo mueve bultos dentro de SU Warehouse -- ver informe
  // "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías": ningún
  // paquete puede ubicarse en una estantería de otro Warehouse.
  if (warehouseId != null && target.warehouse_id !== warehouseId) {
    throw new ReceiveError(`La estantería ${target.code} no pertenece a tu Warehouse`, 409);
  }

  const { rows } = await db.query(
    `SELECT ops_status, shelf_id::int AS shelf_id FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
    [deliveryId]
  );
  if (!rows.length) throw new ReceiveError(`El envío ${deliveryId} no existe`, 404);
  const { ops_status, shelf_id } = rows[0];
  if (ops_status !== ops.OPS.SHELVED && ops_status !== ops.OPS.ARRIVED_WAREHOUSE) {
    throw new ReceiveError(`El envío está ${ops_status}: solo se mueve lo que está en planta`, 409, { ops_status });
  }
  // Custodia real del bulto (ver auditoría previa a PR 6, PR 5.1): hasta
  // acá solo se validaba la estantería DESTINO (arriba), nunca que el
  // delivery estuviera bajo custodia del Warehouse del Picker que pide el
  // movimiento -- un Picker de otro Warehouse podía reubicar acá un bulto
  // que nunca colectó de ahí. Mismo criterio que receive() (custodyElsewhere).
  // warehouseId == null (caller sin scoping de Warehouse -- hoy solo los
  // tests de integración legacy pre-multi-warehouse) deja el comportamiento
  // previo intacto, igual que el check de estantería destino de arriba.
  if (warehouseId != null) {
    const custody = await ops.currentCustodyWarehouseId(db, deliveryId);
    if (custody !== null && custody !== warehouseId) {
      throw new ReceiveError(`El envío está bajo custodia de otro Warehouse: hace falta una colecta válida antes de reubicarlo acá`, 409, { ops_status, custody_warehouse_id: custody });
    }
    // Custodia nula: el único caso legítimo es el dato viejo que receive()
    // ya repara en su propio flujo ("estanteado sin estantería registrada",
    // ver recv.receive() línea ~178) -- SHELVED sin shelf_id vivo. Cualquier
    // otra custodia nula (ej. un ARRIVED_WAREHOUSE cuyo evento de llegada
    // quedó sin warehouse_id) no se repara silenciosamente acá: tiene que
    // pasar por receive(), que sí sabe reconciliar el estado completo.
    const legacyShelvedSinEstanteria = ops_status === ops.OPS.SHELVED && shelf_id === null;
    if (custody === null && !legacyShelvedSinEstanteria) {
      throw new ReceiveError(`El envío no tiene custodia registrada en ningún Warehouse: no se puede reubicar sin pasar antes por recepción`, 409, { ops_status });
    }
  }
  if (ops_status === ops.OPS.ARRIVED_WAREHOUSE) {
    await ops.transition(db, deliveryId, ops.OPS.SHELVED, { source: "scanner", actor, notes: `estantería ${target.code}`, warehouseId: target.warehouse_id });
  }
  const fromShelf = shelf_id ? await shelves.getShelf(db, shelf_id) : null;
  await db.query(`UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW() WHERE delivery_id = $1`, [deliveryId, target.id]);
  if (fromShelf && fromShelf.id !== target.id) {
    await db.query(
      `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, notes)
       VALUES ($1,'SHELVED','SHELVED','scanner',$2,$3)`,
      [deliveryId, actor, `movido de ${fromShelf.code} a ${target.code}`]
    );
  }
  return { from: fromShelf ? fromShelf.code : null, shelf: { id: target.id, code: target.code, name: target.name } };
}

/* ---------- bandeja Flex ---------- */

// Flex que ya salieron de la tienda pero Mercado Libre todavía no muestra
// «En camino». Así ningún paquete olvidado se pierde aunque nunca pase por el
// escáner de planta (turbo, colecta que va directo a reparto). Uno de
// LightData sin estado informado no entra: no hay evidencia (10-nov);
// `source` dice de dónde sale el estado.
async function flexNotShippedTray(db, { limit = 300 } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            CASE WHEN ${ops.LIGHTDATA_GOVERNED_SQL("d")} THEN 'lightdata' ELSE 'mercadolibre' END AS source,
            d.is_turbo, ds.ops_status, ds.status_ml, ds.pickup_at, ds.ops_status_at, ds.shelf_id::int AS shelf_id,
            sh.code AS shelf_code,
            (SELECT e.actor FROM public.delivery_ops_events e
              WHERE e.delivery_id = d.id AND e.to_status = 'COLLECTED' ORDER BY e.at DESC LIMIT 1) AS collected_by
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
      WHERE d.tipo_envio = 'flex'
        AND ds.ops_status IN ('COLLECTED','ARRIVED_WAREHOUSE','SHELVED','ASSIGNED_TO_ROUTE','OUT_FOR_DELIVERY','NOT_DELIVERED')
        AND (ds.status_ml IS NULL OR NOT (ds.status_ml = ANY($2::text[])))
        AND NOT (ds.status_ml IS NULL AND ${ops.LIGHTDATA_GOVERNED_SQL("d")})
      ORDER BY ds.pickup_at NULLS LAST, d.id
      LIMIT $1`,
    [Math.min(Number(limit) || 300, 1000), [...ops.ML_SHIPPED_VALUES, ...ops.ML_CLOSED_VALUES]]
  );
  return rows;
}

module.exports = {
  ReceiveError, RECEIVABLE, ALERT_TEXT,
  parseMlQr, prefetchGeo, receive, moveToShelf, flexNotShippedTray,
};
