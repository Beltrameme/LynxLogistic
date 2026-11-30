// El interruptor "Turbo" de la app del chofer. Se monta en /driver (sin
// prefijo de versión: es la ruta que la app ya llama desde el 3-sep).
//
//   POST /driver/availability/get   → { ok, turbo_active, turbo_enabled }
//   POST /driver/availability/set   { turbo_active } → idem
//
// El chofer sale del token; el `username` que manda la app en el cuerpo se
// ignora. Escribe solo turbo_active en legacy.driver_status: available y la
// última posición las siguen manejando el GPS y el heartbeat.

const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles } = require("../../auth/roles");

const router = express.Router();

async function driverOf(user) {
  const { rows } = await pool.query(
    `SELECT d.id::int AS id, d.turbo_enabled, u.username FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
      WHERE d.user_id = $1 AND d.active IS DISTINCT FROM false LIMIT 1`,
    [user.id]
  );
  return rows[0] ?? null;
}

async function currentState(username) {
  const { rows } = await pool.query(`SELECT turbo_active FROM legacy.driver_status WHERE username = $1`, [username]);
  return rows[0]?.turbo_active === true;
}

router.post("/availability/get", allowRoles("DRIVER"), async (req, res) => {
  try {
    const driver = await driverOf(req.user);
    if (!driver) return res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
    res.json({ ok: true, turbo_active: await currentState(driver.username), turbo_enabled: driver.turbo_enabled === true });
  } catch (err) {
    console.error("❌ /driver/availability/get", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post("/availability/set", allowRoles("DRIVER"), async (req, res) => {
  try {
    const driver = await driverOf(req.user);
    if (!driver) return res.status(403).json({ ok: false, error: "El usuario no tiene ficha de chofer activa" });
    const value = req.body?.turbo_active;
    if (typeof value !== "boolean") return res.status(400).json({ ok: false, error: "turbo_active debe ser booleano" });
    await pool.query(
      `INSERT INTO legacy.driver_status (username, turbo_active, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (username) DO UPDATE SET turbo_active = EXCLUDED.turbo_active, updated_at = NOW()`,
      [driver.username, value]
    );
    res.json({ ok: true, turbo_active: value, turbo_enabled: driver.turbo_enabled === true });
  } catch (err) {
    console.error("❌ /driver/availability/set", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;
