// Consultar un paquete en planta (solo lectura): a qué estantería le toca ir
// y en cuál está ahora. No escribe nada: no recepciona, no mueve y no guarda
// el QR. Lo usa «Consultar» de la app del picker (POST /v2/warehouse/lookup).
//
// «Le toca» sale de shelfForDelivery, la misma regla de la recepción: el
// polígono donde cae, si tiene coordenadas; si no, el código postal; si no,
// «Sin clasificar». Esa regla se queda con el primer polígono que encuentra
// y no mira el CP, así que el cruce polígono ≠ CP se calcula aparte con
// shelfForPostalCode. Ese cruce es la señal de una dirección mal ubicada:
// como el polígono gana, una dirección mal cargada que cae en el polígono de
// otra estantería manda el paquete ahí aunque el CP sea el correcto.

const shelves = require("./shelfService");
const polygon = require("../zones/polygon");

// Caja que contiene a la Argentina (Tierra del Fuego incluida), en grados.
// No es el límite exacto: detecta una dirección que se geolocalizó lejos (otro
// continente; el 0,0 ya cuenta como «sin coordenadas»), pero Uruguay y parte de Chile y de Paraguay caen
// adentro. Para esos casos está NO_POLYGON: con coordenadas que no caen en
// ningún polígono del depósito, la ubicación no ayudó a decidir.
const ARGENTINA = Object.freeze({ minLat: -55.2, maxLat: -21.7, minLng: -73.6, maxLng: -53.5 });

// Estados en los que el paquete está físicamente en planta.
const IN_PLANT = new Set(["ARRIVED_WAREHOUSE", "SHELVED"]);

const insideArgentina = ([lat, lng]) =>
  lat >= ARGENTINA.minLat && lat <= ARGENTINA.maxLat && lng >= ARGENTINA.minLng && lng <= ARGENTINA.maxLng;

const shelfOut = (s) => (s ? { id: s.id, code: s.code, name: s.name ?? null, unclassified: Boolean(s.unclassified) } : null);

const warning = (code, text, level = "warning") => ({ code, level, text });

// Avisos de la consulta, en el orden en que conviene leerlos.
function buildWarnings({ delivery, point, expected, byPostalCode, current, warehouseId }) {
  const list = [];
  const otherWarehouse = current !== null && current.warehouse_id !== warehouseId;
  if (!IN_PLANT.has(delivery.ops_status)) {
    list.push(warning("NOT_IN_PLANT", `No está en planta (estado: ${delivery.ops_status ?? "sin estado"}).`, "info"));
  } else if (otherWarehouse) {
    list.push(warning("OTHER_WAREHOUSE", `Figura en ${current.code}, una estantería de otro depósito.`));
  } else if (current !== null && current.id !== expected.id) {
    list.push(warning("MISPLACED", `Está en ${current.code} y le toca ${expected.code}: se corrige con «Mover de estantería».`));
  } else if (current === null) {
    list.push(warning("NOT_SHELVED", "Llegó a planta pero no está en ninguna estantería.", "info"));
  }
  if (point === null) {
    list.push(warning("NO_COORDS", "No tiene coordenadas: se ubica solo por código postal."));
  } else if (!insideArgentina(point)) {
    list.push(warning("OUT_OF_COUNTRY", "Las coordenadas caen fuera de la Argentina: revisá la dirección."));
  } else if (expected.matched_by !== "polygon") {
    list.push(warning("NO_POLYGON", "La ubicación no cae en ningún polígono: se ubica por código postal.", "info"));
  }
  if (expected.matched_by === "polygon" && !byPostalCode.unclassified && byPostalCode.id !== expected.id) {
    list.push(warning(
      "POLYGON_CP_MISMATCH",
      `Por la ubicación va a ${expected.code}, pero por el código postal iría a ${byPostalCode.code}: revisá la dirección.`
    ));
  }
  if (!delivery.postal_code_norm) list.push(warning("NO_POSTAL_CODE", "No tiene un código postal legible."));
  if (expected.unclassified) list.push(warning("UNCLASSIFIED", "Ninguna estantería le corresponde: va a «Sin clasificar»."));
  return list;
}

// deliveryId ya resuelto (resolveScan) y el depósito de quien consulta.
async function lookupDelivery(db, { deliveryId, warehouseId }) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.tracking::text AS tracking, d.lynx_code, d.nombre_fantasia AS store,
            d.nombre_destinatario AS receiver, d.direccion AS address, d.localidad AS locality,
            d.codigo_postal AS postal_code, d.postal_code_norm,
            d.delivery_latitude AS lat, d.delivery_longitude AS lng,
            ds.ops_status, ds.shelf_id::int AS shelf_id, ds.shelved_at
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [deliveryId]
  );
  const delivery = rows[0];
  if (!delivery) throw new shelves.ShelfError(`El envío ${deliveryId} no existe`, 404);

  const point = polygon.toPoint(delivery.lat, delivery.lng);
  const where = { postalCodeNorm: delivery.postal_code_norm, lat: delivery.lat, lng: delivery.lng };
  const expected = await shelves.shelfForDelivery(db, warehouseId, where);
  const byPostalCode = await shelves.shelfForPostalCode(db, warehouseId, delivery.postal_code_norm);
  // Solo cuenta como «está en» si quedó estanteado; un shelf_id viejo de un
  // paquete que ya salió a reparto no dice dónde está.
  const current = delivery.ops_status === "SHELVED" && delivery.shelf_id ? await shelves.getShelf(db, delivery.shelf_id) : null;

  return {
    delivery: {
      id: delivery.id, tracking: delivery.tracking, lynx_code: delivery.lynx_code,
      store: delivery.store, receiver: delivery.receiver, address: delivery.address, locality: delivery.locality,
      postal_code: delivery.postal_code, ops_status: delivery.ops_status ?? null, has_coords: point !== null,
    },
    expected_shelf: { ...shelfOut(expected), matched_by: expected.matched_by ?? null },
    by_postal_code: shelfOut(byPostalCode),
    current_shelf: current ? { ...shelfOut(current), warehouse_id: current.warehouse_id } : null,
    warnings: buildWarnings({ delivery, point, expected, byPostalCode, current, warehouseId }),
  };
}

module.exports = { ARGENTINA, insideArgentina, buildWarnings, lookupDelivery };
