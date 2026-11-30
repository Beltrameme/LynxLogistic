"use strict";
const { argentinaNowParts, isValidDateKey } = require("../performance/performance.periods");
const { SHIPPING_TYPES } = require("../performance/performance.shipping");
const source = require("./controlTower.source");
const { buildDashboard } = require("./controlTower.logic");
const { isPollerEnabled } = require("../lightdata/lightdataJob");

// Cadencia de la sincronización con Lightdata, con las mismas variables con
// las que index.js arranca el poller, para mostrar "cada N min" en la Torre.
function syncInfo(env) {
  const intervalMs = Number(env.LIGHTDATA_POLLER_INTERVAL_MS) || 300000;
  return { enabled: isPollerEnabled(env), intervalMinutes: Math.max(1, Math.round(intervalMs / 60000)) };
}

function validateQuery(query, today) {
  const date = query.date === undefined ? today : query.date;
  const shippingType = query.shippingType === undefined ? "all" : query.shippingType;
  if (typeof date !== "string" || !isValidDateKey(date) || date > today)
    return { error: "Seleccioná una fecha válida, hasta hoy, en formato YYYY-MM-DD." };
  if (typeof shippingType !== "string" || !SHIPPING_TYPES.includes(shippingType))
    return { error: "Tipo de envío inválido." };
  return { date, today, shippingType };
}

// `deps` permite probar el controller sin base de datos.
// Cada pantalla abierta pide el tablero cada minuto: el armado se comparte
// durante `cacheMs` entre todos los que piden el mismo día, y los pedidos
// simultáneos esperan la misma lectura en vez de repetirla.
function createGetDashboard({
  readShipmentsForDay = source.readShipmentsForDay,
  sourceInfo = source.SOURCE,
  nowParts = argentinaNowParts,
  env = process.env,
  cacheMs = 30000,
  clock = Date.now,
} = {}) {
  const cache = new Map();
  const loadDashboard = (options) => {
    const now = clock();
    // Vence lo terminado hace más de cacheMs; una lectura en curso se sigue compartiendo.
    for (const [key, entry] of cache) if (entry.done && now - entry.at >= cacheMs) cache.delete(key);
    const key = `${options.today}|${options.date}|${options.shippingType}`;
    if (!cache.has(key)) {
      // La carga activa de días anteriores solo tiene sentido para hoy (ver
      // buildDashboard); un día pasado se arma con el estado al cierre de ese día.
      const isToday = options.date === options.today;
      const entry = { at: now, done: false, promise: null };
      entry.promise = readShipmentsForDay(options.date, { includeCarryover: isToday, includeHistory: !isToday })
        .then((shipments) => buildDashboard(shipments, { ...options, source: sourceInfo }))
        .then(
          (dashboard) => {
            entry.done = true;
            entry.at = clock();
            return dashboard;
          },
          (error) => {
            // Un error no queda guardado; solo se borra esta entrada, no una más nueva.
            if (cache.get(key) === entry) cache.delete(key);
            throw error;
          },
        );
      cache.set(key, entry);
    }
    return cache.get(key).promise;
  };
  return async function getDashboard(req, res) {
    res.set("Cache-Control", "no-store");
    const options = validateQuery(req.query, nowParts().dateKey);
    if (options.error) return res.status(400).json({ ok: false, error: options.error });
    try {
      return res.json({ ...(await loadDashboard(options)), sync: syncInfo(env) });
    } catch (error) {
      console.error("[Torre de control] Falló la lectura:", error.message);
      return res.status(error.status || 500).json({
        ok: false,
        error: error.status ? error.message : "No se pudieron cargar los choferes. Probá actualizar en unos segundos.",
      });
    }
  };
}

module.exports = { getDashboard: createGetDashboard(), createGetDashboard, validateQuery };
