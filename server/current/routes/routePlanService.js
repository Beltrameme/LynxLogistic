// Ruteador del chofer: organizar su propio reparto desde la app.
//
// - places: desde dónde puede salir y dónde terminar (el depósito del
//   recorrido y su domicilio), con coordenadas que resuelve el servidor.
// - preview: propone un orden de las paradas pendientes (routeOrder, con la
//   matriz de tiempos por calle de Valhalla). No guarda nada.
// - saveDriverOrder: guarda el orden que el chofer confirmó, si nadie lo
//   cambió mientras tanto (expected_stop_ids) y sin mover lo ya visitado.
//
// Solo repartos (DELIVERY) del chofer, asignados, cargados o en la calle.
// Turbo y colectas tienen su propio orden. El inicio y el fin elegidos no
// se guardan: sirven para calcular la propuesta; el orden queda en
// route_stops.sequence. Una dirección elegida para un recorrido nunca se
// guarda como domicilio.

const svc = require("./routeService");
const street = require("./streetRoutingService");
const homeSvc = require("../driver/homeService");
const { planOrder, hasCoords } = require("./routeOrder");

const { RouteError } = svc;
const PLANNABLE = ["ASSIGNED", "LOADED", "IN_PROGRESS"];
// El chofer espera la propuesta con el teléfono en la mano: sin respuesta de
// Valhalla en este tiempo, no hay propuesta (su orden queda como está).
const MATRIX_TIMEOUT_MS = 15000;
// Un par sin camino por calle (isla, punto mal ubicado) no se elige nunca.
const UNREACHABLE = 1e7;

async function ownRoute(db, routeId, driverId, { lock = false } = {}) {
  const route = await svc.loadRoute(db, routeId, { lock });
  if (route.driver_id !== driverId) throw new RouteError("Este recorrido no está asignado a vos", 403);
  if (route.type !== "DELIVERY") throw new RouteError("Desde la app se organizan solo los repartos", 409, { code: "NOT_PLANNABLE" });
  if (!PLANNABLE.includes(route.status)) throw new RouteError(`El recorrido está ${route.status}: ya no se puede organizar`, 409, { code: "NOT_PLANNABLE" });
  return route;
}

const point = (lat, lng) => {
  const p = { lat: lat === null || lat === undefined ? NaN : Number(lat), lng: lng === null || lng === undefined ? NaN : Number(lng) };
  return hasCoords(p) ? p : null;
};

// El depósito del recorrido; uno armado por escaneo no tiene, y entonces el
// depósito del que salieron sus paquetes, si salieron todos del mismo.
async function routeWarehouse(db, route) {
  const { rows } = await db.query(
    `SELECT w.id::int AS id, w.name, w.address, w.latitude, w.longitude
       FROM public.warehouses w
      WHERE w.id = COALESCE($2::int, (
              SELECT CASE WHEN count(DISTINCT rsd.load_warehouse_id) = 1 THEN min(rsd.load_warehouse_id) END
                FROM public.route_stop_deliveries rsd
                JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
               WHERE rs.route_id = $1 AND rsd.released_at IS NULL AND rsd.load_warehouse_id IS NOT NULL))`,
    [route.id, route.warehouse_id ?? null]
  );
  return rows[0] ?? null;
}

async function places(db, routeId, driverId) {
  return placesOf(db, await ownRoute(db, routeId, driverId), driverId);
}

async function placesOf(db, route, driverId) {
  const [w, home] = await Promise.all([routeWarehouse(db, route), homeSvc.getHome(db, driverId)]);
  return {
    warehouse: w ? { id: w.id, name: w.name, address: w.address ?? null, latitude: w.latitude, longitude: w.longitude, valid: !!point(w.latitude, w.longitude) } : null,
    home: home.address ? { address: home.address, latitude: home.latitude, longitude: home.longitude, valid: !!point(home.latitude, home.longitude) } : null,
  };
}

// Inicio o fin pedido por la app. Depósito y domicilio los resuelve el
// servidor (nunca coordenadas de la app); la ubicación actual y una dirección
// elegida vienen con sus coordenadas.
function resolvePoint(spec, where, which) {
  const kind = String(spec?.kind ?? "NONE").toUpperCase();
  const code = which === "start" ? "START_UNAVAILABLE" : "END_UNAVAILABLE";
  if (kind === "NONE") return null;
  if (kind === "WAREHOUSE") {
    const p = where.warehouse && point(where.warehouse.latitude, where.warehouse.longitude);
    if (!p) throw new RouteError("El recorrido no tiene un depósito con ubicación válida: elegí otro punto", 422, { code });
    return { kind, label: where.warehouse.name, ...p };
  }
  if (kind === "HOME") {
    const p = where.home && point(where.home.latitude, where.home.longitude);
    if (!p) throw new RouteError("No tenés un domicilio con ubicación válida: cargalo en Mi domicilio o elegí otro punto", 422, { code });
    return { kind, label: "Mi domicilio", ...p };
  }
  if (kind === "GPS" || kind === "CUSTOM") {
    const p = point(spec.latitude, spec.longitude);
    if (!p) throw new RouteError(kind === "GPS" ? "No tenemos una ubicación actual válida" : "La dirección elegida no tiene una ubicación válida", 400, { code });
    const label = kind === "GPS" ? "Tu ubicación" : String(spec.label ?? "Dirección elegida").slice(0, 200);
    return { kind, label, ...p };
  }
  throw new RouteError(`${which === "start" ? "Inicio" : "Fin"} inválido: ${kind}`, 400);
}

// Paradas en su orden, con la ubicación a usar: la del envío (la corregida
// si se geolocalizó después) y si no la que se copió al armar la parada. La
// misma que devuelve el detalle del recorrido (svc.STOP_DELIVERY_PLACE).
async function planStops(db, routeId) {
  const { rows } = await db.query(
    `SELECT rs.id::int AS id, rs.status, o.latitude AS stop_lat, o.longitude AS stop_lng,
            dl.lat AS delivery_lat, dl.lng AS delivery_lng
       FROM public.route_stops rs
       LEFT JOIN public.route_stop_dropoffs o ON o.route_stop_id = rs.id
       ${svc.STOP_DELIVERY_PLACE}
      WHERE rs.route_id = $1
      ORDER BY rs.sequence`,
    [routeId]
  );
  return rows.map((r) => ({ id: r.id, status: r.status, at: point(r.delivery_lat, r.delivery_lng) ?? point(r.stop_lat, r.stop_lng) }));
}

const pinId = (v) => (v === undefined || v === null || v === "" ? null : Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : NaN);

// Propuesta de orden. Las paradas ya visitadas (llegada, cerrada o salteada)
// quedan en su lugar; se ordenan solo las pendientes. `first_stop_id` y
// `last_stop_id` fijan la primera y la última pendiente.
async function preview(db, routeId, driverId, body = {}, { matrix = street.streetMatrix } = {}) {
  const route = await ownRoute(db, routeId, driverId);
  const [where, stops, drv] = await Promise.all([
    placesOf(db, route, driverId),
    planStops(db, routeId),
    db.query(`SELECT vehiculo FROM public.driver_data WHERE id = $1`, [driverId]),
  ]);
  const start = resolvePoint(body.start, where, "start");
  const end = resolvePoint(body.end, where, "end");
  const vehicle = /^\s*moto/i.test(String(drv.rows[0]?.vehiculo ?? "")) ? "motorcycle" : undefined;

  const movable = stops.filter((s) => s.status === "PENDING");
  const firstId = pinId(body.first_stop_id), lastId = pinId(body.last_stop_id);
  for (const [pid, what] of [[firstId, "primera"], [lastId, "última"]]) {
    if (Number.isNaN(pid)) throw new RouteError(`La ${what} parada elegida no es válida`, 400);
    if (pid !== null) {
      const s = movable.find((x) => x.id === pid);
      if (!s) throw new RouteError(`La ${what} parada elegida no está pendiente en este recorrido`, 400);
      if (!s.at) throw new RouteError(`La ${what} parada elegida no tiene ubicación: no se puede fijar`, 422, { code: "PIN_WITHOUT_LOCATION" });
    }
  }
  if (firstId !== null && firstId === lastId) throw new RouteError("La primera y la última parada no pueden ser la misma", 400);
  const first = movable.find((s) => s.id === firstId) ?? null;
  const last = movable.find((s) => s.id === lastId) ?? null;
  const middle = movable.filter((s) => s !== first && s !== last);

  // Una sola matriz con todos los puntos con ubicación. Sin ubicación no se
  // inventa un lugar: esas paradas van al final y se informan una por una.
  const missing = movable.filter((s) => !s.at).map((s) => s.id);
  const keys = [];
  const nodes = [];
  const add = (key, p) => { if (p && !keys.includes(key)) { keys.push(key); nodes.push({ lat: p.lat, lng: p.lng }); } };
  for (const s of movable) add(`#${s.id}`, s.at);
  add("start", start);
  add("end", end);
  if (keys.filter((k) => k.startsWith("#")).length < 1 || nodes.length < 2) {
    throw new RouteError(missing.length
      ? "Las paradas pendientes no tienen ubicación: no se puede calcular el recorrido por calles. Tu orden no cambió."
      : "Elegí desde dónde salís o dónde terminás para calcular el recorrido", 422, { code: "NOTHING_TO_ROUTE", stop_ids: missing });
  }
  if (nodes.length > street.MAX_POINTS) {
    throw new RouteError(`Son más de ${street.MAX_POINTS - 2} paradas: no se puede calcular por calles. Tu orden no cambió; podés reordenar a mano.`, 422, { code: "TOO_MANY_STOPS" });
  }

  // Sin Valhalla no hay propuesta: un orden en línea recta no es un recorrido
  // por calles y no se presenta como tal. El orden actual queda como está.
  let m;
  try {
    m = await matrix(nodes, { timeoutMs: MATRIX_TIMEOUT_MS, ...(vehicle ? { vehicle } : {}) });
  } catch (err) {
    if (!(err instanceof street.StreetRoutingError)) throw err;
    throw new RouteError(`No pudimos calcular el recorrido por calles (${err.message}). Tu orden no cambió: podés seguir así o reordenar a mano.`, 503, { code: "ROUTING_UNAVAILABLE" });
  }
  const sec = (i, j) => m.seconds[i]?.[j] ?? null;
  // Un punto sin camino por calle con ningún otro está mal ubicado (otra
  // ciudad, un río, una isla): se dice cuál, no se esconde al final.
  const isolated = keys.filter((_, i) => keys.every((__, j) => j === i || sec(i, j) === null) || keys.every((__, j) => j === i || sec(j, i) === null));
  if (isolated.length) {
    const ids = isolated.filter((k) => k.startsWith("#")).map((k) => Number(k.slice(1)));
    const ends = isolated.filter((k) => !k.startsWith("#")).map((k) => (k === "start" ? "el punto de salida" : "el punto de llegada"));
    throw new RouteError(ids.length
      ? `${ids.length === 1 ? "Una parada no tiene" : `${ids.length} paradas no tienen`} camino por calle desde el resto: revisá su ubicación. Tu orden no cambió.`
      : `No hay camino por calle hasta ${ends.join(" ni hasta ")}: elegí otro punto.`, 422, { code: "UNREACHABLE_STOPS", stop_ids: ids });
  }
  const at = (key) => nodes[keys.indexOf(key)];
  const leg = (a, b) => {
    const i = keys.indexOf(a), j = keys.indexOf(b);
    const s = sec(i, j);
    return { cost: s === null ? UNREACHABLE : s, seconds: s, km: m.km[i]?.[j] ?? null };
  };

  // Orden de las del medio, entre el inicio (o la primera fijada) y el fin (o la última).
  const fromKey = first ? `#${first.id}` : start ? "start" : null;
  const toKey = last ? `#${last.id}` : end ? "end" : null;
  const items = middle.map((s) => s.at);
  const nodeKey = (n) => (n === "start" ? fromKey : n === "end" ? toKey : `#${middle[n].id}`);
  const plan = planOrder(items, fromKey ? at(fromKey) : null, toKey ? at(toKey) : null, (a, b) => leg(nodeKey(a), nodeKey(b)).cost);
  const orderedMovable = [...(first ? [first] : []), ...plan.order.map((i) => middle[i]), ...(last ? [last] : [])];

  // Lo visitado no se mueve: las pendientes ocupan los lugares que quedan.
  const queue = [...orderedMovable];
  const proposed = stops.map((s) => (s.status === "PENDING" ? queue.shift() : s));

  // Largo y tiempo por calle (solo tramos entre puntos con ubicación).
  const measure = (seq) => {
    const path = [...(start ? ["start"] : []), ...seq.filter((s) => s.at).map((s) => `#${s.id}`), ...(end ? ["end"] : [])];
    let km = 0, seconds = 0, unreachable = 0;
    for (let k = 1; k < path.length; k++) {
      const l = leg(path[k - 1], path[k]);
      if (l.seconds === null) { unreachable++; continue; }
      km += l.km ?? 0;
      seconds += l.seconds;
    }
    return { km: Math.round(km * 10) / 10, minutes: Math.round(seconds / 60), unreachable_legs: unreachable };
  };
  const proposedMetrics = measure(orderedMovable);
  // Una propuesta con un tramo sin camino no es un recorrido válido.
  if (proposedMetrics.unreachable_legs) {
    throw new RouteError("No encontramos un recorrido por calles que pase por todas las paradas. Tu orden no cambió.", 422, { code: "UNREACHABLE_STOPS", stop_ids: [] });
  }

  return {
    route_id: route.id,
    stop_ids: proposed.map((s) => s.id),
    current_stop_ids: stops.map((s) => s.id),
    proposed: proposedMetrics,
    current: measure(movable),
    vehicle: vehicle ?? "default",
    missing_stop_ids: missing,
    start: start ? { kind: start.kind, label: start.label } : null,
    end: end ? { kind: end.kind, label: end.label } : null,
  };
}

// Trazado por calles del recorrido en su orden GUARDADO (route_stops.sequence),
// para dibujarlo en el mapa de la app. Los puntos los arma el servidor con las
// mismas ubicaciones que el optimizador (planStops): la app nunca manda
// coordenadas. Las paradas sin ubicación no entran al trazado y vuelven en
// missing_stop_ids. Cada tramo de `shapes` es una polyline codificada con
// precisión 6 (la de Valhalla); los recorridos largos van en tramos de
// street.CHUNK puntos que comparten el punto de unión (streetShape).
//
// Con `stopIds` (POST /plan/shape-preview) dibuja ese orden en vez del
// guardado, sin guardar nada: el que propuso el optimizador o el que armó el
// chofer a mano, antes de confirmarlo. Tienen que ser exactamente las
// paradas del recorrido, una vez cada una; si el recorrido cambió, 409
// ROUTE_CHANGED (como al guardar el orden).
async function shape(db, routeId, driverId, { streetShape = street.streetShape, stopIds = null } = {}) {
  const route = await ownRoute(db, routeId, driverId);
  let stops = await planStops(db, routeId);
  if (stopIds !== null) {
    const ids = idArray(stopIds);
    if (!ids || !ids.length || new Set(ids).size !== ids.length) {
      throw new RouteError("stop_ids debe ser una lista de ids de parada, sin repetir", 400);
    }
    const byId = new Map(stops.map((s) => [s.id, s]));
    if (ids.length !== stops.length || ids.some((x) => !byId.has(x))) {
      throw new RouteError("El recorrido cambió mientras lo organizabas: revisá el orden nuevo", 409, { code: "ROUTE_CHANGED" });
    }
    stops = ids.map((x) => byId.get(x));
  }
  const located = stops.filter((s) => s.at);
  const missing = stops.filter((s) => !s.at).map((s) => s.id);
  if (located.length < 2) {
    throw new RouteError("Hacen falta al menos dos paradas con ubicación para dibujar el recorrido por calles", 422, { code: "NOTHING_TO_ROUTE", stop_ids: missing });
  }
  if (located.length > street.MAX_POINTS) {
    throw new RouteError(`Son más de ${street.MAX_POINTS} paradas: no se puede dibujar por calles`, 422, { code: "TOO_MANY_STOPS" });
  }
  let s;
  try {
    s = await streetShape(located.map((x) => x.at));
  } catch (err) {
    if (!(err instanceof street.StreetRoutingError)) throw err;
    throw new RouteError(`No pudimos dibujar el recorrido por calles (${err.message})`, 503, { code: "ROUTING_UNAVAILABLE" });
  }
  return {
    route_id: route.id, stop_ids: located.map((x) => x.id), missing_stop_ids: missing,
    shapes: s.shapes, precision: 6, km: s.km, seconds: s.seconds,
  };
}

const idArray = (v) => (Array.isArray(v) && v.every((x) => Number.isInteger(Number(x)) && Number(x) > 0) ? v.map(Number) : null);

// Guarda el orden que confirmó el chofer. `expected_stop_ids` es el orden que
// vio: si el recorrido cambió (el coordinador sumó, quitó o reordenó), 409 y
// la app recarga; nada se pisa.
async function saveDriverOrder(db, routeId, driverId, body = {}) {
  const ids = idArray(body.stop_ids);
  const expected = idArray(body.expected_stop_ids);
  if (!ids || !ids.length) throw new RouteError("stop_ids debe ser una lista de ids", 400);
  if (!expected) throw new RouteError("expected_stop_ids debe ser el orden que estabas viendo", 400);
  await ownRoute(db, routeId, driverId, { lock: true });
  const { rows: current } = await db.query(
    `SELECT id::int AS id, status FROM public.route_stops WHERE route_id = $1 ORDER BY sequence`,
    [routeId]
  );
  if (expected.join(",") !== current.map((s) => s.id).join(",")) {
    throw new RouteError("El recorrido cambió mientras lo organizabas: revisá el orden nuevo y volvé a confirmar", 409, { code: "ROUTE_CHANGED" });
  }
  const sorted = (a) => [...a].sort((x, y) => x - y).join(",");
  if (ids.length !== current.length || sorted(ids) !== sorted(current.map((s) => s.id))) {
    throw new RouteError("La lista tiene que incluir todas las paradas del recorrido, una vez cada una", 400);
  }
  if (current.some((s, i) => s.status !== "PENDING" && ids[i] !== s.id)) {
    throw new RouteError("Las paradas en las que ya estuviste no se mueven", 409, { code: "FIXED_STOP_MOVED" });
  }
  const changed = current.some((s, i) => s.id !== ids[i]);
  if (changed) {
    // Dos pasadas para no chocar con UNIQUE (route_id, sequence).
    for (let i = 0; i < ids.length; i++) await db.query(`UPDATE public.route_stops SET sequence = $2 WHERE id = $1`, [ids[i], 100000 + i]);
    for (let i = 0; i < ids.length; i++) await db.query(`UPDATE public.route_stops SET sequence = $2 WHERE id = $1`, [ids[i], i + 1]);
    await db.query(`UPDATE public.routes SET updated_at = NOW() WHERE id = $1`, [routeId]);
  }
  const route = await svc.getRoute(db, routeId);
  route.order_changed = changed;
  return route;
}

module.exports = { places, preview, shape, saveDriverOrder, resolvePoint, PLANNABLE };
