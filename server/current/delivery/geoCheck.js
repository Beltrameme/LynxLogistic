// POST /v2/deliveries/geo/check: aviso de dirección dudosa antes del alta
// manual (addressCheck.js). Busca la dirección y avisa si no aparece, si el
// mapa da otro CP, si cae fuera del país o (solo para el personal interno) si
// ubicación y CP van a zonas distintas. Solo avisa: no escribe nada y el panel
// deja crear igual. Mismos permisos que el alta (POST /v2/deliveries).
// Montado en su ruta exacta (index.js), no en /v2/deliveries: así el resto de
// los pedidos de envíos no pasa dos veces por verifyToken.
// Límite por usuario: el buscador (LocationIQ) tiene cuota y lo comparten la
// herramienta de ubicaciones y el lote de geolocalización; una tienda no
// puede agotarlo llamando en bucle.
const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles } = require("../../auth/roles");
const { canIfAdmin } = require("../../auth/permissions");
const addressCheck = require("./addressCheck");
const { checkAndConsume } = require("./publicTrackingRateLimit");

const router = express.Router();

function limitPerMinute() {
  const n = Number(process.env.GEO_CHECK_RATE_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : 30;
}

// Misma tabla de ventanas que el seguimiento público, con una clave propia por usuario.
async function rateLimit(req, res, next) {
  try {
    const r = await checkAndConsume(`geo-check:${req.user.id}`, { limit: limitPerMinute(), windowSeconds: 60 });
    if (!r.allowed) {
      res.set("Retry-After", String(r.retryAfterSeconds));
      return res.status(429).json({ ok: false, error: "Demasiadas revisiones de dirección seguidas: esperá un momento" });
    }
  } catch (err) {
    console.error("❌ /v2/deliveries/geo/check: límite", err.message);
  }
  return next();
}

router.post("/", allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.cargar"), rateLimit, async (req, res) => {
  const b = req.body ?? {};
  try {
    const out = await addressCheck.checkAddress(
      pool,
      { direccion: b.direccion, codigo_postal: b.codigo_postal, localidad: b.localidad, provincia: b.provincia },
      { includeZones: req.user.rol !== "SELLER" }
    );
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error("❌ /v2/deliveries/geo/check", err);
    res.status(500).json({ ok: false, error: "No se pudo revisar la dirección" });
  }
});

module.exports = router;
