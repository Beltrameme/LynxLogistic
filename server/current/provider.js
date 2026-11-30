const express = require("express");
const router = express.Router();
const {pool} = require("../config/database")
const {allowRoles} = require("../auth/roles")
const { can, canIfAdmin } = require("../auth/permissions")

// Los proveedores se administran con el permiso de usuarios internos (ver
// TYPE_PERMISSION en auth/userScope.js). Quien tiene la casilla «usuarios» lo conserva.
const providersGuard = can("usuarios.administradores")

//create
router.post("/",providersGuard, async (req, res) => {
  const userID = req.body.userID;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.provider_data(user_id) VALUES ($1) RETURNING id`,
      [userID]
    );
    const providerID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Provider creado Exitosamente", providerID:providerID});
  } catch (error) {
    console.error("❌ Error creando provider:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all
router.get("/",providersGuard, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const providers = await client.query(
      `SELECT * FROM public.provider_data`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Providers", providers: providers.rows});
  } catch (error) {
    console.error("❌ Error obteniendo providers:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get provider
router.get("/:id",allowRoles("ADMIN", "PROVIDER"), canIfAdmin("usuarios.administradores"), async (req, res) => {
  const providerId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const provider = await client.query(
      `SELECT * FROM public.provider_data WHERE id = $1`,
      [providerId]
    );
    client.release();
    // Un proveedor ve solo su ficha (auditoría 19-nov, RUT-13).
    const row = provider.rows[0];
    if (req.user.rol === "PROVIDER" && row && String(row.user_id) !== String(req.user.id)) {
      return res.status(403).json({ ok: false, error: "Esa ficha no es tuya" });
    }
    res.status(200).json({ok: true, message: `Trayendo Provider ID: ${providerId}`, provider: row});
  } catch (error) {
    console.error("❌ Error obteniendo provider:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update provider
router.put("/:id",providersGuard, async (req, res) => {
  const providerId = req.params.id;
  const provider = req.body.provider;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.provider_data 
      SET 
      updated_at = NOW()
      WHERE id = $1`,
      [providerId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Provider ID: ${providerId}`});
  } catch (error) {
    console.error("❌ Error actualizando provider:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete provider
router.delete("/:id",providersGuard, async (req, res) => {
  const providerId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.provider_data WHERE id = $1`,
      [providerId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Provider: ${providerId}`});
  } catch (error) {
    console.error("❌ Error eliminando provider:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//activate toggle
router.put("/:id/activate",providersGuard, async (req, res) => {
  const providerId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.provider_data
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [providerId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Provider: ${providerId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando provider:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

module.exports = router;