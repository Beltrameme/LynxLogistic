const express = require("express");
const router = express.Router();
const {pool} = require("../../config/database")
const {requireAdminPermit, allowRoles} = require("../../auth/roles")
const { can, hasAny } = require("../../auth/permissions")

// El token de push no sale en ninguna respuesta: quien lo tiene puede
// mandarle avisos falsos a ese teléfono. Ningún cliente lo lee. Tampoco la
// suscripción de avisos del navegador (auditoría 19-nov, RUT-03).
function withoutPushToken(row) {
  if (!row) return row;
  const { push_token, web_push_subscription, ...safe } = row;
  return safe;
}

//create
// El dispositivo es siempre del usuario logueado. Antes se tomaba el
// `userID` del body: cualquiera le creaba un dispositivo a otro.
router.post("/",allowRoles("ADMIN", "SELLER", "DRIVER"), async (req, res) => {
  const userID = req.user.id;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.devices
      (user_id) 
      VALUES ($1) RETURNING id`,
      [userID]
    );
    const deviceID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Dispositivo creado Exitosamente", deviceID:deviceID});
  } catch (error) {
    console.error("❌ Error creando dispositivo:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all
router.get("/",can("usuarios.dispositivos"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const devices = await client.query(
      `SELECT * FROM public.devices`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Dispositivos", devices: devices.rows.map(withoutPushToken)});
  } catch (error) {
    console.error("❌ Error obteniendo dispositivos:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get device
// El dueño, o un admin con db_access (el resto de /v2/devices ya lo pide).
router.get("/:id",allowRoles("ADMIN", "SELLER", "DRIVER"), async (req, res) => {
  const deviceId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const device = await client.query(
      `SELECT * FROM public.devices WHERE id = $1`,
      [deviceId]
    );
    client.release();
    const row = device.rows[0];
    const propio = row && String(row.user_id) === String(req.user.id);
    if (row && !propio && !(req.user.rol === "ADMIN" && await hasAny(req.user, "usuarios.dispositivos"))) {
      return res.status(403).json({ ok: false, error: "Ese dispositivo no es tuyo" });
    }
    res.status(200).json({ok: true, message: `Trayendo Dispisitivo ID: ${deviceId}`, device: withoutPushToken(row)});
  } catch (error) {
    console.error("❌ Error obteniendo dispositivo:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update device
// No cambia el token de push ni la suscripción del navegador: eso lo hace
// solo el dueño del teléfono, por PUT /:id/token (auditoría 19-nov, RUT-03).
router.put("/:id",can("usuarios.dispositivos"), async (req, res) => {
  const deviceId = req.params.id;
  const device = req.body.device;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.devices
      SET device_name = $2,
      platform = $3,
      latitude = $4,
      longitude = $5,
      updated_at = NOW()
      WHERE id = $1`,
      [deviceId, device.device_name, device.platform, device.latitude, device.longitude]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Dispositivo ID: ${deviceId}`});
  } catch (error) {
    console.error("❌ Error actualizando dispositivo:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete device
router.delete("/:id",can("usuarios.dispositivos"), async (req, res) => {
  const deviceId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.devices WHERE id = $1`,
      [deviceId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Dispositio: ${deviceId}`});
  } catch (error) {
    console.error("❌ Error eliminando dispositivo:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//activate toggle
router.put("/:id/activate",can("usuarios.dispositivos"), async (req, res) => {
  const deviceId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.devices
      SET
      available = NOT available,
      updated_at = NOW()
      WHERE id = $1`,
      [deviceId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Dispositivo: ${deviceId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando dispositivo:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update device location
router.put("/:id/locate",can("usuarios.dispositivos"), async (req, res) => {
  const deviceId = req.params.id;
  const location = req.body.location;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.devices
      SET
      latitude = $2,
      longitude = $3,
      updated_at = NOW()
      WHERE id = $1`,
      [deviceId,location.latitude, location.longitude]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Activando Ubicacion de Dispositivo: ${deviceId}`});
  } catch (error) {
    console.error("❌ Error ubicando dispositivo:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update token
// Solo el dueño anota el token de su teléfono. Antes cualquiera ponía el
// suyo en el dispositivo de otro (un coordinador, otro chofer) y desde ahí
// recibía sus avisos: asignaciones con direcciones, ofertas, escalados.
router.put("/:id/token",allowRoles("ADMIN", "SELLER", "DRIVER"), async (req, res) => {
  const deviceId = req.params.id;
  const token = req.body.token
  const platform = req.body.platform
  const name = req.body.name
  let client;
  try {
    client = await pool.connect();
    const owner = await client.query(`SELECT user_id FROM public.devices WHERE id = $1`, [deviceId]);
    if (!owner.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Dispositivo inexistente" });
    }
    if (String(owner.rows[0].user_id) !== String(req.user.id)) {
      client.release();
      return res.status(403).json({ ok: false, error: "Ese dispositivo no es tuyo" });
    }
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.devices
      SET
      push_token = $2,
      platform = $3,
      device_name = $4,
      updated_at = NOW()
      WHERE id = $1`,
      [deviceId, token, platform, name]
    );
    // Un token de push es de un solo usuario: si este teléfono estaba anotado
    // con otro (cambió de mano, o alguien entró con otra cuenta), se lo saca.
    if (token) {
      await client.query(
        `UPDATE public.devices SET push_token = NULL, updated_at = NOW() WHERE push_token = $2 AND id <> $1`,
        [deviceId, token]
      );
    }
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Activando Token Push Dispositivo: ${deviceId}`});
  } catch (error) {
    console.error("❌ Error actualizando token:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get device location
router.get("/:id/locate",can("usuarios.dispositivos"), async (req, res) => {
  const deviceId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const device = await client.query(
      `SELECT latitude, longitude FROM public.devices WHERE id = $1`,
      [deviceId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Dispisitivo ID: ${deviceId}`, device: device.rows[0]});
  } catch (error) {
    console.error("❌ Error obteniendo dispositivo:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

module.exports = router;