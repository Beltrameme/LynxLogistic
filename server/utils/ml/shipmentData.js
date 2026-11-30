// Datos de un envío de Mercado Libre (y de su orden) hacia public.delivery_ml_data.
//
//   mapMlData(shipment, order)  -> objeto plano con las columnas (puro, sin I/O)
//   saveMlData(db, id, ...)     -> upsert por delivery_id
//
// Es el ÚNICO lugar que sabe dónde vive cada campo en el JSON de ML. Si ML
// mueve un campo, se corrige acá. Los crudos completos quedan en raw_shipment /
// raw_order, así un campo nuevo no necesita volver a pedir nada a ML.

const { ML_API, mlRequest, bearer } = require("./client");

/* ---------- helpers de lectura tolerantes ---------- */

// ML manda a veces {id, name} y a veces un string.
const name = (v) => (v && typeof v === "object" ? v.name ?? null : v ?? null);
const text = (v) => (v === undefined || v === null || v === "" ? null : String(v));
const num = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const ts = (v) => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

// Suma de shipping_items[].quantity (cada ítem cuenta como mínimo 1 si no dice).
function itemsQuantity(items) {
  if (!Array.isArray(items) || !items.length) return null;
  return items.reduce((sum, it) => sum + (num(it?.quantity) ?? 1), 0);
}

// Dimensiones de un ítem según ML. `dimensions` llega como string
// "alto x ancho x largo" en cm, p. ej. "33.0x55.0x56.0" (height, width,
// length). Si ML mandara un objeto {height, width, length, weight} se arma el
// mismo string. Un sufijo ",peso" (formato legacy) se separa y se usa como peso.
function parseDimensions(d) {
  const empty = { size: null, weight: null };
  if (d && typeof d === "object") {
    const parts = [d.height, d.width, d.length];
    return { size: parts.every((p) => num(p) !== null) ? parts.join("x") : null, weight: num(d.weight) };
  }
  if (typeof d !== "string" || !d.trim()) return empty;
  const [size, weight] = d.trim().split(",");
  return { size: size.trim() || null, weight: num(weight) };
}

// Resumen del envío a partir de shipping_items:
//   dimensions = "AxBxC" del ítem; si hay varios ítems, los strings van
//                separados por " | " (el detalle completo queda en shipping_items)
//   weight     = suma de peso x cantidad (null si ningún ítem trae peso)
function itemsDimensions(items) {
  const sizes = [];
  let weight = null;
  for (const it of Array.isArray(items) ? items : []) {
    const d = parseDimensions(it?.dimensions);
    if (d.size) sizes.push(d.size);
    if (d.weight !== null) weight = (weight ?? 0) + d.weight * (num(it?.quantity) ?? 1);
  }
  return { dimensions: sizes.length ? sizes.join(" | ") : null, weight };
}

/* ---------- mapeo ---------- */

function mapMlData(shipment = {}, order = null) {
  const r = shipment.receiver_address ?? {};
  const s = shipment.sender_address ?? {};
  const opt = shipment.shipping_option ?? {};
  const eta = opt.estimated_delivery_time ?? {};
  const items = Array.isArray(shipment.shipping_items) ? shipment.shipping_items : null;
  const history = shipment.status_history ?? {};
  const dims = itemsDimensions(items);

  return {
    shipment_id: num(shipment.id),
    tracking_number: text(shipment.tracking_number),
    tracking_method: text(shipment.tracking_method),
    order_id: num(shipment.order_id),
    pack_id: num(order?.pack_id),
    logistic_type: text(shipment.logistic_type),
    mode: text(shipment.mode),

    receiver_phone: text(r.receiver_phone ?? shipment.receiver_phone),
    street_name: text(r.street_name),
    street_number: text(r.street_number),
    neighborhood: text(name(r.neighborhood)),
    city: text(name(r.city)),
    state: text(name(r.state)),
    zip_code: text(r.zip_code),
    geolocation_type: text(r.geolocation_type),
    delivery_preference: text(r.delivery_preference),

    sender_city: text(name(s.city)),
    sender_state: text(name(s.state)),

    estimated_delivery_date: ts(eta.date),
    estimated_delivery_from: text(eta.time_frame?.from),
    estimated_delivery_to: text(eta.offset?.date),
    estimated_handling_limit: ts(opt.estimated_handling_limit?.date),

    items_quantity: itemsQuantity(items),
    weight: dims.weight,
    dimensions: dims.dimensions,
    shipping_items: json(items),

    declared_value: num(shipment.declared_value),
    delays: json(Array.isArray(shipment.delay) ? shipment.delay : null),
    date_first_printed: ts(shipment.date_first_printed ?? history.date_first_printed),
    ml_last_updated: ts(shipment.last_updated),
    shipping_cost: num(opt.cost),
    shipping_list_cost: num(opt.list_cost),

    raw_shipment: json(shipment),
    raw_order: json(order),
  };
}

/* ---------- persistencia ---------- */

const COLUMNS = Object.keys(mapMlData());

// Upsert. Si la orden no vino (raw_order/pack_id nulos) se conserva la que ya
// estaba: la orden casi no cambia y no se pide en cada refresco de estado.
async function saveMlData(db, deliveryId, shipment, order = null) {
  const data = mapMlData(shipment, order);
  const keepIfNull = new Set(["pack_id", "raw_order"]);
  const cols = ["delivery_id", ...COLUMNS];
  const values = [deliveryId, ...COLUMNS.map((c) => data[c])];
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const updates = COLUMNS.map((c) =>
    keepIfNull.has(c) ? `${c} = COALESCE(EXCLUDED.${c}, public.delivery_ml_data.${c})` : `${c} = EXCLUDED.${c}`
  );
  await db.query(
    `INSERT INTO public.delivery_ml_data (${cols.join(", ")})
     VALUES (${placeholders.join(", ")})
     ON CONFLICT (delivery_id) DO UPDATE SET ${updates.join(", ")}, updated_at = NOW()`,
    values
  );
  return data;
}

// ¿Ya tenemos la orden de este envío? (para no pedirla en cada refresco)
async function hasOrder(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.delivery_ml_data WHERE delivery_id = $1 AND raw_order IS NOT NULL`,
    [deliveryId]
  );
  return rows.length > 0;
}

// La orden es un dato complementario: si falla, el envío entra igual y la
// orden se completa en un refresco posterior.
async function fetchOrder(accessToken, orderId) {
  if (!orderId) return null;
  try {
    return await mlRequest(`${ML_API}/orders/${orderId}`, { headers: bearer(accessToken) });
  } catch (e) {
    console.warn(`[ml] no se pudo traer la orden ${orderId}: ${e.message}`);
    return null;
  }
}

module.exports = { mapMlData, saveMlData, hasOrder, fetchOrder };