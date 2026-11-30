// Recorridos (Route / RouteStop) con detalle por tipo de parada, horarios
// de corte por tienda y máquinas de estado.
//
// Todas las funciones reciben un `db` con .query(). Las que hacen varias
// escrituras esperan un client con transacción abierta (el router la abre).
// Las reglas de negocio están en funciones puras arriba (probables sin base).

const ops = require("../delivery/opsService");
const { direccionConLocalidad } = require("./storeAddress");
const baul = require("../baul/baulService");
const { todayAr } = require("../utils/argentina");

const ROUTE_TYPES = ["PICKUP", "DELIVERY", "TURBO"];
const STOP_TYPES = ["PICKUP", "DELIVERY"];
const ROUTE_STATUS = ["PLANNED", "ASSIGNED", "LOADED", "IN_PROGRESS", "COMPLETED", "CANCELLED"];
const STOP_STATUS = ["PENDING", "ARRIVED", "DONE", "SKIPPED"];
const OUTCOMES = { PICKUP: ["COLLECTED", "NOT_READY"], DELIVERY: ["DELIVERED", "NOT_DELIVERED", "RETURNED"] };

class RouteError extends Error {
  constructor(message, statusCode = 409, details = {}) {
    super(message);
    this.name = "RouteError";
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

/* =========================
   Reglas puras
   ========================= */

// Qué paradas admite cada tipo de recorrido.
function stopTypesAllowed(routeType) {
  if (routeType === "PICKUP") return ["PICKUP"];
  if (routeType === "DELIVERY") return ["DELIVERY"];
  return ["PICKUP", "DELIVERY"]; // TURBO: retiro en la tienda + entrega al comprador
}

// Los recorridos que salen cargados del depósito pasan por la compuerta de
// carga (LOADED). Colecta y turbo salen vacíos: van directo a IN_PROGRESS.
function needsLoadGate(routeType) {
  return routeType === "DELIVERY";
}

// Transición de Route. `route` = { type, status, load_expected_count, load_confirmed_count }.
// Devuelve null si está permitida, o el motivo si no.
function routeTransitionError(route, to) {
  const from = route.status;
  if (!ROUTE_STATUS.includes(to)) return `estado inválido: ${to}`;
  if (from === to) return `el recorrido ya está ${to}`;
  if (from === "COMPLETED" || from === "CANCELLED") return `el recorrido está ${from} y no admite cambios`;
  if (to === "CANCELLED") return null;
  switch (to) {
    case "PLANNED":
      return from === "ASSIGNED" ? null : "solo se vuelve a PLANNED desde ASSIGNED";
    case "ASSIGNED":
      return from === "PLANNED" ? null : "solo se asigna desde PLANNED";
    case "LOADED":
      if (from !== "ASSIGNED") return "solo se carga desde ASSIGNED";
      if (!needsLoadGate(route.type)) return `un recorrido ${route.type} no pasa por la carga`;
      if (route.load_expected_count === null || route.load_expected_count === undefined) return "falta load_expected_count (el depósito no contó)";
      // El conteo certifica los paquetes que el depósito contó: si el reparto
      // tiene otra cantidad (se sumó o se quitó algo después), confirmarlo daba
      // por cargado lo que nadie retiró. `open_deliveries` lo pasa quien lo sabe.
      if (route.open_deliveries != null && route.open_deliveries !== route.load_expected_count) {
        return `el reparto tiene ${route.open_deliveries} paquete(s) y el depósito contó ${route.load_expected_count}: hay que volver a contar`;
      }
      if (route.load_confirmed_count !== route.load_expected_count) {
        return `el conteo del chofer (${route.load_confirmed_count ?? "sin confirmar"}) no coincide con el del depósito (${route.load_expected_count})`;
      }
      return null;
    case "IN_PROGRESS":
      if (from === "LOADED") return null;
      if (from === "ASSIGNED") {
        if (needsLoadGate(route.type)) return "un recorrido de reparto sale solo después de LOADED";
        // Colecta: el chofer tiene que haber aceptado antes de poder arrancarla
        // (ver informe "LYNX — auditoría final colectas", Etapa 1). DELIVERY no
        // llega acá (pasa por LOADED) y TURBO no usa driver_confirmation.
        if (route.type === "PICKUP" && route.driver_confirmation !== "ACCEPTED") {
          return "la colecta todavía no fue confirmada por el chofer";
        }
        return null;
      }
      return "solo se inicia desde ASSIGNED o LOADED";
    case "COMPLETED":
      return from === "IN_PROGRESS" ? null : "solo se completa desde IN_PROGRESS";
    default:
      return `transición desconocida a ${to}`;
  }
}

function stopTransitionError(stop, to) {
  const from = stop.status;
  if (!STOP_STATUS.includes(to)) return `estado de parada inválido: ${to}`;
  if (from === to) return `la parada ya está ${to}`;
  if (from === "DONE" || from === "SKIPPED") return `la parada está ${from}`;
  if (to === "ARRIVED") return from === "PENDING" ? null : "solo se llega desde PENDING";
  // En reparto no se obliga a tocar «Llegué» en cada domicilio (Nico, 6-sep):
  // la parada se cierra desde PENDING. En colecta la llegada es explícita
  // porque mide la puntualidad del chofer y de la tienda.
  if (to === "DONE") {
    if (from === "ARRIVED") return null;
    return stop.type === "DELIVERY" ? null : "hay que marcar la llegada antes de cerrar la parada";
  }
  if (to === "SKIPPED") return null;
  return "no se vuelve a PENDING";
}

// Estado operativo que debe tener un envío para entrar a una parada de
// entrega, según el tipo de recorrido.
function opsAllowedToAttach(routeType) {
  if (routeType === "TURBO") return [ops.OPS.ENTERED, ops.OPS.COLLECTED];
  return [ops.OPS.ARRIVED_WAREHOUSE, ops.OPS.SHELVED, ops.OPS.NOT_DELIVERED];
}

// Orden de un Turbo: el retiro en la tienda va antes que la entrega de sus
// envíos (si el chofer llega primero al comprador, no tiene qué entregarle).
// `stops`, en el orden nuevo: { type, store_id, store_name, delivery_store_ids }.
// Una entrega cuya tienda no tiene retiro en el recorrido (el envío ya venía
// colectado) no se ata a ninguno. Devuelve null si el orden vale, o el motivo.
function turboOrderError(stops) {
  const withPickup = new Set(stops.filter((s) => s.type === "PICKUP" && s.store_id != null).map((s) => s.store_id));
  const picked = new Set();
  for (let i = 0; i < stops.length; i++) {
    const s = stops[i];
    if (s.type === "PICKUP") {
      if (s.store_id != null) picked.add(s.store_id);
      continue;
    }
    for (const storeId of s.delivery_store_ids ?? []) {
      if (withPickup.has(storeId) && !picked.has(storeId)) {
        const pickup = stops.find((x) => x.type === "PICKUP" && x.store_id === storeId);
        return `en un Turbo el retiro en ${pickup?.store_name ?? `la tienda ${storeId}`} va antes que su entrega (parada ${i + 1})`;
      }
    }
  }
  return null;
}

/* =========================
   Horarios de corte
   ========================= */

async function getCutoffs(db, storeId) {
  const { rows } = await db.query(
    `SELECT id, weekday, window_seq, cutoff_time, active
       FROM public.store_cutoffs WHERE store_id = $1 ORDER BY weekday, window_seq`,
    [storeId]
  );
  return rows;
}

// Reemplaza el horario semanal completo de una tienda.
// rows: [{ weekday 0..6, window_seq (opcional, 1), cutoff_time 'HH:MM', active (opcional) }]
async function replaceCutoffs(db, storeId, rows) {
  if (!Array.isArray(rows)) throw new RouteError("cutoffs debe ser una lista", 400);
  const seen = new Set();
  for (const r of rows) {
    const weekday = Number(r.weekday);
    const win = Number(r.window_seq ?? 1);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new RouteError(`weekday inválido: ${r.weekday}`, 400);
    if (!Number.isInteger(win) || win < 1) throw new RouteError(`window_seq inválido: ${r.window_seq}`, 400);
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(String(r.cutoff_time ?? ""))) throw new RouteError(`cutoff_time inválido: ${r.cutoff_time}`, 400);
    const key = `${weekday}/${win}`;
    if (seen.has(key)) throw new RouteError(`día ${weekday} pasada ${win} repetida`, 400);
    seen.add(key);
  }
  await db.query(`DELETE FROM public.store_cutoffs WHERE store_id = $1`, [storeId]);
  for (const r of rows) {
    await db.query(
      `INSERT INTO public.store_cutoffs (store_id, weekday, window_seq, cutoff_time, active)
       VALUES ($1,$2,$3,$4,$5)`,
      [storeId, Number(r.weekday), Number(r.window_seq ?? 1), r.cutoff_time, r.active ?? true]
    );
  }
  return getCutoffs(db, storeId);
}

// Corte vigente de una tienda para una fecha y pasada (null si ese día no se colecta).
async function cutoffFor(db, storeId, date, windowSeq = 1) {
  const { rows } = await db.query(
    `SELECT cutoff_time FROM public.store_cutoffs
      WHERE store_id = $1 AND active AND weekday = EXTRACT(DOW FROM $2::date)::int AND window_seq = $3`,
    [storeId, date, windowSeq]
  );
  return rows[0]?.cutoff_time ?? null;
}

/* =========================
   Armado del recorrido
   ========================= */

// routes.warehouse_id es el destino OPERATIVO del recorrido (el Crossdock al
// que se reparte o al que vuelve una colecta) -- concepto distinto y
// ortogonal al origen de cada parada PICKUP (route_stop_pickups.store_id /
// .warehouse_id). Ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", PR 6: siempre tiene que ser un Warehouse activo de tipo
// CROSSDOCK, nunca un Dropoff (mismo criterio que ya exige type='DROPOFF'
// para el origen de una parada de colecta, del otro lado).
async function warehouseExists(db, id, { type = null } = {}) {
  const { rows } = await db.query(`SELECT type FROM public.warehouses WHERE id = $1 AND active`, [id]);
  if (!rows.length) return false;
  if (type !== null && rows[0].type !== type) return false;
  return true;
}

// Crea el recorrido y sus paradas en orden. stops:
//   { type:'PICKUP',   store_id, window_seq?, expected_count?, notes? }
//   { type:'PICKUP',   warehouse_id, expected_count?, notes? }           (origen Dropoff)
//   { type:'DELIVERY', delivery_ids:[...], notes? }   (destino = primer envío)
async function createRoute(db, { type, warehouse_id = null, scheduled_date, capacity = null, notes = null, created_by = null, stops = [] }) {
  if (!ROUTE_TYPES.includes(type)) throw new RouteError(`type inválido: ${type}`, 400);
  if (!scheduled_date || Number.isNaN(Date.parse(scheduled_date))) throw new RouteError("scheduled_date inválida", 400);
  if (capacity !== null && !(Number.isInteger(capacity) && capacity > 0)) throw new RouteError("capacity debe ser un entero positivo", 400);
  if (warehouse_id !== null && !(await warehouseExists(db, warehouse_id, { type: "CROSSDOCK" }))) {
    throw new RouteError("warehouse_id debe ser un Warehouse activo de tipo CROSSDOCK", 400);
  }

  const { rows } = await db.query(
    `INSERT INTO public.routes (type, warehouse_id, scheduled_date, capacity, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::int AS id, qr_token`,
    [type, warehouse_id, scheduled_date, capacity, notes, created_by]
  );
  const routeId = rows[0].id;
  for (const stop of stops) await addStop(db, routeId, stop, { actor: created_by });
  return getRoute(db, routeId);
}

async function loadRoute(db, routeId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, type, status, warehouse_id, driver_id::int AS driver_id, to_char(scheduled_date, 'YYYY-MM-DD') AS scheduled_date, capacity,
            load_expected_count, load_confirmed_count, qr_token, notes, created_by, started_at, completed_at, created_at, updated_at,
            template_id, template_departure_id, departure_time, driver_notified_at, driver_confirmation, driver_confirmation_at,
            turbo_group_id::int AS turbo_group_id
       FROM public.routes WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [routeId]
  );
  if (!rows.length) throw new RouteError("Recorrido inexistente", 404);
  return rows[0];
}

// Un recorrido se arma mientras está PLANNED o ASSIGNED. Con `allowOpen`,
// a un reparto también se le pueden SUMAR paquetes ya cargado o en la calle
// (Nico, 17-oct: «incorporar más paquetes a una carga o recorrido existente,
// con la mayor flexibilidad posible»): el paquete agregado sigue en su
// estantería hasta que el chofer lo escanea al retirarlo.
function assertEditable(route, { allowOpen = false } = {}) {
  if (["PLANNED", "ASSIGNED"].includes(route.status)) return;
  if (allowOpen && route.type === "DELIVERY" && ["LOADED", "IN_PROGRESS"].includes(route.status)) return;
  throw new RouteError(`el recorrido está ${route.status}: ya no se puede armar`);
}

// Si una colecta (PICKUP) ya tenía algo que invalidar -- una respuesta del
// chofer o un aviso ya mandado -- agregar o quitar paradas la vuelve a
// dejar "sin confirmar" (reordenarlas no, desde el 10-nov), igual que ya hacía assignDriver() al
// cambiar de chofer (ver informe "LYNX — Colectas: aprobación
// arquitectónica y plan de implementación", Etapa A, punto 2). Reusa la
// misma condición y el mismo reset que templateService.requestConfirmation
// (no se puede importar esa función acá sin crear una dependencia circular
// routeService -> templateService, ya que hoy va solo en el sentido
// contrario). Queda trazado en route_confirmation_requests con
// reason='EDIT_INVALIDATION' -- nunca 'REQUEST', que es exclusivo de un
// pedido real (manual, masivo o del job de las 17:00). Nunca notifica: el
// admin decide cuándo volver a pedirla.
async function invalidateConfirmationIfNeeded(db, route, { actor = null } = {}) {
  if (route.type !== "PICKUP" || (!route.driver_confirmation && !route.driver_notified_at)) return;
  const upd = await db.query(
    `UPDATE public.routes SET driver_confirmation = NULL, driver_confirmation_at = NULL, driver_notified_at = NULL, updated_at = NOW()
      WHERE id = $1 RETURNING id`,
    [route.id]
  );
  if (upd.rows.length) {
    await db.query(
      `INSERT INTO public.route_confirmation_requests (route_id, previous_confirmation, requested_by, requested_at, reason)
       VALUES ($1,$2,$3,NOW(),'EDIT_INVALIDATION')`,
      [route.id, route.driver_confirmation, actor]
    );
  }
}

// Agrega una parada al final. Para DELIVERY ata los envíos y los pasa a
// ASSIGNED_TO_ROUTE (salvo turbo, que los deja hasta el retiro).
async function addStop(db, routeId, stop, { actor = null, allowOpen = false } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  assertEditable(route, { allowOpen });
  if (!STOP_TYPES.includes(stop?.type)) throw new RouteError(`tipo de parada inválido: ${stop?.type}`, 400);
  if (!stopTypesAllowed(route.type).includes(stop.type)) {
    throw new RouteError(`un recorrido ${route.type} no admite paradas ${stop.type}`, 400);
  }

  const seq = await db.query(`SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM public.route_stops WHERE route_id = $1`, [routeId]);
  const inserted = await db.query(
    `INSERT INTO public.route_stops (route_id, sequence, type, notes) VALUES ($1,$2,$3,$4) RETURNING id::int AS id`,
    [routeId, seq.rows[0].next, stop.type, stop.notes ?? null]
  );
  const stopId = inserted.rows[0].id;

  if (stop.type === "PICKUP") {
    // Origen de la colecta: una Store (como siempre) o un Warehouse DROPOFF,
    // exactamente uno (ver informe "LYNX — Multi-Warehouse, Dropoffs,
    // Pickers y Estanterías", PR 4, punto 1).
    const hasStore = stop.store_id !== undefined && stop.store_id !== null;
    const hasWarehouse = stop.warehouse_id !== undefined && stop.warehouse_id !== null;
    if (hasStore === hasWarehouse) {
      throw new RouteError("una parada PICKUP necesita exactamente uno: store_id o warehouse_id", 400);
    }

    if (hasStore) {
      const storeId = Number(stop.store_id);
      if (!Number.isInteger(storeId)) throw new RouteError("store_id requerido en una parada PICKUP", 400);
      const store = await db.query(`SELECT id FROM public.store_data WHERE id = $1`, [storeId]);
      if (!store.rows.length) throw new RouteError("store_id inexistente", 400);
      const windowSeq = Number(stop.window_seq ?? 1);
      const cutoff = await cutoffFor(db, storeId, route.scheduled_date, windowSeq);
      // La dirección de la tienda se congela igual que el corte: editar la
      // tienda después no puede cambiar un recorrido ya armado (Nico, 9-sep).
      const snap = await db.query(
        `SELECT direccion, localidad, postal_code_norm, latitude, longitude FROM public.store_data WHERE id = $1`,
        [storeId]
      );
      const sd = snap.rows[0] ?? {};
      await db.query(
        `INSERT INTO public.route_stop_pickups (route_stop_id, store_id, cutoff_snapshot, window_snapshot, expected_count,
                                                address_snapshot, postal_code_snapshot, latitude_snapshot, longitude_snapshot, pickup_time_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [stopId, storeId, cutoff, windowSeq, stop.expected_count ?? null,
         direccionConLocalidad(sd.direccion, sd.localidad), sd.postal_code_norm ?? null, sd.latitude ?? null, sd.longitude ?? null, stop.pickup_time ?? null]
      );
    } else {
      // Dropoff: sin cutoff/ventana (son conceptos de Store, no aplican acá).
      // Mismo criterio que el origen Store (PR 6): la dirección Y las
      // coordenadas se congelan en la parada al crearla -- un cambio
      // posterior en la ficha del Warehouse nunca altera un recorrido ya
      // armado, sin depender de qué tenga cargado el Warehouse en ese futuro.
      const warehouseId = Number(stop.warehouse_id);
      if (!Number.isInteger(warehouseId)) throw new RouteError("warehouse_id requerido en una parada PICKUP", 400);
      const wh = await db.query(`SELECT id, type, active, address, postal_code, latitude, longitude FROM public.warehouses WHERE id = $1`, [warehouseId]);
      if (!wh.rows.length) throw new RouteError("warehouse_id inexistente", 400);
      if (wh.rows[0].type !== "DROPOFF") throw new RouteError("el Warehouse de origen de una colecta debe ser de tipo DROPOFF", 400);
      if (!wh.rows[0].active) throw new RouteError("el Warehouse de origen está inactivo", 400);
      // Un Dropoff puede existir sin geolocalizar (ver informe "LYNX —
      // Multi-Warehouse, Dropoffs, Pickers y Estanterías", cierre de PR 6),
      // pero no puede incorporarse como parada OPERATIVA de una colecta sin
      // dirección y coordenadas válidas -- de lo contrario el Driver no
      // tiene cómo ubicarlo en el mapa. Esto NO es retroactivo: solo corre
      // acá, al crear la parada; las ya existentes (de antes de este
      // chequeo) no se revalidan ni se tocan.
      if (!wh.rows[0].address || wh.rows[0].latitude == null || wh.rows[0].longitude == null) {
        throw new RouteError("el Warehouse de origen necesita dirección y coordenadas cargadas antes de poder usarse en una colecta", 400);
      }
      await db.query(
        `INSERT INTO public.route_stop_pickups (route_stop_id, warehouse_id, expected_count,
                                                address_snapshot, postal_code_snapshot, latitude_snapshot, longitude_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [stopId, warehouseId, stop.expected_count ?? null,
         wh.rows[0].address ?? null, wh.rows[0].postal_code ?? null, wh.rows[0].latitude ?? null, wh.rows[0].longitude ?? null]
      );
    }
  } else {
    const ids = Array.isArray(stop.delivery_ids) ? stop.delivery_ids.map(Number) : [];
    if (!ids.length || ids.some((n) => !Number.isInteger(n))) throw new RouteError("delivery_ids requerido en una parada DELIVERY", 400);
    const first = await db.query(
      `SELECT direccion, codigo_postal, delivery_latitude, delivery_longitude, nombre_destinatario
         FROM public.deliveries WHERE id = $1`,
      [ids[0]]
    );
    if (!first.rows.length) throw new RouteError(`envío ${ids[0]} inexistente`, 400);
    const d = first.rows[0];
    await db.query(
      `INSERT INTO public.route_stop_dropoffs (route_stop_id, address, postal_code, latitude, longitude, receiver_name)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [stopId, d.direccion, d.codigo_postal, d.delivery_latitude, d.delivery_longitude, d.nombre_destinatario]
    );
    for (const deliveryId of ids) await attachDelivery(db, route, stopId, deliveryId, actor);
    await resetLoadCount(db, route);
  }
  await invalidateConfirmationIfNeeded(db, route, { actor });
  return stopId;
}

// El conteo del depósito vale para el reparto que contó: sumar o quitar un
// paquete antes de la carga lo anula y el depósito vuelve a contar. Si no, el
// chofer confirmaba el número viejo y quedaba «cargado» algo que no retiró
// (o en la estantería algo que se llevó).
async function resetLoadCount(db, route) {
  if (!needsLoadGate(route.type) || !["PLANNED", "ASSIGNED"].includes(route.status)) return;
  if (route.load_expected_count === null && route.load_confirmed_count === null) return;
  await db.query(
    `UPDATE public.routes SET load_expected_count = NULL, load_confirmed_count = NULL, updated_at = NOW() WHERE id = $1`,
    [route.id]
  );
}

// Envíos de las paradas de entrega que siguen en el reparto (sin resultado ni liberar).
async function openDeliveriesCount(db, routeId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY' AND rsd.outcome IS NULL AND rsd.released_at IS NULL`,
    [routeId]
  );
  return rows[0].n;
}

async function attachDelivery(db, route, stopId, deliveryId, actor) {
  const status = await db.query(
    `SELECT ops_status, return_destination FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`,
    [deliveryId]
  );
  if (!status.rows.length) throw new RouteError(`envío ${deliveryId} inexistente o sin estado`, 400);
  // Volvió para devolverse a la tienda (Baúl): no sale a reparto. El listado
  // de armado ya lo esconde; esto cierra el alta directa por id.
  if (status.rows[0].return_destination != null) {
    throw new RouteError(`el envío ${deliveryId} está marcado para devolver a la tienda y no sale a reparto (si es un error, se quita la marca en Baúl → Para devolver a la tienda)`, 409, { deliveryId, return_destination: status.rows[0].return_destination });
  }
  const open = await db.query(
    `SELECT rs.route_id::int AS route_id FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE rsd.delivery_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL AND r.status NOT IN ('COMPLETED','CANCELLED')`,
    [deliveryId]
  );
  if (open.rows.length) throw new RouteError(`el envío ${deliveryId} ya está en el recorrido ${open.rows[0].route_id}`, 409, { deliveryId });

  const current = status.rows[0].ops_status;
  if (!opsAllowedToAttach(route.type).includes(current)) {
    throw new RouteError(`el envío ${deliveryId} está ${current} y no puede entrar a un recorrido ${route.type}`, 409, { deliveryId, ops_status: current });
  }
  // Un no entregado está en el Baúl de un chofer: solo vuelve a salir con él
  // (la misma regla que el escaneo), y entra cargado porque ya lo tiene.
  // Atarlo al recorrido de otro lo sacaba del Baúl del primero sin que nadie
  // se lo entregara.
  const held = current === ops.OPS.NOT_DELIVERED;
  if (held) {
    const holder = await ops.holderDriverId(db, deliveryId);
    if (holder === null || route.driver_id !== holder) {
      throw new RouteError(route.driver_id === null
        ? `el envío ${deliveryId} no fue entregado y lo tiene un chofer: asigná el recorrido a ese chofer antes de sumarlo`
        : `el envío ${deliveryId} no fue entregado y lo tiene otro chofer: tiene que pasar por el depósito antes de salir en este recorrido`,
      409, { code: "HELD_BY_DRIVER", deliveryId, ops_status: current });
    }
  }

  await db.query(
    `INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id, loaded_at, loaded_by)
     VALUES ($1, $2, CASE WHEN $3 THEN NOW() END, CASE WHEN $3 THEN $4 END)`,
    [stopId, deliveryId, held, actor ?? "admin"]
  );
  if (route.type !== "TURBO") {
    await ops.transition(db, deliveryId, ops.OPS.ASSIGNED_TO_ROUTE, { source: "admin", actor, routeId: route.id, routeStopId: stopId });
  }
}

// Saca un envío de una parada de entrega mientras el recorrido se arma.
// Vuelve al estado anterior a la asignación (SHELVED si estaba estanteado).
async function detachDelivery(db, routeId, stopId, deliveryId, { actor = null } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  assertEditable(route);
  // La parada tiene que ser de este recorrido: si no, se desprendía un envío
  // de otro (un Turbo, uno ya en la calle) con el permiso y el estado de este
  // (auditoría 19-nov, RUT-02).
  const own = await db.query(`SELECT 1 FROM public.route_stops WHERE id = $1 AND route_id = $2`, [stopId, routeId]);
  if (!own.rows.length) throw new RouteError("la parada no pertenece a este recorrido", 404);
  const placed = await releaseDelivery(db, route, stopId, deliveryId, { actor });
  const left = await db.query(`SELECT 1 FROM public.route_stop_deliveries WHERE route_stop_id = $1`, [stopId]);
  if (!left.rows.length) await db.query(`DELETE FROM public.route_stops WHERE id = $1`, [stopId]);
  return withPlacement(db, await getRoute(db, routeId), placed ? [placed] : []);
}

// Saca una parada entera (desde el mapa, antes era un DELETE por envío y un
// corte a mitad de camino dejaba la parada a medias). Una parada de entrega
// con envíos ya resueltos no se quita; una de retiro (PICKUP) nunca tiene
// ese problema mientras el recorrido no haya arrancado -- assertEditable ya
// lo garantiza (solo PLANNED/ASSIGNED llegan hasta acá), así que no hace
// falta un chequeo de "ya operada" aparte para PICKUP (ver informe "LYNX —
// Colectas: aprobación arquitectónica y plan de implementación", Etapa A,
// punto 2: hasta ahora esta función solo admitía DELIVERY, sin forma de
// sacar una Store de una colecta ya creada).
async function removeStop(db, routeId, stopId, { actor = null } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  assertEditable(route);
  const stop = await db.query(`SELECT type FROM public.route_stops WHERE id = $1 AND route_id = $2 FOR UPDATE`, [stopId, routeId]);
  if (!stop.rows.length) throw new RouteError("la parada no es de este recorrido", 404);
  const placed = [];
  if (stop.rows[0].type === "DELIVERY") {
    // Lo liberado (se recibió en Planta) ya no está en la parada: se va con ella.
    const dels = await db.query(
      `SELECT delivery_id::int AS delivery_id, outcome FROM public.route_stop_deliveries WHERE route_stop_id = $1 AND released_at IS NULL ORDER BY id`,
      [stopId]
    );
    if (dels.rows.some((d) => d.outcome)) throw new RouteError("la parada tiene envíos con resultado: no se quita");
    for (const d of dels.rows) {
      const p = await releaseDelivery(db, route, stopId, d.delivery_id, { actor });
      if (p) placed.push(p);
    }
  } else if (stop.rows[0].type !== "PICKUP") {
    throw new RouteError(`tipo de parada no soportado: ${stop.rows[0].type}`, 400);
  }
  await db.query(`DELETE FROM public.route_stops WHERE id = $1`, [stopId]);
  await invalidateConfirmationIfNeeded(db, route, { actor });
  return withPlacement(db, await getRoute(db, routeId), placed);
}

// Colecta habitual tocada a mano para ese día (agregar, quitar o reordenar
// paradas desde la WebApp): la sincronización con la plantilla la respeta y
// la informa en vez de pisarla. La columna viene de la migración del
// 26-nov; si todavía no se aplicó, no se marca nada y editar sigue andando.
let manualEditColumn = null;
async function markManualEdit(db, routeId) {
  if (manualEditColumn === null) {
    const { rows } = await db.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'manually_edited_at') AS ok`
    );
    manualEditColumn = rows[0].ok;
  }
  if (!manualEditColumn) return;
  await db.query(`UPDATE public.routes SET manually_edited_at = NOW() WHERE id = $1 AND template_id IS NOT NULL`, [routeId]);
}

// Motivos por los que una colecta ya no se puede eliminar ni rearmar sola:
// lista vacía = todavía no tuvo actividad. La usan deleteRoute y la
// sincronización con la plantilla (templateService.syncFutureRoutes).
async function routeActivityReasons(db, route) {
  const routeId = route.id;
  const { rows: [a] } = await db.query(
    `SELECT
       EXISTS (SELECT 1 FROM public.route_stops rs WHERE rs.route_id = $1 AND (rs.status <> 'PENDING' OR rs.arrived_at IS NOT NULL)) AS stops,
       EXISTS (SELECT 1 FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
                WHERE rs.route_id = $1 AND (rsd.loaded_at IS NOT NULL OR rsd.outcome IS NOT NULL)) AS deliveries,
       EXISTS (SELECT 1 FROM public.route_stop_pickups p JOIN public.route_stops rs ON rs.id = p.route_stop_id
                WHERE rs.route_id = $1 AND (p.collected_count > 0 OR p.store_ready_at IS NOT NULL)) AS pickups,
       EXISTS (SELECT 1 FROM public.route_stop_pickup_declarations d JOIN public.route_stops rs ON rs.id = d.route_stop_id
                WHERE rs.route_id = $1) AS declarations,
       EXISTS (SELECT 1 FROM public.route_stop_pickup_reconciliation_history h JOIN public.route_stops rs ON rs.id = h.route_stop_id
                WHERE rs.route_id = $1) AS reconciliations`,
    [routeId]
  );
  const reasons = [];
  if (a.stops || route.started_at) reasons.push("hay paradas ya iniciadas o cerradas");
  if (a.deliveries) reasons.push("hay paquetes retirados o con resultado");
  if (a.pickups) reasons.push("hay retiros contados o tiendas marcadas como listas");
  if (a.declarations) reasons.push("el chofer declaró cantidades");
  if (a.reconciliations) reasons.push("hay decisiones de conciliación");
  if (route.load_confirmed_count !== null && route.load_confirmed_count !== undefined) reasons.push("el chofer confirmó una carga");
  return reasons;
}

// Quitar devuelve, como cancelar, dónde quedó cada envío (LEFT_ROUTE en
// `warnings`): un no entregado vuelve al Baúl, no a una estantería.
async function withPlacement(db, route, placed) {
  const summary = await placementWarning(db, placed);
  if (summary) route.warnings = [summary];
  return route;
}

// Desata un envío de una parada y lo devuelve a donde estaba (no borra la
// parada): sin retirar, a su estantería (ver ops.leaveRoute). Uno que el
// chofer ya retiró del depósito no se quita: volvía a SHELVED sin estantería,
// un fantasma en el depósito. La salida es cancelar el recorrido (queda en su
// Baúl). Un no entregado que ya tenía este mismo chofer (reintento desde su
// Baúl) sí se quita: vuelve a su Baúl, no cambia de manos.
async function releaseDelivery(db, route, stopId, deliveryId, { actor = null } = {}) {
  const row = await db.query(
    `SELECT id, loaded_at FROM public.route_stop_deliveries
      WHERE route_stop_id = $1 AND delivery_id = $2 AND outcome IS NULL AND released_at IS NULL FOR UPDATE`,
    [stopId, deliveryId]
  );
  if (!row.rows.length) throw new RouteError("el envío no está en esa parada", 404);
  const loaded = !!row.rows[0].loaded_at;
  if (loaded) {
    const prev = await db.query(
      `SELECT from_status FROM public.delivery_ops_events
        WHERE delivery_id = $1 AND to_status = 'ASSIGNED_TO_ROUTE' ORDER BY at DESC, id DESC LIMIT 1`,
      [deliveryId]
    );
    if (prev.rows[0]?.from_status !== ops.OPS.NOT_DELIVERED) {
      throw new RouteError(`el envío ${deliveryId} ya lo retiró el chofer: no se quita del recorrido. Si hay que sacarlo, cancelá el recorrido (queda en el Baúl del chofer)`, 409, { code: "DELIVERY_LOADED", deliveryId });
    }
  }
  await db.query(`DELETE FROM public.route_stop_deliveries WHERE id = $1`, [row.rows[0].id]);
  await resetLoadCount(db, route);
  return ops.leaveRoute(db, {
    deliveryId, routeId: route.id, routeStopId: stopId, routeType: route.type, driverId: route.driver_id,
    loaded, source: "admin", actor, reason: "quitado del recorrido",
  });
}

// Reordena las paradas: sequences = [stopId, stopId, ...] en el orden nuevo.
// El recorrido devuelto trae `order_changed` (false si el orden ya era ese):
// con chofer asignado, el router le avisa solo cuando de verdad cambió.
// Reordenar NO invalida la confirmación de una colecta (10-nov): son las
// mismas tiendas; agregar o quitar una sí (addStop, removeStop).
async function reorderStops(db, routeId, stopIds, { actor = null } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  assertEditable(route);
  const current = await db.query(`SELECT id::int AS id FROM public.route_stops WHERE route_id = $1 ORDER BY sequence`, [routeId]);
  const ids = stopIds.map(Number);
  const have = current.rows.map((r) => r.id).sort((a, b) => a - b);
  const want = [...ids].sort((a, b) => a - b);
  if (JSON.stringify(have) !== JSON.stringify(want)) throw new RouteError("la lista tiene que incluir todas las paradas del recorrido, una vez cada una", 400);
  if (route.type === "TURBO") {
    const info = await db.query(
      `SELECT rs.id::int AS id, rs.type, p.store_id::int AS store_id, s.nombre_fantasia AS store_name,
              COALESCE((SELECT array_agg(DISTINCT d.store_id::int) FROM public.route_stop_deliveries rsd
                          JOIN public.deliveries d ON d.id = rsd.delivery_id
                         WHERE rsd.route_stop_id = rs.id AND d.store_id IS NOT NULL), '{}') AS delivery_store_ids
         FROM public.route_stops rs
         LEFT JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
         LEFT JOIN public.store_data s ON s.id = p.store_id
        WHERE rs.route_id = $1`,
      [routeId]
    );
    const byId = new Map(info.rows.map((r) => [r.id, r]));
    const err = turboOrderError(ids.map((id) => byId.get(id)));
    if (err) throw new RouteError(err, 409, { code: "TURBO_PICKUP_AFTER_DELIVERY" });
  }
  const changed = current.rows.some((r, i) => r.id !== ids[i]);
  if (changed) {
    // dos pasadas para no chocar con UNIQUE (route_id, sequence)
    for (let i = 0; i < ids.length; i++) await db.query(`UPDATE public.route_stops SET sequence = $2 WHERE id = $1`, [ids[i], 100000 + i]);
    for (let i = 0; i < ids.length; i++) await db.query(`UPDATE public.route_stops SET sequence = $2 WHERE id = $1`, [ids[i], i + 1]);
  }
  const result = await getRoute(db, routeId);
  result.order_changed = changed;
  return result;
}

// Aviso «Recorrido actualizado» al chofer asignado (sumar paquetes, reordenar).
// Devuelve la lista `notifications` que el router manda después del COMMIT
// (utils/outbox); sin chofer, o sin usuario, no hay a quién avisar.
async function driverUpdateNotifications(db, route, { body, data = {} }) {
  if (!route?.driver_id) return [];
  const u = await db.query(`SELECT user_id::int AS user_id FROM public.driver_data WHERE id = $1`, [route.driver_id]);
  if (!u.rows[0]?.user_id) return [];
  return [{
    userId: u.rows[0].user_id,
    message: {
      type: "ROUTE_UPDATED", recipient: "DRIVER", title: "Recorrido actualizado",
      body, data: { routeId: route.id, ...data },
    },
  }];
}

/* =========================
   Estados del recorrido
   ========================= */

// user_id de un chofer, para armar una notificación (NotifyUser pide un
// users.id, no un driver_data.id). No valida activo/inactivo a propósito:
// lo usan avisos de "ya no tenés esta colecta" donde el chofer puede haber
// sido desactivado después de la asignación original.
async function driverUserId(db, driverId) {
  if (!driverId) return null;
  const { rows } = await db.query(`SELECT user_id::int AS user_id FROM public.driver_data WHERE id = $1`, [driverId]);
  return rows[0]?.user_id ?? null;
}

// Elimina DE VERDAD una colecta (PICKUP) que todavía no tuvo actividad.
// Para todo lo demás la salida sigue siendo cancelar (transitionRoute), que
// conserva el historial. "Sin actividad" = no salió (PLANNED/ASSIGNED) y no
// pasó nada operativo: ninguna parada tocada, nada retirado ni con
// resultado, ningún conteo declarado ni conciliado, ninguna carga
// confirmada. Si algo de eso existe se rechaza con 409 y la lista de motivos.
//
// Los envíos que todavía estuvieran sumados (sin retirar) vuelven a donde
// estaban igual que al cancelar (ops.leaveRoute). Las paradas, ofertas y
// pedidos de confirmación se borran en cascada; delivery_ops_events conserva
// sus filas con route_id en NULL (ON DELETE SET NULL).
//
// Una colecta que vino de una ronda fija se anota en route_template_skips:
// generateForDate saltea esa salida+fecha y el job no la vuelve a crear.
// Con `markSkip: false` no se anota: lo usa la sincronización con la
// plantilla, que elimina porque la salida se apagó o ya no sale ese día; si
// se vuelve a encender, la colecta tiene que generarse de nuevo sola.
async function deleteRoute(db, routeId, { actor = null, source = "admin", markSkip = true } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  if (route.type !== "PICKUP") throw new RouteError("solo se pueden eliminar colectas (PICKUP); un reparto se cancela", 409, { code: "ROUTE_NOT_DELETABLE" });
  if (!["PLANNED", "ASSIGNED"].includes(route.status)) {
    throw new RouteError(`la colecta está ${route.status}: solo se elimina una que todavía no salió. Si ya empezó o terminó, se cancela`, 409, { code: "ROUTE_NOT_DELETABLE" });
  }
  const reasons = await routeActivityReasons(db, route);
  if (reasons.length) {
    throw new RouteError(`la colecta ya tuvo actividad (${reasons.join("; ")}): no se elimina, se cancela para conservar el historial`, 409, { code: "ROUTE_HAS_ACTIVITY", reasons });
  }

  // Una ronda fija no se regenera si se la borra: se anota la fecha salteada.
  if (route.template_departure_id && markSkip) {
    const t = await db.query(`SELECT to_regclass('public.route_template_skips') IS NOT NULL AS ok`);
    if (!t.rows[0].ok) throw new RouteError("falta aplicar la migración de route_template_skips: sin ella el job volvería a crear esta colecta", 409, { code: "MIGRATION_PENDING" });
    await db.query(
      `INSERT INTO public.route_template_skips (template_departure_id, scheduled_date, created_by)
       VALUES ($1, $2::date, $3) ON CONFLICT DO NOTHING`,
      [route.template_departure_id, route.scheduled_date, actor]
    );
  }

  // Lo que quedara sumado sin retirar vuelve a su lugar (igual que al cancelar).
  const pending = await db.query(
    `SELECT rsd.delivery_id::int AS delivery_id, rs.id::int AS stop_id
       FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
      WHERE rs.route_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL
      ORDER BY rs.sequence, rsd.id`,
    [routeId]
  );
  for (const row of pending.rows) {
    await ops.leaveRoute(db, {
      deliveryId: row.delivery_id, routeId, routeStopId: row.stop_id, routeType: route.type, driverId: route.driver_id,
      loaded: false, source, actor, reason: "recorrido eliminado",
    });
  }

  // Los avisos de esa colecta que el chofer todavía no vio (la confirmación,
  // la asignación) dejarían un pendiente que apunta a algo que ya no existe:
  // se marcan como vistos. Va por recipient_user_id + seen = FALSE para usar
  // el índice parcial de notification_log, que es una tabla grande.
  const driverUser = await driverUserId(db, route.driver_id);
  let notificationsCleared = 0;
  if (driverUser) {
    const cleared = await db.query(
      `UPDATE public.notification_log SET seen = TRUE
        WHERE recipient_user_id = $1 AND seen = FALSE
          AND type IN ('ROUTE_CONFIRMATION','PICKUP_ASSIGNED','ROUTE_UPDATED') AND data->>'routeId' = $2`,
      [driverUser, String(routeId)]
    );
    notificationsCleared = cleared.rowCount;
  }

  await db.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]);
  return {
    id: route.id, type: route.type, status: route.status, scheduled_date: route.scheduled_date,
    driver_id: route.driver_id ?? null, template_id: route.template_id ?? null, template_departure_id: route.template_departure_id ?? null,
    notifications_cleared: notificationsCleared,
  };
}

// Con paquetes ya retirados (escaneados o contados), cambiar o sacar el
// chofer se los pasaba en silencio a otro: el Baúl atribuye por el chofer del
// recorrido. La salida es cancelar: lo retirado queda en el Baúl de este
// chofer y lo demás vuelve a su estantería.
async function assertNoLoaded(db, routeId) {
  const { rows } = await db.query(
    `SELECT rsd.delivery_id::int AS delivery_id FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
      WHERE rs.route_id = $1 AND rsd.loaded_at IS NOT NULL AND rsd.outcome IS NULL AND rsd.released_at IS NULL
      ORDER BY rsd.id`,
    [routeId]
  );
  if (!rows.length) return;
  const ids = rows.map((r) => r.delivery_id);
  throw new RouteError(
    `el chofer ya retiró ${ids.length === 1 ? "1 paquete" : `${ids.length} paquetes`} de este recorrido (${ids.join(", ")}): no se reasigna ni se desasigna. Si hay que cambiarlo, cancelá el recorrido: lo retirado queda en el Baúl del chofer y lo demás vuelve a su estantería`,
    409, { code: "ROUTE_HAS_LOADED", delivery_ids: ids }
  );
}

async function assignDriver(db, routeId, driverId, { actor = null } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  if (driverId !== route.driver_id) await assertNoLoaded(db, routeId);
  if (driverId === null) {
    const err = routeTransitionError(route, "PLANNED");
    if (err) throw new RouteError(err);
    await db.query(`UPDATE public.routes SET driver_id = NULL, status = 'PLANNED', updated_at = NOW() WHERE id = $1`, [routeId]);
    return getRoute(db, routeId);
  }
  const driver = await db.query(`SELECT id FROM public.driver_data WHERE id = $1 AND active IS DISTINCT FROM false`, [driverId]);
  if (!driver.rows.length) throw new RouteError("driver_id inexistente o inactivo", 400);
  // Un chofer nuevo empieza de cero: se le vuelve a avisar y a preguntar
  // si puede (la respuesta del anterior no vale para él).
  const reset = route.driver_id === driverId ? "" : ", driver_notified_at = NULL, driver_confirmation = NULL, driver_confirmation_at = NULL";
  if (route.status === "PLANNED") {
    await db.query(`UPDATE public.routes SET driver_id = $2, status = 'ASSIGNED', updated_at = NOW()${reset} WHERE id = $1`, [routeId, driverId]);
  } else if (route.status === "ASSIGNED") {
    await db.query(`UPDATE public.routes SET driver_id = $2, load_confirmed_count = NULL, updated_at = NOW()${reset} WHERE id = $1`, [routeId, driverId]);
  } else {
    throw new RouteError(`el recorrido está ${route.status}: no se reasigna`);
  }
  return getRoute(db, routeId);
}

// El depósito informa cuántos bultos preparó.
async function setExpectedCount(db, routeId, count) {
  const route = await loadRoute(db, routeId, { lock: true });
  if (!needsLoadGate(route.type)) throw new RouteError(`un recorrido ${route.type} no lleva conteo de carga`, 400);
  assertEditable(route);
  if (!(Number.isInteger(count) && count >= 0)) throw new RouteError("load_expected_count debe ser un entero >= 0", 400);
  await db.query(`UPDATE public.routes SET load_expected_count = $2, load_confirmed_count = NULL, updated_at = NOW() WHERE id = $1`, [routeId, count]);
  return getRoute(db, routeId);
}

// El chofer escanea el QR y confirma cuántos recibió. Si coincide, LOADED.
// Si no, queda en ASSIGNED con la discrepancia: no puede salir.
async function confirmLoad(db, routeId, confirmedCount, { actor = null, driverId = null } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  if (driverId !== null && route.driver_id !== driverId) throw new RouteError("el recorrido no está asignado a este chofer", 403);
  if (!needsLoadGate(route.type)) throw new RouteError(`un recorrido ${route.type} no pasa por la carga`, 400);
  if (route.status !== "ASSIGNED") throw new RouteError(`el recorrido está ${route.status}: la carga se confirma en ASSIGNED`);
  if (route.load_expected_count === null) throw new RouteError("el depósito todavía no cargó load_expected_count: no hay contra qué confirmar");
  if (!(Number.isInteger(confirmedCount) && confirmedCount >= 0)) throw new RouteError("load_confirmed_count debe ser un entero >= 0", 400);
  await db.query(`UPDATE public.routes SET load_confirmed_count = $2, updated_at = NOW() WHERE id = $1`, [routeId, confirmedCount]);
  const updated = { ...route, load_confirmed_count: confirmedCount, open_deliveries: await openDeliveriesCount(db, routeId) };
  const err = routeTransitionError(updated, "LOADED");
  if (!err) {
    await db.query(`UPDATE public.routes SET status = 'LOADED', updated_at = NOW() WHERE id = $1`, [routeId]);
    // Conteo que coincide = el chofer tiene todo en la mano: cada envío queda
    // «cargado», igual que si lo hubiera escaneado (claimService.markLoaded).
    await db.query(
      `UPDATE public.route_stop_deliveries rsd
          SET loaded_at = COALESCE(rsd.loaded_at, NOW()), loaded_by = COALESCE(rsd.loaded_by, $2),
              load_warehouse_id = COALESCE(rsd.load_warehouse_id, sh.warehouse_id)
         FROM public.route_stops rs, public.delivery_status ds
         LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
        WHERE rs.id = rsd.route_stop_id AND rs.route_id = $1 AND rs.type = 'DELIVERY' AND ds.delivery_id = rsd.delivery_id
          AND rsd.outcome IS NULL AND rsd.released_at IS NULL`,
      [routeId, actor ?? "conteo"]
    );
    return { ok: true, discrepancy: null, route: await getRoute(db, routeId) };
  }
  const full = await getRoute(db, routeId);
  return {
    ok: false,
    discrepancy: { expected: route.load_expected_count, confirmed: confirmedCount, difference: confirmedCount - route.load_expected_count, reason: err },
    route: full,
  };
}

// La fecha de hoy en Buenos Aires (la del depósito), AAAA-MM-DD, aunque el
// proceso corra en otra zona.
const todayLocal = todayAr;

async function transitionRoute(db, routeId, to, { actor = null, source = "admin", driverId = null, now = new Date() } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  if (driverId !== null && route.driver_id !== driverId) throw new RouteError("el recorrido no está asignado a este chofer", 403);
  const err = routeTransitionError(to === "LOADED" && needsLoadGate(route.type) ? { ...route, open_deliveries: await openDeliveriesCount(db, routeId) } : route, to);
  if (err) throw new RouteError(err);
  // Un recorrido de una fecha futura no se inicia: en las pruebas del
  // 15-sep-2026 el chofer arrancó y cerró la ronda de mañana desde la app de
  // hoy. Uno atrasado (de ayer) sí puede salir.
  if (to === "IN_PROGRESS" && route.scheduled_date > todayLocal(now)) {
    throw new RouteError(`el recorrido es del ${route.scheduled_date}: se inicia ese día`, 409);
  }
  let warnings = [];

  if (to === "COMPLETED") {
    if (route.type === "DELIVERY") await closeResolvedDeliveryStops(db, routeId);
    const open = await db.query(
      `SELECT count(*)::int AS n FROM public.route_stops WHERE route_id = $1 AND status IN ('PENDING','ARRIVED')`,
      [routeId]
    );
    if (open.rows[0].n > 0) throw new RouteError(`quedan ${open.rows[0].n} paradas sin cerrar`);
  }

  const extra = to === "IN_PROGRESS" ? ", started_at = NOW()" : to === "COMPLETED" ? ", completed_at = NOW()" : "";
  await db.query(`UPDATE public.routes SET status = $2, updated_at = NOW() ${extra} WHERE id = $1`, [routeId, to]);

  // Al salir a la calle, los envíos de las paradas de entrega pasan a OUT_FOR_DELIVERY.
  if (to === "IN_PROGRESS") {
    const pending = await db.query(
      `SELECT rsd.delivery_id::int AS delivery_id, rs.id::int AS stop_id, ds.ops_status, rsd.loaded_at IS NOT NULL AS loaded
         FROM public.route_stop_deliveries rsd
         JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
         JOIN public.delivery_status ds ON ds.delivery_id = rsd.delivery_id
        WHERE rs.route_id = $1 AND rs.type = 'DELIVERY' AND rsd.outcome IS NULL AND rsd.released_at IS NULL`,
      [routeId]
    );
    for (const row of pending.rows) {
      // Lo sumado a un reparto ya cargado sigue en su estantería hasta que el
      // chofer lo escanea (claimDelivery lo saca a la calle en ese momento).
      if (route.type === "DELIVERY" && row.ops_status === ops.OPS.ASSIGNED_TO_ROUTE && !row.loaded) continue;
      if (ops.canTransition(row.ops_status, ops.OPS.OUT_FOR_DELIVERY)) {
        await ops.transition(db, row.delivery_id, ops.OPS.OUT_FOR_DELIVERY, { source, actor, routeId, routeStopId: row.stop_id });
      }
    }
    // Un Flex ya debería figurar «En camino» en Mercado Libre desde la colecta.
    // Si no, se advierte sin bloquear (Nico, punto 11): lo regulariza el
    // chofer en Envíos Flex o el depósito, no un estado inventado en Lynx.
    warnings = await flexNotShipped(db, routeId);
  }
  // Al cancelar o completar, cada envío sin resultado queda donde está
  // FÍSICAMENTE (definición de Nico, 17-oct: lo que tiene el chofer sigue con
  // él hasta que un picker lo recibe). Antes al cancelar todo pasaba a
  // «llegado al depósito» sin que nadie lo escaneara, y al completar quedaba
  // ASSIGNED_TO_ROUTE u OUT_FOR_DELIVERY sin recorrido (huérfano). La regla
  // es una sola, ops.leaveRoute: en la calle o retirado (loaded_at) →
  // NOT_DELIVERED, en el Baúl del chofer; sin retirar → vuelve a su
  // estantería o a su depósito. Un Flex que Mercado Libre entrega después del
  // cierre sale del Baúl solo (reconcileFromProvider).
  if (to === "CANCELLED" || to === "COMPLETED") {
    const pending = await db.query(
      `SELECT rsd.delivery_id::int AS delivery_id, rs.id::int AS stop_id, rsd.loaded_at IS NOT NULL AS loaded
         FROM public.route_stop_deliveries rsd
         JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
        WHERE rs.route_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL
        ORDER BY rs.sequence, rsd.id`,
      [routeId]
    );
    const placed = [];
    for (const row of pending.rows) {
      const p = await ops.leaveRoute(db, {
        deliveryId: row.delivery_id, routeId, routeStopId: row.stop_id, routeType: route.type, driverId: route.driver_id,
        loaded: row.loaded, source, actor, reason: to === "CANCELLED" ? "recorrido cancelado" : "recorrido cerrado sin resultado",
      });
      if (p) placed.push(p);
    }
    const summary = await placementWarning(db, placed);
    if (summary) warnings.push(summary);
  }
  if (to === "CANCELLED") {
    await db.query(`UPDATE public.route_stops SET status = 'SKIPPED' WHERE route_id = $1 AND status IN ('PENDING','ARRIVED')`, [routeId]);
  }
  // Cerrado el recorrido, sus envíos sin resultado dejan de estar reservados.
  if (to === "CANCELLED" || to === "COMPLETED") {
    await db.query(
      `UPDATE public.route_stop_deliveries rsd SET released_at = NOW()
         FROM public.route_stops rs
        WHERE rs.id = rsd.route_stop_id AND rs.route_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL`,
      [routeId]
    );
  }
  const result = await getRoute(db, routeId);
  if (warnings.length) result.warnings = warnings;
  return result;
}

// Al finalizar un reparto, las paradas de entrega que ya no tienen nada que
// hacer se cierran solas: cada envío vivo tiene resultado o figura entregado
// (un Flex que cerró Mercado Libre). El chofer no tiene que tocar «Cerrar
// parada» en cada una. Sin envíos vivos no se cierra (una parada vacía sigue
// pidiendo la decisión del chofer); un cancelado sin resultado tampoco.
// La observación del chofer se conserva: la nota se agrega al final.
async function closeResolvedDeliveryStops(db, routeId) {
  await db.query(
    `UPDATE public.route_stops rs
        SET status = 'DONE', completed_at = NOW(),
            notes = COALESCE(rs.notes || ' · ', '') || 'cerrada al finalizar: todos sus envíos resueltos'
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY' AND rs.status IN ('PENDING','ARRIVED')
        AND EXISTS (SELECT 1 FROM public.route_stop_deliveries x
                     WHERE x.route_stop_id = rs.id AND x.released_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries x
                          LEFT JOIN public.delivery_status ds ON ds.delivery_id = x.delivery_id
                         WHERE x.route_stop_id = rs.id AND x.released_at IS NULL
                           AND x.outcome IS NULL AND ds.ops_status IS DISTINCT FROM 'DELIVERED')`,
    [routeId]
  );
}

// Resumen de ops.leaveRoute para `warnings`: «2 al Baúl de Juan Pérez · 1 a
// la estantería B3». null si no se movió nada.
async function placementWarning(db, placed) {
  if (!placed.length) return null;
  const driverIds = [...new Set(placed.map((p) => p.driver_id).filter((x) => x != null))];
  const shelfIds = [...new Set(placed.map((p) => p.shelf_id).filter((x) => x != null))];
  const drivers = new Map((await db.query(
    `SELECT d.id::int AS id, concat_ws(' ', u.first_name, u.last_name) AS name, u.username
       FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.id = ANY($1::int[])`, [driverIds]
  )).rows.map((r) => [r.id, r.name || r.username]));
  const shelves = new Map((await db.query(
    `SELECT id::int AS id, code FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [shelfIds]
  )).rows.map((r) => [r.id, r.code]));
  const groups = new Map();
  for (const p of placed) {
    const where = p.to === ops.OPS.NOT_DELIVERED ? `al Baúl de ${drivers.get(p.driver_id) ?? "su chofer"}`
      : p.to === ops.OPS.SHELVED ? `a la estantería ${shelves.get(p.shelf_id) ?? p.shelf_id}`
      : "al depósito, sin estantería";
    groups.set(where, (groups.get(where) ?? 0) + 1);
  }
  return {
    code: "LEFT_ROUTE",
    message: [...groups].map(([where, n]) => `${n} ${where}`).join(" · "),
    placed,
  };
}

// Envíos Flex de las paradas de entrega abiertas de un recorrido cuyo estado
// en Mercado Libre no es «En camino» (status_ml: el del poller, o el que
// informa LightData). Solo con evidencia: ops.flexNotShippedNotice.
async function flexNotShipped(db, routeId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS delivery_id, d.tracking, ds.status_ml, ${ops.LIGHTDATA_GOVERNED_SQL("d")} AS lightdata
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY' AND rsd.outcome IS NULL
        AND d.tipo_envio = 'flex'
        AND (ds.status_ml IS NULL OR NOT (ds.status_ml = ANY($2::text[])))
      ORDER BY rs.sequence, rsd.id`,
    [routeId, [...ops.ML_SHIPPED_VALUES, ...ops.ML_CLOSED_VALUES]]
  );
  return rows.flatMap((r) => {
    const notice = ops.flexNotShippedNotice({ tracking: r.tracking ?? r.delivery_id, statusMl: r.status_ml, lightdata: r.lightdata });
    return notice ? [{ delivery_id: r.delivery_id, tracking: r.tracking, status_ml: r.status_ml, source: notice.source, message: notice.message }] : [];
  });
}

/* =========================
   Paradas: llegada, cierre, resultados
   ========================= */

// Traba el recorrido antes que la parada: el orden de candados es recorrido →
// parada → envío. Cancelar traba el recorrido, los envíos y después las
// paradas; un resultado cargado mientras tanto trababa la parada primero.
async function loadStop(db, stopId) {
  const owner = await db.query(`SELECT route_id FROM public.route_stops WHERE id = $1`, [stopId]);
  if (owner.rows.length) await db.query(`SELECT id FROM public.routes WHERE id = $1 FOR UPDATE`, [owner.rows[0].route_id]);
  const { rows } = await db.query(
    `SELECT rs.id::int AS id, rs.route_id::int AS route_id, rs.sequence, rs.type, rs.status, rs.arrived_at, rs.completed_at,
            r.type AS route_type, r.status AS route_status, r.driver_id::int AS driver_id
       FROM public.route_stops rs JOIN public.routes r ON r.id = rs.route_id
      WHERE rs.id = $1 FOR UPDATE OF rs`,
    [stopId]
  );
  if (!rows.length) throw new RouteError("Parada inexistente", 404);
  return rows[0];
}

function assertDriverOwns(stop, driverId) {
  if (driverId !== null && stop.driver_id !== driverId) throw new RouteError("la parada no es de un recorrido de este chofer", 403);
}

async function transitionStop(db, stopId, to, { actor = null, driverId = null, notes = null } = {}) {
  const stop = await loadStop(db, stopId);
  assertDriverOwns(stop, driverId);
  if (stop.route_status !== "IN_PROGRESS") throw new RouteError(`el recorrido está ${stop.route_status}: las paradas se trabajan en IN_PROGRESS`);
  const err = stopTransitionError(stop, to);
  if (err) throw new RouteError(err);
  const ts = to === "ARRIVED" ? ", arrived_at = NOW(), started_at = NOW()" : to === "DONE" || to === "SKIPPED" ? ", completed_at = NOW()" : "";
  await db.query(`UPDATE public.route_stops SET status = $2 ${ts}, notes = COALESCE($3, notes) WHERE id = $1`, [stopId, to, notes]);
  return getStop(db, stopId);
}

// Observación del chofer en una parada (route_stops.driver_notes): suya, aparte
// de `notes`, que también escribe el sistema («escaneado por el chofer»,
// «cerrada al finalizar…»). Se guarda, se edita o se borra (vacío → NULL)
// con el recorrido en curso; después queda para leer. Volver a mandar el mismo
// texto no cambia nada (ni quién ni cuándo).
const DRIVER_NOTES_MAX = 1000;
async function saveDriverNotes(db, routeId, stopId, notes, { actor = null, driverId = null } = {}) {
  if (notes !== null && notes !== undefined && typeof notes !== "string") throw new RouteError("notes debe ser texto", 400);
  const text = typeof notes === "string" ? notes.trim() : "";
  if (Array.from(text).length > DRIVER_NOTES_MAX) {
    throw new RouteError(`La observación puede tener hasta ${DRIVER_NOTES_MAX} caracteres`, 400, { code: "NOTES_TOO_LONG" });
  }
  const stop = await loadStop(db, stopId);
  if (stop.route_id !== routeId) throw new RouteError("Parada inexistente", 404);
  assertDriverOwns(stop, driverId);
  if (stop.route_status !== "IN_PROGRESS") {
    throw new RouteError(`el recorrido está ${stop.route_status}: las observaciones se guardan con el recorrido en curso (IN_PROGRESS)`, 409, { code: "ROUTE_NOT_IN_PROGRESS" });
  }
  await db.query(
    `UPDATE public.route_stops SET driver_notes = $2, driver_notes_at = NOW(), driver_notes_by = $3
      WHERE id = $1 AND driver_notes IS DISTINCT FROM $2`,
    [stopId, text || null, actor]
  );
  return getStop(db, stopId);
}

// Marca que la tienda tenía todo listo (parada PICKUP). Sirve para medir el
// cumplimiento de la tienda por separado del chofer.
async function markStoreReady(db, stopId, { driverId = null } = {}) {
  const stop = await loadStop(db, stopId);
  assertDriverOwns(stop, driverId);
  if (stop.type !== "PICKUP") throw new RouteError("solo una parada de retiro tiene tienda", 400);
  await db.query(`UPDATE public.route_stop_pickups SET store_ready_at = COALESCE(store_ready_at, NOW()) WHERE route_stop_id = $1`, [stopId]);
  return getStop(db, stopId);
}

// Cantidad que el chofer DECLARA haber retirado de una tienda (contrato
// pensado para Mobile, ver informe "LYNX — Colectas: declaración de
// cantidades y En vivo"). No es route_stop_pickups.collected_count (ese ya
// existe y cuenta envíos escaneados uno por uno vía /outcomes) -- esto es
// un número único declarado a mano, independiente del escaneo individual.
// NULL = sin informar; nunca se confunde con "declaró 0".
//
// Validaciones: la parada tiene que ser de este chofer y de tipo PICKUP, el
// recorrido tiene que estar en curso o ya terminado (antes de IN_PROGRESS
// no se retiró nada todavía; CANCELLED/PLANNED/ASSIGNED/LOADED no admiten
// declaración). Idempotente de verdad: reintentar con el MISMO valor no
// agrega una fila nueva al historial (sin ruido de auditoría por un
// reintento de red); declarar un valor distinto sí queda como corrección
// trazable en route_stop_pickup_declarations.
// `routeId` (el :id de la URL): la parada tiene que ser de ESE recorrido; una
// combinación cruzada se rechaza como inexistente (404). null = sin chequeo.
//
// Control 1 de Colectas en vivo: el mismo caso de uso lo usan el chofer
// (Mobile, source MOBILE) y coordinación (Web, source WEB):
//   - MOBILE: la parada tiene que ser de este chofer y el recorrido estar en
//     curso o terminado (como siempre).
//   - WEB: cualquier recorrido de colecta no cancelado y con chofer, de hoy o
//     de un día anterior (coordinación declara lo que el chofer no informó).
//     Corregir una cantidad ya declarada exige motivo.
//   - expectedCount (opcional; Web siempre lo manda): el valor que la
//     pantalla tenía a la vista. Si cambió entre tanto, 409
//     DECLARATION_CHANGED con el valor vigente: nunca se pisa en silencio.
//   - El chofer no pisa una corrección de coordinación (409
//     DECLARED_BY_COORDINATION).
//   - Con la conciliación ya decidida (APROBADA/DIFERENCIA) o la recepción
//     cerrada, la cantidad no cambia: primero se anula o se reabre.
// Reintentar con el mismo valor no escribe nada (ni fila de historial).
async function declareStopCount(db, stopId, count, {
  routeId = null, driverId = null, actor = null, userId = null, source = "MOBILE", expectedCount = undefined, motivo = null,
} = {}) {
  if (!(Number.isInteger(count) && count >= 0)) throw new RouteError("count debe ser un entero >= 0", 400);
  if (!["MOBILE", "WEB"].includes(source)) throw new RouteError("origen de declaración inválido", 400);
  const stop = await loadStop(db, stopId);
  if (routeId !== null && stop.route_id !== routeId) throw new RouteError("la parada no pertenece a este recorrido", 404);
  if (stop.type !== "PICKUP") throw new RouteError("solo una parada de retiro admite cantidad declarada", 400);
  if (source === "MOBILE") {
    assertDriverOwns(stop, driverId);
    if (!["IN_PROGRESS", "COMPLETED"].includes(stop.route_status)) {
      throw new RouteError(`el recorrido está ${stop.route_status}: la cantidad se declara con la colecta en curso o finalizada`, 409);
    }
  } else {
    if (["CANCELLED", "PLANNED"].includes(stop.route_status)) {
      throw new RouteError(`el recorrido está ${stop.route_status}: no admite declaración`, 409);
    }
    const { rows: [r] } = await db.query(`SELECT scheduled_date::text AS fecha FROM public.routes WHERE id = $1`, [stop.route_id]);
    if (r.fecha > todayAr()) throw new RouteError("no se declara una colecta de un día que todavía no llegó", 409);
  }
  const current = await db.query(
    `SELECT declared_count, declared_source, reconciliation_status, reception_status
       FROM public.route_stop_pickups WHERE route_stop_id = $1 FOR UPDATE`,
    [stopId]
  );
  if (!current.rows.length) throw new RouteError("la parada no tiene detalle de retiro (no es una colecta de Store/Dropoff)", 400);
  const cur = current.rows[0];
  if (expectedCount !== undefined && cur.declared_count !== expectedCount) {
    throw new RouteError(
      `la cantidad declarada cambió mientras tanto (ahora es ${cur.declared_count ?? "sin informar"}): revisala antes de corregirla`,
      409, { code: "DECLARATION_CHANGED", current: cur.declared_count }
    );
  }
  if (cur.declared_count === count) return getStop(db, stopId);

  if (["APROBADA", "DIFERENCIA"].includes(cur.reconciliation_status)) {
    throw new RouteError("la conciliación de esta parada ya se decidió: anulala antes de cambiar la cantidad declarada", 409, { code: "RECONCILED" });
  }
  if (cur.reception_status !== "PENDIENTE") {
    throw new RouteError("la recepción de esta parada está cerrada: reabrila antes de cambiar la cantidad declarada", 409, { code: "RECEPTION_CLOSED" });
  }
  if (source === "MOBILE" && cur.declared_source === "WEB") {
    throw new RouteError(`coordinación ya declaró ${cur.declared_count} para esta tienda: si no coincide, avisale a coordinación`, 409, { code: "DECLARED_BY_COORDINATION", current: cur.declared_count });
  }
  const why = typeof motivo === "string" && motivo.trim() ? motivo.trim() : null;
  if (source === "WEB" && cur.declared_count !== null && !why) {
    throw new RouteError("para corregir una cantidad ya declarada hace falta un motivo", 400, { code: "MOTIVO_REQUIRED" });
  }

  await db.query(
    `UPDATE public.route_stop_pickups
        SET declared_count = $2, declared_at = NOW(), declared_by = $3, declared_source = $4, declared_by_user_id = $5
      WHERE route_stop_id = $1`,
    [stopId, count, source === "MOBILE" ? driverId : null, source, userId]
  );
  await db.query(
    `INSERT INTO public.route_stop_pickup_declarations (route_stop_id, driver_id, declared_count, actor, source, user_id, previous_count, motivo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [stopId, source === "MOBILE" ? driverId : null, count, actor, source, userId, cur.declared_count, why]
  );
  return getStop(db, stopId);
}

// Historial de declaraciones de una parada (más reciente primero), con quién.
async function declarationHistory(db, stopId) {
  const { rows } = await db.query(
    `SELECT d.declared_count, d.previous_count, (d.declared_count - d.previous_count)::int AS ajuste,
            d.source, d.motivo, d.actor, d.declared_at,
            d.driver_id::int AS driver_id, d.user_id::int AS user_id,
            NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), '') AS user_name
       FROM public.route_stop_pickup_declarations d
       LEFT JOIN public.users u ON u.id = d.user_id
      WHERE d.route_stop_id = $1
      ORDER BY d.declared_at DESC, d.id DESC`,
    [stopId]
  );
  return rows;
}

// Los tres controles de una parada de colecta, cada uno PENDIENTE / CORRECTA /
// DIFERENCIA. Pendiente nunca es falla.
//   declaracion  hay cantidad declarada (por el chofer o coordinación)
//   conciliacion APROBADA → CORRECTA · DIFERENCIA → DIFERENCIA · PENDIENTE/ANULADA → PENDIENTE
//   recepcion    el cierre explícito de depósito (reception_status)
// Cierre de la parada (derivado, sin acción propia):
//   CERRADA                  los tres CORRECTA (cerrada: true)
//   CERRADA_CON_DIFERENCIAS  ninguno pendiente y al menos uno DIFERENCIA. Cada
//                            DIFERENCIA ya exige observación al decidirse
//                            (conciliación y recepción), así que la diferencia
//                            siempre quedó justificada y auditada. Nunca se
//                            informa como los tres correctos.
//   ABIERTA                  algún control pendiente
// Además (derivados, sin columnas):
//   conciliacion_fase  PENDIENTE · REVALIDAR (anulada: espera una nueva
//                      validación, p. ej. después de un ajuste) · APROBADA · DIFERENCIA
//   con_diferencia     algún control con diferencia o una recepción abierta
//                      que ya no coincide (excede o difiere de lo conciliado).
//                      El remanente de Current de la tienda NO es diferencia
//                      de la colecta: Current es compartido por tienda y fecha.
function pickupControls(s) {
  const declaracion = s.declared_count === null || s.declared_count === undefined ? "PENDIENTE" : "CORRECTA";
  const conciliacion = s.reconciliation_status === "APROBADA" ? "CORRECTA" : s.reconciliation_status === "DIFERENCIA" ? "DIFERENCIA" : "PENDIENTE";
  const recepcion = s.reception_status === "CORRECTA" || s.reception_status === "DIFERENCIA" ? s.reception_status : "PENDIENTE";
  const states = [declaracion, conciliacion, recepcion];
  const cerrada = states.every((x) => x === "CORRECTA");
  const finalizada = !states.includes("PENDIENTE");
  const cierre = cerrada ? "CERRADA" : finalizada ? "CERRADA_CON_DIFERENCIAS" : "ABIERTA";
  const recepcion_fase = receptionPhase({
    reception_status: s.reception_status, recibido: s.received_count ?? 0, declarado: s.declared_count ?? null, conciliado: conciliadoDe(s),
  });
  const conciliacion_fase = s.reconciliation_status === "ANULADA" ? "REVALIDAR" : s.reconciliation_status ?? "PENDIENTE";
  const con_diferencia = states.includes("DIFERENCIA") || recepcion_fase === "EXCEDE" || recepcion_fase === "DIFIERE_CONCILIADO";
  return { declaracion, conciliacion, conciliacion_fase, recepcion, recepcion_fase, con_diferencia, cerrada, finalizada, cierre };
}

// ÚNICA regla de «cantidad conciliada» de una parada: el monto, solo si la
// conciliación está aprobada (DIFERENCIA y ANULADA no tienen monto vigente).
function conciliadoDe(row) {
  return row.reconciliation_status === "APROBADA" ? row.reconciliation_amount ?? null : null;
}

// Fase de la recepción física, derivada (sin columnas): para que «Pendiente»
// distinga «no empezó» de «en curso» y de «coincide, falta confirmar». Nunca
// cierra nada: la recepción solo se cierra con la confirmación explícita.
//   SIN_RECEPCION           0 atribuidos
//   EN_CURSO                menos atribuidos que declarados (o sin declaración)
//   COINCIDE_SIN_CERRAR     atribuidos = declarados (= conciliados si está aprobada)
//   DIFIERE_CONCILIADO      atribuidos = declarados ≠ conciliados
//   EXCEDE                  más atribuidos que declarados
//   CERRADA_CORRECTA / CERRADA_CON_DIFERENCIA   cierre confirmado
function receptionPhase({ reception_status, recibido, declarado, conciliado }) {
  if (reception_status === "CORRECTA") return "CERRADA_CORRECTA";
  if (reception_status === "DIFERENCIA") return "CERRADA_CON_DIFERENCIA";
  const n = recibido ?? 0;
  if (n === 0) return "SIN_RECEPCION";
  if (declarado === null || declarado === undefined || n < declarado) return "EN_CURSO";
  if (n > declarado) return "EXCEDE";
  if (conciliado !== null && conciliado !== undefined && conciliado !== n) return "DIFIERE_CONCILIADO";
  return "COINCIDE_SIN_CERRAR";
}

// Resumen de Colectas → En vivo para una fecha operativa: una fila por
// recorrido de colecta (type PICKUP, habitual o eventual -- template_id
// puede venir NULL, ver informe "LYNX — Colectas: aprobación arquitectónica
// y plan de implementación", Etapa A) con sus paradas y lo declarado en
// cada una. Solo lectura -- nunca escribe nada, nunca mezcla esto con el
// conteo de Current (eso queda fuera de esta etapa, ver informe).
// { storeId } (opcional): solo las colectas y paradas de esa tienda (detalle
// de tienda), con el mismo SQL y las mismas reglas.
async function enVivoSummary(db, date, { storeId = null } = {}) {
  const { rows: routes } = await db.query(
    `SELECT r.id::int AS route_id, r.status, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date,
            r.driver_id::int AS driver_id, u.username AS driver_username, u.first_name AS driver_first_name, u.last_name AS driver_last_name,
            r.template_id, r.template_departure_id::int AS template_departure_id, t.name AS template_name, t.group_name AS template_group, r.notes, r.departure_time, r.driver_confirmation
       FROM public.routes r
       LEFT JOIN public.driver_data d ON d.id = r.driver_id
       LEFT JOIN public.users u ON u.id = d.user_id
       LEFT JOIN public.route_templates t ON t.id = r.template_id
      WHERE r.scheduled_date = $1::date AND r.type = 'PICKUP'
      ORDER BY r.departure_time, r.id`,
    [date]
  );
  if (!routes.length) return [];
  const routeIds = routes.map((r) => r.route_id);
  const { rows: stops } = await db.query(
    `SELECT rs.route_id::int AS route_id, rs.id::int AS stop_id, rs.sequence,
            p.store_id::int AS store_id, sd.nombre_fantasia AS store_name, sd.cliente AS store_cliente,
            p.declared_count, p.declared_at, p.declared_by::int AS declared_by_driver_id,
            p.declared_source, p.declared_by_user_id::int AS declared_by_user_id,
            NULLIF(btrim(concat_ws(' ', du.first_name, du.last_name)), '') AS declared_by_name,
            p.reconciliation_status, p.reconciliation_amount,
            p.reception_status, p.reception_count, p.reception_closed_at,
            (SELECT count(*)::int FROM public.route_stop_pickup_reception_items i
              WHERE i.route_stop_id = p.route_stop_id AND i.voided_at IS NULL) AS received_count,
            (SELECT d.declared_count FROM public.route_stop_pickup_declarations d
              WHERE d.route_stop_id = p.route_stop_id
                AND (d.source = 'MOBILE' OR (d.source IS NULL AND d.driver_id IS NOT NULL))
              ORDER BY d.declared_at DESC, d.id DESC LIMIT 1) AS declarado_chofer
       FROM public.route_stops rs
       JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
       LEFT JOIN public.store_data sd ON sd.id = p.store_id
       LEFT JOIN public.users du ON du.id = p.declared_by_user_id
      WHERE rs.route_id = ANY($1::int[]) AND rs.type = 'PICKUP'
        AND ($2::bigint IS NULL OR p.store_id = $2)
      ORDER BY rs.sequence`,
    [routeIds, storeId]
  );
  // Hechos de la TIENDA (una consulta por lote para todas las tiendas del día),
  // con las MISMAS funciones que usa la conciliación: Current (alta del día,
  // sin cancelados) y lo ya aprobado. require tardío: esos módulos dependen de
  // este. Recibidos y sin atribuir: misma ventana que la recepción.
  const conc = require("./conciliacionService");
  const storeIds = [...new Set(stops.map((s) => s.store_id).filter((v) => v !== null))];
  const [currentByStore, aprobadoByStore, recepcionByStore] = await Promise.all([
    conc.currentTotalsByStore(db, storeIds, date),
    conc.aprobadoByStore(db, storeIds, date),
    require("./receptionService").receptionByStore(db, storeIds, date),
  ]);
  for (const s of stops) {
    s.conciliado = conciliadoDe(s);
    s.current_total_tienda = s.store_id === null ? null : currentByStore.get(s.store_id) ?? 0;
    s.conciliado_tienda = s.store_id === null ? null : aprobadoByStore.get(s.store_id) ?? 0;
    // Remanente POR CANTIDAD de la tienda: Current menos todo lo aprobado en
    // la fecha. No es una diferencia de ninguna colecta.
    s.remanente_tienda = s.store_id === null ? null : s.current_total_tienda - s.conciliado_tienda;
    s.sin_atribuir_tienda = s.store_id === null ? null : recepcionByStore.get(s.store_id)?.sin_atribuir ?? 0;
    s.recibidos_tienda = s.store_id === null ? null : recepcionByStore.get(s.store_id)?.recibidos ?? 0;
    // Lo que dijo el chofer (última declaración desde Mobile) contra lo vigente:
    // si coordinación corrigió, la fila lo muestra distinto.
    s.declaracion_corregida = s.declared_source === "WEB" && s.declarado_chofer !== null && s.declarado_chofer !== undefined;
    s.controles = pickupControls(s);
  }
  const byRoute = new Map();
  for (const s of stops) {
    if (!byRoute.has(s.route_id)) byRoute.set(s.route_id, []);
    byRoute.get(s.route_id).push(s);
  }
  // Con filtro por tienda, solo las colectas que tienen una parada de esa tienda.
  const visibles = storeId === null ? routes : routes.filter((r) => byRoute.has(r.route_id));
  return visibles.map((r) => {
    const mine = byRoute.get(r.route_id) ?? [];
    const declared = mine.filter((s) => s.declared_count !== null);
    const totalDeclared = declared.length ? declared.reduce((n, s) => n + s.declared_count, 0) : null;
    const pending = mine.length - declared.length;
    const lastDeclaredAt = declared.length
      ? declared.reduce((max, s) => (!max || s.declared_at > max ? s.declared_at : max), null)
      : null;
    const declarationStatus = declared.length === 0 ? "SIN_INFORMAR" : pending > 0 ? "PARCIAL" : "INFORMADO";
    return {
      route_id: r.route_id, status: r.status, scheduled_date: r.scheduled_date,
      driver_id: r.driver_id, driver_username: r.driver_username,
      driver_name: [r.driver_first_name, r.driver_last_name].filter(Boolean).join(" ") || r.driver_username || null,
      template_id: r.template_id, template_departure_id: r.template_departure_id ?? null, template_name: r.template_name, template_group: r.template_group ?? null, notes: r.notes, departure_time: r.departure_time,
      driver_confirmation: r.driver_confirmation,
      stops: mine,
      stops_total: mine.length, stops_pending: pending,
      total_declared: totalDeclared, last_declared_at: lastDeclaredAt, declaration_status: declarationStatus,
    };
  });
}

// Declaración tardía: la entrega ya la cerró el proveedor (outcome_by
// mercadolibre o lightdata) y el chofer todavía no dijo cómo cobró ni si trae
// algo. Guarda SOLO la declaración: no toca el estado del envío ni el
// resultado. Con el recorrido en curso o completado. Repetir lo mismo (un
// reintento sin red) devuelve lo mismo; declarar otra cosa, o una cobranza ya
// rendida en el Baúl, es 409. null = no es este caso (sigue recordOutcome).
async function lateDeclaration(db, stop, deliveryId, declaration, { actor = null } = {}) {
  const { rows } = await db.query(
    `SELECT id, outcome, outcome_by, payment_method, collected_amount::float AS collected_amount, closure, return_item
       FROM public.route_stop_deliveries WHERE route_stop_id = $1 AND delivery_id = $2 FOR UPDATE`,
    [stop.id, deliveryId]
  );
  const row = rows[0];
  if (!row || row.outcome !== "DELIVERED" || !baul.PROVIDER_CLOSERS.includes(row.outcome_by)) return null;
  const label = row.outcome_by === "lightdata" ? "LightData" : "Mercado Libre";
  if (stop.route_status !== "IN_PROGRESS" && stop.route_status !== "COMPLETED") {
    throw new RouteError(`el recorrido está ${stop.route_status}: la entrega que informó ${label} se declara con el recorrido en curso o completado`, 409);
  }
  let decl;
  try { decl = baul.normalizeDeclaration("DELIVERED", declaration); }
  catch (err) { if (err instanceof baul.BaulError) throw new RouteError(err.message, err.statusCode); throw err; }
  const done = async (already) => ({ ...(await getStop(db, stop.id)), late_declaration: true, already, closed_by: row.outcome_by });
  // Nada que declarar: ya está entregado, no hay nada que hacer.
  if (!decl) return done(true);
  const fields = ["payment_method", "collected_amount", "closure", "return_item"];
  if (fields.some((f) => row[f] !== null)) {
    if (fields.every((f) => row[f] === decl[f])) return done(true);
    throw new RouteError("Esta entrega ya tiene tu declaración: para corregirla, avisale a coordinación", 409, { code: "ALREADY_DECLARED", deliveryId });
  }
  if (decl.payment_method || decl.collected_amount !== null) {
    const settled = await db.query(
      `SELECT 1 FROM public.baul_movements WHERE delivery_id = $1 AND kind IN ('CASH','TRANSFER') AND voided_at IS NULL LIMIT 1`, [deliveryId]
    );
    if (settled.rows.length) {
      throw new RouteError("La cobranza de este envío ya se rindió en el Baúl: para corregirla, avisale a coordinación", 409, { code: "ALREADY_SETTLED", deliveryId });
    }
  }
  await baul.saveDeclaration(db, stop.id, deliveryId, decl);
  await db.query(
    `UPDATE public.route_stop_deliveries SET notes = concat_ws(' · ', notes, $2::text) WHERE id = $1`,
    [row.id, `declarado por ${actor ?? "el chofer"} después del cierre de ${label}`]
  );
  return done(false);
}

// Resultado por envío en una parada. En un retiro, el envío se agrega en el
// momento (es lo que "efectivamente se colectó"); en una entrega tiene que
// estar atado de antes.
// `declaration` (entregas, opcional): lo que el chofer declara para el Baúl
// -- medio de pago, importe cobrado, tipo de cierre y qué trae de vuelta.
async function recordOutcome(db, stopId, deliveryId, outcome, { actor = null, driverId = null, notes = null, source = "driver_app", declaration = null } = {}) {
  let flexWarning = null;
  const stop = await loadStop(db, stopId);
  assertDriverOwns(stop, driverId);
  // Mercado Libre o LightData cerraron la entrega antes que el chofer: solo
  // falta su declaración para el Baúl. Va antes de las reglas de recorrido y
  // parada: el proveedor pudo informarla con el recorrido ya completado.
  if (stop.type === "DELIVERY" && outcome === "DELIVERED") {
    const late = await lateDeclaration(db, stop, deliveryId, declaration, { actor });
    if (late) return late;
  }
  // Igual que transitionStop: con el recorrido sin salir (ASSIGNED, LOADED)
  // el paquete sigue en el depósito. Un «no entregado» ahí lo sacaba de la
  // estantería sin que estuviera con el chofer, y al desasignarlo no quedaba
  // en el Baúl de nadie.
  if (stop.route_status !== "IN_PROGRESS") {
    throw new RouteError(`el recorrido está ${stop.route_status}: los resultados se registran con el recorrido en curso (IN_PROGRESS)`, 409);
  }
  const arrivedOptional = stop.type === "DELIVERY" && stop.status === "PENDING";
  if (stop.status !== "ARRIVED" && !arrivedOptional) throw new RouteError("hay que marcar la llegada antes de registrar resultados");
  if (!OUTCOMES[stop.type].includes(outcome)) throw new RouteError(`resultado ${outcome} inválido para una parada ${stop.type}`, 400);
  let decl = null;
  if (stop.type === "DELIVERY") {
    try { decl = baul.normalizeDeclaration(outcome, declaration); }
    catch (err) { if (err instanceof baul.BaulError) throw new RouteError(err.message, err.statusCode); throw err; }
  }

  const existing = await db.query(
    `SELECT id, outcome, loaded_at, released_at FROM public.route_stop_deliveries WHERE route_stop_id = $1 AND delivery_id = $2 FOR UPDATE`,
    [stopId, deliveryId]
  );
  if (existing.rows[0]?.outcome) throw new RouteError(`el envío ya tiene resultado ${existing.rows[0].outcome} en esta parada`);
  // Liberado con el recorrido abierto (lo recibieron en Planta): ya no es de
  // esta parada. Un resultado cargado desde una pantalla vieja movía un
  // paquete que está en el depósito, o ya en el recorrido de otro chofer.
  if (existing.rows[0]?.released_at) {
    throw new RouteError("Este paquete ya no está en tu recorrido: lo recibieron en el depósito", 409, { code: "RELEASED", deliveryId });
  }

  if (stop.type === "PICKUP") {
    const dstat = await db.query(
      `SELECT ds.ops_status, d.store_id::int AS store_id FROM public.delivery_status ds
         JOIN public.deliveries d ON d.id = ds.delivery_id WHERE ds.delivery_id = $1 FOR UPDATE OF ds`,
      [deliveryId]
    );
    if (!dstat.rows.length) throw new RouteError(`envío ${deliveryId} inexistente`, 404);
    const pick = await db.query(`SELECT store_id::int AS store_id, warehouse_id::int AS warehouse_id FROM public.route_stop_pickups WHERE route_stop_id = $1`, [stopId]);
    // Origen Store: igual que siempre (ver informe "LYNX — Multi-Warehouse,
    // Dropoffs, Pickers y Estanterías", PR 4, punto 2 -- intacto). Origen
    // Dropoff: la pertenencia NO se mide contra store_id del Delivery (no
    // tiene uno real en ese caso), la valida assertCollectible() más abajo
    // contra la custodia real registrada en delivery_ops_events.
    if (pick.rows[0].store_id !== null) {
      if (dstat.rows[0].store_id !== null && dstat.rows[0].store_id !== pick.rows[0].store_id) {
        throw new RouteError(`el envío ${deliveryId} es de otra tienda`, 409);
      }
    }
    if (!existing.rows.length) {
      // Turbo: en la tienda se retira solo lo que el recorrido va a entregar.
      // Otro pendiente de la misma tienda pasaba a OUT_FOR_DELIVERY sin parada
      // de entrega: quedaba en la calle sin recorrido. Vale para COLLECTED y
      // para NOT_READY.
      if (stop.route_type === "TURBO") {
        const mine = await db.query(
          `SELECT 1 FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
            WHERE rsd.delivery_id = $1 AND rs.route_id = $2 AND rs.type = 'DELIVERY'
              AND rsd.outcome IS NULL AND rsd.released_at IS NULL`,
          [deliveryId, stop.route_id]
        );
        if (!mine.rows.length) {
          throw new RouteError(`el envío ${deliveryId} no es de este Turbo: en la tienda se retira solo lo que el recorrido va a entregar`, 409, { code: "TURBO_NOT_IN_ROUTE", deliveryId });
        }
      }
      // Reserva: un envío que ya está en OTRO recorrido abierto (un turbo que
      // aceptó otro chofer, un reparto armado) no se colecta acá. El candado
      // de delivery_status de arriba ordena dos colectas simultáneas.
      const elsewhere = await db.query(
        `SELECT rs.route_id::int AS route_id FROM public.route_stop_deliveries rsd
           JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
           JOIN public.routes r ON r.id = rs.route_id
          WHERE rsd.delivery_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL
            AND rs.route_id <> $2 AND r.status NOT IN ('COMPLETED','CANCELLED')
          LIMIT 1`,
        [deliveryId, stop.route_id]
      );
      if (elsewhere.rows.length) {
        throw new RouteError(`el envío ${deliveryId} ya está en el recorrido ${elsewhere.rows[0].route_id}`, 409, { deliveryId });
      }
      await db.query(`INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id) VALUES ($1,$2)`, [stopId, deliveryId]);
    }
    if (outcome === "COLLECTED") {
      // Única fuente de la regla de origen (Store vs. Dropoff) -- nunca se
      // re-deriva acá, ver opsService.assertCollectible() (punto 11).
      await ops.assertCollectible(db, deliveryId, dstat.rows[0].ops_status, {
        storeId: pick.rows[0].store_id, warehouseId: pick.rows[0].warehouse_id,
      });
      if (!ops.canTransition(dstat.rows[0].ops_status, ops.OPS.COLLECTED)) {
        throw new RouteError(`el envío ${deliveryId} está ${dstat.rows[0].ops_status}: no se puede colectar`, 409);
      }
      await ops.transition(db, deliveryId, ops.OPS.COLLECTED, { source, actor, routeId: stop.route_id, routeStopId: stopId });
      await db.query(`UPDATE public.route_stop_pickups SET collected_count = collected_count + 1 WHERE route_stop_id = $1`, [stopId]);
      // Control Flex en la colecta (Nico, 9-sep): si Mercado Libre todavía no
      // lo muestra «En camino», se avisa y el chofer sigue; la bandeja de
      // Flex lo retiene hasta que se regularice en Envíos Flex.
      // Solo con evidencia (ops.flexNotShippedNotice): un envío de LightData
      // sin estado informado no se avisa; con estado, se dice la fuente.
      const fx = await db.query(
        `SELECT d.tipo_envio, ds.status_ml, ${ops.LIGHTDATA_GOVERNED_SQL("d")} AS lightdata
           FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [deliveryId]
      );
      const fxRow = fx.rows[0];
      const fxNotice = fxRow?.tipo_envio === "flex" ? ops.flexNotShippedNotice({ statusMl: fxRow.status_ml, lightdata: fxRow.lightdata }) : null;
      if (fxNotice) {
        const who = fxNotice.source === "lightdata" ? "según LightData, Mercado Libre" : "Mercado Libre";
        flexWarning = { delivery_id: deliveryId, status_ml: fxRow.status_ml, source: fxNotice.source, message: `Colectado, pero ${who} todavía no lo muestra «En camino» (figura «${fxRow.status_ml ?? "sin estado"}»)` };
      }
      await db.query(`UPDATE public.delivery_status SET pickup_at = COALESCE(pickup_at, NOW()) WHERE delivery_id = $1`, [deliveryId]);
      // Fecha efectiva de colecta (misma puerta que LightData): ahora, por el
      // escaneo del chofer. El estado ya quedó COLLECTED arriba: no se mueve.
      await require("../delivery/collectionService").recordCollection(db, deliveryId, { source: "lynx_scan", actor });
      // Turbo: el chofer sale de la tienda derecho al comprador, sin planta.
      if (stop.route_type === "TURBO") {
        await ops.transition(db, deliveryId, ops.OPS.OUT_FOR_DELIVERY, { source, actor, routeId: stop.route_id, routeStopId: stopId, notes: "turbo" });
      }
    }
  } else {
    if (!existing.rows.length) throw new RouteError("el envío no está en esta parada de entrega", 404);
    // Sumado al reparto después de cargar y todavía en su estantería: no se
    // puede entregar ni dar por no entregado algo que el chofer no retiró.
    if (!existing.rows[0].loaded_at) {
      const cur = await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
      if (cur.rows[0]?.ops_status === ops.OPS.ASSIGNED_TO_ROUTE) {
        throw new RouteError("Todavía no lo retiraste: escanealo en el depósito", 409, { code: "NOT_LOADED", deliveryId });
      }
    }
    // Un Flex se cierra en Envíos Flex: Lynx toma el «entregado» real de
    // Mercado Libre (reconcileFromProvider) y no deja simularlo a mano. Lo
    // no entregado / devuelto sí se registra: es custodia física del paquete.
    if (outcome === "DELIVERED") {
      const kind = await db.query(`SELECT tipo_envio FROM public.deliveries WHERE id = $1`, [deliveryId]);
      if (kind.rows[0]?.tipo_envio === "flex") {
        throw new RouteError("Un envío Flex se cierra desde Envíos Flex: Lynx toma el resultado de Mercado Libre y no permite marcarlo entregado a mano", 409);
      }
    }
    const target = outcome === "DELIVERED" ? ops.OPS.DELIVERED : ops.OPS.NOT_DELIVERED;
    await ops.transition(db, deliveryId, target, { source, actor, routeId: stop.route_id, routeStopId: stopId, notes });
    if (outcome === "DELIVERED") {
      await db.query(`UPDATE public.delivery_status SET completed_at = COALESCE(completed_at, NOW()) WHERE delivery_id = $1`, [deliveryId]);
    }
  }

  await db.query(
    `UPDATE public.route_stop_deliveries SET outcome = $3, outcome_at = NOW(), outcome_by = $4, notes = $5
      WHERE route_stop_id = $1 AND delivery_id = $2`,
    [stopId, deliveryId, outcome, actor, notes]
  );
  if (decl) await baul.saveDeclaration(db, stopId, deliveryId, decl);
  const result = await getStop(db, stopId);
  if (flexWarning) result.warnings = [flexWarning];
  return result;
}

/* =========================
   Lecturas
   ========================= */

// Dónde está hoy el envío de una parada de reparto (`rs` = route_stops): la
// ubicación y la dirección del envío, que pueden corregirse después de armar
// la parada (geolocalización, datos que el proveedor completó más tarde). La
// copia guardada al crearla (route_stop_dropoffs) queda como respaldo. La
// usan el detalle del recorrido y el optimizador (routePlanService), así el
// mapa y el cálculo ven el mismo punto. dl = coordenadas, da = dirección.
const STOP_DELIVERY_PLACE = `
       LEFT JOIN LATERAL (
         SELECT d.delivery_latitude AS lat, d.delivery_longitude AS lng
           FROM public.route_stop_deliveries rsd
           JOIN public.deliveries d ON d.id = rsd.delivery_id
          WHERE rsd.route_stop_id = rs.id AND rs.type = 'DELIVERY' AND rsd.released_at IS NULL
            AND d.delivery_latitude IS NOT NULL AND d.delivery_latitude <> 0
            AND d.delivery_longitude IS NOT NULL AND d.delivery_longitude <> 0
          ORDER BY rsd.id LIMIT 1) dl ON TRUE
       LEFT JOIN LATERAL (
         SELECT d.direccion, d.codigo_postal, d.nombre_destinatario
           FROM public.route_stop_deliveries rsd
           JOIN public.deliveries d ON d.id = rsd.delivery_id
          WHERE rsd.route_stop_id = rs.id AND rs.type = 'DELIVERY' AND rsd.released_at IS NULL
            AND btrim(COALESCE(d.direccion, '')) <> ''
          ORDER BY rsd.id LIMIT 1) da ON TRUE`;

// Paradas con sus envíos en DOS consultas, sea una sola (`rs.id = $1`) o
// todas las de un recorrido (`rs.route_id = $1`, en orden). getRoute pedía
// cada parada por separado (2 consultas por parada) y retirar una estantería
// lo llamaba por cada paquete: miles de consultas con los candados tomados.
async function stopsWhere(db, where, param) {
  const { rows } = await db.query(
    `SELECT rs.id::int AS id, rs.route_id::int AS route_id, rs.sequence, rs.type, rs.status,
            rs.arrived_at, rs.started_at, rs.completed_at, rs.notes,
            rs.driver_notes, rs.driver_notes_at, rs.driver_notes_by,
            p.store_id::int AS store_id, s.nombre_fantasia AS store_name,
            p.warehouse_id::int AS warehouse_id, w.name AS warehouse_name, w.type AS warehouse_type,
            COALESCE(p.address_snapshot, s.direccion) AS store_address,
            p.latitude_snapshot, p.longitude_snapshot,
            p.cutoff_snapshot, p.window_snapshot, p.pickup_time_snapshot, p.expected_count, p.collected_count, p.store_ready_at,
            p.declared_count, p.declared_at, p.declared_by::int AS declared_by, p.declared_source, p.declared_by_user_id::int AS declared_by_user_id,
            p.reconciliation_status, p.reception_status,
            COALESCE(da.direccion, o.address) AS address,
            COALESCE(NULLIF(btrim(da.codigo_postal), ''), o.postal_code) AS postal_code,
            COALESCE(dl.lat, o.latitude) AS latitude, COALESCE(dl.lng, o.longitude) AS longitude,
            COALESCE(NULLIF(btrim(da.nombre_destinatario), ''), o.receiver_name) AS receiver_name
       FROM public.route_stops rs
       LEFT JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
       LEFT JOIN public.store_data s ON s.id = p.store_id
       LEFT JOIN public.warehouses w ON w.id = p.warehouse_id
       LEFT JOIN public.route_stop_dropoffs o ON o.route_stop_id = rs.id
       ${STOP_DELIVERY_PLACE}
      WHERE ${where} ORDER BY rs.sequence`,
    [param]
  );
  if (!rows.length) return [];
  const dels = await db.query(
    `SELECT rsd.route_stop_id::int AS route_stop_id,
            rsd.delivery_id::int AS delivery_id, d.tracking, d.nombre_destinatario, d.direccion, d.codigo_postal, d.tipo_envio,
            ds.ops_status, ds.status_ml, ds.status, ds.substatus, ds.substatus_ml, ds.geo_status, sh.code AS shelf_code, rsd.outcome, rsd.outcome_at, rsd.outcome_by, rsd.notes,
            d.lynx_code, rsd.loaded_at, rsd.loaded_by, rsd.load_warehouse_id::int AS load_warehouse_id, lw.name AS load_warehouse_name,
            sh.warehouse_id::int AS shelf_warehouse_id, d.store_id::int AS store_id,
            df.importe_cobranza::float AS importe_cobranza,
            rsd.payment_method, rsd.collected_amount::float AS collected_amount, rsd.closure, rsd.return_item,
            -- Logística inversa pedida por coordinación (B2): una solicitud, no algo que el chofer ya tenga.
            d.reverse_kind, d.reverse_note,
            -- Canal comercial del envío (para el logo): el provider de su
            -- cuenta, como en Tiendas; los importados por LightData tienen la
            -- cuenta interna y se reconocen por su referencia de Mercado Libre.
            -- null si no se sabe. No es la empresa que lo transporta.
            CASE
              WHEN lower(btrim(acc.provider)) IN ('mercadolibre','tiendanube','shopify','woocommerce') THEN lower(btrim(acc.provider))
              WHEN EXISTS (SELECT 1 FROM public.delivery_external_refs er WHERE er.delivery_id = d.id AND er.provider = 'mercadolibre') THEN 'mercadolibre'
            END AS provider
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
       LEFT JOIN public.account_data acc ON acc.id = d.account_id
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
       LEFT JOIN public.warehouses lw ON lw.id = rsd.load_warehouse_id
       -- Lo que el chofer tiene que cobrar (la app lo muestra al cerrar la
       -- entrega) y lo que declaró para el Baúl. Mismo criterio que el Baúl:
       -- la última fila de delivery_financials.
       ${baul.lastFinancials("d.id")}
      WHERE ${where}
        -- Lo liberado con el recorrido abierto (se recibió en Planta) ya no es
        -- de la parada: ni el chofer ni el panel lo ven. Cerrado el recorrido,
        -- lo liberado al cerrar queda como historia.
        AND (rsd.released_at IS NULL OR r.status IN ('COMPLETED','CANCELLED'))
      ORDER BY rsd.id`,
    [param]
  );
  const byStop = new Map(rows.map((stop) => [stop.id, Object.assign(stop, { deliveries: [] })]));
  for (const { route_stop_id, ...d } of dels.rows) byStop.get(route_stop_id)?.deliveries.push(d);
  return rows.map(onlyItsType);
}

// Solo lo que corresponde al tipo: nada de columnas nulas del otro.
function onlyItsType(stop) {
  if (stop.type === "PICKUP") {
    delete stop.address; delete stop.postal_code; delete stop.latitude; delete stop.longitude; delete stop.receiver_name;
  } else {
    delete stop.store_id; delete stop.store_name; delete stop.store_address; delete stop.cutoff_snapshot;
    delete stop.window_snapshot; delete stop.pickup_time_snapshot; delete stop.expected_count; delete stop.collected_count; delete stop.store_ready_at;
    delete stop.declared_count; delete stop.declared_at; delete stop.declared_by;
    delete stop.declared_source; delete stop.declared_by_user_id; delete stop.reconciliation_status; delete stop.reception_status;
    delete stop.latitude_snapshot; delete stop.longitude_snapshot;
    delete stop.warehouse_id; delete stop.warehouse_name; delete stop.warehouse_type;
  }
  return stop;
}

async function getStop(db, stopId) {
  const [stop] = await stopsWhere(db, "rs.id = $1", stopId);
  return stop ?? null;
}

async function getRoute(db, routeId) {
  const route = await loadRoute(db, routeId);
  const drv = route.driver_id
    ? await db.query(`SELECT u.username, u.first_name, u.last_name FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.id = $1`, [route.driver_id])
    : { rows: [] };
  route.driver = drv.rows[0] ?? null;
  route.stops = await stopsWhere(db, "rs.route_id = $1", routeId);
  route.deliveries_count = route.stops.reduce((n, s) => n + s.deliveries.length, 0);
  // Alerta, no freno: el recorrido puede salir con pendientes de
  // geolocalización, pero el panel y la app tienen que verlos.
  route.geo_pending_count = route.stops.reduce(
    (n, s) => n + s.deliveries.filter((d) => d.geo_status === "pending").length, 0
  );
  return route;
}

// `hideRetired` (lo usa la app del chofer, GET /mine): no lista las colectas
// habituales que todavía no salieron si su plantilla o su salida ya no están
// activas (o la salida se borró). Las que ya arrancaron se siguen viendo.
async function listRoutes(db, { date = null, driverId = null, status = null, type = null, hideRetired = false } = {}) {
  const { rows } = await db.query(
    `SELECT r.id::int AS id, r.type, r.status, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date, r.driver_id::int AS driver_id, u.username AS driver_username,
            r.capacity, r.load_expected_count, r.load_confirmed_count, r.started_at, r.completed_at, r.created_at, r.notes,
            r.template_id, t.name AS template_name, r.departure_time, r.driver_notified_at, r.driver_confirmation, r.driver_confirmation_at,
            -- Colecta habitual: su horario (la app junta las ejecuciones de un mismo horario en una tarjeta)
            -- y los días de ese horario (0 = domingo … 6 = sábado).
            r.template_departure_id::int AS template_departure_id, tdp.weekdays AS template_weekdays,
            -- Turbo: el grupo en el que corre (la app muestra un solo recorrido por grupo).
            r.turbo_group_id::int AS turbo_group_id,
            (SELECT count(*)::int FROM public.route_stops rs WHERE rs.route_id = r.id) AS stops_count,
            (SELECT count(*)::int FROM public.route_stop_deliveries rsd JOIN public.route_stops rs ON rs.id = rsd.route_stop_id WHERE rs.route_id = r.id) AS deliveries_count,
            (SELECT count(*)::int FROM public.route_stop_deliveries rsd
                JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
                JOIN public.delivery_status ds ON ds.delivery_id = rsd.delivery_id
               WHERE rs.route_id = r.id AND ds.geo_status = 'pending') AS geo_pending_count
       FROM public.routes r
       LEFT JOIN public.driver_data d ON d.id = r.driver_id
       LEFT JOIN public.users u ON u.id = d.user_id
       LEFT JOIN public.route_templates t ON t.id = r.template_id
       LEFT JOIN public.route_template_departures tdp ON tdp.id = r.template_departure_id
      WHERE ($1::date IS NULL OR r.scheduled_date = $1::date)
        AND ($2::bigint IS NULL OR r.driver_id = $2::bigint)
        AND ($3::text IS NULL OR r.status = $3::text)
        AND ($4::text IS NULL OR r.type = $4::text)
        AND (NOT $5::boolean OR r.template_id IS NULL OR r.status NOT IN ('PLANNED','ASSIGNED')
             OR (t.active AND tdp.active IS TRUE))
      ORDER BY r.scheduled_date DESC, r.departure_time NULLS LAST, r.id DESC
      LIMIT 500`,
    [date, driverId, status, type, !!hideRetired]
  );
  return rows;
}

async function routeByQr(db, qrToken) {
  const { rows } = await db.query(`SELECT id::int AS id FROM public.routes WHERE qr_token::text = $1`, [String(qrToken)]);
  return rows.length ? getRoute(db, rows[0].id) : null;
}

// Envíos de una tienda que todavía no se colectaron (para la pantalla del
// chofer en una parada de retiro).
async function pendingAtStore(db, storeId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS delivery_id, d.tracking, d.nombre_destinatario, d.codigo_postal, ds.ops_status, ds.status_ml
       FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.store_id = $1 AND ds.ops_status = 'ENTERED' AND ds.active IS DISTINCT FROM false
        AND COALESCE(ds.status_ml, '') NOT IN ('delivered', 'Entregado', 'cancelled', 'Cancelado', 'not_delivered', 'No entregado')
      ORDER BY d.id DESC LIMIT 500`,
    [storeId]
  );
  return rows;
}

// Envíos pendientes de retiro en un Dropoff (para la parada de colecta
// equivalente a pendingAtStore, PR 6): misma noción de custodia real que
// opsService.currentCustodyWarehouseId(), pero en una sola consulta masiva
// -- shelf_id en vivo si ya se estanteó, o el último evento ARRIVED_WAREHOUSE
// si llegó pero todavía no (ventana angosta, igual criterio que receive()).
// ops_status filtra a solo ARRIVED_WAREHOUSE/SHELVED: un COLLECTED, por
// definición, ya no tiene custodia en ningún Warehouse -- no puede aparecer
// dos veces (un delivery_id por fila, nunca fan-out por el LEFT JOIN de
// warehouse_shelves al ser 1:1 con delivery_status).
async function pendingAtWarehouse(db, warehouseId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS delivery_id, d.tracking, d.nombre_destinatario, d.codigo_postal, ds.ops_status
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
      WHERE ds.ops_status IN ('ARRIVED_WAREHOUSE','SHELVED')
        AND (
          sh.warehouse_id = $1
          OR (
            ds.ops_status = 'ARRIVED_WAREHOUSE' AND sh.warehouse_id IS NULL
            AND (
              SELECT e.warehouse_id FROM public.delivery_ops_events e
               WHERE e.delivery_id = d.id AND e.to_status = 'ARRIVED_WAREHOUSE'
               ORDER BY e.at DESC, e.id DESC LIMIT 1
            ) = $1
          )
        )
      ORDER BY d.id DESC LIMIT 500`,
    [warehouseId]
  );
  return rows;
}

// Choferes activos con nombre (para asignar desde el panel).
async function activeDrivers(db) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, u.username, u.first_name, u.last_name, d.vehiculo
       FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
      WHERE d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false
      ORDER BY u.first_name, u.last_name, u.username`
  );
  return rows;
}

// Envíos que pueden entrar a un recorrido del tipo dado (según su estado
// operativo) y no están en otro recorrido abierto. Para TURBO, solo los que
// traen la etiqueta turbo de Mercado Libre.
// Al armar un reparto, el depósito elige por estantería: `shelfId` (o varias,
// `shelfIds`) acota a lo que está físicamente ahí, y `warehouseIds` a uno o
// varios depósitos (un recorrido puede retirar de varios). Sin filtros, todo
// lo que puede entrar. Cada fila dice de qué estantería y depósito es.
async function attachableDeliveries(db, routeType, { limit = 300, shelfId = null, shelfIds = null, warehouseIds = null } = {}) {
  const allowed = opsAllowedToAttach(routeType);
  const shelvesFilter = shelfIds && shelfIds.length ? shelfIds : shelfId ? [shelfId] : null;
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.nombre_destinatario, d.direccion, d.codigo_postal, d.postal_code_norm, d.localidad,
            d.nombre_fantasia AS seller, d.is_turbo, ds.ops_status, ds.status_ml, ds.geo_status,
            (pc.code IS NULL AND d.postal_code_norm IS NOT NULL) AS postal_unknown,
            ds.shelf_id::int AS shelf_id, sh.code AS shelf_code, d.lynx_code,
            sh.warehouse_id::int AS warehouse_id, w.name AS warehouse_name,
            d.delivery_latitude AS latitude, d.delivery_longitude AS longitude
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.postal_codes pc ON pc.code = d.postal_code_norm
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
       LEFT JOIN public.warehouses w ON w.id = sh.warehouse_id
      WHERE ds.ops_status = ANY($1::text[])
        AND NOT EXISTS (
          SELECT 1 FROM public.route_stop_deliveries rsd
            JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
            JOIN public.routes r ON r.id = rs.route_id
           WHERE rsd.delivery_id = d.id AND rsd.outcome IS NULL AND rsd.released_at IS NULL AND r.status NOT IN ('COMPLETED','CANCELLED'))
        AND ($3::int[] IS NULL OR ds.shelf_id = ANY($3::int[]))
        AND ($4::boolean IS NOT TRUE OR d.is_turbo)
        AND ds.return_destination IS NULL -- volvió para devolverse a la tienda (Baúl): no sale a reparto
        AND ($5::int[] IS NULL OR sh.warehouse_id = ANY($5::int[]))
      ORDER BY d.postal_code_norm NULLS LAST, d.id DESC
      LIMIT $2`,
    [allowed, Math.min(Number(limit) || 300, 1000), shelvesFilter, routeType === "TURBO", warehouseIds && warehouseIds.length ? warehouseIds : null]
  );
  return rows;
}

// Suma paquetes a un reparto abierto (armándose, asignado, cargado o en la
// calle). Una parada por paquete, como al crear. Los ya cargados o en la
// calle se retiran escaneándolos (claimService); hasta entonces siguen en su
// estantería, reservados.
async function addDeliveries(db, routeId, deliveryIds, { actor = null } = {}) {
  const route = await loadRoute(db, routeId, { lock: true });
  if (route.type !== "DELIVERY") throw new RouteError("solo a un recorrido de reparto se le suman paquetes así", 400);
  assertEditable(route, { allowOpen: true });
  const ids = [...new Set((Array.isArray(deliveryIds) ? deliveryIds : []).map(Number))];
  if (!ids.length || ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new RouteError("delivery_ids requerido", 400);
  const added = [];
  for (const deliveryId of ids) {
    const stopId = await addStop(db, routeId, { type: "DELIVERY", delivery_ids: [deliveryId] }, { actor, allowOpen: true });
    // Un no entregado entra cargado (ya lo tiene el chofer): con el reparto
    // en la calle, sale con él, como lo que se escanea en curso.
    if (route.status === "IN_PROGRESS") {
      const st = await db.query(
        `SELECT ds.ops_status FROM public.route_stop_deliveries rsd JOIN public.delivery_status ds ON ds.delivery_id = rsd.delivery_id
          WHERE rsd.route_stop_id = $1 AND rsd.delivery_id = $2 AND rsd.loaded_at IS NOT NULL`,
        [stopId, deliveryId]
      );
      if (st.rows[0]?.ops_status === ops.OPS.ASSIGNED_TO_ROUTE) {
        await ops.transition(db, deliveryId, ops.OPS.OUT_FOR_DELIVERY, { source: "admin", actor, routeId, routeStopId: stopId, notes: "reintento: sale con el chofer que lo tiene" });
      }
    }
    added.push(deliveryId);
  }
  return { route: await getRoute(db, routeId), added };
}

// Arma un reparto con todo lo que se puede atar de una estantería (Nico,
// 17-oct: «asignación de una estantería completa»). El depósito del
// recorrido es el de la estantería si es un CROSSDOCK; un Dropoff no
// figura como depósito de reparto, pero sus paquetes igual se pueden llevar.
async function createRouteFromShelf(db, { shelfId, scheduledDate, actor = null, notes = null } = {}) {
  const sh = await db.query(
    `SELECT s.id::int AS id, s.code, s.active, s.warehouse_id::int AS warehouse_id, w.type AS warehouse_type
       FROM public.warehouse_shelves s JOIN public.warehouses w ON w.id = s.warehouse_id WHERE s.id = $1`,
    [shelfId]
  );
  if (!sh.rows.length) throw new RouteError("estantería inexistente", 404);
  const shelf = sh.rows[0];
  const items = await attachableDeliveries(db, "DELIVERY", { shelfId, limit: 1000 });
  if (!items.length) throw new RouteError(`la estantería ${shelf.code} no tiene paquetes para salir`, 409);
  const route = await createRoute(db, {
    type: "DELIVERY", scheduled_date: scheduledDate, created_by: actor,
    warehouse_id: shelf.warehouse_type === "CROSSDOCK" ? shelf.warehouse_id : null,
    notes: notes ?? `Estantería ${shelf.code}`,
    stops: items.map((d) => ({ type: "DELIVERY", delivery_ids: [d.id] })),
  });
  return { route, shelf: { id: shelf.id, code: shelf.code }, count: items.length };
}

module.exports = {
  flexNotShipped,
  activeDrivers, attachableDeliveries, addDeliveries, createRouteFromShelf, loadRoute, assertEditable,
  ROUTE_TYPES, STOP_TYPES, ROUTE_STATUS, STOP_STATUS, OUTCOMES, RouteError,
  stopTypesAllowed, needsLoadGate, routeTransitionError, stopTransitionError, opsAllowedToAttach, turboOrderError,
  getCutoffs, replaceCutoffs, cutoffFor,
  createRoute, addStop, detachDelivery, removeStop, reorderStops, driverUpdateNotifications,
  assignDriver, driverUserId, deleteRoute, routeActivityReasons, invalidateConfirmationIfNeeded, markManualEdit, setExpectedCount, confirmLoad, transitionRoute,
  transitionStop, saveDriverNotes, DRIVER_NOTES_MAX, markStoreReady, recordOutcome, declareStopCount, declarationHistory, enVivoSummary, pickupControls, receptionPhase, conciliadoDe,
  getRoute, getStop, listRoutes, routeByQr, pendingAtStore, pendingAtWarehouse,
  STOP_DELIVERY_PLACE,
};