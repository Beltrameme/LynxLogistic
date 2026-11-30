// Turbo en vivo: todo lo que la pantalla del mapa necesita en una sola
// llamada, para refrescar cada diez segundos sin pegarle a cinco endpoints.
//
//   · las tiendas marcadas con envíos Turbo en su ficha (store_data.turbo_enabled,
//     con ubicación) y su estado de hoy: sin Turbo, con Turbo abierto, o
//     escalado (pasó a administración: nadie lo tomó o no hubo despacho
//     automático). Una tienda sin marcar a la que hoy le entró un Turbo sale
//     igual, con turbo_enabled en false, para que la pantalla la avise;
//   · los Turbos del día (mismas filas que /today);
//   · las ofertas recientes: a quién se le ofreció cada despacho y qué pasó;
//   · los choferes de Turbo con su última posición y qué están haciendo:
//     esperando, yendo a retirar o entregando;
//   · la configuración de anillos, para dibujarlos alrededor de la tienda;
//   · el plan guardado de cada grupo en curso (turbo_groups.plan): la hora
//     estimada y la holgura de cada entrega, y la peor de cada chofer. Se lee
//     lo guardado (lo recalcula el tick): el mapa no le consulta a Valhalla.

const today = require("./turboTodayService");
const cfgSvc = require("./turboConfigService");
const rules = require("./turboRules");
const loc = require("../driver/locationService");

const HORAS_POSICION = 12;

// La selfie que sale para el panel: la del Storage de la app o una imagen en
// línea chica, la misma regla con la que la dibuja (src/lib/selfie.ts). La
// carga el chofer y el servidor acepta cualquier texto: una URL de otro
// servidor no se mandaba a dibujar, pero viajaba igual en cada recarga.
const SELFIE_FIREBASE = "https://firebasestorage.googleapis.com/v0/b/lynx-mobile-7d96b.firebasestorage.app/";
const SELFIE_DATA_MAX = 300_000;
const selfieSegura = (s) => typeof s === "string"
  && (s.startsWith(SELFIE_FIREBASE) || (/^data:image\/(png|jpe?g|webp|gif);base64,/.test(s) && s.length <= SELFIE_DATA_MAX));

async function live(db, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const fecha = rules.localDateString(now, deps.tz);
  const [hoy, config, storesQ, offersQ, pickupsQ, switchesQ, drivers, gruposQ] = await Promise.all([
    today.listToday(db, {}, deps),
    cfgSvc.getConfig(db),
    db.query(
      `SELECT s.id::int AS id, s.nombre_fantasia AS name, s.direccion AS address, s.latitude AS lat, s.longitude AS lng, s.turbo_enabled
         FROM public.store_data s
        WHERE s.turbo_enabled AND s.active IS DISTINCT FROM false AND s.latitude IS NOT NULL AND s.longitude IS NOT NULL
        ORDER BY s.nombre_fantasia`
    ),
    db.query(
      `SELECT o.route_id::int AS route_id, td.delivery_id::int AS delivery_id, td.store_id::int AS store_id, o.driver_id::int AS driver_id,
              o.ring, o.source, o.response, o.offered_at, o.expires_at, o.responded_at, o.distance_km
         FROM public.route_offers o
         JOIN public.turbo_dispatches td ON td.route_id = o.route_id
         JOIN public.routes r ON r.id = td.route_id
        WHERE r.scheduled_date >= $1::date - 1 AND o.offered_at > $2::timestamptz - INTERVAL '30 minutes'
        ORDER BY o.offered_at DESC`,
      [fecha, now]
    ),
    db.query(
      `SELECT r.driver_id::int AS driver_id,
              bool_or(rs.type = 'PICKUP' AND rs.status IN ('PENDING','ARRIVED')) AS retiro_pendiente,
              count(DISTINCT r.id)::int AS turbos
         FROM public.routes r JOIN public.route_stops rs ON rs.route_id = r.id
        WHERE r.type = 'TURBO' AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS') AND r.driver_id IS NOT NULL
        GROUP BY r.driver_id`
    ),
    db.query(`SELECT username, turbo_active FROM legacy.driver_status`).catch(() => ({ rows: [] })),
    loc.lastPositions(db, { activeMinutes: HORAS_POSICION * 60, soloTurbo: true }),
    db.query(
      `SELECT g.id::int AS group_id, g.driver_id::int AS driver_id, g.plan, g.plan_at
         FROM public.turbo_groups g
        WHERE g.scheduled_date >= $1::date - 1
          AND EXISTS (SELECT 1 FROM public.routes r WHERE r.turbo_group_id = g.id AND r.driver_id = g.driver_id AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS'))`,
      [fecha]
    ),
  ]);

  // Plan por Turbo (su entrega) y por chofer (sus grupos y la peor holgura).
  const planTurbo = new Map();
  const planChofer = new Map();
  for (const g of gruposQ.rows) {
    const c = planChofer.get(g.driver_id) ?? { grupos: 0, holgura_min: null, estimado: false, calculado_at: null };
    c.grupos++;
    c.estimado = c.estimado || !!g.plan?.estimated;
    if (g.plan_at && (!c.calculado_at || new Date(g.plan_at) > new Date(c.calculado_at))) c.calculado_at = g.plan_at;
    for (const s of g.plan?.stops ?? []) {
      if (s.kind !== "DROPOFF" || !s.route_id) continue;
      planTurbo.set(s.route_id, { group_id: g.group_id, eta: s.eta ?? null, holgura_min: s.slack_minutes ?? null, estimado: !!g.plan?.estimated });
      if (s.slack_minutes != null && (c.holgura_min == null || s.slack_minutes < c.holgura_min)) c.holgura_min = s.slack_minutes;
    }
    planChofer.set(g.driver_id, c);
  }

  const retiro = new Map(pickupsQ.rows.map((r) => [r.driver_id, r]));
  const interruptor = new Map(switchesQ.rows.map((r) => [r.username, r.turbo_active === true]));
  const limite = now.getTime() - HORAS_POSICION * 3600_000;

  // Choferes de Turbo: habilitados o llevando uno, con posición de las últimas horas.
  const choferes = drivers
    .filter((d) => (d.turbo_enabled === true || d.turbo_route_id != null) && d.recorded_at && new Date(d.recorded_at).getTime() > limite)
    .map((d) => {
      const r = retiro.get(d.driver_id);
      const estado = d.turbo_route_id != null ? (r?.retiro_pendiente === false ? "ENTREGANDO" : "A_RETIRAR") : interruptor.get(d.username) ? "ESPERANDO" : "APAGADO";
      return {
        driver_id: d.driver_id, username: d.username, first_name: d.first_name, last_name: d.last_name, phone: d.phone ?? null,
        vehiculo: d.vehiculo, tipo: /moto|scooter|bici/i.test(String(d.vehiculo ?? "")) ? "moto" : "auto",
        lat: d.latitude, lng: d.longitude, recorded_at: d.recorded_at, source: d.source,
        turbo_enabled: d.turbo_enabled === true, turbo_active: interruptor.get(d.username) === true,
        turbo_route_id: d.turbo_route_id ?? null, turbos_abiertos: r?.turbos ?? 0, estado,
        plan: planChofer.get(d.driver_id) ?? null,
      };
    });

  // Estado de cada tienda según sus Turbos de hoy.
  const porTienda = new Map();
  for (const t of hoy.turbos) {
    if (!t.store_id) continue;
    const s = porTienda.get(t.store_id) ?? { total: 0, abiertos: 0, escalados: 0, ofreciendo: 0, entregados: 0, tienda: t.tienda, name: t.store_name };
    s.total++;
    if (t.estado === "ENTREGADO") s.entregados++;
    // Un programado (ML lo prometió para otro día) no es un Turbo en curso.
    if (t.estado === "PROGRAMADO") s.programados = (s.programados ?? 0) + 1;
    else if (!t.terminal) {
      s.abiertos++;
      if (t.estado === "SIN_CHOFER") {
        if (t.despacho?.status === "OFFERING") s.ofreciendo++; else s.escalados++;
      }
    }
    porTienda.set(t.store_id, s);
  }
  const stores = storesQ.rows.map((s) => ({ ...s, lat: Number(s.lat), lng: Number(s.lng) }));
  const ids = new Set(stores.map((s) => s.id));
  // Las que tienen un Turbo hoy y no vinieron en la lista: casi siempre sin
  // marcar, pero también puede ser una marcada y desactivada. La marca se lee
  // de la base para no avisar de más.
  const extra = [...porTienda].filter(([id, s]) => !ids.has(id) && s.tienda);
  const marcadas = new Set();
  if (extra.length) {
    const { rows } = await db.query(
      `SELECT id::int AS id FROM public.store_data WHERE turbo_enabled AND id = ANY($1::bigint[])`,
      [extra.map(([id]) => id)]
    );
    for (const r of rows) marcadas.add(r.id);
  }
  for (const [id, s] of extra) stores.push({ id, name: s.name ?? `tienda ${id}`, address: null, lat: s.tienda.lat, lng: s.tienda.lng, turbo_enabled: marcadas.has(id) });
  for (const s of stores) {
    const c = porTienda.get(s.id) ?? { total: 0, abiertos: 0, escalados: 0, ofreciendo: 0, entregados: 0 };
    s.turbos = { total: c.total, abiertos: c.abiertos, escalados: c.escalados, ofreciendo: c.ofreciendo, entregados: c.entregados, programados: c.programados ?? 0 };
    s.estado = c.escalados ? "ESCALADO" : c.abiertos ? "CON_TURBO" : "SIN_TURBO";
  }

  return {
    now: now.toISOString(),
    date: hoy.date,
    ultimo_dato_ml: hoy.ultimo_dato_ml,
    config: {
      rings: config.rings ?? [], store_driver_radius_km: config.store_driver_radius_km, position_max_age_minutes: config.position_max_age_minutes,
      // La vista que eligió el Administrador Total, la misma para todos.
      vista: { popup: config.vivo_popup, lista: config.vivo_lista },
    },
    stores,
    turbos: hoy.turbos.map((t) => ({ ...t, plan: (t.despacho && planTurbo.get(t.despacho.route_id)) || null })),
    resumen: hoy.resumen,
    offers: offersQ.rows,
    drivers: choferes,
  };
}

// El día de un chofer: quién es (foto, vehículo, teléfono), dónde está, qué
// Turbos lleva o llevó hoy con sus hitos, qué ofertas recibió y qué contestó,
// cuánto reportó el GPS y los últimos movimientos que registró.
async function driverDay(db, driverId, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const fecha = rules.localDateString(now, deps.tz);
  const { rows: dr } = await db.query(
    `SELECT d.id::int AS driver_id, u.username, u.first_name, u.last_name, u.phone, d.vehiculo, d.patente, d.turbo_enabled, d.active,
            de.selfie
       FROM public.driver_data d
       JOIN public.users u ON u.id = d.user_id
       LEFT JOIN public.driver_extra de ON de.driver_id = d.id
      WHERE d.id = $1`,
    [driverId]
  );
  const driver = dr[0];
  if (!driver) { const e = new Error("chofer inexistente"); e.statusCode = 404; throw e; }
  const sw = await db.query(`SELECT turbo_active FROM legacy.driver_status WHERE username = $1`, [driver.username]).catch(() => ({ rows: [] }));
  // Primero sus recorridos de hoy: los movimientos se buscan por esos ids (y
  // por actor), así la base puede usar un índice para cada lado del OR.
  const rutasQ = await db.query(
    `SELECT r.id::int AS id, r.type, r.status, r.started_at, r.completed_at, r.notes,
            (SELECT count(*)::int FROM public.route_stops rs WHERE rs.route_id = r.id) AS paradas
       FROM public.routes r WHERE r.driver_id = $1 AND r.scheduled_date = $2::date ORDER BY r.id`,
    [driverId, fecha]
  );

  const [posQ, ofertasQ, eventosQ, hoy, ultima] = await Promise.all([
    db.query(
      `WITH p AS (
         SELECT latitude, longitude, recorded_at,
                lag(latitude) OVER (ORDER BY recorded_at) AS plat, lag(longitude) OVER (ORDER BY recorded_at) AS plng
           FROM public.driver_positions WHERE driver_id = $1 AND recorded_at >= $2::date
       ), seg AS (
         SELECT recorded_at,
                CASE WHEN plat IS NULL THEN 0 ELSE 2 * 6371 * asin(sqrt(power(sin(radians(latitude - plat) / 2), 2)
                     + cos(radians(plat)) * cos(radians(latitude)) * power(sin(radians(longitude - plng) / 2), 2))) END AS km
           FROM p
       )
       SELECT count(*)::int AS n, min(recorded_at) AS primera, max(recorded_at) AS ultima,
              round(coalesce(sum(CASE WHEN km > 5 THEN 0 ELSE km END), 0)::numeric, 1) AS km
         FROM seg`,
      [driverId, fecha]
    ),
    db.query(
      `SELECT o.route_id::int AS route_id, o.ring, o.source, o.response, o.offered_at, o.expires_at, o.responded_at, o.distance_km,
              td.delivery_id::int AS delivery_id, s.nombre_fantasia AS store_name, d.nombre_destinatario
         FROM public.route_offers o
         JOIN public.turbo_dispatches td ON td.route_id = o.route_id
         JOIN public.routes r ON r.id = o.route_id
         LEFT JOIN public.store_data s ON s.id = td.store_id
         LEFT JOIN public.deliveries d ON d.id = td.delivery_id
        WHERE o.driver_id = $1 AND r.scheduled_date = $2::date
        ORDER BY o.offered_at DESC`,
      [driverId, fecha]
    ),
    db.query(
      `SELECT e.at, e.from_status, e.to_status, e.source, e.notes, e.route_id::int AS route_id,
              d.tracking, d.nombre_destinatario, d.nombre_fantasia AS store_name
         FROM public.delivery_ops_events e
         JOIN public.deliveries d ON d.id = e.delivery_id
        WHERE e.at >= $3::date - INTERVAL '12 hours'
          AND (e.actor = $1 OR e.route_id = ANY($2::bigint[]))
        ORDER BY e.at DESC LIMIT 40`,
      [driver.username, rutasQ.rows.map((r) => r.id), fecha]
    ),
    today.listToday(db, { driverId: Number(driverId) }, deps),
    loc.lastPositionOf(db, driverId),
  ]);

  const turbos = hoy.turbos.filter((t) => t.chofer?.driver_id === Number(driverId));
  const ofertas = ofertasQ.rows;
  const n = (resp) => ofertas.filter((o) => o.response === resp).length;
  return {
    driver: {
      ...driver,
      selfie: selfieSegura(driver.selfie) ? driver.selfie : null,
      turbo_active: sw.rows[0]?.turbo_active === true,
      tipo: /moto|scooter|bici/i.test(String(driver.vehiculo ?? "")) ? "moto" : "auto",
    },
    posicion: ultima ?? null,
    posiciones: posQ.rows[0] ?? { n: 0, primera: null, ultima: null, km: 0 },
    recorridos: rutasQ.rows,
    turbos,
    ofertas,
    resumen_ofertas: { total: ofertas.length, aceptadas: n("ACCEPTED"), rechazadas: n("DECLINED"), sin_respuesta: n("EXPIRED") + ofertas.filter((o) => !o.response).length, superadas: n("SUPERSEDED") },
    eventos: eventosQ.rows,
  };
}

module.exports = { live, driverDay };
