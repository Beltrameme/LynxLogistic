// Chofer sugerido para un reparto, a partir de los choferes habituales de las
// zonas y/o estanterías (zones/driverLinks.js). Nunca asigna: el panel lo
// muestra y lo preselecciona, y la asignación sigue siendo PUT /v2/routes/:id/driver.
//
// Lo prende y lo configura Sistema → Zonas → Configuración:
//   driver_mode  off      no se sugiere nada
//                suggest  se sugiere al armar / asignar el reparto
//                drafts   además, «Armar borradores»: un reparto PLANNED por
//                         chofer sugerido con los envíos listos para salir
//                         (sin chofer asignado, sin avisar a nadie)
//   driver_link  de dónde sale el chofer de cada envío:
//                zone (su zona) · shelf (su estantería) · zone_first /
//                shelf_first (las dos; la primera manda si tiene choferes)
//
// La zona de un envío sigue la misma regla que el sorteo de estanterías: si
// tiene coordenadas y cae en el polígono de alguna zona, esa (o esas); si no,
// las zonas que tienen su CP. Con varios depósitos, solo cuentan las zonas
// del depósito del envío (vinculadas a alguna de sus estanterías) y las que
// no están vinculadas a ninguna: polígonos de depósitos distintos se pueden
// pisar, y el chofer de otro depósito no es candidato.

const polygon = require("../zones/polygon");
const zoneSettings = require("../zones/settingsService");
const routes = require("./routeService");
const shelves = require("../warehouse/shelfService");
const { RouteError } = routes;

const driverName = (d) => [d.first_name, d.last_name].filter(Boolean).join(" ").trim() || d.username || `Chofer ${d.driver_id}`;

// Map zone_id → Set(warehouse_id) de las zonas vinculadas a estanterías.
async function zoneWarehouses(db) {
  const { rows } = await db.query(
    `SELECT l.zone_id::int AS zone_id, s.warehouse_id::int AS warehouse_id
       FROM public.warehouse_shelf_zones l JOIN public.warehouse_shelves s ON s.id = l.shelf_id`
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.zone_id)) out.set(r.zone_id, new Set());
    out.get(r.zone_id).add(r.warehouse_id);
  }
  return out;
}

// Map delivery_id → [{ zone_id, name }].
// deliveries: [{ id, lat, lng, postal_code_norm, warehouse_id? }].
async function zonesOf(db, deliveries) {
  const out = new Map(deliveries.map((d) => [d.id, []]));
  if (!deliveries.length) return out;
  const byWarehouse = await zoneWarehouses(db);
  const allowed = (zoneId, d) => d.warehouse_id == null || !byWarehouse.has(zoneId) || byWarehouse.get(zoneId).has(d.warehouse_id);
  const located = deliveries.filter((d) => polygon.validPoint(d.lat, d.lng));
  const polys = located.length
    ? (await db.query(
        `SELECT z.id::int AS zone_id, z.name, p.ring, p.min_lat, p.max_lat, p.min_lng, p.max_lng
           FROM public.zone_polygons p JOIN public.zones z ON z.id = p.zone_id ORDER BY z.id, p.id`
      )).rows
    : [];
  for (const d of located) {
    const [lat, lng] = polygon.toPoint(d.lat, d.lng);
    const hits = out.get(d.id);
    for (const p of polys) {
      if (lat < p.min_lat || lat > p.max_lat || lng < p.min_lng || lng > p.max_lng) continue;
      if (hits.some((h) => h.zone_id === p.zone_id) || !allowed(p.zone_id, d)) continue;
      if (polygon.containsPoint(p.ring, lat, lng)) hits.push({ zone_id: p.zone_id, name: p.name });
    }
  }
  const byCp = deliveries.filter((d) => !out.get(d.id).length && d.postal_code_norm);
  if (byCp.length) {
    const { rows } = await db.query(
      `SELECT trim(p.postal_code) AS postal_code, z.id::int AS zone_id, z.name
         FROM public.zone_postal_codes p JOIN public.zones z ON z.id = p.zone_id
        WHERE p.postal_code = ANY($1::char(4)[]) ORDER BY z.id`,
      [[...new Set(byCp.map((d) => String(d.postal_code_norm).trim()))]]
    );
    for (const d of byCp) {
      const cp = String(d.postal_code_norm).trim();
      out.get(d.id).push(...rows.filter((r) => r.postal_code === cp && allowed(r.zone_id, d)).map((r) => ({ zone_id: r.zone_id, name: r.name })));
    }
  }
  return out;
}

async function driversBy(db, table, key, ids) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT l.${key}::int AS owner, d.id::int AS driver_id, u.username, u.first_name, u.last_name
       FROM public.${table} l
       JOIN public.driver_data d ON d.id = l.driver_id JOIN public.users u ON u.id = d.user_id
      WHERE l.${key} = ANY($1::int[]) AND d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false`,
    [ids]
  );
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.owner)) out.set(r.owner, []);
    out.get(r.owner).push(r);
  }
  return out;
}

// Candidatos de cada envío según driver_link. Devuelve
// Map delivery_id → [{ driver, via }] (via = «zona X» / «estantería Y»).
async function candidatesFor(db, deliveries, link) {
  const zones = await zonesOf(db, deliveries);
  const zoneIds = [...new Set([...zones.values()].flat().map((z) => z.zone_id))];
  const shelfIds = [...new Set(deliveries.map((d) => d.shelf_id).filter((s) => s != null))];
  const byZone = await driversBy(db, "zone_drivers", "zone_id", zoneIds);
  const byShelf = await driversBy(db, "warehouse_shelf_drivers", "shelf_id", shelfIds);

  const out = new Map();
  for (const d of deliveries) {
    const fromZones = zones.get(d.id).flatMap((z) => (byZone.get(z.zone_id) ?? []).map((driver) => ({ driver, via: `zona ${z.name}` })));
    const fromShelf = d.shelf_id != null ? (byShelf.get(d.shelf_id) ?? []).map((driver) => ({ driver, via: `estantería ${d.shelf_code ?? d.shelf_id}` })) : [];
    let list;
    if (link === "shelf") list = fromShelf;
    else if (link === "zone_first") list = fromZones.length ? fromZones : fromShelf;
    else if (link === "shelf_first") list = fromShelf.length ? fromShelf : fromZones;
    else list = fromZones;
    out.set(d.id, list);
  }
  return out;
}

// Ranking: un voto por envío para cada chofer candidato.
function rank(candidates) {
  const tally = new Map();
  for (const list of candidates.values()) {
    const seen = new Set();
    for (const { driver, via } of list) {
      const t = tally.get(driver.driver_id) ?? { driver_id: driver.driver_id, name: driverName(driver), username: driver.username, count: 0, via: [] };
      if (!seen.has(driver.driver_id)) { t.count += 1; seen.add(driver.driver_id); }
      if (!t.via.includes(via)) t.via.push(via);
      tally.set(driver.driver_id, t);
    }
  }
  return [...tally.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.driver_id - b.driver_id);
}

const DELIVERY_FIELDS = `d.id::int AS id, d.delivery_latitude AS lat, d.delivery_longitude AS lng, d.postal_code_norm,
            ds.shelf_id::int AS shelf_id, sh.code AS shelf_code, sh.warehouse_id::int AS warehouse_id`;

async function suggestForRoute(db, routeId) {
  const settings = await zoneSettings.getSettings(db);
  const base = { mode: settings.driver_mode, link: settings.driver_link };
  const route = (await db.query(`SELECT id, type FROM public.routes WHERE id = $1`, [routeId])).rows[0];
  if (!route) throw new RouteError("Recorrido inexistente", 404);
  if (settings.driver_mode === "off" || route.type !== "DELIVERY") return { ...base, total: 0, without_driver: 0, drivers: [] };
  const { rows } = await db.query(
    `SELECT ${DELIVERY_FIELDS}
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
      WHERE rs.route_id = $1 AND rs.type = 'DELIVERY'`,
    [routeId]
  );
  const candidates = await candidatesFor(db, rows, settings.driver_link);
  return {
    ...base,
    total: rows.length,
    without_driver: [...candidates.values()].filter((l) => !l.length).length,
    drivers: rank(candidates),
  };
}

// Reparte cada envío al chofer candidato con más envíos en total (así no se
// parte un barrio entre dos choferes que lo comparten).
function groupByDriver(deliveries, candidates) {
  const ranking = rank(candidates);
  const order = new Map(ranking.map((r, i) => [r.driver_id, i]));
  const groups = new Map();
  const without = [];
  for (const d of deliveries) {
    const list = candidates.get(d.id);
    if (!list.length) { without.push(d.id); continue; }
    const best = list.reduce((a, b) => (order.get(b.driver.driver_id) < order.get(a.driver.driver_id) ? b : a));
    const r = ranking[order.get(best.driver.driver_id)];
    if (!groups.has(r.driver_id)) groups.set(r.driver_id, { driver: r, via: new Set(), deliveries: [] });
    const g = groups.get(r.driver_id);
    g.deliveries.push(d);
    for (const c of list) if (c.driver.driver_id === r.driver_id) g.via.add(c.via);
  }
  return { groups: [...groups.values()], without };
}

// Un reparto PLANNED por chofer sugerido con lo que está en las estanterías
// del depósito y listo para salir (lo mismo que ofrece «Nuevo recorrido» al
// elegir una estantería). «Sin clasificar» no entra: eso lo revisa alguien.
// Sin chofer asignado y sin avisar: alguien los revisa, asigna y larga. Lo
// que ya está en un recorrido abierto no entra, así que repetirlo solo arma
// lo nuevo. Sin warehouse_id, el depósito principal (y es el destino del
// reparto si es un Crossdock).
async function buildDrafts(db, { scheduled_date, warehouse_id = null, actor = null } = {}) {
  const settings = await zoneSettings.getSettings(db);
  if (settings.driver_mode !== "drafts") {
    throw new RouteError("Los borradores por zona están apagados (Sistema → Zonas → Configuración → Chofer por zona).", 409);
  }
  const wid = warehouse_id ?? (await shelves.defaultWarehouseId(db));
  // Destino del reparto: el depósito, si es un Crossdock (createRoute no acepta otro).
  const { rows: wh } = await db.query(`SELECT type FROM public.warehouses WHERE id = $1 AND active`, [wid]);
  const destination = wh[0]?.type === "CROSSDOCK" ? wid : null;
  const { rows: shelfRows } = await db.query(
    `SELECT id::int AS id FROM public.warehouse_shelves WHERE warehouse_id = $1 AND active AND NOT unclassified ORDER BY sort_order, code`,
    [wid]
  );
  const attachable = [];
  for (const s of shelfRows) attachable.push(...(await routes.attachableDeliveries(db, "DELIVERY", { limit: 1000, shelfId: s.id })));
  if (!attachable.length) return { created: [], without_driver: 0, total: 0 };
  const { rows } = await db.query(
    `SELECT ${DELIVERY_FIELDS}, d.direccion, d.codigo_postal
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
      WHERE d.id = ANY($1::bigint[]) ORDER BY d.postal_code_norm NULLS LAST, d.id`,
    [attachable.map((a) => a.id)]
  );
  const candidates = await candidatesFor(db, rows, settings.driver_link);
  const { groups, without } = groupByDriver(rows, candidates);

  const created = [];
  for (const g of groups) {
    // Una parada por domicilio, igual que el armado a mano.
    const byAddress = new Map();
    for (const d of g.deliveries) {
      const k = `${String(d.direccion ?? "").trim().toLowerCase()}|${d.codigo_postal ?? ""}`;
      byAddress.set(k, [...(byAddress.get(k) ?? []), d.id]);
    }
    const via = [...g.via].join(", ");
    const route = await routes.createRoute(db, {
      type: "DELIVERY", warehouse_id: destination, scheduled_date,
      notes: `Borrador por zona. Chofer sugerido: ${g.driver.name} (${via}).`,
      created_by: actor,
      stops: [...byAddress.values()].map((ids) => ({ type: "DELIVERY", delivery_ids: ids })),
    });
    created.push({ route_id: route.id, driver_id: g.driver.driver_id, driver: g.driver.name, deliveries: g.deliveries.length, via });
  }
  return { created, without_driver: without.length, total: rows.length };
}

module.exports = { zonesOf, candidatesFor, rank, groupByDriver, suggestForRoute, buildDrafts };
