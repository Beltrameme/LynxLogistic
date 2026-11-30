// Despacho automático de turbos: del envío con etiqueta turbo al recorrido
// TURBO ofrecido primero a los choferes asignados a la tienda (de a uno, en
// su orden, si están dentro del radio) y después a los habilitados más
// cercanos, por anillos, con escalado a los coordinadores si nadie lo toma.
//
// Todas las funciones reciben un `db` con .query(); las que escriben esperan
// un client con transacción abierta (el router y el job la abren). Los
// avisos se inyectan (`notify`, `notifyAdmins`) para poder probar sin push
// real, y `now` para poder mover el reloj en las pruebas.

const rules = require("./turboRules");
const cfgSvc = require("./turboConfigService");
const routeSvc = require("../routes/routeService");
const offerSvc = require("../routes/offerService");
const ops = require("../delivery/opsService");
const locations = require("../driver/locationService");
const groups = require("./turboGroupService");
const lotes = require("./turboLoteService");

const { TurboError } = cfgSvc;
const DISPATCH_STATUS = ["SCHEDULED", "OFFERING", "ASSIGNED", "ESCALATED", "CANCELLED"];
const OPEN_ROUTE = ["PLANNED", "ASSIGNED", "LOADED", "IN_PROGRESS"];

const nowOf = (deps) => (deps?.now instanceof Date ? deps.now : deps?.now ? new Date(deps.now) : new Date());
const hhmm = (date, tz) => { const p = rules.localParts(date, tz); return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`; };
const noop = async () => {};

async function safeNotify(fn, ...args) {
  try { await (fn ?? noop)(...args); } catch (err) { console.error("[turbo] aviso falló:", err?.message ?? err); }
}

/* =========================
   Lecturas
   ========================= */

async function loadDispatch(db, routeId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id, td.delivery_id::int AS delivery_id, td.store_id::int AS store_id,
            td.purchase_at, td.deadline_at, td.window_start_at, td.distance_km, td.status, td.ring, td.nearest_ring, td.warnings, td.escalated_at, td.created_at, td.updated_at
       FROM public.turbo_dispatches td WHERE td.route_id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [routeId]
  );
  return rows[0] ?? null;
}

// Coordenadas de la tienda del recorrido: el snapshot de la parada de
// retiro (lo que se congeló al armarlo) o, si no, la tienda actual.
async function pickupTarget(db, routeId) {
  const { rows } = await db.query(
    `SELECT p.store_id::int AS store_id, s.nombre_fantasia AS store_name,
            COALESCE(p.address_snapshot, s.direccion) AS store_address,
            COALESCE(p.latitude_snapshot, s.latitude) AS latitude,
            COALESCE(p.longitude_snapshot, s.longitude) AS longitude
       FROM public.route_stops rs
       JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
       LEFT JOIN public.store_data s ON s.id = p.store_id
      WHERE rs.route_id = $1 ORDER BY rs.sequence LIMIT 1`,
    [routeId]
  );
  return rows[0] ?? null;
}

async function dropoffOf(db, routeId) {
  const { rows } = await db.query(
    `SELECT o.address, o.postal_code, o.latitude, o.longitude, o.receiver_name
       FROM public.route_stops rs JOIN public.route_stop_dropoffs o ON o.route_stop_id = rs.id
      WHERE rs.route_id = $1 ORDER BY rs.sequence LIMIT 1`,
    [routeId]
  );
  return rows[0] ?? null;
}

let legacyStatusChecked = null;
async function hasLegacyStatus(db) {
  if (legacyStatusChecked === null) {
    const { rows } = await db.query(`SELECT to_regclass('legacy.driver_status') AS t`);
    legacyStatusChecked = !!rows[0]?.t;
    if (!legacyStatusChecked) console.warn("[turbo] legacy.driver_status no existe: se ofrece a todo chofer habilitado sin mirar su interruptor");
  }
  return legacyStatusChecked;
}

// Choferes que pueden recibir un turbo ahora: habilitados por un admin y con
// el interruptor prendido. Cada uno trae los vencimientos de los Turbos que
// ya lleva hoy (open_deadlines): ya no se excluye al que tiene uno, se cuenta
// contra el tope de su turno (underCap) y se mira si le entra (checkFit).
// Uno aceptado para otro día (programado) no cuenta. `today` ("YYYY-MM-DD",
// hora de Buenos Aires); sin él, el de la base.
async function eligibleDrivers(db, { today = null } = {}) {
  const withSwitch = await hasLegacyStatus(db);
  const { rows } = await db.query(
    `SELECT d.id::int AS driver_id, d.user_id::int AS user_id, u.username, d.turbo_max_morning, d.turbo_max_other,
            COALESCE((SELECT json_agg(td.deadline_at ORDER BY td.deadline_at) FROM public.routes r
                        JOIN public.turbo_dispatches td ON td.route_id = r.id
                        JOIN public.delivery_status ds ON ds.delivery_id = td.delivery_id
                       WHERE r.driver_id = d.id AND r.type = 'TURBO' AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS')
                         AND r.scheduled_date <= COALESCE($1::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)
                         AND ds.ops_status NOT IN ('DELIVERED','CANCELLED')), '[]'::json) AS open_deadlines
       FROM public.driver_data d
       JOIN public.users u ON u.id = d.user_id
       ${withSwitch ? "LEFT JOIN legacy.driver_status s ON s.username = u.username" : ""}
      WHERE d.turbo_enabled AND d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false
        ${withSwitch ? "AND COALESCE(s.turbo_active, false)" : ""}`,
    [today]
  );
  return rows;
}

// El chofer todavía tiene lugar en el turno del Turbo (`shift`): los que lleva
// en ese turno no llegan a su tope.
function underCap(driver, cfg, shift, tz) {
  const n = (driver.open_deadlines ?? []).filter((dl) => rules.shiftOf(dl, cfg.morning_until, tz) === shift).length;
  return n < rules.capFor(driver, cfg, shift);
}

let mlDataChecked = null;
async function hasMlData(db) {
  if (mlDataChecked === null) {
    const { rows } = await db.query(`SELECT to_regclass('public.delivery_ml_data') AS t`);
    mlDataChecked = !!rows[0]?.t;
  }
  return mlDataChecked;
}

// La promesa de Mercado Libre de un envío (rules.promiseOf), o null si no
// vino por ML. El fin de la franja no tiene columna: sale del crudo.
async function mlPromiseOf(db, deliveryId) {
  if (!(await hasMlData(db))) return null;
  const { rows } = await db.query(
    `SELECT estimated_delivery_date,
            raw_shipment #>> '{shipping_option,estimated_delivery_time,offset,date}' AS estimated_delivery_end
       FROM public.delivery_ml_data WHERE delivery_id = $1`,
    [deliveryId]
  );
  return rules.promiseOf(rows[0]);
}

// Las promesas de varios envíos a la vez (Turbos de hoy): Map delivery_id → promesa.
async function mlPromisesOf(db, deliveryIds) {
  const out = new Map();
  if (!deliveryIds.length || !(await hasMlData(db))) return out;
  const { rows } = await db.query(
    `SELECT delivery_id::int AS delivery_id, estimated_delivery_date,
            raw_shipment #>> '{shipping_option,estimated_delivery_time,offset,date}' AS estimated_delivery_end
       FROM public.delivery_ml_data WHERE delivery_id = ANY($1::bigint[])`,
    [deliveryIds]
  );
  for (const r of rows) {
    const promise = rules.promiseOf(r);
    if (promise) out.set(r.delivery_id, promise);
  }
  return out;
}

// El recorrido es de un día posterior al de `now`: un programado.
async function isFutureRoute(db, routeId, deps = {}) {
  const { rows } = await db.query(`SELECT to_char(scheduled_date, 'YYYY-MM-DD') AS d FROM public.routes WHERE id = $1`, [routeId]);
  return !!rows[0] && rows[0].d > rules.localDateString(nowOf(deps), deps.tz);
}

// Choferes asignados a la tienda para el Turbo, en su orden.
async function storeDriversOf(db, storeId) {
  if (!storeId) return [];
  const { rows } = await db.query(
    `SELECT driver_id::int AS driver_id, priority FROM public.store_turbo_drivers WHERE store_id = $1 ORDER BY priority, driver_id`,
    [storeId]
  );
  return rows;
}


/* =========================
   Despacho
   ========================= */

function skipped(reason, extra = {}) {
  return { dispatched: false, skipped: reason, ...extra };
}

// turbo_dispatches.distance_km es NUMERIC(6,2): más de esto no entra (y no es
// una distancia real, son coordenadas mal cargadas). Se guarda null.
const MAX_DISTANCE_KM = 9999.99;

// Por qué no se pudo medir la distancia al comprador: sin coordenadas (o en
// 0,0) falta geocodificar (GEO_PENDING); con coordenadas imposibles, fuera de
// rango, están mal cargadas (GEO_INVALID). Las dos solo avisan.
function geoWarning(p) {
  const lat = Number(p?.latitude), lng = Number(p?.longitude);
  const cargadas = p?.latitude != null && p?.longitude != null && Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
  return cargadas ? "GEO_INVALID" : "GEO_PENDING";
}

// Un Turbo se despacha, se ofrece y se acepta solo con el envío vivo y
// todavía en la tienda o recién retirado. Devuelve el motivo si no, o null.
function notDispatchable(d) {
  if (ops.TERMINAL.has(d.ops_status)) return `el envío ya está ${d.ops_status}`;
  if (ops.mlClosed(d.status_ml)) return `el envío figura «${d.status_ml}» en Mercado Libre`;
  if (![ops.OPS.ENTERED, ops.OPS.COLLECTED].includes(d.ops_status)) return `el envío está ${d.ops_status}`;
  return null;
}

// El despacho vivo de un envío: el último sin cancelar y con su recorrido
// abierto. Uno con el recorrido terminado (COMPLETED) ya no cuenta: con el
// envío otra vez en la tienda se puede volver a forzar o asignar. Lo usan el
// despacho (automático o forzado) y la asignación a mano, con la misma regla.
async function liveDispatchOf(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id, td.status, r.status AS route_status
       FROM public.turbo_dispatches td JOIN public.routes r ON r.id = td.route_id
      WHERE td.delivery_id = $1 AND td.status <> 'CANCELLED' AND r.status NOT IN ('CANCELLED','COMPLETED')
      ORDER BY td.created_at DESC LIMIT 1`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

// Compra de un día anterior (en hora de Buenos Aires): se despacha igual, con
// el aviso OLD_PURCHASE para que el coordinador lo vea.
const oldPurchase = (purchaseAt, now, tz) => rules.localDateString(purchaseAt, tz) < rules.localDateString(now, tz);

async function deliveryState(db, deliveryId) {
  const { rows } = await db.query(`SELECT ops_status, status_ml FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  return rows[0] ?? { ops_status: null, status_ml: null };
}

// Un envío turbo recién ingresado → recorrido TURBO en oferta. Devuelve
// { dispatched:true, route, dispatch, offers } o { dispatched:false, skipped, ... }.
// Espera transacción abierta.
// `force`: lo pide el coordinador desde el mapa para un Turbo que el
// automático salteó (fuera de franja, fuera de radio, módulo apagado): se
// ofrece igual por anillos, con el motivo como aviso en vez de freno.
// `offerTo`: el chofer que eligió el coordinador (offerToDriver, ya validado):
// se le ofrece solo a él, sin anillos.
// Programado: si Mercado Libre lo prometió para otro día, no se ofrece hoy.
// El recorrido queda con la fecha prometida, el despacho en SCHEDULED y
// vence al fin de la franja de ML; sale a ofrecerse el día prometido a la
// hora de salida (activateScheduled). Forzado nunca se programa: lo pide el
// coordinador para ahora.
async function dispatchTurbo(db, { deliveryId, force = false, offerTo = null }, deps = {}) {
  const now = nowOf(deps);
  const cfg = await cfgSvc.getConfig(db);
  if (!cfg.active && !force) return skipped("DISABLED");

  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, d.is_turbo, d.delivery_latitude AS latitude, d.delivery_longitude AS longitude,
            d.direccion, d.nombre_destinatario, d.nombre_fantasia, d.ml_created_at, ds.fecha_wynflex, ds.ops_status, ds.status_ml, ds.geo_status
       FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [deliveryId]
  );
  const delivery = rows[0];
  if (!delivery) throw new TurboError(`envío ${deliveryId} inexistente`, 404, "NOT_FOUND");
  if (!delivery.is_turbo) return skipped("NOT_TURBO");
  const closed = notDispatchable(delivery);
  if (closed) {
    // Forzado lo pide el coordinador desde el mapa: un 409 con el motivo, no un salto.
    if (force) throw new TurboError(closed, 409, "CLOSED");
    return skipped("CLOSED", { ops_status: delivery.ops_status, status_ml: delivery.status_ml });
  }

  // Un despacho anterior bloquea uno nuevo salvo que esté cancelado o que su
  // recorrido se haya cancelado o terminado (quedaba «ASSIGNED» colgado y el
  // Turbo no se podía volver a despachar ni asignar a mano).
  const prior = await liveDispatchOf(db, deliveryId);
  if (prior) return skipped("ALREADY_DISPATCHED", { route_id: prior.route_id });
  const open = await db.query(
    `SELECT rs.route_id::int AS route_id FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id JOIN public.routes r ON r.id = rs.route_id
      WHERE rsd.delivery_id = $1 AND rsd.outcome IS NULL AND r.status NOT IN ('COMPLETED','CANCELLED') LIMIT 1`,
    [deliveryId]
  );
  if (open.rows.length) return skipped("ALREADY_ROUTED", { route_id: open.rows[0].route_id });

  if (!delivery.store_id) return skipped("STORE_NO_LOCATION");
  const st = await db.query(`SELECT id::int AS id, nombre_fantasia, direccion, latitude, longitude FROM public.store_data WHERE id = $1`, [delivery.store_id]);
  const store = st.rows[0];
  if (!store || !rules.hasCoords(store)) return skipped("STORE_NO_LOCATION", { store_id: delivery.store_id });

  const purchaseAt = delivery.ml_created_at ? new Date(delivery.ml_created_at) : delivery.fecha_wynflex ? new Date(delivery.fecha_wynflex) : now;
  const promise = await mlPromiseOf(db, delivery.id);
  const day = force ? null : rules.scheduledDay(promise, now, deps.tz);
  const windows = day ? [] : await cfgSvc.listWindows(db, { onlyActive: true });
  const window = day ? null : rules.matchWindow(windows, purchaseAt, deps.tz);
  if (!window && !force && !day) return skipped("OUT_OF_WINDOW", { purchase_at: purchaseAt });
  // Vence con la promesa de ML (la del día prometido, o la de hoy si trae el
  // fin); si no, con la franja de Lynx; si tampoco (forzado fuera de franja),
  // desde ahora más la promesa de la configuración.
  const hoy = day ? null : rules.todayDeadline(promise, window, purchaseAt, now, deps.tz);
  const deadlineAt = day ? promise.end
    : hoy ? hoy.deadline
    : new Date(Math.max(now.getTime(), purchaseAt.getTime()) + (Number(cfg.promise_hours) || 3) * 3600_000);
  const windowStart = day ? promise.start : hoy?.start ?? null;

  const warnings = [];
  if (force) warnings.push("FORCED");
  if (!window && !day) warnings.push("OUT_OF_WINDOW");
  if (!cfg.active) warnings.push("DISABLED");
  let distance = null;
  if (rules.hasCoords(delivery)) {
    distance = Math.round(rules.haversineKm(store, delivery) * 100) / 100;
    if (distance > cfg.radius_km) {
      if (!force) return skipped("OUT_OF_RADIUS", { distance_km: distance, radius_km: cfg.radius_km });
      warnings.push("OUT_OF_RADIUS");
    }
  } else {
    warnings.push(geoWarning(delivery));
  }
  if (distance > MAX_DISTANCE_KM) { distance = null; warnings.push("GEO_INVALID"); }
  if (deadlineAt <= now) warnings.push("DEADLINE_PASSED");
  if (!day && oldPurchase(purchaseAt, now, deps.tz)) warnings.push("OLD_PURCHASE");

  // Forzado: queda a nombre del coordinador que lo pidió (también con el
  // módulo apagado, que se permite y queda en los avisos como DISABLED).
  const quien = deps.actor ?? "coordinador";
  const route = await routeSvc.createRoute(db, {
    type: "TURBO", scheduled_date: day ?? rules.localDateString(now, deps.tz),
    created_by: force ? quien : "turbo-auto",
    notes: offerTo ? `Turbo ofrecido por ${quien} a ${offerTo.nombre}` : force ? `Turbo forzado por ${quien}`
      : day ? `Turbo programado para el ${day} (promesa de Mercado Libre)` : "Turbo automático",
    stops: [{ type: "PICKUP", store_id: store.id, window_seq: 1 }, { type: "DELIVERY", delivery_ids: [delivery.id] }],
  });
  await db.query(
    `INSERT INTO public.turbo_dispatches (route_id, delivery_id, store_id, purchase_at, deadline_at, distance_km, status, ring, warnings, created_at, updated_at, window_start_at)
     VALUES ($1, $2, $3, $4, $5, $6, $9, 0, $7::jsonb, $8, $8, $10)`,
    [route.id, delivery.id, store.id, purchaseAt, deadlineAt, distance, JSON.stringify(warnings), now, day ? "SCHEDULED" : "OFFERING", windowStart]
  );
  if (day) {
    const offerAt = releaseAt(day, cfg, await storeHasPriorityDrivers(db, store.id), deps.tz);
    const offers = await offerEarly(db, route.id, store.id, day, cfg, deps);
    return { dispatched: true, scheduled: true, scheduled_for: day, offer_at: offerAt, route, dispatch: await loadDispatch(db, route.id), offers, escalated: false, warnings };
  }
  // Forzado sin nadie a quien ofrecerle: escala, pero sin avisar «Turbo sin
  // chofer» al que lo acaba de forzar (la respuesta ya trae escalated).
  const offered = offerTo
    ? await offerOnRoute(db, route.id, offerTo, deps)
    : await offerNextRing(db, route.id, force ? { ...deps, notifyAdmins: noop } : deps);
  return {
    dispatched: true, route, dispatch: offered.dispatch, offers: offered.offers ?? [], escalated: offered.escalated === true, warnings,
    ...(offered.seconds != null ? { seconds: offered.seconds } : {}),
  };
}

// Aceptación anticipada: al entrar un programado se les ofrece a los choferes
// asignados a la tienda, todos a la vez y sin pedir posición (la de hoy no
// dice nada del día prometido). La oferta vale hasta que termina la prioridad
// de la tienda (releaseAt: 09:00 de ese día, o la hora de salida si es más
// tarde); dentro del horario sin avisos (quiet_from → scheduled_offer_at) se
// crea sin push, y el chofer la ve igual en sus ofertas. El primero que acepta
// se lo queda para ese día; si nadie, a esa hora empieza el despacho de
// siempre (activateScheduled). Espera transacción abierta.
async function offerEarly(db, routeId, storeId, day, cfg, deps = {}) {
  const now = nowOf(deps);
  const expiresAt = releaseAt(day, cfg, true, deps.tz);
  if (expiresAt <= now) return [];
  const { rows: drivers } = await db.query(
    `SELECT sd.driver_id::int AS driver_id, d.user_id::int AS user_id
       FROM public.store_turbo_drivers sd
       JOIN public.driver_data d ON d.id = sd.driver_id JOIN public.users u ON u.id = d.user_id
      WHERE sd.store_id = $1 AND d.turbo_enabled AND d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false
      ORDER BY sd.priority, sd.driver_id`,
    [storeId]
  );
  const offers = [];
  for (const dr of drivers) {
    const ins = await db.query(
      `INSERT INTO public.route_offers (route_id, driver_id, ring, distance_km, offered_at, expires_at, source, search_ring)
       VALUES ($1, $2, 0, NULL, $3, $4, 'STORE', NULL) ON CONFLICT (route_id, driver_id) DO NOTHING RETURNING id::int AS id`,
      [routeId, dr.driver_id, now, expiresAt]
    );
    if (ins.rows.length) offers.push({ id: ins.rows[0].id, route_id: routeId, driver_id: dr.driver_id, user_id: dr.user_id, ring: 0, source: "STORE", expires_at: expiresAt });
  }
  if (!offers.length || rules.isQuiet(now, cfg.quiet_from, cfg.scheduled_offer_at, deps.tz)) return offers;
  const dispatch = await loadDispatch(db, routeId);
  const target = await pickupTarget(db, routeId);
  const dropoff = await dropoffOf(db, routeId);
  const manana = rules.localDateString(new Date(now.getTime() + 864e5), deps.tz);
  const cuando = day === manana ? "mañana" : `el ${day.slice(8, 10)}/${day.slice(5, 7)}`;
  const franja = dispatch.window_start_at ? ` de ${hhmm(dispatch.window_start_at, deps.tz)} a ${hhmm(dispatch.deadline_at, deps.tz)}` : "";
  for (const o of offers) {
    await safeNotify(deps.notify, o.user_id, {
      type: "TURBO_OFFER", recipient: "DRIVER", title: `Turbo para ${cuando}`,
      body: `${target?.store_name ?? "Tienda"} → ${dropoff?.address ?? "destino"}, ${cuando}${franja}. No lo retires antes de ese día.`,
      data: {
        routeId, offerId: o.id, ring: 0, storeName: target?.store_name ?? null, storeAddress: target?.store_address ?? null,
        address: dropoff?.address ?? null, deadline_at: dispatch.deadline_at, expires_at: expiresAt, deliveryId: dispatch.delivery_id,
        source: "STORE", scheduled_date: day, window_start_at: dispatch.window_start_at,
      },
    });
  }
  return offers;
}

// El chofer al que el coordinador le ofrece un Turbo: activo y habilitado para
// Turbo. Uno sin habilitar no ve ofertas en la app como chofer de Turbo: para
// dárselo igual está la asignación a mano.
async function driverForOffer(db, driverId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS driver_id, d.user_id::int AS user_id, d.turbo_enabled, u.username, u.first_name, u.last_name
       FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
      WHERE d.id = $1 AND d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false`,
    [driverId]
  );
  const d = rows[0];
  if (!d) throw new TurboError("el chofer no existe o está inactivo", 404, "DRIVER_NOT_FOUND");
  const nombre = [d.first_name, d.last_name].filter(Boolean).join(" ") || d.username;
  if (!d.turbo_enabled) {
    throw new TurboError(`${nombre} no está habilitado para Turbo: habilitalo en su ficha o asignáselo sin preguntar`, 409, "NOT_ENABLED");
  }
  return { ...d, nombre };
}

// La oferta a un solo chofer, con el plazo del chofer asignado a la tienda.
// Las que seguían abiertas para otros se cierran (SUPERSEDED): si no, alguien
// de un anillo podía aceptar después de que el coordinador eligió. Si ya se le
// había ofrecido antes (un anillo, otra oferta a mano) se reusa su fila
// (route_id, driver_id es única). Espera el recorrido trabado.
async function offerOnRoute(db, routeId, driver, deps = {}) {
  const now = nowOf(deps);
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch) throw new TurboError(`el recorrido ${routeId} no es un despacho turbo`, 404, "NOT_FOUND");
  const cfg = await cfgSvc.getConfig(db);
  const target = await pickupTarget(db, routeId);
  const dropoff = await dropoffOf(db, routeId);
  const pos = (await db.query(
    `SELECT latitude, longitude FROM public.driver_positions WHERE driver_id = $1 ORDER BY recorded_at DESC LIMIT 1`,
    [driver.driver_id]
  )).rows[0];
  let km = pos && target && rules.hasCoords(pos) && rules.hasCoords(target) ? Math.round(rules.haversineKm(pos, target) * 100) / 100 : null;
  if (km > MAX_DISTANCE_KM) km = null;
  const seconds = cfgSvc.offerTimeoutSeconds(cfg, "STORE");
  const expiresAt = new Date(now.getTime() + seconds * 1000);
  const ring = dispatch.ring + 1;

  await db.query(
    `UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $3 WHERE route_id = $1 AND driver_id <> $2 AND response IS NULL`,
    [routeId, driver.driver_id, now]
  );
  const ins = await db.query(
    `INSERT INTO public.route_offers (route_id, driver_id, ring, distance_km, offered_at, expires_at, source, search_ring, offered_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'MANUAL', NULL, $7)
     ON CONFLICT (route_id, driver_id) DO UPDATE
        SET ring = EXCLUDED.ring, distance_km = EXCLUDED.distance_km, offered_at = EXCLUDED.offered_at, expires_at = EXCLUDED.expires_at,
            response = NULL, responded_at = NULL, source = 'MANUAL', search_ring = NULL, offered_by = EXCLUDED.offered_by
     RETURNING id::int AS id`,
    [routeId, driver.driver_id, ring, km, now, expiresAt, deps.actor ?? null]
  );
  await db.query(
    `UPDATE public.turbo_dispatches SET status = 'OFFERING', ring = $2, escalated_at = NULL, updated_at = $3 WHERE route_id = $1`,
    [routeId, ring, now]
  );
  const offer = {
    id: ins.rows[0].id, route_id: routeId, driver_id: driver.driver_id, user_id: driver.user_id, ring, source: "MANUAL", search_ring: null,
    distance_km: km, expires_at: expiresAt,
  };
  await safeNotify(deps.notify, driver.user_id, {
    type: "TURBO_OFFER", recipient: "DRIVER", title: "Turbo para vos",
    body: `Coordinación te lo ofrece: ${target?.store_name ?? "Tienda"} → ${dropoff?.address ?? "destino"}${km != null ? `, ${km} km` : ""}, entregar antes de ${hhmm(dispatch.deadline_at, deps.tz)}`,
    data: {
      routeId, offerId: offer.id, ring, storeName: target?.store_name ?? null, storeAddress: target?.store_address ?? null,
      address: dropoff?.address ?? null, distance_km: km, deadline_at: dispatch.deadline_at, expires_at: expiresAt,
      deliveryId: dispatch.delivery_id, source: "MANUAL",
    },
  });
  return { dispatch: { ...dispatch, status: "OFFERING", ring, escalated_at: null }, offers: [offer], seconds };
}

const SKIPPED_TEXT = {
  NOT_TURBO: "el envío no es Turbo", ALREADY_DISPATCHED: "ya tiene un despacho",
  ALREADY_ROUTED: "el envío ya está en otro recorrido", STORE_NO_LOCATION: "la tienda no tiene ubicación",
};

// Ofrecer un Turbo a UN chofer que eligió el coordinador (Turbo · En vivo). No
// es asignar: el chofer lo acepta o lo rechaza en la app. Si dice que no o se
// le vence, vuelve a ESCALATED con aviso a los coordinadores; los anillos no
// arrancan solos (para eso está reoffer). Va sobre el despacho vivo, con el
// recorrido todavía sin chofer; si no hay, lo crea como el forzado. Espera
// transacción abierta.
async function offerToDriver(db, { deliveryId, driverId }, deps = {}) {
  const driver = await driverForOffer(db, driverId);
  const asked = { driver_id: driver.driver_id, nombre: driver.nombre };
  const prior = await liveDispatchOf(db, deliveryId);
  if (!prior) {
    const out = await dispatchTurbo(db, { deliveryId, force: true, offerTo: driver }, deps);
    if (!out.dispatched) {
      throw new TurboError(`no se pudo ofrecer: ${SKIPPED_TEXT[out.skipped] ?? out.skipped}${out.route_id ? ` (recorrido #${out.route_id})` : ""}`, 409, out.skipped);
    }
    return { route_id: out.route.id, created: true, dispatch: out.dispatch, offers: out.offers, seconds: out.seconds, warnings: out.warnings, driver: asked };
  }
  // Primero el candado del recorrido y después el del despacho: el orden de
  // aceptar, rechazar, reofertar, asignar y el tick.
  const { rows } = await db.query(
    `SELECT r.status, r.driver_id::int AS driver_id, u.username, u.first_name, u.last_name
       FROM public.routes r LEFT JOIN public.driver_data dd ON dd.id = r.driver_id LEFT JOIN public.users u ON u.id = dd.user_id
      WHERE r.id = $1 FOR UPDATE OF r`,
    [prior.route_id]
  );
  const route = rows[0];
  if (route.status !== "PLANNED") {
    if (route.driver_id) {
      const quien = [route.first_name, route.last_name].filter(Boolean).join(" ") || route.username || `el chofer ${route.driver_id}`;
      throw new TurboError(`mientras elegías, lo tomó ${quien}`, 409, "TAKEN");
    }
    throw new TurboError(`el recorrido #${prior.route_id} ya está ${route.status}`, 409, "ROUTE_OPEN");
  }
  // Cerrado entre el sondeo del panel y el clic: no se ofrece.
  const closed = notDispatchable(await deliveryState(db, deliveryId));
  if (closed) throw new TurboError(closed, 409, "CLOSED");
  const r = await offerOnRoute(db, prior.route_id, driver, deps);
  return { route_id: prior.route_id, created: false, dispatch: r.dispatch, offers: r.offers, seconds: r.seconds, warnings: r.dispatch.warnings ?? [], driver: asked };
}

// Asignación a mano de un Turbo que no tiene despacho vivo (nunca lo tuvo
// porque quedó fuera de radio o de franja, o su recorrido se canceló). Es la
// decisión del coordinador: no corren las reglas del automático. Se arma el
// recorrido Turbo (retiro en la tienda + entrega), el despacho nace ASSIGNED
// y el chofer queda asignado. Espera transacción abierta.
// expectedDriverId: el chofer que tenía el Turbo cuando el coordinador eligió
// (null: ninguno). Si en el medio cambió (lo aceptó alguien), no se lo pisa:
// 409 DRIVER_CHANGED. Es obligatorio: sin el dato no había contra qué
// comparar y se pisaba al chofer que acababa de aceptar (400).
async function assertSameDriver(db, routeId, expectedDriverId) {
  const { rows } = await db.query(
    `SELECT r.driver_id::int AS driver_id, u.first_name, u.last_name, u.username
       FROM public.routes r LEFT JOIN public.driver_data dd ON dd.id = r.driver_id LEFT JOIN public.users u ON u.id = dd.user_id
      WHERE r.id = $1 FOR UPDATE OF r`,
    [routeId]
  );
  const current = rows[0]?.driver_id ?? null;
  if (current === expectedDriverId) return current;
  const quien = rows[0] ? ([rows[0].first_name, rows[0].last_name].filter(Boolean).join(" ") || rows[0].username) : null;
  throw new TurboError(
    current ? `mientras elegías, lo tomó ${quien ?? `el chofer ${current}`}` : "mientras elegías, el Turbo quedó sin chofer: revisalo y volvé a asignar",
    409, "DRIVER_CHANGED"
  );
}

// Cuando la asignación a mano cambia quién lleva el Turbo, se avisa a los dos
// con un tipo que la app ya conoce (ROUTE_UPDATED, sin build nueva): al que lo
// gana, con el recorrido (lo abre); al que lo pierde, sin routeId (abre la
// lista, no un detalle que ya no es suyo). Con el mismo chofer, nada. Salen
// después del COMMIT: el router pasa el notify de su outbox.
async function notifyReassign(db, { routeId, deliveryId, deadlineAt, from, to }, deps = {}) {
  if (from === to) return;
  const { rows } = await db.query(
    `SELECT id::int AS id, user_id::int AS user_id FROM public.driver_data WHERE id = ANY($1::bigint[])`,
    [[from, to].filter(Boolean)]
  );
  const userOf = new Map(rows.map((r) => [r.id, r.user_id]));
  const assignedBy = deps.actor ?? null;
  if (to && userOf.get(to)) {
    const target = await pickupTarget(db, routeId);
    const dropoff = await dropoffOf(db, routeId);
    await safeNotify(deps.notify, userOf.get(to), {
      type: "ROUTE_UPDATED", recipient: "DRIVER", title: "Turbo asignado",
      body: `${target?.store_name ?? "Tienda"} → ${dropoff?.address ?? "destino"}${deadlineAt ? `, entregar antes de ${hhmm(deadlineAt, deps.tz)}` : ""}`,
      data: { routeId, deliveryId, assigned_by: assignedBy },
    });
  }
  if (from && userOf.get(from)) {
    await safeNotify(deps.notify, userOf.get(from), {
      type: "ROUTE_UPDATED", recipient: "DRIVER", title: `Ya no tenés el Turbo #${routeId}`,
      body: "Coordinación se lo asignó a otro chofer.",
      data: { deliveryId, assigned_by: assignedBy },
    });
  }
}

async function assignManual(db, { deliveryId, driverId, expectedDriverId }, deps = {}) {
  if (expectedDriverId === undefined) {
    throw new TurboError("expected_driver_id es obligatorio (null si lo viste sin chofer)", 400, "EXPECTED_REQUIRED");
  }
  const now = nowOf(deps);
  const cfg = await cfgSvc.getConfig(db);
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, d.is_turbo, d.delivery_latitude AS latitude, d.delivery_longitude AS longitude,
            d.ml_created_at, ds.fecha_wynflex, ds.ops_status, ds.status_ml
       FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [deliveryId]
  );
  const delivery = rows[0];
  if (!delivery) throw new TurboError(`envío ${deliveryId} inexistente`, 404, "NOT_FOUND");
  if (!delivery.is_turbo) throw new TurboError("el envío no es Turbo", 409, "NOT_TURBO");
  // Cerrado (también si solo Mercado Libre ya lo da por cancelado o entregado)
  // o fuera de la tienda: no se asigna.
  const closed = notDispatchable(delivery);
  if (closed) throw new TurboError(closed, 409, "CLOSED");

  // Si ya tiene un recorrido Turbo vivo, se asigna sobre ese (como hace Despachos).
  const prior = await liveDispatchOf(db, deliveryId);
  if (prior) {
    const { route_id: routeId, route_status: routeStatus } = prior;
    if (!["PLANNED", "ASSIGNED"].includes(routeStatus)) throw new TurboError(`el recorrido #${routeId} ya está ${routeStatus}`, 409, "ROUTE_OPEN");
    const before = await assertSameDriver(db, routeId, expectedDriverId);
    const route = await routeSvc.assignDriver(db, routeId, driverId, { actor: deps.actor ?? null });
    // Quién lo asignó a mano y cuándo (assigned_by/assigned_at).
    await db.query(
      `UPDATE public.turbo_dispatches SET status = 'ASSIGNED', updated_at = $2, assigned_by = $3, assigned_at = $2 WHERE route_id = $1`,
      [routeId, now, deps.actor ?? null]
    );
    await db.query(
      `UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [routeId, now]
    );
    const dispatch = await loadDispatch(db, routeId);
    const joined = await groupManual(db, routeId, route.driver_id ?? driverId, deps);
    await notifyReassign(db, { routeId, deliveryId, deadlineAt: dispatch?.deadline_at, from: before, to: route.driver_id ?? driverId }, deps);
    return { route, dispatch, created: false, group_id: joined.group_id, warnings: joined.warnings };
  }
  const open = await db.query(
    `SELECT rs.route_id::int AS route_id FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id JOIN public.routes r ON r.id = rs.route_id
      WHERE rsd.delivery_id = $1 AND rsd.outcome IS NULL AND rsd.released_at IS NULL AND r.status NOT IN ('COMPLETED','CANCELLED') LIMIT 1`,
    [deliveryId]
  );
  if (open.rows.length) throw new TurboError(`el envío ya está en el recorrido #${open.rows[0].route_id}`, 409, "ALREADY_ROUTED");
  if (expectedDriverId != null) throw new TurboError("mientras elegías, el Turbo cambió: revisalo y volvé a asignar", 409, "DRIVER_CHANGED");

  if (!delivery.store_id) throw new TurboError("el envío no tiene tienda", 409, "STORE_NO_LOCATION");
  const st = await db.query(`SELECT id::int AS id, nombre_fantasia, latitude, longitude FROM public.store_data WHERE id = $1`, [delivery.store_id]);
  const store = st.rows[0];
  if (!store || !rules.hasCoords(store)) throw new TurboError("la tienda no tiene ubicación cargada", 409, "STORE_NO_LOCATION");

  // Vencimiento: la promesa de ML de hoy si trae el fin; si no, la franja; si
  // tampoco, desde ahora más la promesa de la configuración.
  const purchaseAt = delivery.ml_created_at ? new Date(delivery.ml_created_at) : delivery.fecha_wynflex ? new Date(delivery.fecha_wynflex) : now;
  const windows = await cfgSvc.listWindows(db, { onlyActive: true });
  const window = rules.matchWindow(windows, purchaseAt, deps.tz);
  const hoy = rules.todayDeadline(await mlPromiseOf(db, delivery.id), window, purchaseAt, now, deps.tz);
  const deadlineAt = hoy ? hoy.deadline : new Date(Math.max(now.getTime(), purchaseAt.getTime()) + (Number(cfg.promise_hours) || 3) * 3600_000);

  const warnings = ["MANUAL"];
  let distance = null;
  if (rules.hasCoords(delivery)) {
    distance = Math.round(rules.haversineKm(store, delivery) * 100) / 100;
    if (distance > cfg.radius_km) warnings.push("OUT_OF_RADIUS");
  } else warnings.push(geoWarning(delivery));
  if (distance > MAX_DISTANCE_KM) { distance = null; warnings.push("GEO_INVALID"); }
  if (!window) warnings.push("OUT_OF_WINDOW");
  if (deadlineAt <= now) warnings.push("DEADLINE_PASSED");
  if (oldPurchase(purchaseAt, now, deps.tz)) warnings.push("OLD_PURCHASE");

  const route = await routeSvc.createRoute(db, {
    type: "TURBO", scheduled_date: rules.localDateString(now, deps.tz), created_by: deps.actor ?? "turbo-manual", notes: "Turbo asignado a mano",
    stops: [{ type: "PICKUP", store_id: store.id, window_seq: 1 }, { type: "DELIVERY", delivery_ids: [delivery.id] }],
  });
  await db.query(
    `INSERT INTO public.turbo_dispatches (route_id, delivery_id, store_id, purchase_at, deadline_at, distance_km, status, ring, warnings, created_at, updated_at, assigned_by, assigned_at, window_start_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'ASSIGNED', 0, $7::jsonb, $8, $8, $9, $8, $10)`,
    [route.id, delivery.id, store.id, purchaseAt, deadlineAt, distance, JSON.stringify(warnings), now, deps.actor ?? null, hoy?.start ?? null]
  );
  const assigned = await routeSvc.assignDriver(db, route.id, driverId, { actor: deps.actor ?? null });
  const joined = await groupManual(db, route.id, assigned.driver_id ?? driverId, deps);
  await notifyReassign(db, { routeId: route.id, deliveryId: delivery.id, deadlineAt, from: null, to: assigned.driver_id ?? driverId }, deps);
  return { route: assigned, dispatch: await loadDispatch(db, route.id), created: true, group_id: joined.group_id, warnings: [...warnings, ...joined.warnings] };
}

// La asignación a mano también suma al grupo del chofer. Si no le entra (tope
// o plan), se asigna igual: es la decisión del coordinador, y vuelve como
// aviso (CAP_REACHED, NOT_FEASIBLE) con el motivo.
async function groupManual(db, routeId, driverId, deps) {
  const fit = await groups.checkFit(db, { driverId, routeId }, deps);
  const joined = await groups.joinGroup(db, routeId, driverId, deps, { fit, kind: "MANUAL" });
  // Queda en los avisos del despacho: Despachos lo muestra.
  if (!fit.ok) await db.query(`UPDATE public.turbo_dispatches SET warnings = warnings || $2::jsonb WHERE route_id = $1`, [routeId, JSON.stringify([fit.code])]);
  return { group_id: joined.group_id, warnings: fit.ok ? [] : [fit.code], fit_message: fit.ok ? null : fit.message };
}

// Ofrece el recorrido al siguiente anillo de choferes. Mientras no haya
// empezado la búsqueda por cercanía, el anillo es un solo chofer asignado a
// la tienda (el próximo en su orden que esté dentro de store_driver_radius_km).
// Después, los anillos de búsqueda de la configuración, del más chico al más
// grande: los ring_size más cercanos dentro de su radio. Un anillo sin nadie
// adentro se saltea en el momento; agotados todos, escala. Espera
// transacción abierta.
async function offerNextRing(db, routeId, deps = {}) {
  const now = nowOf(deps);
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch) throw new TurboError(`el recorrido ${routeId} no es un despacho turbo`, 404, "NOT_FOUND");
  if (dispatch.status !== "OFFERING") throw new TurboError(`el despacho está ${dispatch.status}`, 409, "NOT_OFFERING");
  const cfg = await cfgSvc.getConfig(db);
  const target = await pickupTarget(db, routeId);

  const already = await db.query(`SELECT driver_id::int AS driver_id FROM public.route_offers WHERE route_id = $1`, [routeId]);
  const exclude = new Set(already.rows.map((r) => r.driver_id));
  const shift = rules.shiftOf(dispatch.deadline_at, cfg.morning_until, deps.tz);
  const eligible = (await eligibleDrivers(db, { today: rules.localDateString(now, deps.tz) })).filter((e) => underCap(e, cfg, shift, deps.tz));
  const byDriver = new Map(eligible.map((e) => [e.driver_id, e]));
  const positions = await locations.lastPositions(db, { activeMinutes: cfg.position_max_age_minutes });
  let candidates = positions.filter((p) => byDriver.has(p.driver_id));
  // Al que ya lleva Turbos se le ofrece solo si le entra: con este adentro,
  // ninguna entrega suya llega después del fin de su franja (turboPlan). Se
  // mira solo a los que están al alcance de algún anillo (cada uno es una
  // consulta a Valhalla).
  if (target) {
    const reach = Math.max(Number(cfg.store_driver_radius_km) || 0, ...cfg.rings.map((r) => Number(r.radius_km) || 0));
    const noFit = new Set();
    for (const c of candidates) {
      if (exclude.has(c.driver_id) || !byDriver.get(c.driver_id).open_deadlines?.length) continue;
      if (!rules.hasCoords(c) || rules.haversineKm(c, target) > reach) continue;
      const fit = await groups.checkFit(db, { driverId: c.driver_id, routeId }, { ...deps, cfg });
      if (!fit.ok) noFit.add(c.driver_id);
    }
    if (noFit.size) candidates = candidates.filter((c) => !noFit.has(c.driver_id));
  }

  let source = "NEAREST";
  let ranked = [];
  let searchRing = dispatch.nearest_ring; // anillos de búsqueda ya consumidos
  if (target && searchRing === 0) {
    const assigned = await storeDriversOf(db, target.store_id);
    const pick = rules.pickStoreDriver(assigned, candidates, target, { radiusKm: cfg.store_driver_radius_km, exclude });
    if (pick) { ranked = [pick]; source = "STORE"; }
  }
  if (!ranked.length && target) {
    while (searchRing < cfg.rings.length && !ranked.length) {
      const r = cfg.rings[searchRing];
      ranked = rules.rankCandidates(candidates, target, { ringSize: r.ring_size, exclude, maxKm: r.radius_km });
      searchRing++;
    }
    await db.query(`UPDATE public.turbo_dispatches SET nearest_ring = $2 WHERE route_id = $1`, [routeId, searchRing]);
  }

  if (!ranked.length) {
    const escalated = await escalate(db, dispatch, deps, exclude.size ? "NO_MORE_CANDIDATES" : "NO_CANDIDATES");
    // Un programado no escala: vuelve a SCHEDULED (ver escalate).
    if (escalated?.status === "SCHEDULED") return { dispatch: escalated, offers: [], escalated: false, scheduled: true };
    return { dispatch: escalated, offers: [], escalated: true };
  }

  const ring = dispatch.ring + 1;
  // searchRing ya quedó apuntando al siguiente: el que se ofrece es el anterior.
  const searchRingNo = source === "NEAREST" ? searchRing : null;
  const expiresAt = new Date(now.getTime() + cfgSvc.offerTimeoutSeconds(cfg, source, (searchRingNo ?? 1) - 1) * 1000);
  const dropoff = await dropoffOf(db, routeId);
  const offers = [];
  for (const c of ranked) {
    const ins = await db.query(
      `INSERT INTO public.route_offers (route_id, driver_id, ring, distance_km, offered_at, expires_at, source, search_ring)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::int AS id`,
      [routeId, c.driver_id, ring, c.distance_km, now, expiresAt, source, searchRingNo]
    );
    offers.push({ id: ins.rows[0].id, route_id: routeId, driver_id: c.driver_id, user_id: byDriver.get(c.driver_id).user_id, ring, source, search_ring: searchRingNo, distance_km: c.distance_km, expires_at: expiresAt });
  }
  await db.query(`UPDATE public.turbo_dispatches SET ring = $2, updated_at = $3 WHERE route_id = $1`, [routeId, ring, now]);

  const deadline = hhmm(dispatch.deadline_at, deps.tz);
  for (const o of offers) {
    await safeNotify(deps.notify, o.user_id, {
      type: "TURBO_OFFER", recipient: "DRIVER", title: "Turbo disponible",
      body: `${target.store_name ?? "Tienda"} → ${dropoff?.address ?? "destino"}, ${o.distance_km} km, entregar antes de ${deadline}`,
      data: {
        routeId, offerId: o.id, ring, storeName: target.store_name ?? null, storeAddress: target.store_address ?? null,
        address: dropoff?.address ?? null, distance_km: o.distance_km, deadline_at: dispatch.deadline_at, expires_at: expiresAt,
        deliveryId: dispatch.delivery_id, source: o.source,
      },
    });
  }
  return { dispatch: { ...dispatch, ring, nearest_ring: source === "NEAREST" ? searchRing : dispatch.nearest_ring }, offers };
}

// `detail`: el motivo en palabras cuando se deja de ofrecer porque el envío ya
// no se puede despachar (NOT_DISPATCHABLE). Ahí no es que «nadie lo tomó».
async function escalate(db, dispatch, deps, reason, detail = null) {
  const now = nowOf(deps);
  await db.query(
    `UPDATE public.route_offers SET response = 'EXPIRED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`,
    [dispatch.route_id, now]
  );
  // Un programado que se ofreció antes de su día (a mano, o «Ofrecer ahora»)
  // y nadie tomó no es urgente: vuelve a programado y sale el día prometido.
  // Si el envío ya no está para retirar, eso sí escala.
  if (reason !== "NOT_DISPATCHABLE" && (await isFutureRoute(db, dispatch.route_id, deps))) {
    return backToScheduled(db, dispatch, deps, reason, detail);
  }
  // El `AND status = 'OFFERING'` es la guarda de verdad: si alguien acepto
  // mientras tanto, el UPDATE no toca ninguna fila y no se avisa nada.
  const { rows } = await db.query(
    `UPDATE public.turbo_dispatches SET status = 'ESCALATED', escalated_at = $2, updated_at = $2,
            warnings = warnings || $3::jsonb
      WHERE route_id = $1 AND status = 'OFFERING'
      RETURNING route_id::int AS route_id, status, ring, escalated_at, deadline_at, delivery_id::int AS delivery_id, created_at`,
    [dispatch.route_id, now, JSON.stringify([reason])]
  );
  if (rows.length === 0) return await loadDispatch(db, dispatch.route_id);
  const d = rows[0];
  const waiting = Math.max(0, Math.round((now - new Date(d.created_at)) / 60000));
  const target = await pickupTarget(db, dispatch.route_id);
  const entregar = `entregar antes de ${hhmm(d.deadline_at, deps.tz)}`;
  // La oferta a mano que no se aceptó: `detail` dice quién y qué pasó.
  const manual = reason === "MANUAL_DECLINED" || reason === "MANUAL_EXPIRED";
  await safeNotify(deps.notifyAdmins, {
    type: "ALERTA", recipient: "ADMIN", title: detail && !manual ? "Turbo sin despachar" : "Turbo sin chofer",
    body: manual
      ? `${target?.store_name ?? "Turbo"}: ${detail} (${entregar})`
      : detail
      ? `${target?.store_name ?? "Turbo"}: se dejó de ofrecer porque ${detail} (${entregar})`
      : `${target?.store_name ?? "Turbo"}: nadie lo tomó, lleva ${waiting} min esperando (${entregar})`,
    data: { routeId: d.route_id, deliveryId: d.delivery_id, waiting_minutes: waiting, deadline_at: d.deadline_at, reason, ring: d.ring, ...(detail ? { detail } : {}) },
  });
  return d;
}

// Ver escalate: el programado vuelve a SCHEDULED con el motivo en los
// avisos, y se le avisa al coordinador sin la alarma de «Turbo sin chofer».
async function backToScheduled(db, dispatch, deps, reason, detail = null) {
  const now = nowOf(deps);
  const { rows } = await db.query(
    `UPDATE public.turbo_dispatches SET status = 'SCHEDULED', ring = 0, nearest_ring = 0, escalated_at = NULL, updated_at = $2,
            warnings = warnings || $3::jsonb
      WHERE route_id = $1 AND status = 'OFFERING'
      RETURNING route_id::int AS route_id, status, deadline_at, delivery_id::int AS delivery_id`,
    [dispatch.route_id, now, JSON.stringify([reason])]
  );
  if (!rows.length) return await loadDispatch(db, dispatch.route_id);
  const d = rows[0];
  const cfg = await cfgSvc.getConfig(db);
  const r = await db.query(`SELECT to_char(scheduled_date, 'YYYY-MM-DD') AS day FROM public.routes WHERE id = $1`, [d.route_id]);
  const day = r.rows[0]?.day;
  const target = await pickupTarget(db, d.route_id);
  const sale = day
    ? `sale a ofrecerse el ${day.slice(8, 10)}/${day.slice(5, 7)} a las ${hhmm(releaseAt(day, cfg, await storeHasPriorityDrivers(db, dispatch.store_id), deps.tz), deps.tz)}`
    : "sale a ofrecerse el día prometido";
  await safeNotify(deps.notifyAdmins, {
    type: "ALERTA", recipient: "ADMIN", title: "Turbo programado sin chofer",
    body: `${target?.store_name ?? "Turbo"}: ${detail ?? "nadie lo tomó"}. Sigue programado y ${sale}`,
    data: { routeId: d.route_id, deliveryId: d.delivery_id, deadline_at: d.deadline_at, reason, scheduled_date: day ?? null, ...(detail ? { detail } : {}) },
  });
  return d;
}

// Programados: el día prometido, a la hora de salida (scheduled_offer_at; en
// una tienda con choferes asignados, al terminar su prioridad: releaseAt),
// pasan a OFFERING y se ofrecen con las reglas de siempre. Antes de esa hora
// las ofertas a los choferes de la tienda siguen vivas y no se tocan. Antes se relee la
// promesa, que el poller actualiza: si ML la movió de día, se mueven la fecha
// del recorrido y el vencimiento. Uno cerrado (cancelado en ML, entregado) no
// se ofrece: lo cierra el barrido. Espera transacción abierta; cada uno va en
// su SAVEPOINT, como el tick.
async function activateScheduled(db, deps = {}) {
  const out = { activated: 0, moved: 0, errors: 0 };
  const now = nowOf(deps);
  const today = rules.localDateString(now, deps.tz);
  const scope = Array.isArray(deps.onlyRouteIds) ? deps.onlyRouteIds.map(Number) : null;
  const withMl = await hasMlData(db);
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id
            ${withMl ? `, m.estimated_delivery_date, m.raw_shipment #>> '{shipping_option,estimated_delivery_time,offset,date}' AS estimated_delivery_end` : ""}
       FROM public.turbo_dispatches td JOIN public.routes r ON r.id = td.route_id
       ${withMl ? "LEFT JOIN public.delivery_ml_data m ON m.delivery_id = td.delivery_id" : ""}
      WHERE td.status = 'SCHEDULED' AND r.status = 'PLANNED'
        AND ($1::bigint[] IS NULL OR td.route_id = ANY($1::bigint[]))
      ORDER BY td.deadline_at, td.route_id`,
    [scope]
  );
  if (!rows.length) return out;
  const cfg = await cfgSvc.getConfig(db);
  // Los que salen ahora, para armar lotes por tienda después de la pasada.
  const due = [];
  for (const row of rows) {
    const sp = `turbos_${row.route_id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      // El mismo orden de candados que el resto: recorrido y después despacho.
      const route = (await db.query(
        `SELECT id::int AS id, status, to_char(scheduled_date, 'YYYY-MM-DD') AS day FROM public.routes WHERE id = $1 FOR UPDATE SKIP LOCKED`,
        [row.route_id]
      )).rows[0];
      const dispatch = route?.status === "PLANNED" ? await loadDispatch(db, row.route_id, { lock: true }) : null;
      if (dispatch?.status === "SCHEDULED") {
        let day = route.day;
        const promise = rules.promiseOf(row);
        if (promise) {
          const promised = rules.localDateString(promise.start, deps.tz);
          const nuevo = promised > today ? promised : today;
          if (nuevo !== day) {
            await db.query(`UPDATE public.routes SET scheduled_date = $2, updated_at = NOW() WHERE id = $1`, [route.id, nuevo]);
            await db.query(
              `UPDATE public.turbo_dispatches SET deadline_at = $2, window_start_at = $3, updated_at = $4, warnings = warnings || '["RESCHEDULED"]'::jsonb WHERE route_id = $1`,
              [route.id, promise.end, promise.start, now]
            );
            day = nuevo;
            out.moved++;
          } else if (+promise.end !== +new Date(dispatch.deadline_at)) {
            await db.query(`UPDATE public.turbo_dispatches SET deadline_at = $2, window_start_at = $3, updated_at = $4 WHERE route_id = $1`, [route.id, promise.end, promise.start, now]);
          }
        }
        const sale = now >= releaseAt(day, cfg, await storeHasPriorityDrivers(db, dispatch.store_id), deps.tz);
        if (sale && !notDispatchable(await deliveryState(db, dispatch.delivery_id))) {
          await db.query(`UPDATE public.turbo_dispatches SET status = 'OFFERING', ring = 0, nearest_ring = 0, updated_at = $2 WHERE route_id = $1`, [route.id, now]);
          // Un ciclo de ofertas nuevo, como reoffer: las anticipadas que nadie
          // contestó se van, y el chofer de la tienda vuelve a ser el primero.
          await db.query(`DELETE FROM public.route_offers WHERE route_id = $1`, [route.id]);
          due.push({ route_id: route.id, store_id: dispatch.store_id, day });
          out.activated++;
        }
      }
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      out.errors++;
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[turbo] programado ${row.route_id}:`, err?.message ?? err);
    }
  }
  // Los de una misma tienda que salen juntos van en lotes que se ofrecen
  // enteros (etapa 3); los que quedan solos, como siempre, de a uno.
  const porTienda = new Map();
  for (const d of due) {
    const k = `${d.store_id}|${d.day}`;
    if (!porTienda.has(k)) porTienda.set(k, []);
    porTienda.get(k).push(d);
  }
  out.lotes = 0;
  for (const list of porTienda.values()) {
    const sp = `turbolt_${list[0].store_id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      let solos = list.map((d) => d.route_id);
      if (cfg.lote_enabled && list.length >= 2) {
        const turbos = await groups.turbosWhere(db, "r.id = ANY($1::bigint[])", [list.map((d) => d.route_id)]);
        for (const l of await lotes.formLotes(db, turbos, cfg, deps)) {
          await lotes.createLote(db, l, { storeId: list[0].store_id, day: list[0].day }, deps);
          solos = solos.filter((id) => !l.route_ids.includes(id));
          out.lotes++;
        }
      }
      for (const id of solos) await offerNextRing(db, id, deps);
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      out.errors++;
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[turbo] programados de la tienda ${list[0].store_id}:`, err?.message ?? err);
    }
  }
  return out;
}

/* =========================
   Turbos de mañana: aceptación anticipada abierta
   ========================= */

// Prioridad de la tienda (9-nov): hasta las 09:00 (Buenos Aires) del día del
// servicio, los Turbos programados de una tienda con choferes asignados son
// solo de esos choferes, todos con la misma prioridad (el primero que acepta
// se lo queda). Es un límite propio, aparte de scheduled_offer_at (la hora a
// la que sale el despacho de los programados), que no cambia.
const STORE_PRIORITY_UNTIL = "09:00";
const storePriorityActive = (day, now, tz) => now < rules.activationAt(day, STORE_PRIORITY_UNTIL, tz);

// Los choferes de la tienda que cuentan para la prioridad: los mismos a los
// que offerEarly les ofrece (habilitados para Turbo y activos). Una tienda
// cuyos asignados están todos dados de baja no tiene exclusividad.
const storePriorityDrivers = (storeIdSql) =>
  `SELECT sd.driver_id FROM public.store_turbo_drivers sd
     JOIN public.driver_data d ON d.id = sd.driver_id JOIN public.users u ON u.id = d.user_id
    WHERE sd.store_id = ${storeIdSql} AND d.turbo_enabled AND d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false`;

// La regla, la misma para la lista y para «Lo tomo»: bloquea si la tienda
// tiene choferes asignados, este no es uno de ellos y todavía es antes del límite.
const storePriorityBlocks = ({ hasDrivers, mine, day, now, tz }) => hasDrivers && !mine && storePriorityActive(day, now, tz);

async function storeHasPriorityDrivers(db, storeId) {
  if (!storeId) return false;
  const { rows } = await db.query(`SELECT EXISTS (${storePriorityDrivers("$1")}) AS has`, [storeId]);
  return rows[0].has;
}

// Cuándo un programado de `day` sale al despacho general (y hasta cuándo
// valen las ofertas a los choferes de la tienda): a scheduled_offer_at; en
// una tienda con choferes asignados, recién al terminar su prioridad (la más
// tarde de las dos horas). Las tiendas sin asignados no cambian.
function releaseAt(day, cfg, hasStoreDrivers, tz) {
  const offerAt = rules.activationAt(day, cfg.scheduled_offer_at, tz);
  if (!hasStoreDrivers) return offerAt;
  const until = rules.activationAt(day, STORE_PRIORITY_UNTIL, tz);
  return until > offerAt ? until : offerAt;
}

// Los programados para otro día que todavía no tienen chofer: cualquier
// chofer habilitado los puede tomar antes (lista «Turbos de mañana» de la
// app), salvo los de una tienda con choferes asignados, que son de ellos
// hasta STORE_PRIORITY_UNTIL del día del servicio. Uno ya cerrado no sale.
async function availableScheduled(db, driverId, deps = {}) {
  const now = nowOf(deps);
  const today = rules.localDateString(now, deps.tz);
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id, td.delivery_id::int AS delivery_id, td.deadline_at, td.window_start_at,
            to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date, s.nombre_fantasia AS store_name,
            COALESCE(p.address_snapshot, s.direccion) AS store_address, dr.address AS delivery_address, dr.postal_code AS delivery_postal_code,
            dr.receiver_name, ds.ops_status, ds.status_ml,
            EXISTS (${storePriorityDrivers("td.store_id")}) AS store_has_drivers,
            EXISTS (SELECT 1 FROM (${storePriorityDrivers("td.store_id")}) sp WHERE sp.driver_id = $2) AS my_store,
            EXISTS (SELECT 1 FROM public.route_offers o WHERE o.route_id = r.id AND o.driver_id = $2 AND o.response IS NULL) AS offered_to_me
       FROM public.turbo_dispatches td
       JOIN public.routes r ON r.id = td.route_id
       JOIN public.delivery_status ds ON ds.delivery_id = td.delivery_id
       LEFT JOIN LATERAL (SELECT p.* FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id WHERE rs.route_id = r.id ORDER BY rs.sequence LIMIT 1) p ON true
       LEFT JOIN public.store_data s ON s.id = td.store_id
       LEFT JOIN LATERAL (SELECT d.* FROM public.route_stops rs JOIN public.route_stop_dropoffs d ON d.route_stop_id = rs.id WHERE rs.route_id = r.id ORDER BY rs.sequence LIMIT 1) dr ON true
      WHERE td.status = 'SCHEDULED' AND r.status = 'PLANNED' AND r.driver_id IS NULL AND r.scheduled_date > $1::date
      ORDER BY r.scheduled_date, td.window_start_at NULLS LAST, td.deadline_at, td.route_id`,
    [today, driverId]
  );
  return rows
    .filter((r) => !notDispatchable(r))
    .filter((r) => !storePriorityBlocks({ hasDrivers: r.store_has_drivers, mine: r.my_store, day: r.scheduled_date, now, tz: deps.tz }))
    .map(({ ops_status, status_ml, store_has_drivers, my_store, ...r }) => r);
}

// «Lo tomo» de un Turbo de mañana: se le crea su oferta (EARLY, vale hasta
// la hora de salida de ese día) y se acepta como cualquier otra, con el tope
// del turno de ese día. Solo un chofer habilitado para Turbo y, si la tienda
// tiene choferes asignados, solo uno de ellos hasta STORE_PRIORITY_UNTIL
// (409 STORE_PRIORITY). El candado del recorrido es el de siempre: dos
// «Lo tomo» a la vez no se lo adjudican a los dos.
async function claimScheduled(db, routeId, driverId, deps = {}) {
  const now = nowOf(deps);
  const driver = await driverForOffer(db, driverId).catch((err) => {
    if (err.code === "NOT_ENABLED") throw new TurboError("todavía no estás habilitado para Turbo: pedíselo a tu coordinador", 409, "NOT_ENABLED");
    throw err;
  });
  const route = (await db.query(`SELECT status, driver_id::int AS driver_id, to_char(scheduled_date, 'YYYY-MM-DD') AS day FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId])).rows[0];
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!route || !dispatch) throw new TurboError("ese Turbo no existe", 404, "NOT_FOUND");
  if (route.driver_id === driver.driver_id) return { route: await routeSvc.getRoute(db, routeId), dispatch, already: true };
  if (route.status !== "PLANNED" || route.driver_id) throw new TurboError("ya lo tomó otro chofer", 409, "TAKEN");
  if (dispatch.status !== "SCHEDULED" || route.day <= rules.localDateString(now, deps.tz)) {
    throw new TurboError("este Turbo ya no es para otro día: buscalo en tus ofertas", 409, "NOT_SCHEDULED");
  }
  const priority = (await db.query(
    `SELECT count(*) > 0 AS has_drivers, COALESCE(bool_or(sp.driver_id = $2), false) AS mine FROM (${storePriorityDrivers("$1")}) sp`,
    [dispatch.store_id, driver.driver_id]
  )).rows[0];
  if (storePriorityBlocks({ hasDrivers: priority.has_drivers, mine: priority.mine, day: route.day, now, tz: deps.tz })) {
    throw new TurboError(`este Turbo es de los choferes de la tienda hasta las ${STORE_PRIORITY_UNTIL} del día del servicio`, 409, "STORE_PRIORITY");
  }
  const cfg = await cfgSvc.getConfig(db);
  const expiresAt = releaseAt(route.day, cfg, priority.has_drivers, deps.tz);
  // Si ya tenía una oferta (la del chofer de la tienda), se reusa.
  await db.query(
    `INSERT INTO public.route_offers (route_id, driver_id, ring, distance_km, offered_at, expires_at, source, search_ring)
     VALUES ($1, $2, 0, NULL, $3, $4, 'EARLY', NULL)
     ON CONFLICT (route_id, driver_id) DO UPDATE SET response = NULL, responded_at = NULL, expires_at = EXCLUDED.expires_at
      WHERE route_offers.response IS NULL OR route_offers.response IN ('EXPIRED','DECLINED')`,
    [routeId, driver.driver_id, now, expiresAt]
  );
  return acceptOffer(db, routeId, driver.driver_id, deps);
}

/* =========================
   Respuesta del chofer
   ========================= */

// El primero que acepta se lo queda: lock de fila sobre el recorrido, y
// takeOffer solo toma un recorrido PLANNED, así el segundo recibe TAKEN (y
// también el que acepta después de una asignación a mano). Tomar la
// oferta es el núcleo común con las ofertas de cualquier recorrido
// (offerService.takeOffer); acá van solo las reglas del despacho turbo.
async function acceptOffer(db, routeId, driverId, deps = {}) {
  const now = nowOf(deps);
  const current = (await db.query(`SELECT status, driver_id::int AS driver_id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId])).rows[0];
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch) throw new TurboError("ese recorrido no está en oferta", 404, "NOT_OFFERED");
  const offer = await db.query(`SELECT response, source, group_id::int AS group_id FROM public.route_offers WHERE route_id = $1 AND driver_id = $2`, [routeId, driverId]);
  const o = offer.rows[0];
  if (!o) throw new TurboError("este turbo no te fue ofrecido", 409, "NOT_OFFERED");
  if (o.group_id && o.response == null) throw new TurboError("este Turbo es parte de un lote: se acepta el lote entero", 409, "LOTE", { group_id: o.group_id });
  // Cancelado o terminado ya no se acepta, ni como reintento: antes contestaba
  // «ya aceptado» y el despacho podía quedar ASSIGNED sobre un recorrido cerrado.
  if (["CANCELLED", "COMPLETED"].includes(current?.status)) throw new TurboError("el turbo ya no está disponible", 409, "NOT_OFFERING");
  if (o.response === "ACCEPTED") return { route: await routeSvc.getRoute(db, routeId), dispatch, already: true };
  // El coordinador se lo asignó a mano a este mismo chofer: su «Aceptar» vale.
  if (current?.driver_id === Number(driverId) && dispatch.status !== "OFFERING") return { route: await routeSvc.getRoute(db, routeId), dispatch, already: true };
  if (dispatch.status === "ASSIGNED" || o.response === "SUPERSEDED") throw new TurboError("ya lo tomó otro chofer", 409, "TAKEN");
  // Un programado se acepta antes de su día (oferta anticipada).
  if (!["OFFERING", "SCHEDULED"].includes(dispatch.status)) throw new TurboError(`el turbo ya no está en oferta (${dispatch.status})`, 409, "NOT_OFFERING");
  // Cancelado o entregado entre un tick y el siguiente: ya no se toma.
  const closed = notDispatchable(await deliveryState(db, dispatch.delivery_id));
  if (closed) throw new TurboError(`el turbo ya no está disponible: ${closed}`, 409, "NOT_OFFERING");
  // Que le entre: el tope de su turno y el plan con lo que ya aceptó. Con el
  // chofer trabado, dos «Acepto» suyos a la vez no pasan los dos. Lo que le
  // ofreció el coordinador a él (MANUAL) no se frena: es su decisión, como la
  // asignación a mano, y vuelve como aviso.
  await groups.lockDriver(db, driverId);
  const fit = await groups.checkFit(db, { driverId, routeId }, deps);
  if (!fit.ok && o.source !== "MANUAL") throw new TurboError(fit.message, 409, fit.code, { cap: fit.cap, load: fit.load });
  const { route } = await offerSvc.takeOffer(db, routeId, driverId, {
    now, actor: deps.actor ?? "turbo-auto", notOfferedText: "este turbo no te fue ofrecido",
    makeError: (message, status, code) => new TurboError(message, status, code),
  });
  await db.query(`UPDATE public.turbo_dispatches SET status = 'ASSIGNED', updated_at = $2 WHERE route_id = $1`, [routeId, now]);
  const joined = await groups.joinGroup(db, routeId, driverId, deps, { fit, kind: o.source === "MANUAL" ? "MANUAL" : "AUTO" });
  return { route, dispatch: { ...dispatch, status: "ASSIGNED" }, group_id: joined.group_id, ...(fit.ok ? {} : { warnings: [fit.code] }) };
}

async function declineOffer(db, routeId, driverId, deps = {}) {
  const now = nowOf(deps);
  await db.query(`SELECT id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId]);
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch) throw new TurboError("ese recorrido no está en oferta", 404, "NOT_OFFERED");
  const lote = (await db.query(`SELECT group_id::int AS group_id FROM public.route_offers WHERE route_id = $1 AND driver_id = $2 AND group_id IS NOT NULL AND response IS NULL`, [routeId, driverId])).rows[0];
  if (lote) throw new TurboError("este Turbo es parte de un lote: se rechaza el lote entero", 409, "LOTE", { group_id: lote.group_id });
  const upd = await db.query(
    `UPDATE public.route_offers SET response = 'DECLINED', responded_at = $3 WHERE route_id = $1 AND driver_id = $2 AND response IS NULL RETURNING id`,
    [routeId, driverId, now]
  );
  if (!upd.rows.length) throw new TurboError("no tenés una oferta pendiente de este turbo", 409, "NOT_OFFERED");
  if (dispatch.status !== "OFFERING") return { dispatch, advanced: false };
  return advanceIfRingDone(db, dispatch, deps);
}

// Si el anillo actual ya no tiene ofertas vivas, sigue: otro anillo o escalado.
async function advanceIfRingDone(db, dispatch, deps = {}) {
  // El job elige la rama con una lectura sin candado; entre esa lectura y el
  // `FOR UPDATE` de acá el chofer puede haber aceptado. Si ya no esta en
  // oferta no hay nada que avanzar: vencer ofertas o escalar ahora mandaria
  // un aviso de "nadie lo tomo" sobre un turbo que ya tiene chofer.
  if (dispatch.status !== "OFFERING") return { dispatch, advanced: false };
  // Barrera: con el recorrido ya asignado o cancelado (por PUT, sin pasar por
  // el despacho), o con sus envíos cerrados, no se ofrece a nadie más ni se
  // escala: se pone al día y listo.
  const route = (await db.query(
    `SELECT id::int AS id, type, status, driver_id::int AS driver_id FROM public.routes WHERE id = $1 FOR UPDATE`, [dispatch.route_id]
  )).rows[0];
  if (route.status !== "PLANNED" || allClosed(await liveDeliveries(db, route.id))) {
    const r = await reconcileTurboRoute(db, route, deps);
    return { dispatch: r.dispatch, advanced: false };
  }
  return advanceRing(db, dispatch, deps);
}

// El avance en sí, sin la barrera: lo usan advanceIfRingDone y el barrido,
// que ya miró el recorrido y sus envíos.
async function advanceRing(db, dispatch, deps = {}) {
  const now = nowOf(deps);
  // Con ningún envío del recorrido para retirar en la tienda (no entregado en
  // Mercado Libre, recibido en un depósito) no se le ofrece a nadie más:
  // ningún chofer lo podría aceptar. Pasa al coordinador con el motivo, no
  // como «nadie lo tomó». Si queda uno despachable, se sigue ofreciendo.
  const dels = await liveDeliveries(db, dispatch.route_id);
  const motivos = dels.map(notDispatchable);
  if (dels.length && motivos.every(Boolean)) {
    const motivo = motivos.find((m, i) => !ops.TERMINAL.has(dels[i].ops_status)) ?? motivos[0];
    const d = await escalate(db, dispatch, deps, "NOT_DISPATCHABLE", motivo);
    const escalated = d?.status === "ESCALATED";
    return { dispatch: d, advanced: escalated, escalated };
  }
  await db.query(
    `UPDATE public.route_offers SET response = 'EXPIRED', responded_at = $2 WHERE route_id = $1 AND response IS NULL AND expires_at < $2`,
    [dispatch.route_id, now]
  );
  const live = await db.query(`SELECT 1 FROM public.route_offers WHERE route_id = $1 AND response IS NULL LIMIT 1`, [dispatch.route_id]);
  if (live.rows.length) return { dispatch, advanced: false };
  // La última ronda fue una oferta a mano (offerToDriver) y el chofer dijo que
  // no o se le venció: vuelve al coordinador. No sigue con los anillos, porque
  // el coordinador eligió a alguien; para volver a las reglas está reoffer.
  const manual = (await db.query(
    `SELECT o.response, u.username, u.first_name, u.last_name
       FROM public.route_offers o JOIN public.driver_data d ON d.id = o.driver_id JOIN public.users u ON u.id = d.user_id
      WHERE o.route_id = $1 AND o.ring = $2 AND o.source = 'MANUAL'
      ORDER BY o.offered_at DESC LIMIT 1`,
    [dispatch.route_id, dispatch.ring]
  )).rows[0];
  if (manual) {
    const nombre = [manual.first_name, manual.last_name].filter(Boolean).join(" ") || manual.username;
    const declined = manual.response === "DECLINED";
    const d = await escalate(db, dispatch, deps, declined ? "MANUAL_DECLINED" : "MANUAL_EXPIRED",
      declined ? `${nombre} no lo aceptó` : `a ${nombre} se le venció la oferta sin contestar`);
    const escalated = d?.status === "ESCALATED";
    return { dispatch: d, advanced: escalated, escalated };
  }
  const cfg = await cfgSvc.getConfig(db);
  const fresh = await loadDispatch(db, dispatch.route_id);
  if (fresh.nearest_ring < cfg.rings.length) {
    const r = await offerNextRing(db, dispatch.route_id, deps);
    return { dispatch: r.dispatch, advanced: true, offers: r.offers, escalated: r.escalated === true };
  }
  const d = await escalate(db, dispatch, deps, "RINGS_EXHAUSTED");
  // `escalate` puede no haber tocado nada si el despacho dejo de estar en
  // oferta: no anunciar un escalado que no ocurrio.
  const escalated = d?.status === "ESCALATED";
  return { dispatch: d, advanced: escalated, escalated };
}

/* =========================
   Vigilancia de turbos ya asignados
   ========================= */

// El escalado cubre "nadie lo tomó". Estas dos alertas cubren lo contrario:
// alguien lo tomó y algo se salió de cauce. Se avisa UNA vez por turbo, y la
// cerradura es el `IS NULL` del propio UPDATE (no una lectura previa): dos
// ticks simultáneos no pueden mandar el mismo aviso dos veces.
async function watchAssigned(db, deps = {}) {
  const out = { deadline: 0, silence: 0 };
  const cfg = await cfgSvc.getConfig(db);
  if (!(cfg.deadline_warn_minutes > 0) && !(cfg.silence_alert_minutes > 0)) return out;
  const now = nowOf(deps);
  const scope = Array.isArray(deps.onlyRouteIds) ? deps.onlyRouteIds.map(Number) : null;
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id, td.delivery_id::int AS delivery_id, td.deadline_at,
            td.deadline_alerted_at, td.silence_alerted_at,
            r.driver_id::int AS driver_id, u.username, u.first_name, u.last_name, u.phone,
            p.recorded_at AS last_position_at
       FROM public.turbo_dispatches td
       JOIN public.routes r ON r.id = td.route_id
       LEFT JOIN public.driver_data d ON d.id = r.driver_id
       LEFT JOIN public.users u ON u.id = d.user_id
       LEFT JOIN LATERAL (
         SELECT pp.recorded_at FROM public.driver_positions pp
          WHERE pp.driver_id = r.driver_id ORDER BY pp.recorded_at DESC LIMIT 1
       ) p ON TRUE
      WHERE td.status = 'ASSIGNED' AND r.status NOT IN ('COMPLETED','CANCELLED')
        -- Uno aceptado para otro día (programado) todavía no está en la calle.
        AND r.scheduled_date <= $2::date
        AND ($1::bigint[] IS NULL OR td.route_id = ANY($1::bigint[]))
      ORDER BY td.deadline_at`,
    [scope, rules.localDateString(now, deps.tz)]
  );
  for (const row of rows) {
    const sp = `turbow_${row.route_id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      const nombre = [row.first_name, row.last_name].filter(Boolean).join(" ") || row.username || `chofer ${row.driver_id}`;
      const minutesLeft = Math.round((new Date(row.deadline_at) - now) / 60000);

      // 1) Se viene la hora límite (o ya pasó) y el turbo sigue en la calle.
      const avisarDesde = new Date(new Date(row.deadline_at).getTime() - cfg.deadline_warn_minutes * 60000);
      if (cfg.deadline_warn_minutes > 0 && row.deadline_alerted_at === null && now >= avisarDesde) {
        const upd = await db.query(
          `UPDATE public.turbo_dispatches SET deadline_alerted_at = $2, updated_at = $2
            WHERE route_id = $1 AND deadline_alerted_at IS NULL RETURNING route_id`,
          [row.route_id, now]
        );
        if (upd.rows.length) {
          const target = await pickupTarget(db, row.route_id);
          const tienda = target?.store_name ? `${target.store_name}: ` : "";
          await safeNotify(deps.notifyAdmins, {
            type: "ALERTA",
            recipient: "ADMIN",
            title: minutesLeft >= 0 ? "Turbo por vencer" : "Turbo vencido",
            body: minutesLeft >= 0
              ? `${tienda}al turbo #${row.route_id} le quedan ${minutesLeft} min para vencer y sigue en la calle (${nombre})`
              : `${tienda}el turbo #${row.route_id} venció hace ${-minutesLeft} min y no se entregó (${nombre})`,
            data: {
              routeId: row.route_id, deliveryId: row.delivery_id, deadline_at: row.deadline_at,
              driver_id: row.driver_id, driver_name: nombre, driver_phone: row.phone ?? null,
              minutes_left: minutesLeft,
            },
          });
          out.deadline++;
        }
      }

      // 2) El chofer que lo lleva dejó de reportar. El teléfono va en el
      // aviso porque si de verdad se quedó sin señal, un push tampoco le
      // llega: lo único que sirve es llamarlo.
      if (cfg.silence_alert_minutes > 0 && row.driver_id) {
        const last = row.last_position_at ? new Date(row.last_position_at) : null;
        const limite = new Date(now.getTime() - cfg.silence_alert_minutes * 60000);
        const callado = last === null || last < limite;
        if (callado && row.silence_alerted_at === null) {
          const upd = await db.query(
            `UPDATE public.turbo_dispatches SET silence_alerted_at = $2, updated_at = $2
              WHERE route_id = $1 AND silence_alerted_at IS NULL RETURNING route_id`,
            [row.route_id, now]
          );
          if (upd.rows.length) {
            const hace = last === null ? null : Math.round((now - last) / 60000);
            await safeNotify(deps.notifyAdmins, {
              type: "ALERTA",
              recipient: "ADMIN",
              title: "Chofer sin reportar con un turbo",
              body: `${nombre} lleva el turbo #${row.route_id} y ${hace === null ? "todavía no reportó ninguna posición" : `hace ${hace} min que no reporta`}${row.phone ? ` · tel ${row.phone}` : ""}`,
              data: {
                routeId: row.route_id, deliveryId: row.delivery_id, deadline_at: row.deadline_at,
                driver_id: row.driver_id, driver_name: nombre, driver_phone: row.phone ?? null,
                silent_minutes: hace,
              },
            });
            out.silence++;
          }
        } else if (!callado && row.silence_alerted_at !== null && last > new Date(row.silence_alerted_at)) {
          // Volvió a aparecer: se borra la marca para que una segunda caída
          // vuelva a avisar (si no, el primer silencio tapaba a todos).
          await db.query(
            `UPDATE public.turbo_dispatches SET silence_alerted_at = NULL, updated_at = $2 WHERE route_id = $1`,
            [row.route_id, now]
          );
        }
      }
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[turbo] vigilancia ${row.route_id}:`, err?.message ?? err);
    }
  }
  return out;
}

/* =========================
   Barrido: el recorrido y el despacho se enteran de lo que pasó por fuera
   ========================= */

// Un cierre más viejo que esto se cierra en silencio, sin avisar a nadie.
const RECENT_CLOSE_MINUTES = 30;
// Un Turbo en la calle con una entrega lo termina el chofer («Cerrar parada»
// y «Terminar»): el barrido lo completa recién cuando pasó esto desde el
// último cierre de sus envíos, para no cerrarle el recorrido por debajo.
const DRIVER_CLOSE_GRACE_MINUTES = 30;

// Envíos vivos de las paradas de entrega del recorrido, con su estado y de
// dónde venían cuando se cerraron (para saber si el chofer ya los tenía).
async function liveDeliveries(db, routeId) {
  const { rows } = await db.query(
    `SELECT rsd.delivery_id::int AS delivery_id, ds.ops_status, ds.status_ml, ds.ops_status_at,
            (SELECT e.from_status FROM public.delivery_ops_events e
              WHERE e.delivery_id = rsd.delivery_id AND e.to_status = ds.ops_status
              ORDER BY e.at DESC, e.id DESC LIMIT 1) AS closed_from
       FROM public.route_stops rs
       JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id AND rsd.released_at IS NULL
       JOIN public.delivery_status ds ON ds.delivery_id = rsd.delivery_id
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY'
      ORDER BY rsd.id`,
    [routeId]
  );
  return rows;
}

const allClosed = (dels) => dels.length > 0 && dels.every((d) => ops.TERMINAL.has(d.ops_status));

// En la calle, con alguna entrega y el último cierre dentro del margen: se
// espera al chofer. Lo que nunca arrancó, o un Turbo cancelado entero, se
// cierra en el primer tick.
function waitForDriver(route, dels, now) {
  if (route.status !== "IN_PROGRESS" || !dels.some((d) => d.ops_status === ops.OPS.DELIVERED)) return false;
  const last = Math.max(...dels.map((d) => (d.ops_status_at ? new Date(d.ops_status_at).getTime() : 0)));
  return last > now.getTime() - DRIVER_CLOSE_GRACE_MINUTES * 60_000;
}

// Pone al día un recorrido Turbo y su despacho con lo que pasó por fuera del
// módulo: Mercado Libre o LightData cerraron el envío, o el coordinador
// asignó, desasignó o canceló el recorrido. El que llama ya bloqueó el
// recorrido (`route`: id, type, status, driver_id). Es idempotente.
// Devuelve { dispatch, closed, advanced }.
async function reconcileTurboRoute(db, route, deps = {}) {
  const now = nowOf(deps);
  const dispatch = await loadDispatch(db, route.id, { lock: true });
  // Con todos sus envíos entregados o cancelados, el recorrido se cierra. Si
  // alguno sigue vivo no se toca: un Turbo de varios envíos se cierra con el
  // último, y un no entregado lo termina el chofer.
  if (route.type === "TURBO" && OPEN_ROUTE.includes(route.status)) {
    const dels = await liveDeliveries(db, route.id);
    if (allClosed(dels) && !waitForDriver(route, dels, now)) return closeTurboRoute(db, route, dispatch, dels, deps);
  }
  if (!dispatch) return { dispatch: null, closed: false, advanced: false };

  // Si no, el despacho sigue al recorrido.
  const supersede = () => db.query(
    `UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [route.id, now]
  );
  if (route.status === "CANCELLED" && dispatch.status !== "CANCELLED") {
    await supersede();
    await db.query(`UPDATE public.turbo_dispatches SET status = 'CANCELLED', updated_at = $2 WHERE route_id = $1`, [route.id, now]);
    return { dispatch: { ...dispatch, status: "CANCELLED" }, closed: true, advanced: false };
  }
  if (route.status !== "PLANNED" && route.status !== "CANCELLED" && ["OFFERING", "ESCALATED", "SCHEDULED"].includes(dispatch.status)) {
    await supersede();
    await db.query(`UPDATE public.turbo_dispatches SET status = 'ASSIGNED', updated_at = $2 WHERE route_id = $1`, [route.id, now]);
    return { dispatch: { ...dispatch, status: "ASSIGNED" }, closed: true, advanced: false };
  }
  // Lo desasignaron (PUT del chofer en null): vuelve al coordinador, sin
  // avisar a nadie porque lo hizo él.
  if (route.status === "PLANNED" && dispatch.status === "ASSIGNED") {
    await supersede();
    await groups.leaveGroup(db, route.id);
    await db.query(
      `UPDATE public.turbo_dispatches SET status = 'ESCALATED', escalated_at = $2, updated_at = $2, warnings = warnings || '["UNASSIGNED"]'::jsonb
        WHERE route_id = $1`,
      [route.id, now]
    );
    return { dispatch: { ...dispatch, status: "ESCALATED" }, closed: true, advanced: false };
  }
  if (route.status === "PLANNED" && dispatch.status === "OFFERING") {
    const r = await advanceRing(db, dispatch, deps);
    return { dispatch: r.dispatch, closed: false, advanced: r.advanced === true };
  }
  return { dispatch, closed: false, advanced: false };
}

// Cierra un recorrido Turbo cuyos envíos se entregaron o cancelaron por
// fuera. Si el chofer ya estaba en la calle y hubo una entrega, se completa
// (sus paradas abiertas se cierran solas) y el despacho queda ASSIGNED; si
// nunca arrancó o todo se canceló, se cancela con el despacho. Solo usa las
// transiciones que ya existen; no hace falta cambiar el esquema.
async function closeTurboRoute(db, route, dispatch, dels, deps = {}) {
  const now = nowOf(deps);
  const own = dels.find((d) => d.delivery_id === dispatch?.delivery_id) ?? dels[0];
  const estado = own.ops_status === ops.OPS.DELIVERED ? "entregado" : "cancelado";
  const complete = route.status === "IN_PROGRESS" && dels.some((d) => d.ops_status === ops.OPS.DELIVERED);
  if (complete) {
    await db.query(
      `UPDATE public.route_stops SET status = 'DONE', completed_at = NOW(), notes = COALESCE(notes || ' · ', '') || $2
        WHERE route_id = $1 AND status IN ('PENDING','ARRIVED')`,
      [route.id, `cerrada sola: el envío figura ${estado}`]
    );
    await routeSvc.transitionRoute(db, route.id, "COMPLETED", { source: "system", actor: "turbo-auto", now });
  } else {
    await routeSvc.transitionRoute(db, route.id, "CANCELLED", { source: "system", actor: "turbo-auto", now });
  }
  await db.query(
    `UPDATE public.routes SET notes = COALESCE(notes || ' · ', '') || $2, updated_at = NOW() WHERE id = $1`,
    [route.id, `cerrado solo: el envío figura ${estado}`]
  );
  await db.query(`UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND response IS NULL`, [route.id, now]);
  const status = complete ? "ASSIGNED" : "CANCELLED";
  const reason = own.ops_status === ops.OPS.DELIVERED ? "DELIVERY_DELIVERED" : "DELIVERY_CANCELLED";
  if (dispatch) {
    await db.query(
      `UPDATE public.turbo_dispatches SET status = $2, updated_at = $3, warnings = warnings || $4::jsonb WHERE route_id = $1`,
      [route.id, status, now, JSON.stringify([reason])]
    );
  }

  // Avisos, solo si el cierre es reciente: lo viejo se cierra en silencio. Un
  // envío entregado no avisa. Uno cancelado avisa al chofer que lo llevaba,
  // y a los coordinadores si el paquete ya estaba en su mano.
  const since = new Date(now.getTime() - RECENT_CLOSE_MINUTES * 60_000);
  const cancelled = dels.filter((d) => d.ops_status === ops.OPS.CANCELLED && d.ops_status_at && new Date(d.ops_status_at) >= since);
  if (route.driver_id && cancelled.length) {
    const inHand = cancelled.some((d) => [ops.OPS.COLLECTED, ops.OPS.OUT_FOR_DELIVERY].includes(d.closed_from));
    const { rows } = await db.query(
      `SELECT d.user_id::int AS user_id, u.username, u.first_name, u.last_name, u.phone
         FROM public.driver_data d LEFT JOIN public.users u ON u.id = d.user_id WHERE d.id = $1`,
      [route.driver_id]
    );
    const driver = rows[0];
    if (driver?.user_id) {
      await safeNotify(deps.notify, driver.user_id, {
        type: "ROUTE_UPDATED", recipient: "DRIVER", title: "Turbo cancelado",
        body: inHand
          ? `Se canceló la compra del Turbo #${route.id}: devolvé el paquete a la tienda.`
          : `Se canceló la compra del Turbo #${route.id}: ya no hay que retirarlo.`,
        data: { reason, deliveryId: own.delivery_id },
      });
    }
    if (inHand) {
      const nombre = [driver?.first_name, driver?.last_name].filter(Boolean).join(" ") || driver?.username || `chofer ${route.driver_id}`;
      const target = await pickupTarget(db, route.id);
      await safeNotify(deps.notifyAdmins, {
        type: "ALERTA", recipient: "ADMIN", title: "Turbo cancelado con el paquete en la calle",
        body: `${target?.store_name ? `${target.store_name}: ` : ""}se canceló la compra del Turbo #${route.id} y el paquete lo tiene ${nombre}${driver?.phone ? ` · tel ${driver.phone}` : ""}`,
        data: { routeId: route.id, deliveryId: own.delivery_id, driver_id: route.driver_id, driver_name: nombre, driver_phone: driver?.phone ?? null, reason },
      });
    }
  }
  return { dispatch: dispatch ? { ...dispatch, status } : null, closed: true, advanced: false };
}

/* =========================
   Ciclo periódico
   ========================= */

// Un paso del job: pone al día cada recorrido Turbo con su despacho
// (reconcileTurboRoute): cierra los que tienen todos sus envíos entregados o
// cancelados, alinea el despacho con lo que se hizo a mano (asignar,
// desasignar, cancelar) y hace avanzar los que tienen el anillo vencido. Cada
// recorrido va en su SAVEPOINT: un error no frena a los demás. Espera
// transacción abierta.
// `onlyRouteIds` acota la pasada a esos recorridos (lo usan las pruebas, que
// corren contra una base compartida con despachos reales en curso).
async function tick(db, deps = {}) {
  const out = { checked: 0, advanced: 0, closed: 0, errors: 0 };
  const scope = Array.isArray(deps.onlyRouteIds) ? deps.onlyRouteIds.map(Number) : null;
  // Un tick a la vez entre los procesos de la API: si otro está en su pasada,
  // esta se saltea. Las pruebas (con `onlyRouteIds`) no lo toman, para no
  // saltearse entre sí sobre la base compartida.
  if (!scope) {
    const lock = await db.query(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok`, ["lynx-turbo-tick"]);
    if (!lock.rows[0]?.ok) return { ...out, busy: true };
  }
  // Programados que llegaron a su hora: pasan a oferta antes del barrido.
  const programados = await activateScheduled(db, deps);
  out.scheduledActivated = programados.activated;
  out.scheduledMoved = programados.moved;
  out.lotesCreated = programados.lotes ?? 0;
  // Lotes en oferta: siguiente anillo, o se parten (y sus Turbos siguen solos).
  const lt = await lotes.advanceLotes(db, deps);
  out.lotesSplit = lt.split;
  // Candidatos: los despachos que no coinciden con su recorrido o están en
  // oferta, y los recorridos Turbo abiertos que ya no tienen envíos vivos.
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id
       FROM public.turbo_dispatches td JOIN public.routes r ON r.id = td.route_id
      WHERE (td.status = 'OFFERING'
             OR (td.status IN ('ESCALATED','SCHEDULED') AND r.status <> 'PLANNED')
             OR (td.status = 'ASSIGNED' AND r.status IN ('PLANNED','CANCELLED')))
        AND ($1::bigint[] IS NULL OR td.route_id = ANY($1::bigint[]))
        -- Un Turbo de un lote en oferta lo avanza advanceLotes, no de a uno.
        AND NOT (td.status = 'OFFERING' AND r.status = 'PLANNED' AND EXISTS (
              SELECT 1 FROM public.turbo_groups g WHERE g.id = r.turbo_group_id AND g.kind = 'LOTE' AND g.status = 'OFFERING' AND g.driver_id IS NULL))
     UNION
     SELECT r.id::int
       FROM public.routes r
      WHERE r.type = 'TURBO' AND r.status IN ('PLANNED','ASSIGNED','LOADED','IN_PROGRESS')
        AND ($1::bigint[] IS NULL OR r.id = ANY($1::bigint[]))
        AND EXISTS (SELECT 1 FROM public.route_stops rs
                      JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id AND rsd.released_at IS NULL
                     WHERE rs.route_id = r.id AND rs.type = 'DELIVERY')
        AND NOT EXISTS (SELECT 1 FROM public.route_stops rs
                          JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id AND rsd.released_at IS NULL
                          JOIN public.delivery_status ds ON ds.delivery_id = rsd.delivery_id
                         WHERE rs.route_id = r.id AND rs.type = 'DELIVERY' AND ds.ops_status NOT IN ('DELIVERED','CANCELLED'))
      ORDER BY 1`,
    [scope]
  );
  for (const row of rows) {
    out.checked++;
    const sp = `turbo_${row.route_id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      // Primero el candado del recorrido y después el del despacho, el mismo
      // orden que aceptar, rechazar, reofertar y asignar (al revés, una
      // aceptación justo al vencer el anillo podía terminar en deadlock). Si
      // otro lo tiene tomado, queda para el próximo tick. Se decide con lo
      // leído bajo candado, no con la lista de arriba.
      const route = (await db.query(
        `SELECT id::int AS id, type, status, driver_id::int AS driver_id FROM public.routes WHERE id = $1 FOR UPDATE SKIP LOCKED`,
        [row.route_id]
      )).rows[0];
      if (route) {
        const r = await reconcileTurboRoute(db, route, deps);
        if (r.closed) out.closed++;
        if (r.advanced) out.advanced++;
      }
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      out.errors++;
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[turbo] despacho ${row.route_id}:`, err?.message ?? err);
    }
  }
  const vigilancia = await watchAssigned(db, deps);
  out.deadlineAlerts = vigilancia.deadline;
  out.silenceAlerts = vigilancia.silence;
  // Grupos en la calle: el plan al día y el aviso «Turbo en riesgo».
  const planes = await groups.refreshPlans(db, deps);
  out.plansRefreshed = planes.refreshed;
  out.riskAlerts = planes.risk;
  return out;
}

/* =========================
   Consultas para panel y app
   ========================= */

async function pendingOffersFor(db, driverId, deps = {}) {
  const now = nowOf(deps);
  const { rows } = await db.query(
    `SELECT o.id::int AS id, o.route_id::int AS route_id, o.ring, o.source, o.distance_km, o.offered_at, o.expires_at,
            o.group_id::int AS group_id,
            td.deadline_at, td.delivery_id::int AS delivery_id, td.warnings, td.window_start_at,
            to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date,
            s.nombre_fantasia AS store_name, COALESCE(p.address_snapshot, s.direccion) AS store_address,
            COALESCE(p.latitude_snapshot, s.latitude) AS store_latitude, COALESCE(p.longitude_snapshot, s.longitude) AS store_longitude,
            dr.address AS delivery_address, dr.postal_code AS delivery_postal_code, dr.receiver_name, dr.latitude AS delivery_latitude, dr.longitude AS delivery_longitude
       FROM public.route_offers o
       JOIN public.turbo_dispatches td ON td.route_id = o.route_id
       JOIN public.routes r ON r.id = o.route_id
       LEFT JOIN LATERAL (SELECT p.* FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id WHERE rs.route_id = r.id ORDER BY rs.sequence LIMIT 1) p ON true
       LEFT JOIN public.store_data s ON s.id = p.store_id
       LEFT JOIN LATERAL (SELECT d.* FROM public.route_stops rs JOIN public.route_stop_dropoffs d ON d.route_stop_id = rs.id WHERE rs.route_id = r.id ORDER BY rs.sequence LIMIT 1) dr ON true
      WHERE o.driver_id = $1 AND o.response IS NULL AND o.expires_at >= $2 AND td.status IN ('OFFERING','SCHEDULED') AND r.status = 'PLANNED'
      ORDER BY o.offered_at DESC`,
    [driverId, now]
  );
  return rows.map((r) => ({ ...r, seconds_left: Math.max(0, Math.round((new Date(r.expires_at) - now) / 1000)) }));
}

async function listDispatches(db, { status = null, date = null } = {}, deps = {}) {
  const now = nowOf(deps);
  if (status && !DISPATCH_STATUS.includes(status)) throw new TurboError(`status inválido: ${status}`, 400, "BAD_VALUE");
  if (date && !rules.isDateString(String(date))) throw new TurboError("fecha inválida: se espera AAAA-MM-DD", 400, "BAD_VALUE");
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id, td.delivery_id::int AS delivery_id, td.store_id::int AS store_id, td.purchase_at, td.deadline_at,
            td.distance_km, td.status, td.ring, td.warnings, td.escalated_at, td.created_at,
            r.status AS route_status, r.driver_id::int AS driver_id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date,
            r.turbo_group_id::int AS turbo_group_id, g.kind AS turbo_group_kind, g.status AS turbo_group_status,
            u.username AS driver_username, u.first_name AS driver_first_name, u.last_name AS driver_last_name,
            s.nombre_fantasia AS store_name, d.tracking, d.nombre_destinatario, d.direccion,
            (SELECT COUNT(*)::int FROM public.route_offers o WHERE o.route_id = td.route_id) AS offers_count,
            (SELECT COUNT(*)::int FROM public.route_offers o WHERE o.route_id = td.route_id AND o.response = 'DECLINED') AS declined_count
       FROM public.turbo_dispatches td
       JOIN public.routes r ON r.id = td.route_id
       LEFT JOIN public.driver_data dd ON dd.id = r.driver_id
       LEFT JOIN public.users u ON u.id = dd.user_id
       LEFT JOIN public.store_data s ON s.id = td.store_id
       LEFT JOIN public.deliveries d ON d.id = td.delivery_id
       LEFT JOIN public.turbo_groups g ON g.id = r.turbo_group_id
      WHERE ($1::text IS NULL OR td.status = $1) AND ($2::date IS NULL OR r.scheduled_date = $2::date)
      ORDER BY td.created_at DESC LIMIT 500`,
    [status, date]
  );
  return rows.map((r) => ({
    ...r,
    waiting_seconds: ["OFFERING", "ESCALATED"].includes(r.status) ? Math.max(0, Math.round((now - new Date(r.created_at)) / 1000)) : null,
    seconds_to_deadline: Math.round((new Date(r.deadline_at) - now) / 1000),
  }));
}

// Detalle de un despacho con lo que el panel y la app necesitan mostrar:
// tienda, destino, chofer y estado del recorrido. Devuelve null si no es turbo.
async function dispatchDetail(db, routeId, deps = {}) {
  const now = nowOf(deps);
  const { rows } = await db.query(
    `SELECT td.route_id::int AS route_id, td.delivery_id::int AS delivery_id, td.store_id::int AS store_id, td.purchase_at, td.deadline_at,
            td.window_start_at, td.distance_km, td.status, td.ring, td.warnings, td.escalated_at, td.created_at, td.updated_at,
            r.status AS route_status, r.driver_id::int AS driver_id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date,
            r.turbo_group_id::int AS turbo_group_id,
            u.username AS driver_username, u.first_name AS driver_first_name, u.last_name AS driver_last_name,
            s.nombre_fantasia AS store_name, COALESCE(p.address_snapshot, s.direccion) AS store_address,
            d.tracking, d.nombre_destinatario, COALESCE(o.address, d.direccion) AS delivery_address, COALESCE(o.postal_code, d.codigo_postal::text) AS delivery_postal_code
       FROM public.turbo_dispatches td
       JOIN public.routes r ON r.id = td.route_id
       LEFT JOIN public.driver_data dd ON dd.id = r.driver_id
       LEFT JOIN public.users u ON u.id = dd.user_id
       LEFT JOIN public.store_data s ON s.id = td.store_id
       LEFT JOIN public.deliveries d ON d.id = td.delivery_id
       LEFT JOIN LATERAL (SELECT p.* FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id WHERE rs.route_id = r.id ORDER BY rs.sequence LIMIT 1) p ON true
       LEFT JOIN LATERAL (SELECT o.* FROM public.route_stops rs JOIN public.route_stop_dropoffs o ON o.route_stop_id = rs.id WHERE rs.route_id = r.id ORDER BY rs.sequence LIMIT 1) o ON true
      WHERE td.route_id = $1`,
    [routeId]
  );
  const r = rows[0];
  if (!r) return null;
  return {
    ...r,
    waiting_seconds: ["OFFERING", "ESCALATED"].includes(r.status) ? Math.max(0, Math.round((now - new Date(r.created_at)) / 1000)) : null,
    seconds_to_deadline: Math.round((new Date(r.deadline_at) - now) / 1000),
  };
}

async function offersOf(db, routeId) {
  const { rows } = await db.query(
    `SELECT o.id::int AS id, o.driver_id::int AS driver_id, u.username, u.first_name, u.last_name, o.ring, o.source, o.search_ring, o.distance_km, o.offered_at, o.expires_at, o.responded_at, o.response
       FROM public.route_offers o JOIN public.driver_data d ON d.id = o.driver_id JOIN public.users u ON u.id = d.user_id
      WHERE o.route_id = $1 ORDER BY o.ring, o.distance_km`,
    [routeId]
  );
  return rows;
}

// Vuelve a poner en oferta un despacho escalado o cancelado (desde el panel).
async function reoffer(db, routeId, deps = {}) {
  const now = nowOf(deps);
  await db.query(`SELECT id FROM public.routes WHERE id = $1 FOR UPDATE`, [routeId]);
  const dispatch = await loadDispatch(db, routeId, { lock: true });
  if (!dispatch) throw new TurboError("no es un despacho turbo", 404, "NOT_FOUND");
  const route = await db.query(`SELECT status FROM public.routes WHERE id = $1`, [routeId]);
  if (route.rows[0].status !== "PLANNED") throw new TurboError(`el recorrido está ${route.rows[0].status}`, 409, "NOT_OFFERING");
  const closed = notDispatchable(await deliveryState(db, dispatch.delivery_id));
  if (closed) throw new TurboError(`no se vuelve a ofrecer: ${closed}`, 409, "CLOSED");
  await db.query(`UPDATE public.turbo_dispatches SET status = 'OFFERING', ring = 0, nearest_ring = 0, escalated_at = NULL, updated_at = $2 WHERE route_id = $1`, [routeId, now]);
  // Un nuevo ciclo de ofertas: los que ya dijeron que no pueden volver a aparecer.
  await db.query(`DELETE FROM public.route_offers WHERE route_id = $1`, [routeId]);
  return offerNextRing(db, routeId, deps);
}

module.exports = {
  assignManual, offerToDriver,
  TurboError, DISPATCH_STATUS, OPEN_ROUTE,
  dispatchTurbo, offerNextRing, acceptOffer, declineOffer, advanceIfRingDone, tick, watchAssigned, escalate, reconcileTurboRoute, activateScheduled,
  pendingOffersFor, listDispatches, offersOf, dispatchDetail, reoffer, loadDispatch, eligibleDrivers, storeDriversOf, underCap, mlPromisesOf,
  availableScheduled, claimScheduled, pickupTarget, deliveryState, notDispatchable,
  STORE_PRIORITY_UNTIL, storePriorityActive, storePriorityBlocks, storePriorityDrivers, releaseAt,
};
