// Grupos Turbo: lo que el chofer ve y maneja como un solo recorrido. Cada
// Turbo sigue siendo su recorrido (oferta, despacho, custodia y cierre); el
// grupo (turbo_groups, routes.turbo_group_id) junta los de una misma tienda
// en un solo retiro y guarda el orden de visita y el plan con la hora
// estimada de cada parada (turboPlan).
//
// Un Turbo se suma al grupo al aceptarlo o al asignarlo a mano: al de la
// misma tienda y el mismo día con el retiro todavía abierto o, si no hay, a
// uno nuevo. Antes se mira que le entre al chofer: el tope de su turno y que
// con él adentro ninguna entrega ya aceptada llegue después del fin de su
// franja (checkFit). Todas las funciones esperan un client con transacción
// abierta; las de escritura traban primero los recorridos y después el chofer.

const rules = require("./turboRules");
const plan = require("./turboPlan");
const cfgSvc = require("./turboConfigService");
const routeSvc = require("../routes/routeService");
const street = require("../routes/streetRoutingService");
const ops = require("../delivery/opsService");

const { TurboError } = cfgSvc;
const OPEN = ["ASSIGNED", "LOADED", "IN_PROGRESS"];
// El plan espera poco a Valhalla: corre adentro de la transacción del tick o
// del «Acepto». Sin respuesta a tiempo se estima en línea recta.
const PLAN_TIMEOUT_MS = 3000;
// Con el grupo en la calle, cada cuánto se recalcula el plan (avisos «en riesgo»).
const REFRESH_MINUTES = 5;
const REFRESH_PER_TICK = 3;

const nowOf = (deps) => (deps?.now instanceof Date ? deps.now : deps?.now ? new Date(deps.now) : new Date());
const todayOf = (deps) => rules.localDateString(nowOf(deps), deps?.tz);
const point = (lat, lng) => (rules.hasCoords({ latitude: lat, longitude: lng }) ? { lat: Number(lat), lng: Number(lng) } : null);
const hhmm = (d, tz) => { const p = rules.localParts(d, tz); return rules.fromMinutes(p.hour * 60 + p.minute); };
const noop = async () => {};
async function safeNotify(fn, ...args) {
  try { await (fn ?? noop)(...args); } catch (err) { console.error("[turbo] aviso falló:", err?.message ?? err); }
}

/* =========================
   Lecturas
   ========================= */

// Los Turbos de un recorrido (uno por Turbo) con su retiro, su entrega, su
// grupo y la franja. `where` arma el filtro ($1 y $2 son sus parámetros).
async function turbosWhere(db, where, params) {
  const { rows } = await db.query(
    `SELECT r.id::int AS route_id, r.status AS route_status, r.driver_id::int AS driver_id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS day,
            r.turbo_group_id::int AS group_id, g.driver_id::int AS group_driver_id, g.position AS group_position, g.created_at AS group_created_at,
            g.plan AS group_plan, g.kind AS group_kind,
            td.delivery_id::int AS delivery_id, td.store_id::int AS store_id, td.deadline_at, td.window_start_at, td.status AS dispatch_status,
            pk.id::int AS pickup_stop_id, pk.status AS pickup_status, s.nombre_fantasia AS store_name,
            COALESCE(pp.address_snapshot, s.direccion) AS store_address,
            COALESCE(pp.latitude_snapshot, s.latitude) AS store_lat, COALESCE(pp.longitude_snapshot, s.longitude) AS store_lng,
            dr.id::int AS dropoff_stop_id, dr.status AS dropoff_status, o.latitude AS drop_lat, o.longitude AS drop_lng,
            o.address, o.postal_code, o.receiver_name,
            d.tracking, d.nombre_destinatario, ds.ops_status,
            EXISTS (SELECT 1 FROM public.route_stop_deliveries x WHERE x.route_stop_id = pk.id AND x.delivery_id = td.delivery_id AND x.outcome = 'COLLECTED') AS collected
       FROM public.routes r
       JOIN public.turbo_dispatches td ON td.route_id = r.id
       LEFT JOIN public.turbo_groups g ON g.id = r.turbo_group_id
       LEFT JOIN LATERAL (SELECT rs.id, rs.status FROM public.route_stops rs WHERE rs.route_id = r.id AND rs.type = 'PICKUP' ORDER BY rs.sequence LIMIT 1) pk ON TRUE
       LEFT JOIN public.route_stop_pickups pp ON pp.route_stop_id = pk.id
       LEFT JOIN public.store_data s ON s.id = COALESCE(pp.store_id, td.store_id)
       LEFT JOIN LATERAL (SELECT rs.id, rs.status FROM public.route_stops rs WHERE rs.route_id = r.id AND rs.type = 'DELIVERY' ORDER BY rs.sequence LIMIT 1) dr ON TRUE
       LEFT JOIN public.route_stop_dropoffs o ON o.route_stop_id = dr.id
       LEFT JOIN public.deliveries d ON d.id = td.delivery_id
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = td.delivery_id
      WHERE r.type = 'TURBO' AND ${where}
      ORDER BY r.id`,
    params
  );
  return rows;
}

// Los Turbos abiertos del chofer para ese día (los de días anteriores que
// siguen en la calle también: el paquete lo tiene él).
const openTurbosOf = (db, driverId, day) =>
  turbosWhere(db, `r.driver_id = $1 AND r.status = ANY($3::text[]) AND (r.scheduled_date = $2::date OR (r.scheduled_date < $2::date AND r.status = 'IN_PROGRESS'))`, [driverId, day, OPEN]);

async function driverOf(db, driverId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, user_id::int AS user_id, turbo_max_morning, turbo_max_other, vehiculo
       FROM public.driver_data WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [driverId]
  );
  return rows[0] ?? null;
}

// Traba al chofer: dos «Acepto» suyos a la vez no pasan los dos el tope.
const lockDriver = (db, driverId) => driverOf(db, driverId, { lock: true });

// Un Turbo terminado (entregado o cancelado) o con su entrega cerrada ya no
// pesa: libera lugar en el tope y no entra al plan.
const isLive = (t) => !ops.TERMINAL.has(t.ops_status) && !["DONE", "SKIPPED"].includes(t.dropoff_status);
// El retiro sigue abierto mientras su parada no se cerró: un Turbo nuevo de la
// misma tienda se suma a esa visita aunque el chofer ya esté adentro.
const pickupPending = (t) => ["PENDING", "ARRIVED"].includes(t.pickup_status);

// Grupo efectivo de un Turbo: el suyo si es del mismo chofer; si no (lo
// reasignaron por fuera del módulo, o es de antes de los grupos), va solo.
const groupKey = (t) => (t.group_id && t.group_driver_id === t.driver_id ? `g${t.group_id}` : `r${t.route_id}`);

// Turbos abiertos del chofer en el turno del Turbo nuevo: lo que cuenta el tope.
function loadIn(turbos, shift, cfg, tz) {
  return turbos.filter((t) => isLive(t) && rules.shiftOf(t.deadline_at, cfg.morning_until, tz) === shift).length;
}

/* =========================
   El plan del chofer
   ========================= */

// Las paradas pendientes del chofer en orden: por grupo (en su posición) y,
// adentro, en el orden guardado en su plan; lo que no estaba (recién sumado,
// o de antes de los grupos) va al final de su grupo, el retiro antes que sus
// entregas. Un retiro junta los Turbos de esa tienda con el retiro abierto.
function baseStops(turbos) {
  const groups = new Map();
  for (const t of turbos.filter(isLive)) {
    const k = groupKey(t);
    if (!groups.has(k)) groups.set(k, { key: k, id: k.startsWith("g") ? t.group_id : null, position: t.group_id ? t.group_position : null, created: t.group_created_at, turbos: [], order: t.group_plan?.order ?? [] });
    groups.get(k).turbos.push(t);
  }
  const ordered = [...groups.values()].sort((a, b) =>
    (a.position ?? 1e9) - (b.position ?? 1e9) || new Date(a.created ?? 0) - new Date(b.created ?? 0) || a.turbos[0].route_id - b.turbos[0].route_id);
  const stops = [];
  for (const g of ordered) {
    const items = new Map();
    for (const t of [...g.turbos].sort((a, b) => new Date(a.deadline_at) - new Date(b.deadline_at) || a.route_id - b.route_id)) {
      if (pickupPending(t)) {
        const pk = `P:${t.store_id}`;
        if (!items.has(pk)) items.set(pk, { kind: "PICKUP", key: pk, group: g.key, group_id: g.id, store_id: t.store_id, store_name: t.store_name, point: point(t.store_lat, t.store_lng), route_ids: [], fixed: false });
        const p = items.get(pk);
        p.route_ids.push(t.route_id);
        if (t.pickup_status === "ARRIVED") p.fixed = true;
      }
      items.set(`D:${t.route_id}`, {
        kind: "DROPOFF", key: `D:${t.route_id}`, group: g.key, group_id: g.id, store_id: t.store_id, route_id: t.route_id,
        point: point(t.drop_lat, t.drop_lng), deadline: t.deadline_at, window_start: t.window_start_at, fixed: t.dropoff_status === "ARRIVED",
      });
    }
    const seq = [];
    for (const k of g.order) if (items.has(k)) { seq.push(items.get(k)); items.delete(k); }
    // Lo nuevo: los retiros antes que todas las entregas sueltas del grupo.
    const rest = [...items.values()];
    seq.push(...rest.filter((s) => s.kind === "PICKUP"), ...rest.filter((s) => s.kind === "DROPOFF"));
    // Una entrega nunca antes del retiro de su tienda (un orden guardado viejo).
    for (let i = 0; i < seq.length; i++) {
      const s = seq[i];
      if (s.kind !== "DROPOFF") continue;
      const pi = seq.findIndex((x) => x.kind === "PICKUP" && x.route_ids.includes(s.route_id));
      if (pi > i) { seq.splice(i, 1); seq.splice(pi, 0, s); i--; }
    }
    stops.push(...seq);
  }
  return stops;
}

// Hasta dónde no se inserta nada: la última parada en la que el chofer ya
// está (llegó al retiro o a la entrega).
const fixedPrefix = (stops) => {
  let f = 0;
  stops.forEach((s, i) => { if (s.fixed) f = i + 1; });
  return f;
};

// Perfil de Valhalla según el vehículo del alta («Moto · Honda · Wave»).
const vehicleOf = (driver) => (/^\s*moto/i.test(String(driver?.vehiculo ?? "")) ? "motorcycle" : null);

// Tiempos de viaje entre los puntos: Valhalla con un tope corto y, sin
// respuesta (o sin camino entre dos puntos), línea recta × 1,4.
async function travel(points, cfg, { vehicle = null, deps = {} } = {}) {
  const straight = plan.straightSeconds(points, cfg.fallback_speed_kmh);
  const matrix = deps.streetMatrix ?? street.streetMatrix;
  let seconds = null;
  let estimated = false;
  if (points.length > 1) {
    try {
      seconds = (await matrix(points, { timeoutMs: PLAN_TIMEOUT_MS, vehicle })).seconds;
    } catch (err) {
      estimated = true;
      if (!/no está configurado/.test(String(err?.message))) console.warn("[turbo] plan sin calles:", err?.message ?? err);
    }
  }
  const at = (i, j) => {
    const v = seconds?.[i]?.[j];
    if (v == null) { if (i !== j && seconds) estimated = true; return straight[i][j]; }
    return v;
  };
  return { seconds: at, get estimated() { return estimated || !seconds; } };
}

// Partida del chofer: su última posición si es reciente; si no, la primera
// parada pendiente (o la tienda del Turbo nuevo), ahora.
async function startOf(db, driverId, cfg, deps, fallback) {
  const { rows } = await db.query(
    `SELECT latitude, longitude, recorded_at FROM public.driver_positions WHERE driver_id = $1 ORDER BY recorded_at DESC LIMIT 1`,
    [driverId]
  );
  const now = nowOf(deps);
  const pos = rows[0];
  const fresh = pos && now - new Date(pos.recorded_at) <= (Number(cfg.position_max_age_minutes) || 10) * 60_000;
  return { point: (fresh && point(pos.latitude, pos.longitude)) || fallback, at: now, from_position: !!(fresh && point(pos.latitude, pos.longitude)) };
}

// Arma la matriz para las paradas (y las nuevas) y les pone su índice `p`.
async function withMatrix(db, driver, stops, extra, cfg, deps) {
  const all = [...stops, ...extra];
  const firstPoint = all.find((s) => s.point)?.point ?? null;
  const start = await startOf(db, driver.id, cfg, deps, firstPoint);
  const points = [start.point ?? { lat: 0, lng: 0 }];
  for (const s of all) {
    s.p = points.length;
    points.push(s.point ?? start.point ?? { lat: 0, lng: 0 });
  }
  const t = await travel(points, cfg, { vehicle: vehicleOf(driver), deps });
  return { start: { at: start.at, from_position: start.from_position }, seconds: t.seconds, estimated: () => t.estimated };
}

const planCfg = (cfg, mode = "store") => ({ pickupMinutes: cfg.pickup_minutes, dropoffMinutes: cfg.dropoff_minutes, marginMinutes: cfg.plan_margin_minutes, mode });

// ¿Le entra este Turbo al chofer? Mira el tope de su turno y, para hoy, el
// plan: que alguna inserción deje todas las entregas antes del fin de su
// franja menos el margen. Devuelve { ok, code?, message?, ... } con la
// inserción elegida (para joinGroup). `turbo`: el Turbo nuevo (turbosWhere).
async function checkFit(db, { driverId, routeId, turbo = null }, deps = {}) {
  const cfg = deps.cfg ?? (await cfgSvc.getConfig(db));
  const driver = deps.driver ?? (await driverOf(db, driverId));
  if (!driver) throw new TurboError("el chofer no existe", 404, "DRIVER_NOT_FOUND");
  const t = turbo ?? (await turbosWhere(db, "r.id = $1", [routeId]))[0];
  if (!t) throw new TurboError(`el recorrido ${routeId} no es un Turbo`, 404, "NOT_FOUND");
  const today = todayOf(deps);
  const day = t.day > today ? t.day : today;
  const mine = (await openTurbosOf(db, driverId, day)).filter((x) => x.route_id !== t.route_id);
  const shift = rules.shiftOf(t.deadline_at, cfg.morning_until, deps.tz);
  const cap = rules.capFor(driver, cfg, shift);
  const load = loadIn(mine, shift, cfg, deps.tz);
  const base = baseStops(mine);
  const reuseIndex = base.findIndex((s) => s.kind === "PICKUP" && s.store_id === t.store_id);
  const pickup = { kind: "PICKUP", key: `P:${t.store_id}`, group: "new", store_id: t.store_id, store_name: t.store_name, point: point(t.store_lat, t.store_lng), route_ids: [t.route_id] };
  const dropoff = { kind: "DROPOFF", key: `D:${t.route_id}`, group: reuseIndex >= 0 ? base[reuseIndex].group : "new", store_id: t.store_id, route_id: t.route_id, point: point(t.drop_lat, t.drop_lng), deadline: t.deadline_at, window_start: t.window_start_at };
  if (reuseIndex >= 0) base[reuseIndex] = { ...base[reuseIndex], route_ids: [...base[reuseIndex].route_ids, t.route_id] };
  const info = { cap, load, shift, reuse: reuseIndex >= 0 ? base[reuseIndex] : null, base, pickup, dropoff, insertion: null };
  const turno = shift === "morning" ? "a la mañana" : "en el resto del día";
  if (load >= cap) {
    return { ok: false, code: "CAP_REACHED", message: `ya tenés ${load} Turbos ${turno} (el tope es ${cap})`, ...info };
  }
  // Para otro día no hay posición que valga: solo el tope. Sin nada aceptado,
  // tampoco hay qué atrasar (como hasta ahora).
  const future = t.day > today;
  if (future || !base.length) return { ok: true, future, ...info };
  const m = await withMatrix(db, driver, base, reuseIndex >= 0 ? [dropoff] : [pickup, dropoff], cfg, deps);
  const insertion = plan.bestInsertion(m.start, base, m.seconds,
    { pickup: reuseIndex >= 0 ? null : pickup, dropoff, reuseIndex: reuseIndex >= 0 ? reuseIndex : null },
    { ...planCfg(cfg, cfg.group_mode), fixed: fixedPrefix(base) });
  if (!insertion) {
    return { ok: false, code: "NOT_FEASIBLE", ...info, estimated: m.estimated(), message: "con este Turbo no llegás a tiempo con los que ya aceptaste" };
  }
  return { ok: true, ...info, insertion, estimated: m.estimated(), start: m.start };
}

/* =========================
   Sumar al grupo
   ========================= */

// Guarda el plan de cada grupo del chofer: su orden (claves «P:tienda» y
// «D:recorrido»), su posición entre los grupos y la hora estimada de cada
// parada. `stops`: el plan entero, en orden, ya evaluado o no.
async function savePlans(db, stops, { estimated = false, now = new Date() } = {}) {
  const byGroup = new Map();
  stops.forEach((s, i) => {
    if (s.group_id == null) return;
    if (!byGroup.has(s.group_id)) byGroup.set(s.group_id, { position: i, stops: [] });
    byGroup.get(s.group_id).stops.push(s);
  });
  let pos = 0;
  for (const [groupId, g] of [...byGroup].sort((a, b) => a[1].position - b[1].position)) {
    const body = {
      order: g.stops.map((s) => s.key), estimated: !!estimated, at: now,
      stops: g.stops.map((s) => ({
        kind: s.kind, key: s.key, store_id: s.store_id ?? null, route_id: s.route_id ?? null, route_ids: s.route_ids ?? null,
        eta: s.eta ?? null, deadline: s.deadline ?? null, slack_minutes: s.slack_minutes ?? null,
      })),
    };
    await db.query(`UPDATE public.turbo_groups SET plan = $2::jsonb, position = $3, plan_at = $4, updated_at = $4 WHERE id = $1`, [groupId, JSON.stringify(body), pos++, now]);
  }
}

async function createGroup(db, { driverId, day, storeId, kind = "AUTO" }, deps = {}) {
  const { rows } = await db.query(
    `INSERT INTO public.turbo_groups (driver_id, scheduled_date, store_id, kind, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5) RETURNING id::int AS id`,
    [driverId, day, storeId, kind, nowOf(deps)]
  );
  return rows[0].id;
}

// Suma el Turbo (ya asignado al chofer) a su grupo: al del retiro abierto de
// la misma tienda o a uno nuevo, y guarda el plan con él adentro. Si no le
// entra (la asignación a mano no frena), va al final. `fit`: el checkFit que
// ya se hizo con el chofer trabado (si no, se hace acá). Devuelve
// { group_id, fit }.
async function joinGroup(db, routeId, driverId, deps = {}, { fit = null, kind = "AUTO" } = {}) {
  const now = nowOf(deps);
  const cfg = deps.cfg ?? (await cfgSvc.getConfig(db));
  const driver = await lockDriver(db, driverId);
  if (!driver) throw new TurboError("el chofer no existe", 404, "DRIVER_NOT_FOUND");
  const turbo = (await turbosWhere(db, "r.id = $1", [routeId]))[0];
  if (!turbo) return { group_id: null, fit: null };
  const f = fit ?? (await checkFit(db, { driverId, routeId, turbo }, { ...deps, cfg, driver }));
  const today = todayOf(deps);
  const day = turbo.day > today ? turbo.day : today;

  // El grupo: el del retiro que se reusa o uno nuevo (un Turbo suelto de
  // antes de los grupos se convierte en grupo al sumarle otro).
  let groupId = null;
  const reuse = f.reuse;
  if (reuse) {
    if (reuse.group_id) groupId = reuse.group_id;
    else {
      groupId = await createGroup(db, { driverId, day, storeId: turbo.store_id, kind }, deps);
      await db.query(`UPDATE public.routes SET turbo_group_id = $2, updated_at = NOW() WHERE id = ANY($1::bigint[])`, [reuse.route_ids, groupId]);
    }
  }
  // Varias tiendas por grupo (group_mode «free»): sin retiro que reusar, el
  // Turbo va al grupo de la parada que le queda al lado en el plan (o al
  // último del chofer ese día). Un Turbo suelto de antes se vuelve grupo.
  let nearGroup = null;
  if (!groupId && cfg.group_mode === "free" && f.base?.length) {
    let near = null;
    if (f.insertion) {
      const i = f.insertion.stops.findIndex((s) => s.group === "new" && s.kind === "PICKUP");
      near = (i > 0 ? f.insertion.stops[i - 1] : null) ?? f.insertion.stops.find((s, k) => k > i && s.group !== "new") ?? null;
    } else near = f.base[f.base.length - 1];
    if (near?.group_id) groupId = near.group_id;
    else if (near) {
      nearGroup = near.group;
      groupId = await createGroup(db, { driverId, day, storeId: near.store_id ?? turbo.store_id, kind }, deps);
      const ids = f.base.filter((s) => s.group === near.group).flatMap((s) => s.route_ids ?? [s.route_id]);
      await db.query(`UPDATE public.routes SET turbo_group_id = $2, updated_at = NOW() WHERE id = ANY($1::bigint[])`, [[...new Set(ids)], groupId]);
    }
  }
  if (!groupId) groupId = await createGroup(db, { driverId, day, storeId: turbo.store_id, kind }, deps);
  await db.query(`UPDATE public.routes SET turbo_group_id = $2, updated_at = NOW() WHERE id = $1`, [routeId, groupId]);

  // El plan nuevo: la inserción elegida o, si no hubo (otro día, nada
  // aceptado, o no entra y fue a mano), lo de antes con el Turbo al final.
  const mine = (s) => s.group === "new" || (reuse && s.group === reuse.group) || (nearGroup && s.group === nearGroup);
  const fill = (s) => ({ ...s, group_id: mine(s) ? groupId : s.group_id });
  let stops;
  if (f.insertion) stops = f.insertion.stops.map(fill);
  else {
    const base = [...f.base];
    const ri = reuse ? base.findIndex((s) => s.key === reuse.key && s.group === reuse.group) : -1;
    if (ri >= 0) {
      let j = ri + 1;
      while (j < base.length && base[j].group === reuse.group) j++;
      base.splice(j, 0, f.dropoff);
      stops = base.map(fill);
    } else stops = [...base, f.pickup, f.dropoff].map(fill);
  }
  // Sin inserción evaluada (el primero del chofer, o uno a mano que no
  // entraba): para hoy igual se calcula la hora estimada de cada parada.
  let estimated = f.estimated;
  if (!f.insertion && turbo.day <= today && stops.length) {
    const m = await withMatrix(db, driver, stops, [], cfg, deps);
    stops = plan.evaluate(m.start, stops, m.seconds, planCfg(cfg)).stops;
    estimated = m.estimated();
  }
  await savePlans(db, stops, { estimated, now });
  return { group_id: groupId, fit: f };
}

// El Turbo deja su grupo (lo desasignaron): el grupo queda con los demás.
async function leaveGroup(db, routeId) {
  await db.query(`UPDATE public.routes SET turbo_group_id = NULL, updated_at = NOW() WHERE id = $1 AND turbo_group_id IS NOT NULL`, [routeId]);
}

/* =========================
   Para el chofer
   ========================= */

const groupStatus = (turbos) => {
  if (turbos.length && turbos.every((t) => ["COMPLETED", "CANCELLED"].includes(t.route_status))) return "DONE";
  if (turbos.some((t) => t.route_status === "IN_PROGRESS")) return "IN_PROGRESS";
  return "ASSIGNED";
};

// Un grupo con forma de recorrido: sus Turbos, un retiro por tienda y las
// entregas en el orden del plan con su hora estimada y su hora límite.
function shapeGroup(g, turbos) {
  const planStops = new Map((g.plan?.stops ?? []).map((s) => [s.key, s]));
  const order = g.plan?.order ?? [];
  const rank = (k) => { const i = order.indexOf(k); return i < 0 ? 1e6 : i; };
  const stores = new Map();
  for (const t of turbos) {
    if (!stores.has(t.store_id)) {
      stores.set(t.store_id, { store_id: t.store_id, store_name: t.store_name, store_address: t.store_address, latitude: t.store_lat, longitude: t.store_lng, turbos: 0, collected: 0, statuses: [] });
    }
    const s = stores.get(t.store_id);
    if (t.route_status === "CANCELLED") continue;
    s.turbos++;
    if (t.collected || [ops.OPS.OUT_FOR_DELIVERY, ops.OPS.DELIVERED].includes(t.ops_status)) s.collected++;
    s.statuses.push(t.pickup_status);
  }
  const storeList = [...stores.values()].map(({ statuses, ...s }) => ({
    ...s,
    // El retiro de la tienda: cerrado cuando todos los de sus Turbos lo están.
    pickup_status: statuses.length && statuses.every((x) => x === "DONE" || x === "SKIPPED") ? "DONE" : statuses.some((x) => x === "ARRIVED") ? "ARRIVED" : "PENDING",
    eta: planStops.get(`P:${s.store_id}`)?.eta ?? null,
  })).sort((a, b) => rank(`P:${a.store_id}`) - rank(`P:${b.store_id}`) || a.store_id - b.store_id);
  const list = turbos.map((t) => {
    const ps = planStops.get(`D:${t.route_id}`);
    return {
      route_id: t.route_id, route_status: t.route_status, delivery_id: t.delivery_id, tracking: t.tracking, nombre_destinatario: t.nombre_destinatario,
      store_id: t.store_id, store_name: t.store_name, deadline_at: t.deadline_at, window_start_at: t.window_start_at,
      pickup_stop_id: t.pickup_stop_id, pickup_status: t.pickup_status, collected: !!t.collected,
      dropoff_stop_id: t.dropoff_stop_id, dropoff_status: t.dropoff_status, address: t.address, postal_code: t.postal_code, receiver_name: t.receiver_name,
      ops_status: t.ops_status, eta: ps?.eta ?? null, slack_minutes: ps?.slack_minutes ?? null,
    };
  }).sort((a, b) => rank(`D:${a.route_id}`) - rank(`D:${b.route_id}`) || new Date(a.deadline_at) - new Date(b.deadline_at));
  return {
    id: g.id, scheduled_date: g.scheduled_date, kind: g.kind, driver_id: g.driver_id, status: groupStatus(turbos),
    plan_at: g.plan_at, estimated: !!g.plan?.estimated,
    turbos: list, stores: storeList,
  };
}

async function loadGroup(db, groupId) {
  const { rows } = await db.query(
    `SELECT id::int AS id, driver_id::int AS driver_id, to_char(scheduled_date, 'YYYY-MM-DD') AS scheduled_date, kind, store_id::int AS store_id,
            plan, plan_at, position, created_at
       FROM public.turbo_groups WHERE id = $1`,
    [groupId]
  );
  return rows[0] ?? null;
}

// Los Turbos del grupo que siguen siendo del chofer del grupo.
const turbosOfGroup = (db, g) => turbosWhere(db, "r.turbo_group_id = $1 AND r.driver_id = $2", [g.id, g.driver_id]);

async function groupDetail(db, groupId, { driverId = null } = {}) {
  const g = await loadGroup(db, groupId);
  if (!g) throw new TurboError("ese grupo no existe", 404, "NOT_FOUND");
  if (driverId !== null && g.driver_id !== driverId) throw new TurboError("ese grupo no es tuyo", 403, "NOT_YOURS");
  return shapeGroup(g, await turbosOfGroup(db, g));
}

// Los grupos del chofer para un día (con los Turbos que lleva y su tope), para
// la lista de recorridos y la tarjeta de Turbo de la app.
async function groupsForDriver(db, driverId, date, deps = {}) {
  const day = date ?? todayOf(deps);
  if (!rules.isDateString(String(day))) throw new TurboError("fecha inválida: se espera AAAA-MM-DD", 400, "BAD_VALUE");
  const { rows } = await db.query(
    `SELECT DISTINCT g.id::int AS id FROM public.turbo_groups g JOIN public.routes r ON r.turbo_group_id = g.id AND r.driver_id = g.driver_id
      WHERE g.driver_id = $1 AND g.scheduled_date = $2::date ORDER BY 1`,
    [driverId, day]
  );
  const groups = [];
  for (const r of rows) groups.push(await groupDetail(db, r.id));
  groups.sort((a, b) => (a.status === "DONE") - (b.status === "DONE") || a.id - b.id);
  const cfg = await cfgSvc.getConfig(db);
  const driver = await driverOf(db, driverId);
  const mine = await openTurbosOf(db, driverId, day);
  const load = {
    morning: loadIn(mine, "morning", cfg, deps.tz), cap_morning: rules.capFor(driver, cfg, "morning"),
    other: loadIn(mine, "other", cfg, deps.tz), cap_other: rules.capFor(driver, cfg, "other"),
    morning_until: cfg.morning_until,
  };
  return { groups, load };
}

// Los recorridos del grupo, trabados en orden de id (el mismo orden siempre:
// dos acciones sobre el mismo grupo no se cruzan).
async function lockGroupRoutes(db, g) {
  const { rows } = await db.query(
    `SELECT id::int AS id, status, to_char(scheduled_date, 'YYYY-MM-DD') AS day FROM public.routes
      WHERE turbo_group_id = $1 AND driver_id = $2 AND type = 'TURBO' ORDER BY id FOR UPDATE`,
    [g.id, g.driver_id]
  );
  return rows;
}

async function ownGroup(db, groupId, driverId) {
  const g = await loadGroup(db, groupId);
  if (!g) throw new TurboError("ese grupo no existe", 404, "NOT_FOUND");
  if (g.driver_id !== driverId) throw new TurboError("ese grupo no es tuyo", 403, "NOT_YOURS");
  return g;
}

// Comenzar: inicia cada Turbo del grupo que está asignado (no antes de su día:
// lo frena transitionRoute). Un Turbo que se sumó con el grupo en la calle
// también se inicia acá, o al llegar a su tienda.
async function startGroup(db, groupId, driverId, deps = {}) {
  const g = await ownGroup(db, groupId, driverId);
  const routes = await lockGroupRoutes(db, g);
  const warnings = [];
  let started = 0;
  for (const r of routes.filter((x) => x.status === "ASSIGNED")) {
    const out = await routeSvc.transitionRoute(db, r.id, "IN_PROGRESS", { actor: deps.actor ?? null, source: "driver_app", driverId, now: nowOf(deps) });
    if (out.warnings?.length) warnings.push(...out.warnings);
    started++;
  }
  if (!started && !routes.some((x) => x.status === "IN_PROGRESS")) throw new TurboError("no hay Turbos para comenzar en este grupo", 409, "NOTHING_TO_START");
  return { group: await groupDetail(db, groupId), started, warnings };
}

// «Llegué» y «Cerrar retiro» en una tienda: la parada de retiro de cada Turbo
// del grupo de esa tienda. Cada paquete se sigue marcando contra la suya
// (POST /v2/routes/:id/stops/:stopId/outcomes).
async function storeAction(db, groupId, storeId, to, driverId, deps = {}) {
  const g = await ownGroup(db, groupId, driverId);
  const routes = await lockGroupRoutes(db, g);
  // Uno que se sumó con el grupo ya en la calle sale con él.
  if (routes.some((r) => r.status === "IN_PROGRESS")) {
    for (const r of routes.filter((x) => x.status === "ASSIGNED")) {
      await routeSvc.transitionRoute(db, r.id, "IN_PROGRESS", { actor: deps.actor ?? null, source: "driver_app", driverId, now: nowOf(deps) });
    }
  }
  const turbos = (await turbosOfGroup(db, g)).filter((t) => t.store_id === storeId && t.route_status === "IN_PROGRESS");
  if (!turbos.length) throw new TurboError("comenzá el grupo antes de llegar a la tienda", 409, "NOT_STARTED");
  const arrived = turbos.some((t) => t.pickup_status === "ARRIVED");
  if (to === "DONE" && !arrived) throw new TurboError("marcá la llegada antes de cerrar el retiro", 409, "BAD_STATE");
  // Llegué: los retiros pendientes de la tienda. Cerrar: también los de un
  // Turbo que se sumó con el chofer ya en la tienda (llegan y se cierran).
  const todo = turbos.filter((t) => (to === "ARRIVED" ? t.pickup_status === "PENDING" : ["PENDING", "ARRIVED"].includes(t.pickup_status)));
  if (!todo.length) throw new TurboError(to === "ARRIVED" ? "ya marcaste la llegada a esta tienda" : "el retiro de esta tienda ya está cerrado", 409, "BAD_STATE");
  const opts = { actor: deps.actor ?? null, driverId };
  for (const t of todo) {
    if (to === "DONE" && t.pickup_status === "PENDING") await routeSvc.transitionStop(db, t.pickup_stop_id, "ARRIVED", opts);
    await routeSvc.transitionStop(db, t.pickup_stop_id, to, opts);
  }
  return { group: await groupDetail(db, groupId), stops: todo.length };
}

// «Colecté» un paquete en la tienda: se registra en la parada de retiro de
// SU Turbo. Si el Turbo se sumó con el chofer ya en la tienda, primero sale
// con el grupo y su retiro queda con la llegada marcada.
async function collect(db, groupId, routeId, driverId, deps = {}) {
  const g = await ownGroup(db, groupId, driverId);
  const routes = await lockGroupRoutes(db, g);
  const r = routes.find((x) => x.id === routeId);
  if (!r) throw new TurboError("ese Turbo no es de este grupo", 404, "NOT_IN_GROUP");
  const opts = { actor: deps.actor ?? null, driverId };
  const turbos = await turbosOfGroup(db, g);
  const t = turbos.find((x) => x.route_id === routeId);
  const atStore = turbos.some((x) => x.store_id === t.store_id && x.pickup_status === "ARRIVED");
  if (!atStore) throw new TurboError("marcá la llegada a la tienda antes de retirar", 409, "BAD_STATE");
  if (r.status === "ASSIGNED") await routeSvc.transitionRoute(db, r.id, "IN_PROGRESS", { ...opts, source: "driver_app", now: nowOf(deps) });
  if (t.pickup_status === "PENDING") await routeSvc.transitionStop(db, t.pickup_stop_id, "ARRIVED", opts);
  const stop = await routeSvc.recordOutcome(db, t.pickup_stop_id, t.delivery_id, "COLLECTED", { ...opts, source: "driver_app" });
  return { group: await groupDetail(db, groupId), warnings: stop?.warnings ?? [] };
}

// Terminar: completa cada Turbo del grupo en curso con todas sus paradas
// cerradas. Los que todavía tienen algo abierto quedan, y se dicen.
// La entrega se cierra en Envíos Flex: si el envío ya figura entregado, su
// parada de entrega se da por cerrada acá (como en closeTurboRoute), así el
// chofer no tiene que tocar «Cerrar parada» en cada una. El retiro, no: ese
// lo cierra él.
async function completeGroup(db, groupId, driverId, deps = {}) {
  const g = await ownGroup(db, groupId, driverId);
  const routes = await lockGroupRoutes(db, g);
  const enCurso = routes.filter((x) => x.status === "IN_PROGRESS").map((x) => x.id);
  if (enCurso.length) {
    await db.query(
      `UPDATE public.route_stops rs
          SET status = 'DONE', completed_at = NOW(), notes = COALESCE(rs.notes || ' · ', '') || 'cerrada al terminar: el envío figura entregado'
         FROM public.turbo_dispatches td
         JOIN public.delivery_status ds ON ds.delivery_id = td.delivery_id
        WHERE td.route_id = rs.route_id AND rs.route_id = ANY($1::bigint[]) AND rs.type = 'DELIVERY'
          AND rs.status IN ('PENDING','ARRIVED') AND ds.ops_status = $2`,
      [enCurso, ops.OPS.DELIVERED]
    );
  }
  const open = await db.query(
    `SELECT route_id::int AS route_id, count(*)::int AS n FROM public.route_stops
      WHERE route_id = ANY($1::bigint[]) AND status IN ('PENDING','ARRIVED') GROUP BY route_id`,
    [routes.map((r) => r.id)]
  );
  const abiertas = new Map(open.rows.map((r) => [r.route_id, r.n]));
  const completed = [];
  const pending = [];
  for (const r of routes.filter((x) => x.status === "IN_PROGRESS")) {
    if (abiertas.get(r.id)) { pending.push(r.id); continue; }
    await routeSvc.transitionRoute(db, r.id, "COMPLETED", { actor: deps.actor ?? null, source: "driver_app", driverId, now: nowOf(deps) });
    completed.push(r.id);
  }
  return { group: await groupDetail(db, groupId), completed, pending };
}

// El chofer reorganiza sus grupos: pasa un Turbo a otro grupo suyo del mismo
// día o lo separa en uno nuevo (`toGroupId` null). No frena por el plan: es su
// decisión; vuelve con las entregas que quedarían tarde. Con grupos por tienda
// (group_mode «store») no se junta con un grupo de otra tienda.
async function moveTurbo(db, groupId, routeId, toGroupId, driverId, deps = {}) {
  const now = nowOf(deps);
  const cfg = deps.cfg ?? (await cfgSvc.getConfig(db));
  const g = await ownGroup(db, groupId, driverId);
  const target = toGroupId ? await ownGroup(db, toGroupId, driverId) : null;
  if (target && target.id === g.id) throw new TurboError("el Turbo ya está en ese grupo", 409, "SAME_GROUP");
  if (target && target.scheduled_date !== g.scheduled_date) throw new TurboError("los grupos son de días distintos", 409, "OTHER_DAY");
  // Los recorridos de los dos grupos, trabados en orden de id.
  const { rows: routes } = await db.query(
    `SELECT id::int AS id, status, turbo_group_id::int AS group_id FROM public.routes
      WHERE turbo_group_id = ANY($1::bigint[]) AND driver_id = $2 AND type = 'TURBO' ORDER BY id FOR UPDATE`,
    [[g.id, target?.id].filter(Boolean), driverId]
  );
  const r = routes.find((x) => x.id === routeId && x.group_id === g.id);
  if (!r) throw new TurboError("ese Turbo no es de este grupo", 404, "NOT_IN_GROUP");
  if (["COMPLETED", "CANCELLED"].includes(r.status)) throw new TurboError("ese Turbo ya terminó", 409, "CLOSED");
  if (target) {
    const abiertos = routes.filter((x) => x.group_id === target.id && !["COMPLETED", "CANCELLED"].includes(x.status));
    if (!abiertos.length) throw new TurboError("ese grupo ya terminó", 409, "CLOSED");
    if (cfg.group_mode !== "free") {
      const t = (await turbosWhere(db, "r.id = $1", [routeId]))[0];
      const otros = await turbosOfGroup(db, target);
      if (otros.some((x) => x.store_id !== t.store_id)) {
        throw new TurboError("con grupos por tienda no se juntan Turbos de tiendas distintas (se cambia en Turbo · Configuración)", 409, "OTHER_STORE");
      }
    }
  }
  let toId = target?.id ?? null;
  if (!toId) {
    const t = (await turbosWhere(db, "r.id = $1", [routeId]))[0];
    toId = await createGroup(db, { driverId, day: g.scheduled_date, storeId: t.store_id, kind: "MANUAL" }, deps);
  }
  await db.query(`UPDATE public.routes SET turbo_group_id = $2, updated_at = NOW() WHERE id = $1`, [routeId, toId]);
  // El plan con el cambio (para hoy, con la hora estimada; para otro día, el orden).
  let late = [];
  if (g.scheduled_date <= todayOf(deps)) {
    const p = await currentPlan(db, driverId, { ...deps, cfg });
    await savePlans(db, p.stops, { estimated: p.estimated, now });
    late = p.stops.filter((s) => s.kind === "DROPOFF" && s.slack_minutes != null && s.slack_minutes < 0).map((s) => ({ route_id: s.route_id, slack_minutes: s.slack_minutes }));
  }
  return { from: await groupDetail(db, g.id), to: await groupDetail(db, toId), late };
}

/* =========================
   Con el grupo en la calle
   ========================= */

// El plan actual del chofer, evaluado con su posición: hora estimada y
// holgura de cada parada. Lo usan la vigilancia y el mapa en vivo.
async function currentPlan(db, driverId, deps = {}) {
  const cfg = deps.cfg ?? (await cfgSvc.getConfig(db));
  const driver = await driverOf(db, driverId);
  const stops = baseStops(await openTurbosOf(db, driverId, todayOf(deps)));
  if (!stops.length) return { stops: [], estimated: false };
  const m = await withMatrix(db, driver, stops, [], cfg, deps);
  const ev = plan.evaluate(m.start, stops, m.seconds, planCfg(cfg));
  return { stops: ev.stops, end: ev.end, estimated: m.estimated(), from_position: m.start.from_position };
}

// Cada pocos minutos, el plan de los choferes con un grupo en la calle: se
// guarda la hora estimada y, si una entrega va a llegar después del fin de su
// franja, se avisa UNA vez a los coordinadores («Turbo en riesgo»), antes que
// el aviso de vencimiento. Pocos choferes por tick: cada plan es una consulta
// a Valhalla.
async function refreshPlans(db, deps = {}) {
  const out = { refreshed: 0, risk: 0 };
  const now = nowOf(deps);
  const scope = Array.isArray(deps.onlyRouteIds) ? deps.onlyRouteIds.map(Number) : null;
  const { rows } = await db.query(
    `SELECT r.driver_id::int AS driver_id, min(COALESCE(g.plan_at, 'epoch'::timestamptz)) AS plan_at
       FROM public.routes r JOIN public.turbo_groups g ON g.id = r.turbo_group_id AND g.driver_id = r.driver_id
      WHERE r.type = 'TURBO' AND r.status = 'IN_PROGRESS'
        AND ($2::bigint[] IS NULL OR r.id = ANY($2::bigint[]))
      GROUP BY r.driver_id
     HAVING min(COALESCE(g.plan_at, 'epoch'::timestamptz)) < $1
      ORDER BY 2 LIMIT ${REFRESH_PER_TICK}`,
    [new Date(now.getTime() - REFRESH_MINUTES * 60_000), scope]
  );
  if (!rows.length) return out;
  const cfg = await cfgSvc.getConfig(db);
  for (const { driver_id: driverId } of rows) {
    const sp = `turbog_${driverId}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      const p = await currentPlan(db, driverId, { ...deps, cfg });
      await savePlans(db, p.stops, { estimated: p.estimated, now });
      out.refreshed++;
      for (const s of p.stops.filter((x) => x.kind === "DROPOFF" && x.slack_minutes != null && x.slack_minutes < 0)) {
        const upd = await db.query(
          `UPDATE public.turbo_dispatches SET risk_alerted_at = $2, updated_at = $2 WHERE route_id = $1 AND risk_alerted_at IS NULL
           RETURNING delivery_id::int AS delivery_id, deadline_at`,
          [s.route_id, now]
        );
        if (!upd.rows.length) continue;
        const d = (await db.query(
          `SELECT u.username, u.first_name, u.last_name, u.phone, s.nombre_fantasia AS store_name
             FROM public.driver_data dd JOIN public.users u ON u.id = dd.user_id
             LEFT JOIN public.turbo_dispatches td ON td.route_id = $2 LEFT JOIN public.store_data s ON s.id = td.store_id
            WHERE dd.id = $1`,
          [driverId, s.route_id]
        )).rows[0] ?? {};
        const nombre = [d.first_name, d.last_name].filter(Boolean).join(" ") || d.username || `chofer ${driverId}`;

        await safeNotify(deps.notifyAdmins, {
          type: "ALERTA", recipient: "ADMIN", title: "Turbo en riesgo",
          body: `${d.store_name ? `${d.store_name}: ` : ""}con el camino de ${nombre}, el Turbo #${s.route_id} llegaría ${hhmm(s.eta, deps.tz)} y vence ${hhmm(upd.rows[0].deadline_at, deps.tz)}${p.estimated ? " (estimado sin calles)" : ""}${d.phone ? ` · tel ${d.phone}` : ""}`,
          data: { routeId: s.route_id, deliveryId: upd.rows[0].delivery_id, driver_id: driverId, driver_name: nombre, eta: s.eta, deadline_at: upd.rows[0].deadline_at, slack_minutes: s.slack_minutes },
        });
        out.risk++;
      }
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[turbo] plan del chofer ${driverId}:`, err?.message ?? err);
    }
  }
  return out;
}

module.exports = {
  checkFit, joinGroup, leaveGroup, lockDriver, groupDetail, groupsForDriver, startGroup, storeAction, collect, completeGroup, moveTurbo,
  currentPlan, refreshPlans, baseStops, loadIn, openTurbosOf, turbosWhere, shapeGroup, travel, planCfg, savePlans,
};
