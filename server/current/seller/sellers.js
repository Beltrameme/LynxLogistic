const express = require("express");
const router = express.Router();
const {pool} = require("../../config/database")
const {requireAdminPermit, allowRoles, sellerOwnsSeller} = require("../../auth/roles")
const {stripExternalToken} = require("./storeFields")
const { can, canIfAdmin } = require("../../auth/permissions")

//create
router.post("/",can("usuarios.vendedores"), async (req, res) => {
  const userID = req.body.userID;
  const CUIT = req.body.CUIT;
  const razon_social = req.body.razon_social;
  const descuento = req.body.descuento;
  const condicionIVA = req.body.condicionIVA;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.seller_data(user_id, condicion_iva, CUIT, razon_social, descuento) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [userID,condicionIVA,CUIT,razon_social,descuento]
    );
    const sellerID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Seller creado Exitosamente", sellerID:sellerID});
  } catch (error) {
    console.error("❌ Error creando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all
router.get("/",can("usuarios.vendedores"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const sellers = await client.query(
      `SELECT * FROM public.seller_data`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Sellers", sellers: sellers.rows});
  } catch (error) {
    console.error("❌ Error obteniendo sellers:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get seller
router.get("/:id",allowRoles("ADMIN", "SELLER"), canIfAdmin("usuarios.vendedores", "tiendas.gestionar"), async (req, res) => {
  const sellerId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve su propia ficha (CUIT, datos de facturación).
    if (req.user.rol === "SELLER" && !(await sellerOwnsSeller(client, req.user.id, sellerId))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }
    const seller = await client.query(
      `SELECT * FROM public.seller_data WHERE id = $1`,
      [sellerId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Seller ID: ${sellerId}`, seller: seller.rows[0]});
  } catch (error) {
    console.error("❌ Error obteniendo seller:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update seller
router.put("/:id",can("usuarios.vendedores"), async (req, res) => {
  const sellerId = req.params.id;
  const seller = req.body.seller;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.seller_data 
      SET 
      razon_social = $2,
      CUIT = $3,
      condicion_iva = $4,
      descuento = $5,
      updated_at = NOW()
      WHERE id = $1`,
      [sellerId, seller.razon_social, seller.CUIT, seller.condicionIVA, seller.descuento]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Seller ID: ${sellerId}`});
  } catch (error) {
    console.error("❌ Error actualizando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete seller
router.delete("/:id",can("usuarios.vendedores"), async (req, res) => {
  const sellerId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.seller_data WHERE id = $1`,
      [sellerId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Seller: ${sellerId}`});
  } catch (error) {
    console.error("❌ Error eliminando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//toggle active seller
router.put("/:id/activate",can("usuarios.vendedores"), async (req, res) => {
  const sellerId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.seller_data
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [sellerId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Seller: ${sellerId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//link seller to store
router.post("/:id/store",can("usuarios.vendedores"), async (req, res) => {
  const sellerID = req.params.id;
  const storeID = req.body.storeID;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.seller_has_stores
      (seller_id, store_id) 
      VALUES ($1, $2) RETURNING id`,
      [sellerID,storeID]
    );
    const linkID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Seller asociado Exitosamente", linkID:linkID});
  } catch (error) {
    console.error("❌ Error asociando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//unlink seller to store
router.delete("/:id/store",can("usuarios.vendedores"), async (req, res) => {
  const sellerID = req.params.id;
  const storeID = req.body.storeID;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.seller_has_stores WHERE 
      seller_id = $1 AND store_id = $2`,
      [sellerID,storeID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Seller desasociado Exitosamente"});
  } catch (error) {
    console.error("❌ Error desasociando seller:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//traer store asociados a seller
router.get("/:id/store",allowRoles("ADMIN", "SELLER"), canIfAdmin("usuarios.vendedores", "tiendas.gestionar"), async (req, res) => {
  const sellerID = req.params.id;

  let client;
  try {
    client = await pool.connect();

    // Un SELLER solo puede pedir sus propias tiendas, no las de otro seller.
    if (req.user.rol === "SELLER" && !(await sellerOwnsSeller(client, req.user.id, sellerID))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }

    await client.query("BEGIN");
    const result = await client.query(
      `SELECT s.*
      FROM store_data s
      INNER JOIN seller_has_stores shs ON s.id = shs.store_id
      WHERE shs.seller_id = $1 
        AND s.active = TRUE;`,
      [sellerID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Trayendo stores asociados a seller: " + sellerID, stores: result.rows.map(stripExternalToken) });
  } catch (error) {
    console.error("❌ Error trayendo stores:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

module.exports = router;