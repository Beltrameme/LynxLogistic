// Escritor de Delivery: el único lugar que sabe dejar un envío nuevo
// completo en Current (deliveries + delivery_status + delivery_financials),
// con la geolocalización evaluada al alta.
//
// Es persistencia pura. NO decide precio, cobertura, etiqueta, tracking de
// Mercado Libre ni de qué proveedor vino: eso lo resuelve quien llama (la
// API externa, un importador de integración, etc.) y lo pasa ya decidido.
// No abre transacción: corre dentro de la del caller, para que el envío y
// sus referencias externas queden o no queden juntos.
//
// Hoy lo usa el importador de integraciones (LightData). La API externa
// (current/seller/external.js) y el alta de Mercado Libre siguen con sus
// propios INSERT; pasarlos acá es un cambio aparte, con sus pruebas.

const geo = require("./geoService");

// Columnas de deliveries que se aceptan. Cualquier otra clave se ignora: el
// caller no puede escribir driver_id, lynx_code ni nada operativo por acá.
const DELIVERY_COLUMNS = [
  "store_id", "account_id", "id_venta_ml", "usuario_ml_id", "method", "origen",
  "nombre_fantasia", "nombre_destinatario", "telefono_destinatario", "comentario_destino",
  "direccion", "codigo_postal", "localidad", "provincia",
  "delivery_latitude", "delivery_longitude", "aditional_notes",
  "tipo_envio", "is_turbo", "cantidad_bultos", "tracking", "external_reference",
];

// Largo de las columnas de texto (VARCHAR) que se llenan por acá. Un dato de
// afuera más largo que la columna hacía fallar el INSERT entero (22001, sin
// decir qué campo) y el envío no entraba nunca: se recorta y se informa en
// `truncated`, y el texto completo sigue en el proveedor. external_reference
// no está: es un identificador y recortarlo cambiaría a qué apunta.
const TEXT_LIMITS = Object.freeze({
  id_venta_ml: 255, method: 255, origen: 255, nombre_fantasia: 255, nombre_destinatario: 255,
  telefono_destinatario: 40, comentario_destino: 255, direccion: 255, codigo_postal: 255,
  localidad: 255, provincia: 255, aditional_notes: 255, tipo_envio: 255,
  status: 255, status_ml: 255, updated_by: 255,
});
const MAX_BULTOS = 32767; // cantidad_bultos es SMALLINT

// Recorta `value` a `limit` caracteres (los de Postgres: puntos de código,
// no unidades UTF-16). Anota en `truncated` el campo y el largo original,
// nunca el texto.
function fitText(value, limit, campo, truncated) {
  if (value === undefined || value === null || !limit) return value;
  const s = String(value);
  if (s.length <= limit) return value;
  const chars = Array.from(s);
  if (chars.length <= limit) return value;
  truncated.push({ campo, largo: chars.length, limite: limit });
  return chars.slice(0, limit).join("");
}

class DeliveryWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = "DeliveryWriteError";
  }
}

// delivery: columnas de deliveries (ver DELIVERY_COLUMNS).
// status:   { status, status_ml, updated_by } — el estado comercial inicial.
// geoSource/geoActor: de dónde salieron las coordenadas (ver CHECK de
//           delivery_status.geo_source: 'ml' | 'store' | 'retry' | 'manual').
// financials: { precio_cliente, importe_cobranza } opcionales.
// Devuelve { id, geo_status, postal_code_norm, truncated }: truncated lista
// los campos que no entraban ([{ campo, largo, limite }], o { campo, valor,
// limite } para cantidad_bultos fuera de rango, que pasa a 1).
async function createDelivery(db, { delivery = {}, status = {}, financials = {}, geoSource = "store", geoActor = null } = {}) {
  if (!delivery.store_id) throw new DeliveryWriteError("store_id es obligatorio");
  if (!delivery.account_id) throw new DeliveryWriteError("account_id es obligatorio");

  const g = geo.geoFieldsFor(
    {
      codigo_postal: delivery.codigo_postal,
      direccion: delivery.direccion,
      delivery_latitude: delivery.delivery_latitude,
      delivery_longitude: delivery.delivery_longitude,
    },
    { source: geoSource, actor: geoActor }
  );

  const truncated = [];
  const cols = DELIVERY_COLUMNS.filter((c) => delivery[c] !== undefined);
  const values = cols.map((c) => fitText(delivery[c], TEXT_LIMITS[c], c, truncated));
  const iBultos = cols.indexOf("cantidad_bultos");
  if (iBultos >= 0 && values[iBultos] !== null) {
    const n = Number(values[iBultos]);
    if (!Number.isInteger(n) || n < 1 || n > MAX_BULTOS) {
      truncated.push({ campo: "cantidad_bultos", valor: String(values[iBultos]).slice(0, 20), limite: MAX_BULTOS });
      values[iBultos] = 1;
    }
  }
  cols.push("postal_code_norm");
  values.push(g.postal_code_norm);
  const placeholders = cols.map((_, i) => `$${i + 1}`);

  const { rows } = await db.query(
    `INSERT INTO public.deliveries (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING id::int AS id`,
    values
  );
  const id = rows[0].id;

  await db.query(
    `INSERT INTO public.delivery_status
       (delivery_id, status, status_ml, updated_by, fecha_wynflex,
        geo_status, geo_source, geo_resolved_at, geo_resolved_by)
     VALUES ($1, $2, $3, $4, NOW(), $5, $6, $7, $8)`,
    [id, fitText(status.status ?? null, TEXT_LIMITS.status, "status", truncated),
     fitText(status.status_ml ?? null, TEXT_LIMITS.status_ml, "status_ml", truncated),
     fitText(status.updated_by ?? "System", TEXT_LIMITS.updated_by, "updated_by", truncated),
     g.geo_status, g.geo_source, g.geo_resolved_at, g.geo_resolved_by]
  );

  await db.query(
    `INSERT INTO public.delivery_financials (delivery_id, precio_cliente, importe_cobranza) VALUES ($1, $2, $3)`,
    [id, financials.precio_cliente ?? null, financials.importe_cobranza ?? null]
  );

  return { id, geo_status: g.geo_status, postal_code_norm: g.postal_code_norm, truncated };
}

module.exports = { createDelivery, fitText, DeliveryWriteError, DELIVERY_COLUMNS, TEXT_LIMITS };
