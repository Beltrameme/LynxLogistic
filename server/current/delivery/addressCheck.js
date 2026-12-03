// Aviso de dirección dudosa en el alta manual (pedido de Lautaro, decisión
// del 3-dic-2026): antes de crear el envío, el panel busca la dirección con
// el mismo buscador de la herramienta de ubicaciones y avisa si:
//   - no aparece en el mapa, o aparece con poca precisión;
//   - el código postal que da el mapa no es el cargado;
//   - cae fuera de la Argentina;
//   - por la ubicación iría a una estantería y por el código postal a otra
//     (el polígono manda, así que el paquete iría a la equivocada).
// Solo avisa: no bloquea, no guarda las coordenadas y no escribe nada. Los
// textos no nombran estanterías: también lo ve el Seller.

const geocode = require("./geocoding/geocodeService");
const { pickBestCandidate } = require("./geocoding/batchGeocodeService");
const geo = require("./geoService");
const shelves = require("../warehouse/shelfService");
const { insideArgentina } = require("../warehouse/lookupService");
const polygon = require("../zones/polygon");

const warning = (code, text) => ({ code, text });

// input: { direccion, codigo_postal, localidad, provincia }.
// Devuelve { checked, warnings }. checked=false: no se pudo buscar (faltan
// datos o el buscador falló); el alta sigue como siempre.
async function checkAddress(db, input = {}, { search = geocode.searchAddress } = {}) {
  const postalCodeNorm = geo.normalizePostalCode(input.codigo_postal);
  let candidates;
  try {
    candidates = await search({
      direccion: input.direccion, codigoPostal: input.codigo_postal, localidad: input.localidad, provincia: input.provincia,
    });
  } catch (err) {
    if (err instanceof geocode.GeocodeError) return { checked: false, warnings: [] };
    throw err;
  }
  const best = pickBestCandidate(candidates);
  if (!best) {
    return { checked: true, warnings: [warning("NOT_FOUND", "No encontramos esa dirección en el mapa: revisá calle, altura y localidad.")] };
  }

  const warnings = [];
  const reasons = best.confidence?.reasons ?? [];
  const point = polygon.toPoint(best.latitude, best.longitude);
  if (point && !insideArgentina(point)) {
    warnings.push(warning("OUT_OF_COUNTRY", "La dirección cae fuera de la Argentina: revisala."));
  }
  if (reasons.includes("postal code mismatch")) {
    const cp = best.postalCode ? ` (${best.postalCode})` : "";
    warnings.push(warning("CP_MISMATCH", `El mapa da otro código postal para esa dirección${cp}: revisá la dirección y el CP.`));
  } else if (best.confidence?.level === "low") {
    warnings.push(warning("LOW_CONFIDENCE", "No encontramos esa dirección con precisión: revisá calle, altura y localidad."));
  }

  // Cruce de estanterías, con la misma regla de la recepción.
  if (point && postalCodeNorm) {
    const warehouseId = await shelves.defaultWarehouseId(db);
    const byLocation = await shelves.shelfForDelivery(db, warehouseId, { postalCodeNorm, lat: best.latitude, lng: best.longitude });
    const byPostalCode = await shelves.shelfForPostalCode(db, warehouseId, postalCodeNorm);
    if (byLocation.matched_by === "polygon" && !byPostalCode.unclassified && byLocation.id !== byPostalCode.id) {
      warnings.push(warning("ZONE_MISMATCH", "La ubicación de la dirección y el código postal corresponden a zonas distintas: revisá los dos antes de crear el envío."));
    }
  }
  return { checked: true, warnings };
}

module.exports = { checkAddress };
