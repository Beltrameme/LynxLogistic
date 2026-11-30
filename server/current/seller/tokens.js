const express = require("express");
const router = express.Router();
const {pool} = require("../../config/database")
const {requireAdminPermit, allowRoles} = require("../../auth/roles")
const { can } = require("../../auth/permissions")

// Los tokens de Mercado Libre no salen de la base (LYNX-TOKENS-01): el panel
// solo necesita saber si la cuenta está vinculada, con qué usuario de ML y
// hasta cuándo vale el token. Antes viajaban access_token y refresh_token
// crudos al navegador de cada admin con db_access.
const TOKEN_FIELDS = `id, account_id, user_id, expires_at,
  (COALESCE(access_token, '') <> '' AND COALESCE(refresh_token, '') <> '') AS linked`;

//get all
router.get("/",can("tiendas.gestionar"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const tokens = await client.query(
      `SELECT ${TOKEN_FIELDS} FROM public.mercado_token`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Tokens", tokens: tokens.rows});
  } catch (error) {
    console.error("❌ Error obteniendo tokens:", error);
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

//get token by account id
router.get("/:id",can("tiendas.gestionar"), async (req, res) => {
  const accountId = req.params.id
  let client;
  try {
    client = await pool.connect();
    const tokens = await client.query(
      `SELECT ${TOKEN_FIELDS} FROM public.mercado_token WHERE account_id = $1`,
      [accountId]
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Token de Account: " + accountId, tokens: tokens.rows[0]});
  } catch (error) {
    console.error("❌ Error obteniendo tokens:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete token by account id
router.delete("/:id",can("tiendas.credenciales"), async (req, res) => {
const tokenId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.mercado_token WHERE id = $1`,
      [tokenId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Token: ${tokenId}`});
  } catch (error) {
    console.error("❌ Error eliminando token:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

module.exports = router;