// Aviso de dirección dudosa en el alta manual (pedido de Lautaro, decisión
// del 3-dic-2026): antes de crear el envío, el panel busca la dirección con
// el mismo buscador de la herramienta de ubicaciones y avisa si:
//   - no aparece en el mapa, o aparece con poca precisión;
//   - el código postal que da el mapa no es el cargado;
//   - cae fuera de la Argentina;
//   - por la ubicación iría a una zona y por el código postal a otra. El alta
//     manual no guarda coordenadas: el envío se ubica por CP hasta que alguien
//     lo geolocaliza, y ahí manda el polígono. El cruce anticipa ese cambio.
// Solo avisa: no bloquea, no guarda las coordenadas y no escribe nada. Los
// textos no nombran estanterías, y el cruce de zonas solo se calcula para el
// personal interno (includeZones): a una tienda le revelaría los límites.
// Las zonas se miden contra el depósito por defecto, el mismo que usa
// «Consultar» cuando el usuario no tiene uno asignado.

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
async function checkAddress(db, input = {}, { search = geocode.searchAddress, includeZones = true } = {}) {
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

  // Cruce de zonas, con la misma regla de la recepción. Si falla (por ejemplo,
  // un depósito sin «Sin clasificar»), se pierde solo este aviso, no los otros.
  if (includeZones && point && postalCodeNorm) {
    try {
      const warehouseId = await shelves.defaultWarehouseId(db);
      const byLocation = await shelves.shelfForDelivery(db, warehouseId, { postalCodeNorm, lat: best.latitude, lng: best.longitude });
      const byPostalCode = await shelves.shelfForPostalCode(db, warehouseId, postalCodeNorm);
      if (byLocation.matched_by === "polygon" && !byPostalCode.unclassified && byLocation.id !== byPostalCode.id) {
        warnings.push(warning("ZONE_MISMATCH", "La ubicación de la dirección y el código postal corresponden a zonas distintas: revisá los dos antes de crear el envío."));
      }
    } catch (err) {
      console.error("⚠️ addressCheck: no se pudo comparar zonas", err.message);
    }
  }
  return { checked: true, warnings };
}

module.exports = { checkAddress };
