const express = require("express");
const router = express.Router();
const {pool} = require("../config/database")
const { haversineKm} = require("../utils/push")
const {requireAdminPermit, allowRoles} = require("../auth/roles")
const { can } = require("../auth/permissions")


router.post('/devices/register', can("usuarios.dispositivos"), async (req, res) => {
  const { username, rol, expoPushToken, platform, vehicleType, lat, lng } = req.body;
  if (!expoPushToken || !username) {
    return res.status(400).json({ ok: false, error: 'Falta token o username' });
  }
  try {
    await pool.query(
      `INSERT INTO legacy.devices (username, rol, expo_push_token, platform, vehicle_type, last_lat, last_lng)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT DO NOTHING`,
      [username, rol || null, expoPushToken, platform || null, vehicleType || null, lat || null, lng || null]
    );
    if ((rol || '').toLowerCase() === 'driver') {
      await pool.query(
        `INSERT INTO legacy.driver_status (username, available, last_lat, last_lng, vehicle_type, updated_at)
         VALUES ($1,true,$2,$3,$4,NOW())
         ON CONFLICT (username) DO UPDATE
         SET available=true, last_lat=$2, last_lng=$3, vehicle_type=$4, updated_at=NOW()`,
        [username, lat || null, lng || null, vehicleType || null]
      );
    }
    return res.json({ ok: true });
  } catch (e) {
    console.error('❌ /devices/register', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// Heartbeat de driver (ubicación + disponibilidad)
router.post('/drivers/heartbeat', can("usuarios.dispositivos"), async (req, res) => {
  // El chofer sale del token: el username del body se ignora.
  const username = req.user?.username;
  const { available, lat, lng, vehicleType } = req.body;
  if (!username) return res.status(401).json({ ok: false, error: 'No autenticado' });
  try {
    await pool.query(
      `INSERT INTO legacy.driver_status (username, available, last_lat, last_lng, vehicle_type, updated_at)
       VALUES ($1,$2,$3,$4,$5,NOW())
       ON CONFLICT (username) DO UPDATE
       SET available=$2, last_lat=$3, last_lng=$4, vehicle_type=$5, updated_at=NOW()`,
      [username, !!available, lat || null, lng || null, vehicleType || null]
    );
    return res.json({ ok: true });
  } catch (e) {
    console.error('❌ /drivers/heartbeat', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// Consulta de drivers cercanos (debug)
router.get('/drivers/nearby', can("usuarios.dispositivos"), async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lng = parseFloat(req.query.lng);
  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    return res.status(400).json({ ok: false, error: 'lat/lng inválidos' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT username, available, last_lat, last_lng, vehicle_type FROM legacy.driver_status WHERE available=true`
    );
    const mapped = rows.map(r => ({
      ...r,
      distance_km: (r.last_lat && r.last_lng) ? haversineKm(lat, lng, r.last_lat, r.last_lng) : null
    })).sort((a,b) => (a.distance_km ?? 1e9) - (b.distance_km ?? 1e9));
    return res.json({ ok: true, drivers: mapped });
  } catch (e) {
    console.error('❌ /drivers/nearby', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;