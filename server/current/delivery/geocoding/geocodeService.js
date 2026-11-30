// Abstracción propia de Lynx para geocodificación. La UI y la ruta HTTP
// hablan con ESTE módulo, nunca con un proveedor puntual — así el día que
// LocationIQ se cambie por Mapbox u otro, este es el único archivo a tocar.
//
//   GeoResolutionPanel → Lynx API (route) → geocodeService.js → locationIqClient.js
//
// searchAddress() devuelve candidatos ya normalizados al contrato de Lynx,
// nunca la respuesta cruda del proveedor, cada uno con su `confidence` ya
// evaluada (ver confidence.js) — la UI no recalcula nada, solo pinta.

const locationIq = require("./locationIqClient");
const { evaluateGeocodeCandidate } = require("./confidence");

class GeocodeError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "GeocodeError";
    this.statusCode = statusCode;
  }
}

// Un resultado de LocationIQ (Nominatim-shaped) al contrato de Lynx.
function normalizeCandidate(raw) {
  const addr = raw?.address || {};
  // "San Martín 1250", no "1250 San Martín": convención argentina.
  const streetLine = [addr.road, addr.house_number].filter(Boolean).join(" ").trim();

  return {
    latitude: Number(raw.lat),
    longitude: Number(raw.lon),
    displayName: raw.display_name || null,
    address: streetLine || addr.road || null,
    postalCode: addr.postcode || null,
    locality: addr.city || addr.town || addr.village || addr.suburb || addr.county || null,
    province: addr.state || null,
    providerMetadata: {
      provider: "locationiq",
      placeId: raw.place_id ?? null,
      importance: raw.importance != null ? Number(raw.importance) : null,
      class: raw.class ?? null,
      type: raw.type ?? null,
      osmType: raw.osm_type ?? null,
      osmId: raw.osm_id ?? null,
      matchQuality: raw.matchquality ?? null,
      boundingBox: raw.boundingbox ?? null,
    },
  };
}

// dirección + CP operativo + localidad + provincia. El llamador decide qué
// CP mandar (confirmed_postal_code si existe, si no codigo_postal) — este
// módulo no conoce el modelo de Delivery, solo recibe texto.
async function searchAddress(input = {}) {
  const { direccion, codigoPostal, localidad, provincia } = input;
  const street = String(direccion || "").trim();
  const postalcode = String(codigoPostal || "").trim();
  const city = String(localidad || "").trim();
  const state = String(provincia || "").trim();

  if (!street && !postalcode && !city) {
    throw new GeocodeError("No hay suficiente información para buscar (dirección, código postal o localidad)");
  }

  let raw;
  try {
    raw = await locationIq.searchStructured({ street, postalcode, city, state, country: "Argentina" });
  } catch (err) {
    if (err instanceof locationIq.LocationIqError) throw new GeocodeError(err.message, err.statusCode);
    throw err;
  }

  return raw
    .map(normalizeCandidate)
    .map((candidate) => ({ ...candidate, confidence: evaluateGeocodeCandidate(input, candidate) }));
}

module.exports = { searchAddress, GeocodeError };
