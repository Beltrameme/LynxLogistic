// Cliente HTTP de Valhalla (ruteo por calles). Es el ÚNICO archivo que conoce
// la forma de la API de Valhalla; el resto del backend pasa por
// streetRoutingService.js, que es el contrato propio de Lynx.
//
// VALHALLA_URL (p. ej. https://valhalla.zemcol.com) y VALHALLA_API_KEY (va en
// el header X-Api-Key que pide el gateway). Sin VALHALLA_URL el ruteo por
// calles está apagado: la web ordena y dibuja en línea recta, como antes.
// VALHALLA_COSTING elige el vehículo (auto por defecto; motorcycle, bicycle).
// VALHALLA_TIMEOUT_MS, cuánto se espera cada consulta (60000 por defecto).
// Están en server/.env.example. En los tests VALHALLA_URL apunta a un
// servidor falso.

const TIMEOUT_MS = Number(process.env.VALHALLA_TIMEOUT_MS) || 60000;

class ValhallaError extends Error {
  constructor(message, statusCode = 503) {
    super(message);
    this.name = "ValhallaError";
    this.statusCode = statusCode;
  }
}

const costing = () => process.env.VALHALLA_COSTING || "auto";
const loc = (p) => ({ lat: p.lat, lon: p.lng });

// `timeoutMs`: un tope propio para la consulta (el plan de un Turbo espera
// poco y, si no llega, estima en línea recta); sin él, VALHALLA_TIMEOUT_MS.
async function post(path, body, { timeoutMs = TIMEOUT_MS } = {}) {
  const base = process.env.VALHALLA_URL;
  if (!base) throw new ValhallaError("El ruteo por calles no está configurado (VALHALLA_URL)", 503);
  const key = process.env.VALHALLA_API_KEY;
  let res;
  try {
    res = await fetch(`${base.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { "X-Api-Key": key } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ValhallaError(`No se pudo contactar al ruteo por calles: ${err.message}`);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // 400 de Valhalla: el pedido no se puede rutear (un punto lejos de toda
    // calle, demasiadas paradas). Es un dato del recorrido, no una caída.
    if (res.status === 400 && json?.error) throw new ValhallaError(`Ruteo por calles: ${json.error}`, 422);
    if (res.status === 401) throw new ValhallaError("El ruteo por calles rechazó la clave (VALHALLA_API_KEY)");
    // El gateway limita a 10 consultas por segundo (ráfaga de 20) para todos
    // los que lo usan: no es un error del recorrido, alcanza con esperar.
    // Sigue siendo 503 (el servicio de afuera está saturado), no un 429 que
    // diría que el usuario pidió de más.
    if (res.status === 429) throw new ValhallaError("El ruteo por calles está saturado, probá en unos segundos", 503);
    // El gateway rechaza el cuerpo por tamaño: demasiados puntos para una consulta.
    if (res.status === 413) throw new ValhallaError("Demasiadas paradas para el ruteo por calles en una sola consulta", 422);
    throw new ValhallaError(`El ruteo por calles respondió ${res.status}`);
  }
  return json;
}

// Tiempo (segundos) y distancia (km) de cada punto a cada otro, por calle.
// null donde no hay camino. `vehicle` pisa VALHALLA_COSTING para esta
// consulta (motorcycle para un chofer en moto).
async function matrix(points, { timeoutMs, vehicle } = {}) {
  const locs = points.map(loc);
  const json = await post("/sources_to_targets", { sources: locs, targets: locs, costing: vehicle || costing(), units: "kilometers" }, timeoutMs ? { timeoutMs } : {});
  const rows = json?.sources_to_targets;
  if (!Array.isArray(rows) || rows.length !== points.length) throw new ValhallaError("El ruteo por calles devolvió una matriz incompleta");
  return {
    seconds: rows.map((r) => r.map((c) => (c?.time == null ? null : Math.round(c.time)))),
    km: rows.map((r) => r.map((c) => (c?.distance == null ? null : Math.round(c.distance * 1000) / 1000))),
  };
}

// Recorrido por calle pasando por los puntos en ese orden. Cada tramo viene
// como polyline codificada (precisión 6, la de Valhalla).
async function route(points) {
  const json = await post("/route", {
    locations: points.map((p) => ({ ...loc(p), type: "break" })),
    costing: costing(), units: "kilometers", directions_type: "none",
  });
  const trip = json?.trip;
  // Un 200 sin legs o sin summary rompía con un TypeError (500).
  if (!Array.isArray(trip?.legs) || !Number.isFinite(trip?.summary?.length) || !Number.isFinite(trip?.summary?.time)) {
    throw new ValhallaError("El ruteo por calles devolvió un recorrido vacío");
  }
  return { shapes: trip.legs.map((l) => l.shape), km: trip.summary.length, seconds: Math.round(trip.summary.time) };
}

module.exports = { matrix, route, ValhallaError };
