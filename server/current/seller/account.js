const express = require("express");
const router = express.Router();
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const {pool} = require("../../config/database")
const {requireAdminPermit, allowRoles, sellerOwnsAccount} = require("../../auth/roles")
const { can, canIfAdmin } = require("../../auth/permissions")
const {stripExternalToken} = require("./storeFields")
const {hashStoreToken} = require("../../auth/storeTokenHash")
const { credsIfMl, changesMlOrProvider } = require("./accountCredentials")
const cuentaDelPath = (req) => req.params.id;

// Auditoría de generar/revocar el token de una Account (como
// store_external_token_audit para la tienda). Si la tabla todavía no existe
// (migración sin correr) no frena la operación.
async function recordAccountTokenAudit(client, { accountId, action, actor }) {
  // Sin transacción: si la tabla falta, el error no deja nada a medias.
  try {
    await client.query(
      `INSERT INTO public.account_external_token_audit (account_id, action, actor) VALUES ($1, $2, $3)`,
      [accountId, action, actor]
    );
  } catch (err) {
    if (err?.code !== "42P01") throw err;
  }
}

//create
router.post("/",can("tiendas.gestionar"), async (req, res) => {
  const MLUserID = req.body.MLUserID
  const provider = req.body.provider
  const display_name = req.body.display_name
  const auto_entry = req.body.auto_entry

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.account_data
      (ml_user_id,provider,display_name, auto_entry) 
      VALUES ($1,$2,$3, $4) RETURNING id`,
      [MLUserID,provider,display_name,auto_entry]
    );
    const accountID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Account creado Exitosamente", accountID:accountID});
  } catch (error) {
    console.error("❌ Error creando account:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all
router.get("/",can("tiendas.gestionar"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const accounts = await client.query(
      `SELECT * FROM public.account_data`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Accounts", accounts: accounts.rows});
  } catch (error) {
    console.error("❌ Error obteniendo accounts:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get account
router.get("/:id",allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar"), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve las cuentas de sus tiendas (antes cualquiera leía
    // las de otro cambiando el :id).
    if (req.user.rol === "SELLER" && !(await sellerOwnsAccount(client, req.user.id, accountId))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Esa account no es tuya" });
    }
    const account = await client.query(
      `SELECT * FROM public.account_data WHERE id = $1`,
      [accountId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Account ID: ${accountId}`, account: account.rows[0]});
  } catch (error) {
    console.error("❌ Error obteniendo account:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update account
router.put("/:id",can("tiendas.gestionar"), credsIfMl(cuentaDelPath, changesMlOrProvider), async (req, res) => {
  const accountId = req.params.id;
  const account = req.body.account;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.account_data 
      SET ml_user_id = $2,
      provider = $3,
      display_name = $4,
      auto_entry = $5,
      updated_at = NOW()
      WHERE id = $1`,
      [accountId, account.MLUserID, account.provider, account.display_name, account.auto_entry]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Account ID: ${accountId}`});
  } catch (error) {
    console.error("❌ Error actualizando Account:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete account
router.delete("/:id",can("tiendas.gestionar"), credsIfMl(cuentaDelPath), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.account_data WHERE id = $1`,
      [accountId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Account: ${accountId}`});
  } catch (error) {
    console.error("❌ Error eliminando account:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//activate toggle account
router.put("/:id/activate",can("tiendas.gestionar"), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.account_data
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [accountId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Account: ${accountId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando account:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//toggle auto_entry
router.put("/:id/entry",can("tiendas.gestionar"), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.account_data
      SET
      auto_entry = NOT auto_entry,
      updated_at = NOW()
      WHERE id = $1`,
      [accountId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Entrada automatica de Account: ${accountId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando entrada automatica:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//link account to store
router.post("/:id/store",can("tiendas.gestionar"), credsIfMl(cuentaDelPath), async (req, res) => {
  const accountID = req.params.id;
  const storeID = req.body.storeID;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.store_has_accounts
      (account_id, store_id) 
      VALUES ($1, $2) RETURNING id`,
      [accountID,storeID]
    );
    const linkID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Store asociado Exitosamente", linkID:linkID});
  } catch (error) {
    console.error("❌ Error asociando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//unlink seller to store
router.delete("/:id/store",can("tiendas.gestionar"), credsIfMl(cuentaDelPath), async (req, res) => {
  const accountID = req.params.id;
  const storeID = req.body.storeID;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.store_has_accounts 
      WHERE account_id = $1 AND store_id = $2`,
      [accountID,storeID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Account desasociado Exitosamente"});
  } catch (error) {
    console.error("❌ Error desasociando account:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//traer store asociados a account
router.get("/:id/store",allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar"), async (req, res) => {
  const accountID = req.params.id;

  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve las cuentas de sus tiendas (antes cualquiera leía
    // las de otro cambiando el :id).
    if (req.user.rol === "SELLER" && !(await sellerOwnsAccount(client, req.user.id, accountID))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Esa account no es tuya" });
    }
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT s.*
      FROM store_data s
      INNER JOIN store_has_accounts sha ON s.id = sha.store_id
      WHERE sha.account_id = $1 
        AND s.active = TRUE;`,
      [accountID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Trayendo stores asociados a account: " + accountID, stores: result.rows.map(stripExternalToken) });
  } catch (error) {
    console.error("❌ Error trayendo stores:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get account deliveries
router.get("/:id/deliveries",allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.ver"), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // Un SELLER solo ve las cuentas de sus tiendas (antes cualquiera leía
    // las de otro cambiando el :id).
    if (req.user.rol === "SELLER" && !(await sellerOwnsAccount(client, req.user.id, accountId))) {
      client.release();
      return res.status(403).json({ ok: false, error: "Esa account no es tuya" });
    }
    const deliveries = await client.query(
      `SELECT * FROM public.deliveries WHERE account_id = $1`,
      [accountId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Deliveries de account ID: ${accountId}`, deliveries: deliveries.rows});
  } catch (error) {
    console.error("❌ Error obteniendo deliveries:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// ------------------------------------------------------------
// External API 2.0 -- modelo Account (identidad de autenticación y
// autorización, aprobado por el usuario 2026-11-17). Mismo patrón
// exacto que los endpoints de External Token de Store
// (current/seller/store.js) -- copiados, no reconstruidos, cambiando
// store_data por account_data y el `type` del JWT. No toca ningún
// endpoint de Store existente.
// ------------------------------------------------------------

//generar / rotar API Token de la Account
router.post("/:id/external-token", can("tiendas.credenciales"), async (req, res) => {
  const accountId = req.params.id;
  const JWT_SECRET = process.env.JWT_SECRET;

  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT id, display_name, provider, active FROM public.account_data WHERE id = $1`,
      [accountId]
    );

    if (!result.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Account no encontrada" });
    }

    const account = result.rows[0];

    if (!account.active) {
      client.release();
      return res.status(403).json({ ok: false, error: "Account inactiva" });
    }

    const token = jwt.sign(
      // jti: dos rotaciones en el mismo segundo no pueden dar el mismo token.
      { type: "account_external", account_id: account.id, display_name: account.display_name, provider: account.provider, jti: crypto.randomUUID() },
      JWT_SECRET
    );

    await client.query(
      `UPDATE public.account_data SET external_token_hash = $2, updated_at = NOW() WHERE id = $1`,
      [accountId, hashStoreToken(token)]
    );
    await recordAccountTokenAudit(client, { accountId, action: "generate", actor: `user:${req.user.id}` });
    client.release();

    return res.status(200).json({ ok: true, message: "Token externo generado y guardado", token });
  } catch (error) {
    console.error("❌ Error generando token externo de account:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: error.message });
  }
});

//estado del API Token (sin poder recuperar el valor -- igual que Store)
router.get("/:id/external-token", can("tiendas.credenciales"), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT external_token_hash IS NOT NULL AS exists FROM public.account_data WHERE id = $1`,
      [accountId]
    );
    client.release();
    if (!result.rows.length) {
      return res.status(404).json({ ok: false, error: "Account no encontrada" });
    }
    return res.status(200).json({ ok: true, exists: result.rows[0].exists });
  } catch (error) {
    console.error("❌ Error consultando token externo de account:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: error.message });
  }
});

//revocar el API Token
router.delete("/:id/external-token", can("tiendas.credenciales"), async (req, res) => {
  const accountId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const exists = await client.query(`SELECT 1 FROM public.account_data WHERE id = $1`, [accountId]);
    if (!exists.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Account no encontrada" });
    }
    // Igual que el de la tienda: solo cuenta (y se audita) si había token.
    const result = await client.query(
      `UPDATE public.account_data SET external_token_hash = NULL, updated_at = NOW()
        WHERE id = $1 AND external_token_hash IS NOT NULL`,
      [accountId]
    );
    if (result.rowCount > 0) {
      await recordAccountTokenAudit(client, { accountId, action: "revoke", actor: `user:${req.user.id}` });
    }
    client.release();
    return res.status(200).json({
      ok: true,
      revoked: result.rowCount > 0,
      message: result.rowCount > 0 ? "Token externo revocado" : "La account no tenía un token activo",
    });
  } catch (error) {
    console.error("❌ Error revocando token externo de account:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: error.message });
  }
});

// ------------------------------------------------------------
// Cutoff comercial de la Account -- copia exacta del patrón de
// current/routes/cutoffs.js (store_cutoffs), sobre account_cutoffs.
// Deliberadamente NO se toca routeService.js ni store_cutoffs: tabla y
// endpoints propios, por pedido explícito del usuario.
// ------------------------------------------------------------

// El vendedor, solo los de su cuenta (antes leía los de cualquiera, auditoría
// SEC-13); el administrador, con tiendas.gestionar.
router.get("/:id/cutoffs", allowRoles("ADMIN", "SELLER"), canIfAdmin("tiendas.gestionar"), async (req, res) => {
  const accountId = req.params.id;
  try {
    if (req.user.rol === "SELLER" && !(await sellerOwnsAccount(pool, req.user.id, accountId))) {
      return res.status(403).json({ ok: false, error: "Esa cuenta no es tuya" });
    }
    const { rows } = await pool.query(
      `SELECT id, weekday, window_seq, cutoff_time, active
         FROM public.account_cutoffs WHERE account_id = $1 ORDER BY weekday, window_seq`,
      [accountId]
    );
    return res.status(200).json({ ok: true, account_id: Number(accountId), cutoffs: rows });
  } catch (error) {
    console.error("❌ Error obteniendo cutoffs de account:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

router.put("/:id/cutoffs", can("tiendas.gestionar"), async (req, res) => {
  const accountId = Number(req.params.id);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ ok: false, error: "Id de account inválido" });
  }

  const rowsIn = req.body?.cutoffs;
  if (!Array.isArray(rowsIn)) {
    return res.status(400).json({ ok: false, error: "cutoffs debe ser una lista" });
  }

  const seen = new Set();
  for (const r of rowsIn) {
    const weekday = Number(r.weekday);
    const win = Number(r.window_seq ?? 1);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      return res.status(400).json({ ok: false, error: `weekday inválido: ${r.weekday}` });
    }
    if (!Number.isInteger(win) || win < 1) {
      return res.status(400).json({ ok: false, error: `window_seq inválido: ${r.window_seq}` });
    }
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(String(r.cutoff_time ?? ""))) {
      return res.status(400).json({ ok: false, error: `cutoff_time inválido: ${r.cutoff_time}` });
    }
    const key = `${weekday}/${win}`;
    if (seen.has(key)) {
      return res.status(400).json({ ok: false, error: `día ${weekday} pasada ${win} repetida` });
    }
    seen.add(key);
  }

  let client;
  try {
    client = await pool.connect();
    const acc = await client.query(`SELECT id FROM public.account_data WHERE id = $1`, [accountId]);
    if (!acc.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Account no encontrada" });
    }

    await client.query("BEGIN");
    await client.query(`DELETE FROM public.account_cutoffs WHERE account_id = $1`, [accountId]);
    for (const r of rowsIn) {
      await client.query(
        `INSERT INTO public.account_cutoffs (account_id, weekday, window_seq, cutoff_time, active)
         VALUES ($1,$2,$3,$4,$5)`,
        [accountId, Number(r.weekday), Number(r.window_seq ?? 1), r.cutoff_time, r.active ?? true]
      );
    }
    await client.query("COMMIT");

    const { rows } = await client.query(
      `SELECT id, weekday, window_seq, cutoff_time, active
         FROM public.account_cutoffs WHERE account_id = $1 ORDER BY weekday, window_seq`,
      [accountId]
    );
    client.release();
    return res.status(200).json({ ok: true, account_id: accountId, cutoffs: rows });
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    console.error("❌ Error guardando cutoffs de account:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

module.exports = router;