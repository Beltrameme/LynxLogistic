// Tier de una tarifa por polígono: si el punto cae en un polígono de una
// zona vinculada a la tarifa, el tier es el de ese vínculo (tariff_zones).
// Si no cae en ninguno, decide el CP como siempre (lo hace quien llama).
//
// Lo usan el alta y la cotización (current/tariff.js) y las liquidaciones
// (legacy/liquidaciones/pricing.service.js, que es puro: recibe las filas ya
// cargadas y llama a indexByTariff / tierAt). Que se use o no lo decide la
// configuración (settingsService); acá solo se resuelve.
//
// Dentro de una tarifa, dos zonas de tiers distintos no pueden tener
// polígonos que se pisen (zoneService lo rechaza al guardar), así que el
// primer polígono que contiene el punto alcanza.

const polygon = require("./polygon");

// Polígonos de zonas vinculadas a tarifas. tariffId acota a una; tariffType
// ('STORE' | 'DRIVER') a las de ese tipo. point = { lat, lng } descarta en SQL
// por la caja (para el alta, que resuelve un solo envío).
async function loadTariffPolygons(db, { tariffId = null, tariffType = null, point = null } = {}) {
  const params = [tariffId, tariffType];
  let near = "";
  if (point) {
    params.push(point.lat, point.lng);
    near = "AND $3 BETWEEN p.min_lat AND p.max_lat AND $4 BETWEEN p.min_lng AND p.max_lng";
  }
  const { rows } = await db.query(
    `SELECT l.tariff_id::int AS tariff_id, l.tier, z.id::int AS zone_id, z.name AS zone_name, p.ring
       FROM public.tariff_zones l
       JOIN public.tariffs t ON t.id = l.tariff_id
       JOIN public.zones z ON z.id = l.zone_id
       JOIN public.zone_polygons p ON p.zone_id = l.zone_id
      WHERE ($1::int IS NULL OR l.tariff_id = $1::int)
        AND ($2::text IS NULL OR t.type = $2::text)
        ${near}
      ORDER BY l.tariff_id, l.zone_id, p.id`,
    params
  );
  return rows;
}

// Map tariff_id (string) → [{ tier, zone_id, zone_name, ring, box }].
function indexByTariff(rows = []) {
  const out = new Map();
  for (const r of rows) {
    const key = String(r.tariff_id);
    if (!out.has(key)) out.set(key, []);
    out.get(key).push({ tier: r.tier, zone_id: r.zone_id, zone_name: r.zone_name, ring: r.ring, box: polygon.bbox(r.ring) });
  }
  return out;
}

// { tier, zone_id, zone_name } del polígono que contiene el punto, o null.
function tierAt(list, lat, lng) {
  const pt = list?.length ? polygon.toPoint(lat, lng) : null;
  if (!pt) return null;
  const [a, b] = pt;
  for (const p of list) {
    const box = p.box ?? polygon.bbox(p.ring);
    if (a < box.minLat - 1e-9 || a > box.maxLat + 1e-9 || b < box.minLng - 1e-9 || b > box.maxLng + 1e-9) continue;
    if (polygon.containsPoint(p.ring, a, b)) return { tier: p.tier, zone_id: p.zone_id, zone_name: p.zone_name };
  }
  return null;
}

// Para un solo envío: tier de la tarifa en ese punto, o null.
async function tierForPoint(db, tariffId, lat, lng) {
  const pt = polygon.toPoint(lat, lng);
  if (!pt) return null;
  const point = { lat: pt[0], lng: pt[1] };
  const rows = await loadTariffPolygons(db, { tariffId, point });
  return tierAt(indexByTariff(rows).get(String(tariffId)), point.lat, point.lng);
}

module.exports = { loadTariffPolygons, indexByTariff, tierAt, tierForPoint };
