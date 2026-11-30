// Turbos de hoy, en vivo: una fila por ENVÍO Turbo del día con su estado real.
//
// La pantalla de despachos muestra el estado del despacho automático (en
// oferta, asignado, escalado). Eso no alcanza para seguir la operación: un
// Turbo que el coordinador resolvió a mano queda «escalado» para siempre
// aunque el chofer ya lo haya entregado por Envíos Flex. Acá el estado sale
// del envío (delivery_status: lo que dice Lynx y lo que dice Mercado Libre) y
// del recorrido en el que está, tenga o no despacho automático.
//
// El «entregado» lo cierra el chofer en Envíos Flex y Lynx se entera por el
// poller de Mercado Libre, unos minutos después. Por eso cada fila trae la hora
// del último dato y la respuesta dice cuándo habló ML por última vez.

const rules = require("./turboRules");
const ops = require("../delivery/opsService");
const cfgSvc = require("./turboConfigService");
const { releaseAt, storePriorityDrivers, mlPromisesOf } = require("./turboDispatchService");
const { TurboError } = cfgSvc;

// EN_CUSTODIA: sin entregar y con el chofer, SIN intento (ops NOT_DELIVERED
// sin resultado ni «no entregado» de ML: p. ej. el recorrido se cerró con la
// carga arriba). NO_ENTREGADO es solo un intento fallido (delivery/attempt.js).
const ESTADOS = ["SIN_CHOFER", "PROGRAMADO", "CON_CHOFER", "EN_CAMINO", "ENTREGADO", "NO_ENTREGADO", "EN_CUSTODIA", "CANCELADO"];
const ML_DELIVERED = new Set(["delivered", "Entregado"]);
const ML_CANCELLED = new Set(["cancelled", "Cancelado"]);
const ML_NOT_DELIVERED = new Set(["not_delivered", "No entregado"]);
const ROUTE_OPEN = new Set(["ASSIGNED", "LOADED", "IN_PROGRESS"]);
// Los Turbos abiertos de estos días para atrás siguen apareciendo hoy (si no,
// uno de anoche desaparecía a la medianoche aunque nadie lo hubiera entregado).
const DIAS_ARRASTRE = 3;

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

// AAAA-MM-DD y además un día que existe (2026-02-30 pasaba el formato y
// Postgres contestaba un 500 con su propio texto).
function fechaValida(s) {
  if (!FECHA_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// Los Turbos del día `date` (por defecto hoy, en hora de Buenos Aires). Para
// hoy se suman los arrastrados: los abiertos de los últimos DIAS_ARRASTRE
// días y los que siguen en un recorrido con chofer (T2), con la marca
// `de_dias_anteriores` y su cuenta en `resumen.arrastrados`. `driverId`: solo
// los que están en un recorrido de ese chofer (la ficha del chofer), filtrado
// en la base.
async function listToday(db, { date = null, driverId = null } = {}, deps = {}) {
  if (date != null && !fechaValida(String(date))) throw new TurboError("fecha inválida: se espera AAAA-MM-DD", 400, "BAD_VALUE");
  const now = deps.now ? deps.now() : new Date();
  const tz = deps.tz;
  const hoy = rules.localDateString(now, tz);
  const fecha = date ?? hoy;
  const arrastra = fecha === hoy;
  // El filtro por chofer va solo cuando se pide: con «$6 IS NULL OR …» el
  // planificador estimaba mal la subconsulta (y en PG 11+ hasta compilaba JIT).
  const porChofer = driverId != null;

  const [{ rows }, windows, cfg] = await Promise.all([
    db.query(
      `WITH dia AS (SELECT $1::date AS f),
       turbos AS (
         SELECT d.id::int AS delivery_id, d.tracking, d.nombre_destinatario, d.direccion, d.localidad, d.codigo_postal,
                d.store_id::int AS store_id, d.ml_created_at, d.delivery_latitude, d.delivery_longitude,
                ds.status AS status_legacy, ds.status_ml, ds.ops_status, ds.ops_status_at,
                ds.updated_at AS status_updated_at, ds.updated_by AS status_updated_by, ds.fecha_wynflex
           FROM public.deliveries d
           JOIN public.delivery_status ds ON ds.delivery_id = d.id AND ds.active IS DISTINCT FROM false
          WHERE d.is_turbo = TRUE
            AND (COALESCE(d.ml_created_at, ds.fecha_wynflex)::date = (SELECT f FROM dia)
                 OR EXISTS (SELECT 1 FROM public.turbo_dispatches td JOIN public.routes r ON r.id = td.route_id
                             WHERE td.delivery_id = d.id AND r.scheduled_date = (SELECT f FROM dia))
                 -- Arrastrados: abiertos de los últimos días (ni Lynx ni ML los cerraron)...
                 OR ($2::boolean
                     AND COALESCE(d.ml_created_at, ds.fecha_wynflex) >= (SELECT f FROM dia) - $3::int
                     AND COALESCE(d.ml_created_at, ds.fecha_wynflex) < (SELECT f FROM dia)
                     AND COALESCE(ds.ops_status, '') <> ALL($4::text[])
                     AND COALESCE(ds.status_ml, '') <> ALL($5::text[]))
                 -- ...o todavía en un recorrido con chofer, de la fecha que sea.
                 OR ($2::boolean AND EXISTS (
                       SELECT 1 FROM public.route_stop_deliveries rsd
                         JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
                         JOIN public.routes r ON r.id = rs.route_id
                        WHERE rsd.delivery_id = d.id AND rsd.released_at IS NULL AND rsd.outcome IS NULL
                          AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS'))))
            ${porChofer ? `AND d.id IN (
                  SELECT rsd.delivery_id FROM public.routes r
                    JOIN public.route_stops rs ON rs.route_id = r.id
                    JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id AND rsd.released_at IS NULL
                   WHERE r.driver_id = $6)` : ""}
       ),
       -- El recorrido en el que está el envío: el vivo si hay uno (abierto antes
       -- que terminado, y terminado antes que cancelado); si no, el último.
       recorrido AS (
         SELECT DISTINCT ON (rsd.delivery_id) rsd.delivery_id, r.id::int AS route_id, r.type AS route_type, r.status AS route_status,
                r.driver_id::int AS driver_id, r.started_at AS route_started_at, r.completed_at AS route_completed_at
           FROM public.route_stop_deliveries rsd
           JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
           JOIN public.routes r ON r.id = rs.route_id
          WHERE rsd.delivery_id IN (SELECT delivery_id FROM turbos) AND rsd.released_at IS NULL
          ORDER BY rsd.delivery_id, (r.status IN ('COMPLETED','CANCELLED')), (r.status = 'CANCELLED'), (r.type = 'TURBO') DESC, r.id DESC
       ),
       -- Los hitos salen de las PARADAS del recorrido (llegada y cierre), no de
       -- route_stop_deliveries: la parada de retiro no tiene fila del envío
       -- hasta que el chofer marca «colecté». En un recorrido TURBO las dos
       -- paradas son del envío; en otro tipo, solo la parada que lo contiene.
       paradas AS (
         SELECT rr.delivery_id, rr.route_id,
                max(rs.arrived_at)   FILTER (WHERE rs.type = 'PICKUP'   AND (rr.route_type = 'TURBO' OR rsd.delivery_id IS NOT NULL)) AS pickup_arrived_at,
                max(rs.completed_at) FILTER (WHERE rs.type = 'PICKUP'   AND (rr.route_type = 'TURBO' OR rsd.delivery_id IS NOT NULL)) AS pickup_done_at,
                max(rsd.outcome_at)  FILTER (WHERE rs.type = 'PICKUP'   AND rsd.outcome = 'COLLECTED') AS collected_at,
                max(rs.arrived_at)   FILTER (WHERE rs.type = 'DELIVERY' AND rsd.delivery_id IS NOT NULL) AS delivery_arrived_at,
                max(rs.completed_at) FILTER (WHERE rs.type = 'DELIVERY' AND rsd.delivery_id IS NOT NULL) AS delivery_done_at,
                max(rsd.outcome)     FILTER (WHERE rs.type = 'DELIVERY') AS delivery_outcome,
                max(rsd.outcome_at)  FILTER (WHERE rs.type = 'DELIVERY') AS delivery_outcome_at
           FROM recorrido rr
           JOIN public.route_stops rs ON rs.route_id = rr.route_id
           LEFT JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = rs.id AND rsd.delivery_id = rr.delivery_id
          GROUP BY rr.delivery_id, rr.route_id
       )
       SELECT t.*, s.nombre_fantasia AS store_name, s.latitude AS store_latitude, s.longitude AS store_longitude,
              td.route_id AS dispatch_route_id, td.status AS dispatch_status, td.dispatch_route_status, td.dispatch_scheduled_date, td.window_start_at,
              td.ring, td.warnings, td.deadline_at,
              td.escalated_at, td.created_at AS dispatch_created_at, td.distance_km,
              (SELECT count(*)::int FROM public.route_offers o WHERE o.route_id = td.route_id) AS offers_count,
              mo.driver_id AS manual_driver_id,
              (SELECT count(*)::int FROM public.route_offers o WHERE o.route_id = td.route_id AND o.response IS NULL) AS pending_offers,
              EXISTS (${storePriorityDrivers("td.store_id")}) AS store_has_drivers,
              mo.username AS manual_username, mo.first_name AS manual_first_name, mo.last_name AS manual_last_name,
              rr.route_id, rr.route_type, rr.route_status, rr.driver_id, rr.route_started_at, rr.route_completed_at,
              u.username AS driver_username, u.first_name AS driver_first_name, u.last_name AS driver_last_name,
              p.pickup_arrived_at, p.pickup_done_at, p.collected_at, p.delivery_arrived_at, p.delivery_done_at,
              p.delivery_outcome, p.delivery_outcome_at
         FROM turbos t
         LEFT JOIN public.store_data s ON s.id = t.store_id
         LEFT JOIN LATERAL (
              SELECT x.*, r2.status AS dispatch_route_status, to_char(r2.scheduled_date, 'YYYY-MM-DD') AS dispatch_scheduled_date
                FROM public.turbo_dispatches x JOIN public.routes r2 ON r2.id = x.route_id
               WHERE x.delivery_id = t.delivery_id ORDER BY x.created_at DESC LIMIT 1
         ) td ON TRUE
         -- La oferta a mano que espera respuesta (Turbo · En vivo → «Ofrecer a…»).
         LEFT JOIN LATERAL (
              SELECT o.driver_id::int AS driver_id, mu.username, mu.first_name, mu.last_name
                FROM public.route_offers o
                JOIN public.driver_data md ON md.id = o.driver_id JOIN public.users mu ON mu.id = md.user_id
               WHERE o.route_id = td.route_id AND o.source = 'MANUAL' AND o.response IS NULL
               ORDER BY o.offered_at DESC LIMIT 1
         ) mo ON TRUE
         LEFT JOIN recorrido rr ON rr.delivery_id = t.delivery_id
         LEFT JOIN paradas p ON p.delivery_id = t.delivery_id AND p.route_id = rr.route_id
         LEFT JOIN public.driver_data dd ON dd.id = rr.driver_id
         LEFT JOIN public.users u ON u.id = dd.user_id
        ${porChofer ? "WHERE rr.driver_id = $6" : ""}
        ORDER BY COALESCE(t.ml_created_at, t.fecha_wynflex) DESC NULLS LAST
        LIMIT 500`,
      [fecha, arrastra, DIAS_ARRASTRE, [...ops.TERMINAL], [...ML_DELIVERED, ...ML_CANCELLED], ...(porChofer ? [driverId] : [])]
    ),
    db.query(`SELECT weekday, starts_at, ends_at, deliver_by FROM public.turbo_delivery_windows WHERE active IS DISTINCT FROM false`).then((r) => r.rows),
    cfgSvc.getConfig(db).catch(() => null),
  ]);

  // Los que todavía no tienen despacho estiman el vencimiento: con la promesa de ML si vino.
  const promesas = await mlPromisesOf(db, rows.filter((r) => !r.deadline_at).map((r) => r.delivery_id));
  const turbos = rows.map((r) => decorate(r, { now, tz, windows, cfg, fecha, promesas }));
  const ultimoDatoMl = turbos.reduce((m, t) => {
    if (!/mercado/i.test(String(t.status_updated_by ?? ""))) return m;
    const at = t.status_updated_at ? new Date(t.status_updated_at).getTime() : 0;
    return at > m ? at : m;
  }, 0);

  return {
    date: fecha,
    now: now.toISOString(),
    ultimo_dato_ml: ultimoDatoMl ? new Date(ultimoDatoMl).toISOString() : null,
    turbos,
    resumen: resumen(turbos, fecha),
  };
}

// El estado real del envío, con la hora en que entró a ese estado y un detalle
// corto para la fila. El orden importa: lo terminal pisa a lo demás.
function decorate(r, { now, tz, windows, cfg, fecha = null, promesas = new Map() }) {
  const opsStatus = r.ops_status ?? null;
  // Lo que mira el automático (dispatchTurbo), con sus mismas reglas: franja
  // de la compra, tienda con ubicación (hasCoords: una tienda en 0,0 no
  // tiene) y distancia tienda → comprador redondeada a 2 decimales.
  const compra = r.ml_created_at ? new Date(r.ml_created_at) : (r.fecha_wynflex ? new Date(r.fecha_wynflex) : null);
  let franja = null;
  try { franja = compra && windows?.length ? rules.matchWindow(windows, compra, tz) : null; } catch { franja = null; }
  const tienda = { latitude: r.store_latitude, longitude: r.store_longitude };
  const destino = { latitude: r.delivery_latitude, longitude: r.delivery_longitude };
  const tiendaOk = rules.hasCoords(tienda);
  const destinoOk = rules.hasCoords(destino);
  const km = tiendaOk && destinoOk ? rules.haversineKm(tienda, destino) : null;
  const distancia = km != null ? Math.round(km * 10) / 10 : (r.distance_km != null ? Number(r.distance_km) : null);
  const distanciaRegla = km != null ? Math.round(km * 100) / 100 : null;
  const motivoCtx = { cfg, franja, tiendaOk, distanciaRegla, compra, tz };
  const ml = r.status_ml ?? null;
  const routeOpen = r.driver_id && ROUTE_OPEN.has(r.route_status);
  let estado, estado_at = null, detalle = null;

  if (opsStatus === ops.OPS.CANCELLED || ML_CANCELLED.has(ml)) {
    estado = "CANCELADO"; estado_at = r.ops_status_at ?? r.status_updated_at; detalle = ML_CANCELLED.has(ml) ? "cancelado en Mercado Libre" : "cancelado en Lynx";
  } else if (opsStatus === ops.OPS.DELIVERED || ML_DELIVERED.has(ml)) {
    estado = "ENTREGADO"; estado_at = r.ops_status_at ?? r.status_updated_at;
    detalle = ML_DELIVERED.has(ml) ? "cerrado en Envíos Flex" : "cerrado en Lynx";
  } else if (r.delivery_outcome === "NOT_DELIVERED" || r.delivery_outcome === "RETURNED" || ML_NOT_DELIVERED.has(ml)) {
    estado = "NO_ENTREGADO"; estado_at = r.delivery_outcome_at ?? r.ops_status_at ?? r.status_updated_at;
    detalle = r.delivery_outcome ? "el chofer marcó no entregado" : "no entregado según Mercado Libre";
  } else if (opsStatus === ops.OPS.NOT_DELIVERED) {
    estado = "EN_CUSTODIA"; estado_at = r.ops_status_at ?? r.status_updated_at;
    detalle = "sin intento: quedó con el chofer";
  } else if (opsStatus === ops.OPS.OUT_FOR_DELIVERY || opsStatus === ops.OPS.COLLECTED || r.collected_at || ops.mlShipped(ml)) {
    estado = "EN_CAMINO";
    estado_at = r.collected_at ?? r.ops_status_at ?? r.status_updated_at;
    const partes = [];
    if (r.collected_at || opsStatus === ops.OPS.COLLECTED || opsStatus === ops.OPS.OUT_FOR_DELIVERY) partes.push("retirado en la tienda");
    else if (ops.mlShipped(ml)) partes.push("en camino según Mercado Libre");
    if (r.delivery_arrived_at) partes.push("llegó al domicilio");
    detalle = partes.join(" · ") || "en la calle";
  } else if (routeOpen) {
    estado = "CON_CHOFER";
    estado_at = r.route_started_at ?? r.dispatch_created_at ?? r.status_updated_at;
    // Aceptado antes de su día (programado): todavía no se puede iniciar.
    if (r.route_status !== "IN_PROGRESS" && fecha && r.dispatch_scheduled_date > fecha) detalle = `para ${diaProgramado(r, fecha)}, todavía no es su día`;
    else if (r.route_status !== "IN_PROGRESS") detalle = "todavía no salió";
    else if (r.pickup_done_at) detalle = "pasó por la tienda sin marcar el retiro";
    else if (r.pickup_arrived_at) detalle = "en la tienda";
    else detalle = "yendo a la tienda";
  } else if (r.dispatch_status === "SCHEDULED") {
    // ML lo prometió para otro día: no se ofrece hasta la hora de salida de
    // ese día. No es un Turbo sin chofer.
    estado = "PROGRAMADO";
    estado_at = r.dispatch_created_at ?? r.ml_created_at ?? r.fecha_wynflex;
    const franja = r.window_start_at && r.deadline_at ? ` de ${hhmm(new Date(r.window_start_at), tz)} a ${hhmm(new Date(r.deadline_at), tz)}` : "";
    const n = r.pending_offers ?? 0;
    // La hora real de salida: en una tienda con choferes asignados, al terminar su prioridad (releaseAt).
    const offerAt = cfg?.scheduled_offer_at ?? "08:30";
    const sale = r.dispatch_scheduled_date ? hhmm(releaseAt(r.dispatch_scheduled_date, { scheduled_offer_at: offerAt }, r.store_has_drivers, tz), tz) || offerAt : offerAt;
    detalle = `para ${diaProgramado(r, fecha)}${franja} · ${n ? `ofrecido a ${n === 1 ? "1 chofer" : `${n} choferes`} de la tienda · ` : ""}sale a ofrecerse a las ${sale}`;
  } else {
    estado = "SIN_CHOFER";
    estado_at = r.dispatch_created_at ?? r.ml_created_at ?? r.fecha_wynflex;
    detalle = detalleSinChofer(r, motivoCtx);
  }

  const deadline = r.deadline_at ? new Date(r.deadline_at) : estimatedDeadline(r, windows, tz, now, promesas.get(r.delivery_id));
  const terminal = estado === "ENTREGADO" || estado === "CANCELADO";
  const purchase = r.ml_created_at ? new Date(r.ml_created_at) : (r.fecha_wynflex ? new Date(r.fecha_wynflex) : null);

  return {
    delivery_id: r.delivery_id,
    tracking: r.tracking,
    store_id: r.store_id, store_name: r.store_name,
    tienda: r.store_latitude != null ? { lat: Number(r.store_latitude), lng: Number(r.store_longitude) } : null,
    destino: r.delivery_latitude != null ? { lat: Number(r.delivery_latitude), lng: Number(r.delivery_longitude) } : null,
    nombre_destinatario: r.nombre_destinatario, direccion: r.direccion, localidad: r.localidad, codigo_postal: r.codigo_postal,
    entro_at: purchase ? purchase.toISOString() : null,
    // Comprado antes del día que se mira (un arrastrado): el panel muestra la
    // fecha. Uno programado para ese día es de ese día, aunque se comprara antes.
    de_dias_anteriores: !!(fecha && purchase && rules.localDateString(purchase, tz) < fecha && r.dispatch_scheduled_date !== fecha),
    vence_at: deadline ? deadline.toISOString() : null,
    seconds_to_deadline: deadline ? Math.round((deadline - now) / 1000) : null,
    vence_estimado: !r.deadline_at && !!deadline,
    distancia_km: distancia,
    estado, estado_at: estado_at ? new Date(estado_at).toISOString() : null, detalle, terminal,
    status_ml: ml, ops_status: opsStatus,
    status_updated_at: r.status_updated_at ? new Date(r.status_updated_at).toISOString() : null,
    status_updated_by: r.status_updated_by,
    despacho: r.dispatch_route_id ? {
      route_id: r.dispatch_route_id, status: r.dispatch_status, route_status: r.dispatch_route_status ?? null, ring: r.ring, warnings: r.warnings ?? [],
      scheduled_date: r.dispatch_scheduled_date ?? null, window_start_at: r.window_start_at ?? null,
      offers_count: r.offers_count ?? 0, escalated_at: r.escalated_at, distance_km: r.distance_km,
    } : null,
    recorrido: r.route_id ? { route_id: r.route_id, type: r.route_type, status: r.route_status, started_at: r.route_started_at, completed_at: r.route_completed_at } : null,
    chofer: r.driver_id ? { driver_id: r.driver_id, username: r.driver_username, first_name: r.driver_first_name, last_name: r.driver_last_name } : null,
    hitos: {
      pickup_arrived_at: r.pickup_arrived_at, collected_at: r.collected_at, pickup_done_at: r.pickup_done_at,
      delivery_arrived_at: r.delivery_arrived_at, delivery_done_at: r.delivery_done_at,
    },
  };
}

// «hoy», «mañana» o «el 05/11»: el día de un programado, visto desde `fecha`.
function diaProgramado(r, fecha) {
  const d = r.dispatch_scheduled_date;
  if (!d) return "otro día";
  if (d === fecha) return "hoy";
  const manana = fecha ? new Date(Date.parse(`${fecha}T12:00:00Z`) + 864e5).toISOString().slice(0, 10) : null;
  return d === manana ? "mañana" : `el ${d.slice(8, 10)}/${d.slice(5, 7)}`;
}

const manualName = (r) => [r.manual_first_name, r.manual_last_name].filter(Boolean).join(" ") || r.manual_username || `chofer ${r.manual_driver_id}`;

const hhmm = (d, tz) => { try { const p = rules.localParts(d, tz); return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`; } catch { return ""; } };

// Por qué no hay chofer. Con despacho, lo dice el despacho. Sin despacho, el
// motivo se deduce con las reglas del automático (dispatchTurbo) en su mismo
// orden, pero con la configuración y los datos de AHORA, no los del alta:
// por eso se rotula «probable». Sin ubicación del comprador el automático
// igual despacha (avisa GEO_PENDING): no es un motivo.
function detalleSinChofer(r, ctx = {}) {
  if (!r.dispatch_status) {
    const { cfg, franja, tiendaOk, distanciaRegla, compra, tz } = ctx;
    const probable = (motivo) => `sin despacho automático, motivo probable: ${motivo}`;
    if (cfg && cfg.active === false) return probable("el módulo Turbo está apagado");
    if (!r.store_id || !tiendaOk) return probable("la tienda no tiene ubicación");
    if (!franja) return probable(`fuera de franja${compra ? ` (compró ${hhmm(compra, tz)})` : ""}`);
    if (cfg && distanciaRegla != null && distanciaRegla > Number(cfg.radius_km)) {
      return probable(`fuera del radio (${distanciaRegla} km, el radio es ${Number(cfg.radius_km)} km)`);
    }
    return "sin despacho automático (no corrió o el envío estaba en otro recorrido)";
  }
  if (r.dispatch_route_status === "CANCELLED") return "recorrido cancelado: hay que volver a despacharlo";
  const w = Array.isArray(r.warnings) ? r.warnings : [];
  if (r.dispatch_status === "OFFERING" && r.manual_driver_id) return `ofrecido a ${manualName(r)}, esperando que lo acepte`;
  if (r.dispatch_status === "OFFERING") return `ofreciendo · anillo ${r.ring ?? 1}${r.offers_count ? ` · ${r.offers_count} ofertas` : ""}`;
  if (r.dispatch_status === "ESCALATED") return `escalado${w.length ? `: ${w.map(warningLabel).join(", ")}` : ""}`;
  if (r.dispatch_status === "CANCELLED") return "despacho cancelado";
  if (r.dispatch_status === "ASSIGNED") return "asignado, recorrido sin chofer";
  return r.dispatch_status.toLowerCase();
}

// Los avisos del despacho (warnings) y los motivos de un salto (skipped).
const WARNING_LABEL = {
  GEO_PENDING: "sin ubicación del comprador", DEADLINE_PASSED: "entró vencido", NO_CANDIDATES: "sin choferes disponibles",
  NO_MORE_CANDIDATES: "se agotaron los choferes", RINGS_EXHAUSTED: "nadie contestó",
  FORCED: "forzado por el coordinador", MANUAL: "asignado a mano", OUT_OF_RADIUS: "fuera del radio",
  OUT_OF_WINDOW: "fuera de franja", DISABLED: "con el módulo Turbo apagado", UNASSIGNED: "le sacaron el chofer",
  DELIVERY_DELIVERED: "el envío figura entregado", DELIVERY_CANCELLED: "el envío figura cancelado",
  NOT_DISPATCHABLE: "ya no estaba para retirar en la tienda",
  MANUAL_DECLINED: "el chofer elegido no lo aceptó", MANUAL_EXPIRED: "al chofer elegido se le venció la oferta",
  RESCHEDULED: "Mercado Libre cambió la promesa",
  GEO_INVALID: "coordenadas del comprador imposibles", OLD_PURCHASE: "compra de un día anterior",
  STORE_NO_LOCATION: "la tienda no tiene ubicación", NOT_TURBO: "no es Turbo", CLOSED: "el envío ya está cerrado",
  ALREADY_DISPATCHED: "ya tenía despacho", ALREADY_ROUTED: "ya estaba en otro recorrido",
};
const warningLabel = (w) => WARNING_LABEL[w] ?? w;

// Sin despacho automático no hay deadline_at: se estima igual que lo haría el
// despacho (rules.todayDeadline): la promesa de ML de hoy si trae el fin; si
// no, la franja de la compra (la compra en ML o, si no hay, el alta en Lynx,
// como un Turbo de LightData). Si no hay ninguna de las dos, null.
function estimatedDeadline(r, windows, tz, now, promise = null) {
  const purchase = r.ml_created_at ? new Date(r.ml_created_at) : (r.fecha_wynflex ? new Date(r.fecha_wynflex) : null);
  if (!purchase) return null;
  try {
    const w = windows?.length ? rules.matchWindow(windows, purchase, tz) : null;
    return rules.todayDeadline(promise, w, purchase, now, tz)?.deadline ?? null;
  } catch { return null; }
}

function resumen(turbos, fecha = null) {
  const n = (estado) => turbos.filter((t) => t.estado === estado).length;
  return {
    total: turbos.length,
    sin_chofer: n("SIN_CHOFER"),
    programados: n("PROGRAMADO"),
    // Comprados en el día pero para hacer otro día: no son «del día».
    para_otro_dia: turbos.filter((t) => !t.terminal && fecha && t.despacho?.scheduled_date > fecha).length,
    con_chofer: n("CON_CHOFER"),
    en_camino: n("EN_CAMINO"),
    entregados: n("ENTREGADO"),
    no_entregados: n("NO_ENTREGADO"),
    en_custodia: n("EN_CUSTODIA"),
    cancelados: n("CANCELADO"),
    arrastrados: turbos.filter((t) => t.de_dias_anteriores).length,
    vencen_pronto: turbos.filter((t) => !t.terminal && t.seconds_to_deadline != null && t.seconds_to_deadline > 0 && t.seconds_to_deadline <= 1800).length,
    vencidos: turbos.filter((t) => !t.terminal && t.seconds_to_deadline != null && t.seconds_to_deadline <= 0).length,
  };
}

// Los Turbos de las tiendas de un vendedor que se hacen otro día (programados
// por la promesa de ML, con o sin chofer todavía): el aviso de su inicio
// para que no los entregue antes. Solo sus tiendas: sale del usuario de la
// sesión, nunca de un parámetro.
async function scheduledForSeller(db, userId, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const hoy = rules.localDateString(now, deps.tz);
  const { rows } = await db.query(
    `SELECT d.tracking, s.nombre_fantasia AS store_name, to_char(r.scheduled_date, 'YYYY-MM-DD') AS dia,
            td.window_start_at, td.deadline_at
       FROM public.seller_data sd
       JOIN public.seller_has_stores shs ON shs.seller_id = sd.id
       JOIN public.turbo_dispatches td ON td.store_id = shs.store_id
       JOIN public.routes r ON r.id = td.route_id
       JOIN public.deliveries d ON d.id = td.delivery_id
       LEFT JOIN public.store_data s ON s.id = td.store_id
      WHERE sd.user_id = $1 AND r.scheduled_date > $2::date
        AND td.status <> 'CANCELLED' AND r.status NOT IN ('CANCELLED','COMPLETED')
      ORDER BY r.scheduled_date, td.window_start_at NULLS LAST, td.route_id
      LIMIT 200`,
    [userId, hoy]
  );
  return rows.map((r) => ({
    tracking: r.tracking, store_name: r.store_name, dia: r.dia,
    desde: r.window_start_at ? hhmm(new Date(r.window_start_at), deps.tz) : null,
    hasta: r.deadline_at ? hhmm(new Date(r.deadline_at), deps.tz) : null,
  }));
}

module.exports = { listToday, decorate, ESTADOS, scheduledForSeller };
