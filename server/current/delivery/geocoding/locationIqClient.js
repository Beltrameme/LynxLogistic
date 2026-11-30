// Cliente HTTP de LocationIQ. Es el ÚNICO archivo que conoce la forma de la
// API de LocationIQ (endpoint, parámetros, forma de la respuesta). Nada más
// en el backend ni en el frontend debería importar esto directamente — todo
// pasa por geocodeService.js, que es el contrato propio de Lynx.
//
// LOCATIONIQ_BASE_URL permite apuntar a un servidor falso en los tests, el
// mismo patrón que ya usa ML_BASE_URL en geoService.js para probar todo el
// circuito de Mercado Libre sin salir a internet.

const BASE_URL = process.env.LOCATIONIQ_BASE_URL || "https://us1.locationiq.com/v1";
// Sin tope, un LocationIQ colgado dejaba colgado el pedido (y el lote de
// geocodificación) hasta que cortara el socket. AbortSignal.timeout está
// desde Node 17.3; Express 5 ya pide Node 18 o más.
const TIMEOUT_MS = Number(process.env.LOCATIONIQ_TIMEOUT_MS) || 10000;

class LocationIqError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = "LocationIqError";
    this.statusCode = statusCode;
  }
}

// Structured search: calle + CP + localidad + provincia + país, cada uno su
// propio parámetro (no una sola cadena de texto libre).
async function searchStructured({ street, postalcode, city, state, country = "Argentina", limit = 5 }) {
  const apiKey = process.env.LOCATIONIQ_API_KEY;
  if (!apiKey) throw new LocationIqError("LOCATIONIQ_API_KEY no está configurada", 500);

  const params = new URLSearchParams({
    key: apiKey,
    format: "json",
    addressdetails: "1",
    normalizeaddress: "1",
    // matchquality trae matchlevel/matchcode: la señal real de calidad del
    // match (confirmado contra respuestas reales, Fase 2 — ver confidence.js).
    // Sin este parámetro, LocationIQ no lo incluye en la respuesta.
    matchquality: "1",
    limit: String(Math.min(Number(limit) || 5, 10)),
    countrycodes: "ar",
  });
  if (street) params.set("street", street);
  if (postalcode) params.set("postalcode", postalcode);
  if (city) params.set("city", city);
  if (state) params.set("state", state);
  if (country) params.set("country", country);

  let res;
  try {
    res = await fetch(`${BASE_URL}/search/structured?${params.toString()}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new LocationIqError(`No se pudo contactar al geocoder: ${err.message}`);
  }

  // LocationIQ (como Nominatim) responde 404 con {"error":"Unable to geocode"}
  // cuando no hay resultados: no es una falla, es "sin candidatos".
  if (res.status === 404) return [];

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new LocationIqError(
      body?.error || `El geocoder respondió ${res.status}`,
      res.status >= 500 ? 502 : 400
    );
  }

  const json = await res.json().catch(() => []);
  return Array.isArray(json) ? json : [];
}

module.exports = { searchStructured, LocationIqError };
