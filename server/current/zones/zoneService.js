// Zonas de códigos postales: un nombre con su lista de CP que se VINCULA a
// estanterías y a tarifas, para no escribir los CP a mano en cada una.
//
// Cómo funciona el vínculo (conviene no perderlo de vista):
//
//   · Los mapas de siempre (warehouse_shelf_postal_codes y
//     tariff_postal_codes) siguen siendo lo único que leen el sorteo del
//     bulto y el precio. La zona se MATERIALIZA ahí: cada fila lleva zone_id
//     (de qué zona vino) o NULL (cargada a mano).
//   · Un CP de una zona vinculada lo maneja la zona: si ya estaba cargado a
//     mano en esa estantería/tarifa, la zona lo adopta; a mano no se puede
//     editar mientras la zona esté vinculada. Desvincular la zona saca sus CP.
//   · Editar una zona vuelve a sincronizar todo lo vinculado, en la misma
//     transacción: si algo choca, no se guarda nada.
//   · Choques que se rechazan (en vez de resolverse solos): un CP que dos
//     zonas mandan a estanterías distintas del mismo depósito, o a tiers
//     distintos de la misma tarifa.
//   · La zona también puede tener polígonos dibujados en el mapa (con CP, sin
//     CP o las dos cosas). Esos no se materializan: el sorteo los lee de
//     zone_polygons y, si el bulto tiene coordenadas y cae adentro, gana el
//     polígono sobre el CP. Dentro de un depósito, dos estanterías no pueden
//     tener polígonos que se pisen (se rechaza al guardar, igual que un CP).
//   · En las tarifas, el polígono cuenta solo si la configuración lo pide
//     (settingsService; tariffPolygons resuelve el tier). Igual se controla
//     siempre que, dentro de una tarifa, dos zonas de tiers distintos no
//     tengan polígonos que se pisen: así prenderlo nunca encuentra un choque.
//   · La zona puede tener choferes habituales (driverLinks): solo sugieren.
//
// Recibe un `db` con .query(); lo que escribe espera transacción abierta.

const geo = require("../delivery/geoService");
const polygon = require("./polygon");
const driverLinks = require("./driverLinks");

const TIERS = ["CABA", "GBA1", "GBA2", "GBA3"];

class ZoneError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.name = "ZoneError";
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

/* ---------- reglas puras ---------- */

// Lista de CP pegada de una planilla. Además de lo que acepta la estantería
// (comas, espacios, saltos de línea, CPA), acepta rangos «1602-1609»: el
// rango se resuelve contra el catálogo (solo los CP que existen en él).
function parseZoneCodes(input) {
  const raw = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  const codes = [];
  const ranges = [];
  const invalid = [];
  for (const item of raw) {
    const s = String(item ?? "").trim();
    if (!s) continue;
    const r = s.match(/^(\d{4})-(\d{4})$/);
    if (r) {
      if (r[1] > r[2]) invalid.push(s);
      else ranges.push([r[1], r[2]]);
      continue;
    }
    const norm = geo.normalizePostalCode(s);
    if (!norm) invalid.push(s);
    else if (!codes.includes(norm)) codes.push(norm);
  }
  return { codes, ranges, invalid };
}

const trimCode = (c) => String(c).trim();
const sortCodes = (list) => [...new Set(list.map(trimCode))].sort();

/* ---------- zonas ---------- */

async function getZoneRow(db, zoneId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, name, description, created_by, created_at, updated_at FROM public.zones WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [zoneId]
  );
  if (!rows.length) throw new ZoneError(`zona ${zoneId} inexistente`, 404);
  return rows[0];
}

async function zoneCodes(db, zoneId) {
  const { rows } = await db.query(`SELECT postal_code FROM public.zone_postal_codes WHERE zone_id = $1 ORDER BY postal_code`, [zoneId]);
  return rows.map((r) => trimCode(r.postal_code));
}

async function zoneLinks(db, zoneId) {
  const shelves = await db.query(
    `SELECT s.id::int AS shelf_id, s.code, s.name, s.warehouse_id::int AS warehouse_id
       FROM public.warehouse_shelf_zones l JOIN public.warehouse_shelves s ON s.id = l.shelf_id
      WHERE l.zone_id = $1 ORDER BY s.sort_order, s.code`,
    [zoneId]
  );
  const tariffs = await db.query(
    `SELECT t.id::int AS tariff_id, t.name, t.type, l.tier
       FROM public.tariff_zones l JOIN public.tariffs t ON t.id = l.tariff_id
      WHERE l.zone_id = $1 ORDER BY t.name, t.id`,
    [zoneId]
  );
  return { shelves: shelves.rows, tariffs: tariffs.rows };
}

async function listZones(db) {
  const { rows } = await db.query(
    `SELECT z.id::int AS id, z.name, z.description, z.updated_at,
            (SELECT count(*)::int FROM public.zone_postal_codes p WHERE p.zone_id = z.id) AS codes_count,
            (SELECT count(*)::int FROM public.zone_polygons g WHERE g.zone_id = z.id) AS polygons_count,
            (SELECT count(*)::int FROM public.warehouse_shelf_zones l WHERE l.zone_id = z.id) AS shelves_count,
            (SELECT count(*)::int FROM public.tariff_zones l WHERE l.zone_id = z.id) AS tariffs_count,
            (SELECT count(*)::int FROM public.zone_drivers l WHERE l.zone_id = z.id) AS drivers_count
       FROM public.zones z
      ORDER BY lower(z.name)`
  );
  return rows;
}

async function getZone(db, zoneId) {
  const zone = await getZoneRow(db, zoneId);
  return {
    ...zone, codes: await zoneCodes(db, zoneId), polygons: await zonePolygons(db, zoneId),
    drivers: await driverLinks.zoneDrivers(db, zoneId), links: await zoneLinks(db, zoneId),
  };
}

/* ---------- polígonos ---------- */

async function zonePolygons(db, zoneId) {
  const { rows } = await db.query(`SELECT ring FROM public.zone_polygons WHERE zone_id = $1 ORDER BY id`, [zoneId]);
  return rows.map((r) => r.ring);
}

// Tope por zona: el chequeo de superposición compara todos los pares y corre
// en el mismo proceso que el escáner; una zona con cientos de polígonos lo
// trabaría. 50 alcanza de sobra para cualquier zona real.
const MAX_POLYGONS_PER_ZONE = 50;

// Lo que manda el panel: una lista de anillos [[lat, lng], ...].
function parsePolygons(input) {
  if (!Array.isArray(input)) throw new ZoneError("polygons debe ser una lista de polígonos");
  if (input.length > MAX_POLYGONS_PER_ZONE) throw new ZoneError(`Una zona puede tener hasta ${MAX_POLYGONS_PER_ZONE} polígonos`);
  try {
    return input.map((ring, i) => polygon.normalizeRing(ring, input.length > 1 ? `el polígono ${i + 1}` : "el polígono"));
  } catch (err) {
    if (err instanceof polygon.PolygonError) throw new ZoneError(err.message);
    throw err;
  }
}

async function writePolygons(db, zoneId, rings) {
  await db.query(`DELETE FROM public.zone_polygons WHERE zone_id = $1`, [zoneId]);
  for (const ring of rings) {
    const b = polygon.bbox(ring);
    await db.query(
      `INSERT INTO public.zone_polygons (zone_id, ring, min_lat, max_lat, min_lng, max_lng) VALUES ($1, $2::jsonb, $3, $4, $5, $6)`,
      [zoneId, JSON.stringify(ring), b.minLat, b.maxLat, b.minLng, b.maxLng]
    );
  }
}

// Todos los polígonos con dónde están vinculados: el mapa del panel los
// muestra de fondo (y para pegar los bordes) mientras se dibuja una zona.
async function allPolygons(db) {
  const { rows } = await db.query(
    `SELECT z.id::int AS zone_id, z.name, p.ring,
            COALESCE((SELECT json_agg(json_build_object('shelf_id', s.id, 'code', s.code, 'warehouse_id', s.warehouse_id, 'warehouse', w.name) ORDER BY w.name, s.code)
                        FROM public.warehouse_shelf_zones l
                        JOIN public.warehouse_shelves s ON s.id = l.shelf_id
                        JOIN public.warehouses w ON w.id = s.warehouse_id
                       WHERE l.zone_id = z.id), '[]') AS shelves,
            COALESCE((SELECT json_agg(json_build_object('tariff_id', t.id, 'name', t.name, 'type', t.type, 'tier', l.tier) ORDER BY t.name, t.id)
                        FROM public.tariff_zones l JOIN public.tariffs t ON t.id = l.tariff_id
                       WHERE l.zone_id = z.id), '[]') AS tariffs
       FROM public.zone_polygons p JOIN public.zones z ON z.id = p.zone_id
      ORDER BY lower(z.name), p.id`
  );
  return rows;
}

// Dentro de cada depósito, cada punto va a una sola estantería: dos
// polígonos de estanterías distintas no se pueden pisar. Se controla después
// de escribir, en la misma transacción (si choca, no se guarda nada).
// El chequeo es después de escribir: dos admins guardando a la vez no verían
// lo del otro (sin commitear) y los dos pasarían. Con este lock el segundo
// espera a que el primero termine y su chequeo ya ve lo commiteado.
const OVERLAP_LOCK = "zone_polygons_overlap";
const lockOverlap = (db) => db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [OVERLAP_LOCK]);

async function assertNoPolygonOverlap(db, warehouseIds) {
  const ids = [...new Set(warehouseIds)];
  if (!ids.length) return;
  await lockOverlap(db);
  const { rows } = await db.query(
    `SELECT s.id::int AS shelf_id, s.code AS shelf_code, s.warehouse_id::int AS warehouse_id, w.name AS warehouse,
            z.id::int AS zone_id, z.name AS zone_name, p.ring
       FROM public.warehouse_shelf_zones l
       JOIN public.warehouse_shelves s ON s.id = l.shelf_id
       JOIN public.warehouses w ON w.id = s.warehouse_id
       JOIN public.zones z ON z.id = l.zone_id
       JOIN public.zone_polygons p ON p.zone_id = l.zone_id
      WHERE s.warehouse_id = ANY($1::int[])
      ORDER BY s.warehouse_id, s.sort_order, s.id, p.id`,
    [ids]
  );
  const overlaps = [];
  const seen = new Set();
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a.warehouse_id !== b.warehouse_id || a.shelf_id === b.shelf_id) continue;
      const key = [a.warehouse_id, a.shelf_id, a.zone_id, b.shelf_id, b.zone_id].join(":");
      if (seen.has(key) || !polygon.ringsOverlap(a.ring, b.ring)) continue;
      seen.add(key);
      overlaps.push({
        warehouse: a.warehouse,
        a: { zone: a.zone_name, shelf: a.shelf_code },
        b: { zone: b.zone_name, shelf: b.shelf_code },
      });
    }
  }
  if (overlaps.length) {
    const list = overlaps.map((o) => `zona «${o.a.zone}» (${o.a.shelf}) con zona «${o.b.zone}» (${o.b.shelf}) en ${o.warehouse}`);
    throw new ZoneError(
      `Se pisan polígonos de estanterías distintas del mismo depósito: ${list.join("; ")}. Dentro de un depósito, cada punto va a una sola estantería.`,
      409, { overlaps }
    );
  }
}

// Dentro de una tarifa, cada punto tiene un solo tier: dos zonas vinculadas
// con tiers distintos no pueden tener polígonos que se pisen (con el mismo
// tier da igual). Mismo momento que el de las estanterías: después de
// escribir, en la misma transacción.
async function assertNoTariffPolygonOverlap(db, tariffIds) {
  const ids = [...new Set(tariffIds)];
  if (!ids.length) return;
  await lockOverlap(db);
  const { rows } = await db.query(
    `SELECT t.id::int AS tariff_id, t.name AS tariff, l.tier, z.id::int AS zone_id, z.name AS zone_name, p.ring
       FROM public.tariff_zones l
       JOIN public.tariffs t ON t.id = l.tariff_id
       JOIN public.zones z ON z.id = l.zone_id
       JOIN public.zone_polygons p ON p.zone_id = l.zone_id
      WHERE l.tariff_id = ANY($1::int[])
      ORDER BY t.id, l.tier, z.id, p.id`,
    [ids]
  );
  const overlaps = [];
  const seen = new Set();
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (a.tariff_id !== b.tariff_id || a.tier === b.tier) continue;
      const key = [a.tariff_id, a.zone_id, b.zone_id].join(":");
      if (seen.has(key) || !polygon.ringsOverlap(a.ring, b.ring)) continue;
      seen.add(key);
      overlaps.push({ tariff: a.tariff ?? `Tarifa ${a.tariff_id}`, a: { zone: a.zone_name, tier: a.tier }, b: { zone: b.zone_name, tier: b.tier } });
    }
  }
  if (overlaps.length) {
    const list = overlaps.map((o) => `zona «${o.a.zone}» (${o.a.tier}) con zona «${o.b.zone}» (${o.b.tier}) en ${o.tariff}`);
    throw new ZoneError(
      `Se pisan polígonos de tiers distintos de la misma tarifa: ${list.join("; ")}. Dentro de una tarifa, cada punto tiene un solo tier.`,
      409, { overlaps }
    );
  }
}

async function linkedTariffIds(db, zoneId) {
  const { rows } = await db.query(`SELECT DISTINCT tariff_id::int AS id FROM public.tariff_zones WHERE zone_id = $1`, [zoneId]);
  return rows.map((r) => r.id);
}

async function linkedWarehouseIds(db, zoneId) {
  const { rows } = await db.query(
    `SELECT DISTINCT s.warehouse_id::int AS id FROM public.warehouse_shelf_zones l JOIN public.warehouse_shelves s ON s.id = l.shelf_id WHERE l.zone_id = $1`,
    [zoneId]
  );
  return rows.map((r) => r.id);
}

// Resuelve lo pegado a una lista de CP del catálogo. Los que no están en el
// catálogo se rechazan salvo add_missing (mismo criterio que la estantería).
async function resolveCodes(db, input, { addMissing = false } = {}) {
  const { codes, ranges, invalid } = parseZoneCodes(input);
  const all = [...codes];
  const emptyRanges = [];
  for (const [from, to] of ranges) {
    const { rows } = await db.query(
      `SELECT code FROM public.postal_codes WHERE code BETWEEN $1 AND $2 ORDER BY code`,
      [from, to]
    );
    if (!rows.length) emptyRanges.push(`${from}-${to}`);
    for (const r of rows) if (!all.includes(trimCode(r.code))) all.push(trimCode(r.code));
  }
  if (invalid.length) {
    throw new ZoneError(`No se pudieron leer como CP: ${invalid.join(", ")}`, 400, { invalid });
  }
  const unknown = [];
  if (codes.length) {
    const { rows } = await db.query(
      `SELECT c.code FROM unnest($1::char(4)[]) AS c(code)
        WHERE NOT EXISTS (SELECT 1 FROM public.postal_codes p WHERE p.code = c.code)`,
      [codes]
    );
    unknown.push(...rows.map((r) => trimCode(r.code)));
  }
  if (unknown.length && !addMissing) {
    throw new ZoneError(
      `Estos códigos no están en el catálogo: ${unknown.join(", ")}. Agregalos al catálogo o sacalos de la lista.`,
      409, { unknown }
    );
  }
  for (const code of unknown) await geo.addPostalCode(db, code);
  return { codes: sortCodes(all), unknown: addMissing ? unknown : [], empty_ranges: emptyRanges };
}

function cleanName(name) {
  const n = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!n) throw new ZoneError("la zona necesita un nombre");
  if (n.length > 80) throw new ZoneError("el nombre de la zona es muy largo (máximo 80)");
  return n;
}

async function assertNameFree(db, name, exceptId = null) {
  const { rows } = await db.query(
    `SELECT id FROM public.zones WHERE lower(name) = lower($1) AND ($2::int IS NULL OR id <> $2)`,
    [name, exceptId]
  );
  if (rows.length) throw new ZoneError(`ya existe una zona «${name}»`, 409);
}

async function writeCodes(db, zoneId, codes) {
  await db.query(`DELETE FROM public.zone_postal_codes WHERE zone_id = $1`, [zoneId]);
  if (codes.length) {
    await db.query(
      `INSERT INTO public.zone_postal_codes (zone_id, postal_code) SELECT $1, unnest($2::char(4)[])`,
      [zoneId, codes]
    );
  }
}

async function createZone(db, { name, description = null, codes = [], polygons = [], driver_ids = [], add_missing = false } = {}, { actor = null } = {}) {
  const n = cleanName(name);
  await assertNameFree(db, n);
  const rings = parsePolygons(polygons ?? []);
  const resolved = await resolveCodes(db, codes, { addMissing: add_missing === true });
  const { rows } = await db.query(
    `INSERT INTO public.zones (name, description, created_by) VALUES ($1, $2, $3) RETURNING id::int AS id`,
    [n, description ? String(description).trim() : null, actor == null ? null : String(actor)]
  );
  await writeCodes(db, rows[0].id, resolved.codes);
  await writePolygons(db, rows[0].id, rings);
  await driverLinks.setZoneDrivers(db, rows[0].id, driver_ids ?? [], { actor });
  return { zone: await getZone(db, rows[0].id), unknown: resolved.unknown, empty_ranges: resolved.empty_ranges, synced: [] };
}

// Cambia nombre/descripción y, si vienen, los CP, los polígonos y los choferes. Con CP
// nuevos se vuelve a sincronizar todo lo vinculado; devuelve qué cambió en
// cada lugar. Los polígonos nuevos rigen en el acto en las estanterías
// vinculadas (no hay nada que materializar), si no pisan a otra.
async function updateZone(db, zoneId, { name, description, codes, polygons, driver_ids, add_missing = false } = {}, { actor = null } = {}) {
  await getZoneRow(db, zoneId, { lock: true });
  const rings = polygons === undefined ? undefined : parsePolygons(polygons ?? []);
  const sets = [];
  const params = [zoneId];
  if (name !== undefined) {
    const n = cleanName(name);
    await assertNameFree(db, n, zoneId);
    params.push(n); sets.push(`name = $${params.length}`);
  }
  if (description !== undefined) {
    params.push(description ? String(description).trim() : null); sets.push(`description = $${params.length}`);
  }
  await db.query(`UPDATE public.zones SET ${[...sets, "updated_at = NOW()"].join(", ")} WHERE id = $1`, params);

  let resolved = { unknown: [], empty_ranges: [] };
  const synced = [];
  if (codes !== undefined) {
    resolved = await resolveCodes(db, codes, { addMissing: add_missing === true });
    await writeCodes(db, zoneId, resolved.codes);
    const links = await zoneLinks(db, zoneId);
    for (const s of links.shelves) synced.push({ kind: "shelf", id: s.shelf_id, label: s.code, ...(await syncShelf(db, s.shelf_id)) });
    for (const t of links.tariffs) synced.push({ kind: "tariff", id: t.tariff_id, label: t.name, ...(await syncTariff(db, t.tariff_id)) });
  }
  if (rings !== undefined) {
    await writePolygons(db, zoneId, rings);
    if (rings.length) await assertNotOnUnclassified(db, zoneId);
    await assertNoPolygonOverlap(db, await linkedWarehouseIds(db, zoneId));
    await assertNoTariffPolygonOverlap(db, await linkedTariffIds(db, zoneId));
  }
  if (driver_ids !== undefined) await driverLinks.setZoneDrivers(db, zoneId, driver_ids ?? [], { actor });
  return { zone: await getZone(db, zoneId), unknown: resolved.unknown, empty_ranges: resolved.empty_ranges, synced };
}

async function deleteZone(db, zoneId) {
  const zone = await getZoneRow(db, zoneId, { lock: true });
  const links = await zoneLinks(db, zoneId);
  const uses = [
    ...links.shelves.map((s) => `estantería ${s.code}`),
    ...links.tariffs.map((t) => `tarifa ${t.name ?? t.tariff_id}`),
  ];
  if (uses.length) throw new ZoneError(`La zona «${zone.name}» está vinculada a: ${uses.join(", ")}. Desvinculala primero.`, 409, { uses });
  await db.query(`DELETE FROM public.zones WHERE id = $1`, [zoneId]);
  return { deleted: zone.name };
}

/* ---------- estanterías ---------- */

async function shelfRow(db, shelfId) {
  const { rows } = await db.query(
    `SELECT id::int AS id, warehouse_id::int AS warehouse_id, code, unclassified FROM public.warehouse_shelves WHERE id = $1 FOR UPDATE`,
    [shelfId]
  );
  if (!rows.length) throw new ZoneError(`estantería ${shelfId} inexistente`, 404);
  return rows[0];
}

async function shelfZones(db, shelfId) {
  const { rows } = await db.query(
    `SELECT z.id::int AS zone_id, z.name,
            (SELECT count(*)::int FROM public.zone_postal_codes p WHERE p.zone_id = z.id) AS codes_count,
            (SELECT count(*)::int FROM public.zone_polygons g WHERE g.zone_id = z.id) AS polygons_count
       FROM public.warehouse_shelf_zones l JOIN public.zones z ON z.id = l.zone_id
      WHERE l.shelf_id = $1 ORDER BY lower(z.name)`,
    [shelfId]
  );
  return rows;
}

// Vuelve a armar las filas «de zona» de la estantería a partir de sus zonas
// vinculadas. Devuelve { added, removed, adopted, moved, affected }.
async function syncShelf(db, shelfId) {
  const shelf = await shelfRow(db, shelfId);
  const before = (await db.query(
    `SELECT postal_code FROM public.warehouse_shelf_postal_codes WHERE shelf_id = $1 AND zone_id IS NOT NULL`, [shelfId]
  )).rows.map((r) => trimCode(r.postal_code));

  // Si dos zonas vinculadas comparten un CP, la fila queda a nombre de la de id menor.
  const desiredRows = (await db.query(
    `SELECT DISTINCT ON (p.postal_code) p.postal_code, p.zone_id::int AS zone_id
       FROM public.warehouse_shelf_zones l JOIN public.zone_postal_codes p ON p.zone_id = l.zone_id
      WHERE l.shelf_id = $1 ORDER BY p.postal_code, l.zone_id`,
    [shelfId]
  )).rows.map((r) => ({ postal_code: trimCode(r.postal_code), zone_id: r.zone_id }));
  const desired = desiredRows.map((r) => r.postal_code);
  if (desired.length && shelf.unclassified) {
    throw new ZoneError("«Sin clasificar» no lleva mapa de CP: es el destino de lo que no mapea", 409);
  }

  const empty = desired.length ? desired : ["ZZZZ"];
  const conflicts = (await db.query(
    `SELECT p.postal_code, s.code AS shelf_code, z.name AS zone_name
       FROM public.warehouse_shelf_postal_codes p
       JOIN public.warehouse_shelves s ON s.id = p.shelf_id
       JOIN public.zones z ON z.id = p.zone_id
      WHERE p.warehouse_id = $1 AND p.shelf_id <> $2 AND p.zone_id IS NOT NULL AND p.postal_code = ANY($3::char(4)[])
      ORDER BY p.postal_code`,
    [shelf.warehouse_id, shelfId, empty]
  )).rows;
  if (conflicts.length) {
    const list = conflicts.map((c) => `${trimCode(c.postal_code)} (zona «${c.zone_name}» en ${c.shelf_code})`);
    throw new ZoneError(
      `${shelf.code}: estos CP ya los manda otra zona a otra estantería del depósito: ${list.join(", ")}. Un CP va a una sola estantería.`,
      409, { conflicts: conflicts.map((c) => ({ postal_code: trimCode(c.postal_code), shelf: c.shelf_code, zone: c.zone_name })) }
    );
  }

  const moved = (await db.query(
    `SELECT p.postal_code, s.code AS from_code
       FROM public.warehouse_shelf_postal_codes p JOIN public.warehouse_shelves s ON s.id = p.shelf_id
      WHERE p.warehouse_id = $1 AND p.shelf_id <> $2 AND p.zone_id IS NULL AND p.postal_code = ANY($3::char(4)[])
      ORDER BY p.postal_code`,
    [shelf.warehouse_id, shelfId, empty]
  )).rows.map((r) => ({ postal_code: trimCode(r.postal_code), from: r.from_code }));
  const adopted = (await db.query(
    `SELECT postal_code FROM public.warehouse_shelf_postal_codes
      WHERE shelf_id = $1 AND zone_id IS NULL AND postal_code = ANY($2::char(4)[]) ORDER BY postal_code`,
    [shelfId, empty]
  )).rows.map((r) => trimCode(r.postal_code));

  await db.query(
    `DELETE FROM public.warehouse_shelf_postal_codes WHERE warehouse_id = $1 AND zone_id IS NULL AND postal_code = ANY($2::char(4)[])`,
    [shelf.warehouse_id, empty]
  );
  await db.query(`DELETE FROM public.warehouse_shelf_postal_codes WHERE shelf_id = $1 AND zone_id IS NOT NULL`, [shelfId]);
  for (const r of desiredRows) {
    await db.query(
      `INSERT INTO public.warehouse_shelf_postal_codes (shelf_id, warehouse_id, postal_code, zone_id) VALUES ($1, $2, $3, $4)`,
      [shelfId, shelf.warehouse_id, r.postal_code, r.zone_id]
    );
  }

  const added = desired.filter((c) => !before.includes(c) && !adopted.includes(c));
  const removed = before.filter((c) => !desired.includes(c));
  // Igual que al cargar a mano: lo ya estanteado no se mueve solo.
  const { rows: aff } = await db.query(
    `SELECT count(*)::int AS n
       FROM public.delivery_status ds JOIN public.deliveries d ON d.id = ds.delivery_id
      WHERE ds.shelf_id IS NOT NULL AND ds.shelf_id <> $1 AND d.postal_code_norm = ANY($2::char(4)[])`,
    [shelfId, added.length ? added : ["ZZZZ"]]
  );
  return { added, removed, adopted, moved, affected: aff[0].n };
}

async function setShelfZones(db, shelfId, zoneIds, { actor = null } = {}) {
  const ids = validIds(zoneIds, "zone_ids");
  await shelfRow(db, shelfId);
  await assertZonesExist(db, ids);
  await db.query(`DELETE FROM public.warehouse_shelf_zones WHERE shelf_id = $1`, [shelfId]);
  for (const zoneId of ids) {
    await db.query(
      `INSERT INTO public.warehouse_shelf_zones (shelf_id, zone_id, created_by) VALUES ($1, $2, $3)`,
      [shelfId, zoneId, actor == null ? null : String(actor)]
    );
  }
  const result = await syncShelf(db, shelfId);
  const shelf = await shelfRow(db, shelfId);
  if (shelf.unclassified && ids.length) {
    const { rows } = await db.query(`SELECT 1 FROM public.zone_polygons WHERE zone_id = ANY($1::int[]) LIMIT 1`, [ids]);
    if (rows.length) throw new ZoneError("«Sin clasificar» no lleva polígonos: es el destino de lo que no cae en ninguno", 409);
  }
  await assertNoPolygonOverlap(db, [shelf.warehouse_id]);
  return { zones: await shelfZones(db, shelfId), ...result };
}

async function assertNotOnUnclassified(db, zoneId) {
  const { rows } = await db.query(
    `SELECT s.code FROM public.warehouse_shelf_zones l JOIN public.warehouse_shelves s ON s.id = l.shelf_id WHERE l.zone_id = $1 AND s.unclassified LIMIT 1`,
    [zoneId]
  );
  if (rows.length) throw new ZoneError(`La zona está vinculada a «Sin clasificar» (${rows[0].code}), que no lleva polígonos: desvinculala primero`, 409);
}

// El mapa de la estantería separado: lo cargado a mano y lo que viene de cada zona.
async function shelfMap(db, shelfId) {
  const { rows } = await db.query(
    `SELECT p.postal_code, p.zone_id::int AS zone_id FROM public.warehouse_shelf_postal_codes p WHERE p.shelf_id = $1 ORDER BY p.postal_code`,
    [shelfId]
  );
  return {
    manual: rows.filter((r) => r.zone_id === null).map((r) => trimCode(r.postal_code)),
    from_zones: rows.filter((r) => r.zone_id !== null).map((r) => ({ postal_code: trimCode(r.postal_code), zone_id: r.zone_id })),
    zones: await shelfZones(db, shelfId),
  };
}

/* ---------- tarifas ---------- */

async function tariffRow(db, tariffId) {
  const { rows } = await db.query(`SELECT id::int AS id, name FROM public.tariffs WHERE id = $1 FOR UPDATE`, [tariffId]);
  if (!rows.length) throw new ZoneError(`tarifa ${tariffId} inexistente`, 404);
  return rows[0];
}

async function tariffZones(db, tariffId) {
  const { rows } = await db.query(
    `SELECT z.id::int AS zone_id, z.name, l.tier,
            (SELECT count(*)::int FROM public.zone_postal_codes p WHERE p.zone_id = z.id) AS codes_count,
            (SELECT count(*)::int FROM public.zone_polygons g WHERE g.zone_id = z.id) AS polygons_count
       FROM public.tariff_zones l JOIN public.zones z ON z.id = l.zone_id
      WHERE l.tariff_id = $1 ORDER BY l.tier, lower(z.name)`,
    [tariffId]
  );
  return rows;
}

// Vuelve a armar las filas «de zona» de la tarifa. Devuelve
// { added, removed, adopted, retiered }: adopted = CP que estaban a mano y
// ahora los maneja la zona; retiered = de esos, los que cambiaron de tier.
async function syncTariff(db, tariffId) {
  const tariff = await tariffRow(db, tariffId);
  const before = (await db.query(
    `SELECT postal_code FROM public.tariff_postal_codes WHERE tariff_id = $1 AND zone_id IS NOT NULL`, [tariffId]
  )).rows.map((r) => trimCode(r.postal_code));
  const rows = (await db.query(
    `SELECT p.postal_code, l.zone_id::int AS zone_id, l.tier, z.name AS zone_name
       FROM public.tariff_zones l
       JOIN public.zone_postal_codes p ON p.zone_id = l.zone_id
       JOIN public.zones z ON z.id = l.zone_id
      WHERE l.tariff_id = $1 ORDER BY p.postal_code, l.zone_id`,
    [tariffId]
  )).rows;

  const desired = new Map();
  const conflicts = [];
  for (const r of rows) {
    const code = trimCode(r.postal_code);
    const prev = desired.get(code);
    if (!prev) desired.set(code, r);
    else if (prev.tier !== r.tier) conflicts.push(`${code} (zona «${prev.zone_name}» → ${prev.tier}, zona «${r.zone_name}» → ${r.tier})`);
  }
  if (conflicts.length) {
    throw new ZoneError(`${tariff.name ?? `Tarifa ${tariffId}`}: un CP no puede estar en dos tiers: ${conflicts.join(", ")}`, 409, { conflicts });
  }

  const codes = [...desired.keys()];
  const empty = codes.length ? codes : ["ZZZZ"];
  const manual = (await db.query(
    `SELECT postal_code, tier FROM public.tariff_postal_codes WHERE tariff_id = $1 AND zone_id IS NULL AND postal_code = ANY($2::char(4)[])`,
    [tariffId, empty]
  )).rows.map((r) => ({ postal_code: trimCode(r.postal_code), tier: r.tier }));
  const adopted = manual.map((m) => m.postal_code).sort();
  const retiered = manual
    .filter((m) => desired.get(m.postal_code).tier !== m.tier)
    .map((m) => ({ postal_code: m.postal_code, from: m.tier, to: desired.get(m.postal_code).tier }));

  await db.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = $1 AND (zone_id IS NOT NULL OR postal_code = ANY($2::char(4)[]))`, [tariffId, empty]);
  for (const [code, r] of desired) {
    await db.query(
      `INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier, zone_id) VALUES ($1, $2, $3, $4)`,
      [tariffId, code, r.tier, r.zone_id]
    );
  }
  return {
    added: codes.filter((c) => !before.includes(c) && !adopted.includes(c)).sort(),
    removed: before.filter((c) => !desired.has(c)).sort(),
    adopted,
    retiered,
  };
}

async function setTariffZones(db, tariffId, links, { actor = null } = {}) {
  if (!Array.isArray(links)) throw new ZoneError("links debe ser una lista de { zone_id, tier }");
  const clean = links.map((l) => ({ zone_id: Number(l?.zone_id), tier: String(l?.tier ?? "").toUpperCase() }));
  for (const l of clean) {
    if (!Number.isInteger(l.zone_id) || l.zone_id <= 0) throw new ZoneError("zone_id inválido");
    if (!TIERS.includes(l.tier)) throw new ZoneError(`tier inválido: ${l.tier}. Opciones: ${TIERS.join(", ")}`);
  }
  if (new Set(clean.map((l) => l.zone_id)).size !== clean.length) throw new ZoneError("una zona está repetida en la lista");
  await tariffRow(db, tariffId);
  await assertZonesExist(db, clean.map((l) => l.zone_id));
  await db.query(`DELETE FROM public.tariff_zones WHERE tariff_id = $1`, [tariffId]);
  for (const l of clean) {
    await db.query(
      `INSERT INTO public.tariff_zones (tariff_id, zone_id, tier, created_by) VALUES ($1, $2, $3, $4)`,
      [tariffId, l.zone_id, l.tier, actor == null ? null : String(actor)]
    );
  }
  const result = await syncTariff(db, tariffId);
  await assertNoTariffPolygonOverlap(db, [tariffId]);
  return { zones: await tariffZones(db, tariffId), ...result };
}

/* ---------- guardas para la carga a mano ---------- */

// CP de la lista que maneja una zona en esta tarifa: la carga a mano no los toca.
async function zoneOwnedInTariff(db, tariffId, codes) {
  if (!codes?.length) return [];
  const { rows } = await db.query(
    `SELECT p.postal_code, z.name AS zone_name
       FROM public.tariff_postal_codes p JOIN public.zones z ON z.id = p.zone_id
      WHERE p.tariff_id = $1 AND p.postal_code = ANY($2::char(4)[]) ORDER BY p.postal_code`,
    [tariffId, codes]
  );
  return rows.map((r) => ({ postal_code: trimCode(r.postal_code), zone: r.zone_name }));
}

/* ---------- auxiliares ---------- */

function validIds(list, what) {
  if (!Array.isArray(list)) throw new ZoneError(`${what} debe ser una lista`);
  const ids = list.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new ZoneError(`${what} tiene un id inválido`);
  if (new Set(ids).size !== ids.length) throw new ZoneError("una zona está repetida en la lista");
  return ids;
}

async function assertZonesExist(db, ids) {
  if (!ids.length) return;
  const { rows } = await db.query(`SELECT id::int AS id FROM public.zones WHERE id = ANY($1::int[])`, [ids]);
  const missing = ids.filter((i) => !rows.some((r) => r.id === i));
  if (missing.length) throw new ZoneError(`zona inexistente: ${missing.join(", ")}`, 404);
}

module.exports = {
  ZoneError, TIERS, parseZoneCodes,
  listZones, getZone, createZone, updateZone, deleteZone, resolveCodes,
  zonePolygons, parsePolygons, allPolygons, assertNoPolygonOverlap, assertNoTariffPolygonOverlap,
  shelfZones, shelfMap, setShelfZones, syncShelf,
  tariffZones, setTariffZones, syncTariff, zoneOwnedInTariff,
};
