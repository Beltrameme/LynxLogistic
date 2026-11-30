const { pool } = require("../config/database");

// Distancia Haversine en km
function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = d => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat/2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Busca driver disponible más cercano a (lat, lng)
async function findNearestAvailableDriver(lat, lng) {
  if (lat == null || lng == null) return null;
  const { rows } = await pool.query(
    `SELECT username, available, last_lat, last_lng, vehicle_type
     FROM legacy.driver_status
     WHERE available = true AND last_lat IS NOT NULL AND last_lng IS NOT NULL`
  );
  if (!rows.length) return null;

  let best = null;
  let bestDist = Infinity;
  for (const r of rows) {
    const d = haversineKm(lat, lng, r.last_lat, r.last_lng);
    if (d < bestDist) {
      bestDist = d;
      best = { ...r, distance_km: d };
    }
  }
  return best;
}

// Tokens por username (rol opcional)
async function getUserPushTokens(username, role /* optional */) {
  const params = [username];
  let sql = `SELECT expo_push_token FROM legacy.devices WHERE LOWER(username)=LOWER($1)`;
  if (role) {
    sql += ` AND LOWER(rol)=LOWER($2)`;
    params.push(role);
  }
  const { rows } = await pool.query(sql, params);
  return rows.map(r => r.expo_push_token).filter(Boolean);
}

// Enviar notificaciones por Expo Push (requiere Node 18+ con fetch global)
async function sendExpoPush(tokens, message) {
  if (!tokens || tokens.length === 0) return { ok: true, sent: 0 };
  const body = tokens.map(t => ({
    to: t,
    sound: 'default',
    title: message.title || 'Wynflex',
    body: message.body || '',
    data: message.data || {}
  }));

  const res = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const txt = await res.text();
    console.error('❌ Expo push error:', txt);
    return { ok: false, error: txt };
  }
  const json = await res.json();
  return { ok: true, result: json };
}

module.exports = {
  haversineKm,
  findNearestAvailableDriver,
  getUserPushTokens,
  sendExpoPush
};