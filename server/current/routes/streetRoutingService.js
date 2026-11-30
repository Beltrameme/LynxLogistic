// Ruteo por calles para el mapa de recorridos: la matriz de tiempos con la
// que la web ordena las paradas (lib/routeOrder) y el trazado para dibujarlo.
// No toca la base: recibe puntos y devuelve números. Valhalla queda detrás
// del servidor (valhallaClient.js); el navegador nunca le habla directo.

const valhalla = require("./valhallaClient");
const { inArgentina } = require("../utils/argentina");

// 200 paradas + inicio + fin. Más que eso, el optimizador de Valhalla se
// cae (medido); la matriz tiene el mismo tope en el gateway.
const MAX_POINTS = 202;
// /route acepta hasta 50 puntos por consulta: el trazado va en tramos que
// comparten el punto de unión.
const CHUNK = 50;

class StreetRoutingError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "StreetRoutingError";
    this.statusCode = statusCode;
  }
}

function parsePoints(raw) {
  if (!Array.isArray(raw)) throw new StreetRoutingError("points debe ser una lista de { lat, lng }");
  if (raw.length < 2) throw new StreetRoutingError("Hacen falta al menos 2 puntos");
  if (raw.length > MAX_POINTS) throw new StreetRoutingError(`Como mucho ${MAX_POINTS - 2} paradas más inicio y fin (llegaron ${raw.length} puntos)`);
  return raw.map((p, i) => {
    const lat = Number(p?.lat), lng = Number(p?.lng);
    if (!inArgentina(lat, lng)) throw new StreetRoutingError(`El punto ${i + 1} no es una coordenada válida de la Argentina`);
    return { lat, lng };
  });
}

// El error del cliente (que conoce a Valhalla) pasa al contrato propio, con
// el mismo mensaje y status: el router solo conoce StreetRoutingError.
const translate = (err) => (err instanceof valhalla.ValhallaError ? new StreetRoutingError(err.message, err.statusCode) : err);

// `opts` (timeoutMs, vehicle) pasa al cliente: lo usa el plan de los Turbos.
async function streetMatrix(rawPoints, opts = {}) {
  const points = parsePoints(rawPoints);
  try { return await valhalla.matrix(points, opts); } catch (err) { throw translate(err); }
}

async function streetShape(rawPoints) {
  const points = parsePoints(rawPoints);
  const chunks = [];
  for (let i = 0; i < points.length - 1; i += CHUNK - 1) chunks.push(points.slice(i, i + CHUNK));
  try {
    const parts = await Promise.all(chunks.map((c) => valhalla.route(c)));
    return {
      shapes: parts.flatMap((p) => p.shapes),
      km: Math.round(parts.reduce((s, p) => s + p.km, 0) * 1000) / 1000,
      seconds: parts.reduce((s, p) => s + p.seconds, 0),
    };
  } catch (err) { throw translate(err); }
}

module.exports = { streetMatrix, streetShape, StreetRoutingError, MAX_POINTS, CHUNK };
