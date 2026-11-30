// Estanterías del depósito: el mapa de códigos postales, el sorteo del bulto
// y la etiqueta que se pega en el estante.
//
// Tres reglas que vienen de las decisiones y conviene no perder de vista:
//
//   · La estantería es UBICACIÓN, no capacidad. El tope y el conteo de carga
//     viven en el recorrido, no acá.
//   · Un CP va a UNA sola estantería por depósito. Por eso el sorteo es una
//     consulta y no una decisión.
//   · «Sin clasificar» existe siempre y no se borra: un bulto sin CP mapeado
//     igual necesita un lugar físico, y esa estantería es la bandeja de
//     trabajo del depósito.
//   · Si el bulto tiene coordenadas y cae en un polígono de una zona
//     vinculada a una estantería del depósito, gana el polígono; si no, el
//     CP. Los polígonos de un depósito no se pisan (zoneService lo controla),
//     así que también es una consulta y no una decisión.
//
// Recibe un `db` con .query() (pool o client en transacción).

const QRCode = require("qrcode-svg");
const geo = require("../delivery/geoService");
const polygon = require("../zones/polygon");

const CODE_RE = /^[A-Z0-9][A-Z0-9-]{0,11}$/;
const QR_PREFIX = "LYNX:SHELF:";

class ShelfError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.name = "ShelfError";
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

/* ---------- reglas puras ---------- */

// Lo que se imprime en la etiqueta: mayúsculas, sin espacios, hasta 12.
function normalizeShelfCode(raw) {
  const code = String(raw ?? "").trim().toUpperCase().replace(/\s+/g, "-");
  return CODE_RE.test(code) ? code : null;
}

// Payload del QR de la estantería. Lleva prefijo propio para que el escáner
// lo distinga de una etiqueta de Mercado Libre sin adivinar.
const shelfQrPayload = (token) => `${QR_PREFIX}${token}`;

function parseShelfQr(payload) {
  const s = String(payload ?? "").trim();
  if (!s.startsWith(QR_PREFIX)) return null;
  const token = s.slice(QR_PREFIX.length);
  return /^[0-9a-f-]{36}$/i.test(token) ? token : null;
}

// Lista de CP pegada de una planilla: acepta comas, espacios y saltos de
// línea, normaliza cada uno y avisa cuáles no se pudieron leer.
function parsePostalCodeList(input) {
  const raw = Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/);
  const codes = [];
  const invalid = [];
  for (const item of raw) {
    const s = String(item ?? "").trim();
    if (!s) continue;
    const norm = geo.normalizePostalCode(s);
    if (!norm) invalid.push(s);
    else if (!codes.includes(norm)) codes.push(norm);
  }
  return { codes, invalid };
}

/* ---------- depósito ---------- */

async function defaultWarehouseId(db) {
  const { rows } = await db.query(
    `SELECT id::int AS id FROM public.warehouses WHERE active ORDER BY id LIMIT 1`
  );
  if (!rows.length) throw new ShelfError("No hay ningún depósito activo", 409);
  return rows[0].id;
}

async function unclassifiedShelf(db, warehouseId) {
  const { rows } = await db.query(
    `SELECT id::int AS id, code, name FROM public.warehouse_shelves
      WHERE warehouse_id = $1 AND unclassified LIMIT 1`,
    [warehouseId]
  );
  if (!rows.length) throw new ShelfError(`El depósito ${warehouseId} no tiene «Sin clasificar»`, 409);
  return rows[0];
}

/* ---------- estanterías ---------- */

async function listShelves(db, warehouseId) {
  const { rows } = await db.query(
    `SELECT s.id::int AS id, s.warehouse_id::int AS warehouse_id, s.code, s.name, s.sort_order,
            s.active, s.unclassified, s.qr_token,
            (SELECT count(*)::int FROM public.warehouse_shelf_postal_codes p WHERE p.shelf_id = s.id) AS postal_codes_count,
            (SELECT count(*)::int FROM public.delivery_status ds WHERE ds.shelf_id = s.id) AS deliveries_count
       FROM public.warehouse_shelves s
      WHERE s.warehouse_id = $1
      ORDER BY s.unclassified, s.sort_order, s.code`,
    [warehouseId]
  );
  return rows;
}

async function getShelf(db, shelfId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, warehouse_id::int AS warehouse_id, code, name, sort_order, active, unclassified, qr_token
       FROM public.warehouse_shelves WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [shelfId]
  );
  if (!rows.length) throw new ShelfError(`La estantería ${shelfId} no existe`, 404);
  return rows[0];
}

async function postalCodesOf(db, shelfId) {
  const { rows } = await db.query(
    `SELECT postal_code FROM public.warehouse_shelf_postal_codes WHERE shelf_id = $1 ORDER BY postal_code`,
    [shelfId]
  );
  return rows.map((r) => r.postal_code.trim());
}

async function createShelf(db, { warehouse_id = null, code, name, sort_order = 0 } = {}) {
  const warehouseId = warehouse_id ?? (await defaultWarehouseId(db));
  const normCode = normalizeShelfCode(code);
  if (!normCode) throw new ShelfError("Código inválido: letras, números y guiones, hasta 12 caracteres");
  const label = String(name ?? "").trim() || normCode;

  const dup = await db.query(
    `SELECT 1 FROM public.warehouse_shelves WHERE warehouse_id = $1 AND code = $2`,
    [warehouseId, normCode]
  );
  if (dup.rows.length) throw new ShelfError(`Ya hay una estantería ${normCode} en este depósito`, 409);

  const { rows } = await db.query(
    `INSERT INTO public.warehouse_shelves (warehouse_id, code, name, sort_order)
     VALUES ($1,$2,$3,$4) RETURNING id::int AS id`,
    [warehouseId, normCode, label, Number(sort_order) || 0]
  );
  return getShelf(db, rows[0].id);
}

// Nombre, orden y activación. El código no se edita: ya está impreso y pegado
// en el estante. «Sin clasificar» no se puede desactivar ni renombrar.
async function updateShelf(db, shelfId, { name, sort_order, active } = {}) {
  const shelf = await getShelf(db, shelfId, { lock: true });
  if (shelf.unclassified && (active === false || (name !== undefined && String(name).trim() !== shelf.name))) {
    throw new ShelfError("«Sin clasificar» no se puede desactivar ni renombrar", 409);
  }
  if (active === false) {
    const { rows } = await db.query(
      `SELECT count(*)::int AS n FROM public.delivery_status WHERE shelf_id = $1`, [shelfId]
    );
    if (rows[0].n > 0) throw new ShelfError(`Todavía hay ${rows[0].n} paquete(s) en ${shelf.code}`, 409, { deliveries: rows[0].n });
  }
  await db.query(
    `UPDATE public.warehouse_shelves
        SET name = COALESCE($2, name), sort_order = COALESCE($3, sort_order), active = COALESCE($4, active)
      WHERE id = $1`,
    [shelfId, name === undefined ? null : String(name).trim() || null, sort_order === undefined ? null : Number(sort_order), active === undefined ? null : !!active]
  );
  return getShelf(db, shelfId);
}

async function deleteShelf(db, shelfId) {
  const shelf = await getShelf(db, shelfId, { lock: true });
  if (shelf.unclassified) throw new ShelfError("«Sin clasificar» no se borra: es el lugar de lo que no clasifica", 409);
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM public.delivery_status WHERE shelf_id = $1`, [shelfId]
  );
  if (rows[0].n > 0) throw new ShelfError(`Todavía hay ${rows[0].n} paquete(s) en ${shelf.code}`, 409, { deliveries: rows[0].n });
  await db.query(`DELETE FROM public.warehouse_shelves WHERE id = $1`, [shelfId]);
  return { deleted: shelf.code };
}

/* ---------- mapa de códigos postales ---------- */

// Reemplaza el mapa completo de la estantería, como la carga de tarifas.
// Devuelve qué pasó, porque nada de esto es silencioso:
//   codes    los que quedaron mapeados
//   invalid  lo pegado que no se pudo leer como CP
//   unknown  CP legibles que no están en el catálogo geográfico (se agregan
//            solo si se pide explícitamente con add_missing)
//   moved    CP que estaban en otra estantería de este depósito
//   affected paquetes YA estanteados que quedaron donde estaban: el mapa
//            cambia el sorteo de lo que entra, no mueve lo que ya está.
async function replacePostalCodes(db, shelfId, input, { addMissing = false } = {}) {
  const shelf = await getShelf(db, shelfId, { lock: true });
  if (shelf.unclassified) throw new ShelfError("«Sin clasificar» no lleva mapa de CP: es el destino de lo que no mapea", 409);

  const parsed = parsePostalCodeList(input);
  const { invalid } = parsed;

  // Los CP que manda una zona vinculada no se cargan a mano: los de ESTA
  // estantería ya están (se ignoran y se informan); los de otra se rechazan,
  // porque sacárselos rompería lo que dice la zona.
  const zoneRows = parsed.codes.length
    ? (await db.query(
        `SELECT p.postal_code, p.shelf_id::int AS shelf_id, s.code AS shelf_code, z.name AS zone_name
           FROM public.warehouse_shelf_postal_codes p
           JOIN public.warehouse_shelves s ON s.id = p.shelf_id
           JOIN public.zones z ON z.id = p.zone_id
          WHERE p.warehouse_id = $1 AND p.zone_id IS NOT NULL AND p.postal_code = ANY($2::char(4)[])
          ORDER BY p.postal_code`,
        [shelf.warehouse_id, parsed.codes]
      )).rows
    : [];
  const elsewhere = zoneRows.filter((r) => r.shelf_id !== shelfId);
  if (elsewhere.length) {
    const list = elsewhere.map((r) => `${r.postal_code.trim()} (zona «${r.zone_name}» en ${r.shelf_code})`);
    throw new ShelfError(`Estos CP los maneja una zona en otra estantería: ${list.join(", ")}. Cambiá la zona o desvinculala.`, 409);
  }
  const fromZone = zoneRows.map((r) => r.postal_code.trim());
  const codes = parsed.codes.filter((c) => !fromZone.includes(c));

  // ¿cuáles no están en el catálogo geográfico?
  const unknown = [];
  if (codes.length) {
    const { rows } = await db.query(
      `SELECT c.code FROM unnest($1::char(4)[]) AS c(code)
        WHERE NOT EXISTS (SELECT 1 FROM public.postal_codes p WHERE p.code = c.code)`,
      [codes]
    );
    unknown.push(...rows.map((r) => r.code.trim()));
  }
  if (unknown.length && !addMissing) {
    throw new ShelfError(
      `Estos códigos no están en el catálogo: ${unknown.join(", ")}. Agregalos al catálogo o sacalos de la lista.`,
      409, { unknown }
    );
  }
  for (const code of unknown) await geo.addPostalCode(db, code);

  // de qué otras estanterías se los estamos sacando
  const movedRows = codes.length
    ? (await db.query(
        `SELECT p.postal_code, s.code AS from_code
           FROM public.warehouse_shelf_postal_codes p
           JOIN public.warehouse_shelves s ON s.id = p.shelf_id
          WHERE p.warehouse_id = $1 AND p.shelf_id <> $2 AND p.zone_id IS NULL AND p.postal_code = ANY($3::char(4)[])`,
        [shelf.warehouse_id, shelfId, codes]
      )).rows
    : [];

  await db.query(
    `DELETE FROM public.warehouse_shelf_postal_codes
      WHERE warehouse_id = $1 AND zone_id IS NULL AND postal_code = ANY($2::char(4)[])`,
    [shelf.warehouse_id, codes.length ? codes : ["ZZZZ"]]
  );
  await db.query(`DELETE FROM public.warehouse_shelf_postal_codes WHERE shelf_id = $1 AND zone_id IS NULL`, [shelfId]);
  for (const code of codes) {
    await db.query(
      `INSERT INTO public.warehouse_shelf_postal_codes (shelf_id, warehouse_id, postal_code) VALUES ($1,$2,$3)`,
      [shelfId, shelf.warehouse_id, code]
    );
  }

  // lo ya estanteado no se mueve solo: se informa cuánto quedó descolocado
  const { rows: aff } = await db.query(
    `SELECT count(*)::int AS n
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
      WHERE ds.shelf_id IS NOT NULL AND ds.shelf_id <> $1
        AND d.postal_code_norm = ANY($2::char(4)[])`,
    [shelfId, codes.length ? codes : ["ZZZZ"]]
  );

  return {
    codes,
    from_zone: fromZone,
    invalid,
    unknown: addMissing ? unknown : [],
    moved: movedRows.map((r) => ({ postal_code: r.postal_code.trim(), from: r.from_code })),
    affected: aff[0].n,
  };
}

/* ---------- sorteo ---------- */

// Estanterías activas del depósito con polígonos (de sus zonas vinculadas).
// Con lat/lng, solo las que tienen el punto dentro de la caja del polígono.
async function polygonShelves(db, warehouseId, point = null) {
  const params = [warehouseId];
  let near = "";
  if (point) {
    params.push(point.lat, point.lng);
    near = "AND $2 BETWEEN p.min_lat AND p.max_lat AND $3 BETWEEN p.min_lng AND p.max_lng";
  }
  const { rows } = await db.query(
    `SELECT s.id::int AS id, s.code, s.name, p.ring
       FROM public.warehouse_shelf_zones l
       JOIN public.warehouse_shelves s ON s.id = l.shelf_id
       JOIN public.zone_polygons p ON p.zone_id = l.zone_id
      WHERE s.warehouse_id = $1 AND s.active AND NOT s.unclassified ${near}
      ORDER BY s.sort_order, s.id, p.id`,
    params
  );
  return rows;
}

function matchPolygon(candidates, lat, lng) {
  const pt = polygon.toPoint(lat, lng);
  if (!pt) return null;
  const hit = candidates.find((c) => polygon.containsPoint(c.ring, pt[0], pt[1]));
  return hit ? { id: hit.id, code: hit.code, name: hit.name, unclassified: false, matched_by: "polygon" } : null;
}

// A qué estantería va este bulto: por el polígono si tiene coordenadas y cae
// en uno, si no por el CP, si no «Sin clasificar». matched_by dice cuál
// decidió ("polygon", "postal_code" o null = Sin clasificar).
async function shelfForDelivery(db, warehouseId, { postalCodeNorm = null, lat = null, lng = null } = {}) {
  const pt = polygon.toPoint(lat, lng);
  if (pt) {
    const hit = matchPolygon(await polygonShelves(db, warehouseId, { lat: pt[0], lng: pt[1] }), lat, lng);
    if (hit) return hit;
  }
  const shelf = await shelfForPostalCode(db, warehouseId, postalCodeNorm);
  return { ...shelf, matched_by: shelf.unclassified ? null : "postal_code" };
}

// Solo por el CP normalizado; si no mapea (o no hay CP legible), «Sin
// clasificar». El sorteo de un bulto real pasa por shelfForDelivery.
async function shelfForPostalCode(db, warehouseId, postalCodeNorm) {
  if (postalCodeNorm) {
    const { rows } = await db.query(
      `SELECT s.id::int AS id, s.code, s.name, s.unclassified
         FROM public.warehouse_shelf_postal_codes p
         JOIN public.warehouse_shelves s ON s.id = p.shelf_id
        WHERE p.warehouse_id = $1 AND p.postal_code = $2 AND s.active
        LIMIT 1`,
      [warehouseId, postalCodeNorm]
    );
    if (rows.length) return { ...rows[0], unclassified: false };
  }
  const shelf = await unclassifiedShelf(db, warehouseId);
  return { ...shelf, unclassified: true };
}

// Qué hay en la estantería: para armar el reparto y para inventario.
async function shelfContents(db, shelfId, { limit = 500 } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            d.direccion, d.codigo_postal, d.postal_code_norm, d.tipo_envio,
            ds.ops_status, ds.geo_status, ds.shelved_at
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
      WHERE ds.shelf_id = $1
      ORDER BY ds.shelved_at DESC NULLS LAST, d.id DESC
      LIMIT $2`,
    [shelfId, Math.min(Number(limit) || 500, 2000)]
  );
  return rows;
}

// Después de confirmar una ubicación (geo) para un envío que YA está
// estanteado, ¿sigue en la estantería que le toca? Nunca mueve nada: el
// bulto sigue físicamente donde un operario lo apoyó. Solo informa, con la
// misma regla del sorteo (shelfForPostalCode), para que la bandeja de
// «Fuera de lugar» (misplacedTray, que ya compara esto en cada consulta) lo
// muestre sin sorpresas y el operario decida cuándo moverlo.
//
// Si el envío todavía no llegó a planta (no SHELVED), no hay nada que
// reclasificar: cuando entre, el escáner ya lo va a estantear con el CP
// (y las coordenadas) vigentes en ese momento.
async function reclassifyIfShelved(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT ds.ops_status, ds.shelf_id::int AS shelf_id, d.postal_code_norm,
            d.delivery_latitude AS lat, d.delivery_longitude AS lng
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
      WHERE ds.delivery_id = $1`,
    [deliveryId]
  );
  const row = rows[0];
  if (!row || row.ops_status !== "SHELVED" || row.shelf_id == null) {
    return { shelved: false, misplaced: false };
  }

  const current = await getShelf(db, row.shelf_id);
  const expected = await shelfForDelivery(db, current.warehouse_id, { postalCodeNorm: row.postal_code_norm, lat: row.lat, lng: row.lng });

  return {
    shelved: true,
    misplaced: expected.id !== current.id,
    current_shelf: { id: current.id, code: current.code },
    expected_shelf: { id: expected.id, code: expected.code, unclassified: expected.unclassified },
  };
}

/* ---------- bandeja: estanteado fuera de lugar ---------- */

// Los bultos que están en una estantería distinta de la que hoy les toca por
// su código postal. Hasta acá, ese desvío solo se veía si alguien volvía a
// escanear el bulto; y se llega ahí sin reescaneo de dos maneras reales: el
// operario lo apoyó donde no era, o se remapeó el CP después de estantear.
// Importa porque el reparto se arma por estantería física: un bulto del 1646
// apoyado en SIN-CLAS sale con el recorrido de SIN-CLAS y falta en el de NORTE.
//
// «Le toca» se resuelve con la misma regla que el escáner (shelfForDelivery):
// el polígono donde cae, si no la estantería activa mapeada a su CP, o «Sin
// clasificar» si no hay ninguna. Sin polígonos en el depósito alcanza con la
// consulta por CP; con polígonos, la comparación fina se hace acá.
async function misplacedTray(db, warehouseId, { limit = 300 } = {}) {
  const max = Math.min(Number(limit) || 300, 1000);
  const withPolygons = await polygonShelves(db, warehouseId);
  if (withPolygons.length) return misplacedWithPolygons(db, warehouseId, withPolygons, max);
  const { rows } = await db.query(
    `WITH esperada AS (
       SELECT p.postal_code, s.id AS shelf_id, s.code
         FROM public.warehouse_shelf_postal_codes p
         JOIN public.warehouse_shelves s ON s.id = p.shelf_id
        WHERE p.warehouse_id = $1 AND s.active
     ),
     sinclas AS (
       SELECT id, code FROM public.warehouse_shelves WHERE warehouse_id = $1 AND unclassified LIMIT 1
     )
     SELECT d.id::int AS id, d.tracking, d.lynx_code, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            d.postal_code_norm, d.codigo_postal, ds.shelved_at,
            actual.id::int AS shelf_id, actual.code AS shelf_code,
            COALESCE(e.shelf_id, sc.id)::int AS expected_shelf_id, COALESCE(e.code, sc.code) AS expected_shelf_code,
            (e.shelf_id IS NULL) AS expected_unclassified
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
       JOIN public.warehouse_shelves actual ON actual.id = ds.shelf_id
       LEFT JOIN esperada e ON e.postal_code = d.postal_code_norm
       CROSS JOIN sinclas sc
      WHERE ds.ops_status = 'SHELVED' AND actual.warehouse_id = $1
        AND COALESCE(e.shelf_id, sc.id) <> actual.id
      ORDER BY ds.shelved_at DESC NULLS LAST, d.id DESC
      LIMIT $2`,
    [warehouseId, max]
  );
  return rows;
}

async function misplacedWithPolygons(db, warehouseId, candidates, max) {
  const { rows } = await db.query(
    `WITH esperada AS (
       SELECT p.postal_code, s.id AS shelf_id, s.code
         FROM public.warehouse_shelf_postal_codes p
         JOIN public.warehouse_shelves s ON s.id = p.shelf_id
        WHERE p.warehouse_id = $1 AND s.active
     ),
     sinclas AS (
       SELECT id, code FROM public.warehouse_shelves WHERE warehouse_id = $1 AND unclassified LIMIT 1
     )
     SELECT d.id::int AS id, d.tracking, d.lynx_code, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            d.postal_code_norm, d.codigo_postal, ds.shelved_at,
            actual.id::int AS shelf_id, actual.code AS shelf_code,
            COALESCE(e.shelf_id, sc.id)::int AS expected_shelf_id, COALESCE(e.code, sc.code) AS expected_shelf_code,
            (e.shelf_id IS NULL) AS expected_unclassified,
            d.delivery_latitude AS lat, d.delivery_longitude AS lng
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
       JOIN public.warehouse_shelves actual ON actual.id = ds.shelf_id
       LEFT JOIN esperada e ON e.postal_code = d.postal_code_norm
       CROSS JOIN sinclas sc
      WHERE ds.ops_status = 'SHELVED' AND actual.warehouse_id = $1
      ORDER BY ds.shelved_at DESC NULLS LAST, d.id DESC`,
    [warehouseId]
  );
  const out = [];
  for (const { lat, lng, ...r } of rows) {
    const hit = matchPolygon(candidates, lat, lng);
    if (hit) Object.assign(r, { expected_shelf_id: hit.id, expected_shelf_code: hit.code, expected_unclassified: false });
    if (r.expected_shelf_id === r.shelf_id) continue;
    out.push(r);
    if (out.length >= max) break;
  }
  return out;
}

/* ---------- etiqueta ---------- */

// Etiqueta tipo «license plate» para imprimir y pegar: el código bien grande
// y el QR que después escanea el depósito. El SVG se arma acá para que la
// misma etiqueta salga igual desde el panel y desde cualquier otra pantalla.
function labelSvg(shelf) {
  const payload = shelfQrPayload(shelf.qr_token);
  const qr = new QRCode({ content: payload, padding: 0, width: 210, height: 210, ecl: "M", join: true, container: "none" }).svg();
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // La columna de texto mide 300 puntos y el QR ocupa la derecha: el cuerpo
  // del código se calcula para que un NORTE-2 salga enorme y un código de
  // doce caracteres siga entrando sin pisar el QR (0,62 ≈ ancho de una letra
  // de Helvetica Bold en proporción al cuerpo).
  const code = String(shelf.code ?? "");
  const codeSize = Math.min(80, Math.floor(300 / (Math.max(code.length, 1) * 0.62)));
  const name = String(shelf.name ?? "");
  const shortName = name.length > 28 ? name.slice(0, 27) + "…" : name;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 380" width="600" height="380" role="img" aria-label="Estantería ${esc(code)}">
  <rect x="0" y="0" width="600" height="380" fill="#FFFFFF" stroke="#111111" stroke-width="4"/>
  <text x="34" y="170" font-family="Helvetica, Arial, sans-serif" font-size="${codeSize}" font-weight="bold" fill="#111111">${esc(code)}</text>
  <text x="34" y="212" font-family="Helvetica, Arial, sans-serif" font-size="22" fill="#444444">${esc(shortName)}</text>
  <text x="34" y="344" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#777777">Lynx · depósito ${shelf.warehouse_id}</text>
  <g transform="translate(352,85)">${qr}</g>
</svg>`;
}

async function shelfLabel(db, shelfId) {
  const shelf = await getShelf(db, shelfId);
  return {
    id: shelf.id, code: shelf.code, name: shelf.name, qr_token: shelf.qr_token,
    qr_payload: shelfQrPayload(shelf.qr_token),
    svg: labelSvg(shelf),
  };
}

module.exports = {
  ShelfError, QR_PREFIX,
  normalizeShelfCode, shelfQrPayload, parseShelfQr, parsePostalCodeList,
  defaultWarehouseId, unclassifiedShelf,
  listShelves, getShelf, postalCodesOf, createShelf, updateShelf, deleteShelf,
  replacePostalCodes, shelfForPostalCode, shelfForDelivery, shelfContents, shelfLabel, labelSvg, misplacedTray,
  reclassifyIfShelved,
};
