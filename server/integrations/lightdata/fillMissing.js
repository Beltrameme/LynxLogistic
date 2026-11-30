// Datos que LightData informó DESPUÉS de importar el envío. El sincronizador
// lo trae apenas LightData lo ve (≈1 minuto), a veces antes de que LightData
// tenga la dirección del comprador; la fila de Legacy se completa más tarde y
// el envío quedaba para siempre «Dirección sin informar» (recorrido #351:
// 814199, 814004, 813925, 813849 y 813788, dids 1659053, 1658907, 1658804,
// 1658723 y 1658680). Solo el estado se volvía a copiar.
//
// Completa SOLO lo vacío en Current: nunca pisa un dato cargado (ni el que
// corrigió alguien a mano). Mismo mapeo que el alta (rules.toDeliveryInput)
// y mismos largos que el escritor de Delivery. Las coordenadas van de a par
// y solo si las de Current no sirven (nulas o 0). Solo envíos de la cuenta
// «LightData» sin cuenta de Mercado Libre: lo que entró por OAuth no se toca.
// Un UPDATE atómico que no escribe nada si no hay qué completar: correrlo
// dos veces es lo mismo que una. Si cambió dónde va el paquete, se vuelve a
// evaluar su geolocalización (geoService.recompute), como en el alta.

const rules = require("./rules");
const { fitText, TEXT_LIMITS } = require("../../current/delivery/deliveryWriter");
const geo = require("../../current/delivery/geoService");

// El comentario NO: después de la entrega LightData pone en «observaciones»
// la nota del chofer («Recibió Fulano, DNI …»), que no es una indicación para
// entregar y no tiene que verla otro chofer (12-nov-2026). En el alta sí se
// copia (ahí es la indicación de la tienda).
const TEXT_FIELDS = [
  "nombre_destinatario", "telefono_destinatario",
  "direccion", "codigo_postal", "localidad", "provincia", "id_venta_ml",
];
// Coordenadas solo dentro de Argentina: LightData tiene algunas geocodificadas
// en otro país (rules.coord ya descarta el 0).
const enArgentina = (lat, lng) => lat != null && lng != null
  && lat >= rules.AR_BOUNDS.lat[0] && lat <= rules.AR_BOUNDS.lat[1]
  && lng >= rules.AR_BOUNDS.lng[0] && lng <= rules.AR_BOUNDS.lng[1];
const coordsDe = (delivery) => (enArgentina(delivery.delivery_latitude, delivery.delivery_longitude)
  ? [delivery.delivery_latitude, delivery.delivery_longitude] : [null, null]);
// Cambian dónde va el paquete: se reevalúa la geolocalización.
const GEO_FIELDS = new Set(["direccion", "codigo_postal", "delivery_latitude"]);

const empty = (col) => `btrim(COALESCE(old.${col}, '')) = ''`;
const NO_COORDS = `(old.delivery_latitude IS NULL OR old.delivery_latitude = 0 OR old.delivery_longitude IS NULL OR old.delivery_longitude = 0)`;

// $1 envío, $2..$8 textos (TEXT_FIELDS), $9 latitud, $10 longitud.
const LAT = `$${TEXT_FIELDS.length + 2}::double precision`;
const LNG = `$${TEXT_FIELDS.length + 3}::double precision`;
const FILL_SQL = `
  WITH old AS (
    SELECT d.id, ${TEXT_FIELDS.map((c) => `d.${c}`).join(", ")}, d.delivery_latitude, d.delivery_longitude
      FROM public.deliveries d
      JOIN public.account_data a ON a.id = d.account_id AND a.provider = 'lightdata'
     WHERE d.id = $1 AND d.usuario_ml_id IS NULL
     FOR UPDATE OF d)
  UPDATE public.deliveries d SET
    ${TEXT_FIELDS.map((c, i) => `${c} = CASE WHEN ${empty(c)} AND $${i + 2}::text IS NOT NULL THEN $${i + 2}::text ELSE old.${c} END`).join(",\n    ")},
    delivery_latitude  = CASE WHEN ${NO_COORDS} AND ${LAT} IS NOT NULL AND ${LNG} IS NOT NULL THEN ${LAT} ELSE old.delivery_latitude END,
    delivery_longitude = CASE WHEN ${NO_COORDS} AND ${LAT} IS NOT NULL AND ${LNG} IS NOT NULL THEN ${LNG} ELSE old.delivery_longitude END
  FROM old
  WHERE d.id = old.id
    AND (${TEXT_FIELDS.map((c, i) => `(${empty(c)} AND $${i + 2}::text IS NOT NULL)`).join("\n      OR ")}
      OR (${NO_COORDS} AND ${LAT} IS NOT NULL AND ${LNG} IS NOT NULL))
  RETURNING array_remove(ARRAY[
    ${[...TEXT_FIELDS, "delivery_latitude"].map((c) => `CASE WHEN d.${c} IS DISTINCT FROM old.${c} THEN '${c}' END`).join(",\n    ")}
  ], NULL) AS filled`;

// Completa el envío `deliveryId` con la fila de Legacy `row`, dentro de la
// transacción `db`. Devuelve { filled: [columnas completadas], truncated }.
async function fillMissing(db, deliveryId, row) {
  const input = rules.toDeliveryInput(row, { storeId: null, accountId: null });
  const truncated = [];
  const texts = TEXT_FIELDS.map((c) => fitText(input.delivery[c] ?? null, TEXT_LIMITS[c], c, truncated));
  const [lat, lng] = coordsDe(input.delivery);
  const { rows } = await db.query(FILL_SQL, [deliveryId, ...texts, lat, lng]);
  const filled = rows[0]?.filled ?? [];
  if (filled.some((c) => GEO_FIELDS.has(c))) {
    await geo.recompute(db, deliveryId, { source: input.geoSource, actor: "lightdata" });
  }
  return { filled, truncated: filled.length ? truncated.filter((t) => filled.includes(t.campo)) : [] };
}

// Qué completaría fillMissing sobre `current` (las columnas de TEXT_FIELDS y
// las coordenadas del envío), sin escribir nada: para contar antes de
// desplegar (scripts/lightdata-completar-conteo.js). Misma regla que FILL_SQL.
function fillableFields(current, row) {
  const input = rules.toDeliveryInput(row, { storeId: null, accountId: null }).delivery;
  const blank = (v) => v === null || v === undefined || String(v).trim() === "";
  const noCoord = (v) => v === null || v === undefined || Number(v) === 0;
  const out = TEXT_FIELDS.filter((c) => blank(current[c]) && input[c] != null);
  const [lat, lng] = coordsDe(input);
  if ((noCoord(current.delivery_latitude) || noCoord(current.delivery_longitude))
      && lat != null && lng != null) out.push("delivery_latitude");
  return out;
}

module.exports = { fillMissing, fillableFields, TEXT_FIELDS };
