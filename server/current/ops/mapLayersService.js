// Capas del mapa de choferes en vivo (estilo My Maps: se prenden y apagan en
// la pantalla). Todo lo que tiene ubicación en el sistema, en una sola
// lectura: tiendas, depósitos, zonas y las paradas de los recorridos de un
// día. Los domicilios de los choferes van aparte (/v2/driver-home), porque
// son datos personales y piden otro permiso.

const { parseDay } = require("../../utils/http");

// Resultado de un envío que hace que la parada se vea «con problema».
const PROBLEMAS = ["NOT_READY", "NOT_DELIVERED", "RETURNED"];

async function stores(db) {
  const { rows } = await db.query(
    `SELECT id::int AS id, nombre_fantasia AS name, direccion AS address, latitude, longitude
       FROM public.store_data
      WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND active IS DISTINCT FROM false
      ORDER BY nombre_fantasia`
  );
  return rows;
}

async function warehouses(db) {
  const { rows } = await db.query(
    `SELECT id::int AS id, name, type, address, latitude, longitude
       FROM public.warehouses
      WHERE latitude IS NOT NULL AND longitude IS NOT NULL AND active
      ORDER BY name`
  );
  return rows;
}

async function zones(db) {
  const { rows } = await db.query(
    `SELECT z.id::int AS id, z.name, COALESCE(json_agg(p.ring ORDER BY p.id), '[]') AS rings
       FROM public.zones z
       JOIN public.zone_polygons p ON p.zone_id = z.id
      GROUP BY z.id, z.name
      ORDER BY z.name`
  );
  return rows;
}

// Paradas de los recorridos del día (sin los cancelados). La ubicación de la
// colecta es la congelada en la parada; si no la tiene, la actual de la tienda
// o del depósito. La de la entrega, la del destino.
async function stops(db, date) {
  const { rows } = await db.query(
    `SELECT rs.id::int AS id, rs.route_id::int AS route_id, r.type AS route_type, r.status AS route_status,
            rs.sequence, rs.type, rs.status, rs.completed_at,
            r.driver_id::int AS driver_id, p.store_id::int AS store_id,
            NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS driver_name, u.username AS driver_username,
            CASE WHEN rs.type = 'PICKUP' THEN COALESCE(s.nombre_fantasia, w.name) ELSE o.receiver_name END AS label,
            CASE WHEN rs.type = 'PICKUP' THEN COALESCE(p.address_snapshot, s.direccion, w.address) ELSE o.address END AS address,
            CASE WHEN rs.type = 'PICKUP' THEN COALESCE(p.latitude_snapshot, s.latitude, w.latitude) ELSE o.latitude END AS latitude,
            CASE WHEN rs.type = 'PICKUP' THEN COALESCE(p.longitude_snapshot, s.longitude, w.longitude) ELSE o.longitude END AS longitude,
            (SELECT COUNT(*)::int FROM public.route_stop_deliveries d WHERE d.route_stop_id = rs.id) AS packages,
            (SELECT COUNT(*)::int FROM public.route_stop_deliveries d
              WHERE d.route_stop_id = rs.id AND d.outcome = ANY($2)) AS problems
       FROM public.routes r
       JOIN public.route_stops rs ON rs.route_id = r.id
       LEFT JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
       LEFT JOIN public.store_data s ON s.id = p.store_id
       LEFT JOIN public.warehouses w ON w.id = p.warehouse_id
       LEFT JOIN public.route_stop_dropoffs o ON o.route_stop_id = rs.id
       LEFT JOIN public.driver_data dd ON dd.id = r.driver_id
       LEFT JOIN public.users u ON u.id = dd.user_id
      WHERE r.scheduled_date = $1 AND r.status <> 'CANCELLED'
      ORDER BY rs.route_id, rs.sequence`,
    [date, PROBLEMAS]
  );
  return rows.map((s) => ({ ...s, state: stopState(s) }));
}

// Lo que el despachante quiere distinguir: falta, hecha, o algo salió mal.
function stopState(s) {
  if (s.status === "SKIPPED" || s.problems > 0) return "PROBLEM";
  if (s.status === "DONE") return "DONE";
  return "PENDING";
}

async function mapLayers(db, date) {
  // 2026-02-31 pasa el formato (y new Date lo corre al 3 de marzo): el router
  // ya lo frena con un 400; esto es por si se llama de otro lado.
  if (!parseDay(date)) throw new Error("fecha inválida");
  const [st, wh, zn, sp] = await Promise.all([stores(db), warehouses(db), zones(db), stops(db, date)]);
  return { date, stores: st, warehouses: wh, zones: zn, stops: sp };
}

module.exports = { mapLayers, stopState };
