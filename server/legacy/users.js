const express = require("express");
const router = express.Router();
const bcrypt = require('bcryptjs');
const {pool} = require("../config/database")
const {requireAdminPermit, allowRoles} = require("../auth/roles")
const { can } = require("../auth/permissions")

router.post("/register_user", can("usuarios.administradores"), async (req, res) => {
  const username = req.body.username;
  const password = req.body.password;
  const rol = req.body.rol;
  const hash = await bcrypt.hash(password, 10);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO legacy.users(username, password, rol) VALUES ($1, $2, $3)`,
      [username,hash,rol]
    );

    await client.query("COMMIT");
    client.release();
    res.json({status: 'ok'});
  } catch (error) {
    console.error("❌ Error creando usuario:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

router.post("/recovery", can("usuarios.administradores"), async (req, res) => {
  const username = req.body.username;
  const hash = await bcrypt.hash('0000', 10);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    await client.query(
      `UPDATE legacy.users SET password = $1 WHERE username = $2`,
      [hash, username]
    );

    await client.query("COMMIT");
    client.release();
    res.json({status: 'ok', message: 'Su nueva contraseña es 0000'});
  } catch (error) {
    console.error("❌ Error recuperando contraseña:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

router.post("/update_user", can("usuarios.administradores"), async (req, res) => {
  let { username, password, rol, newUsername } = req.body;
  if (!newUsername || newUsername === '') newUsername = username;
  const hash = await bcrypt.hash(password, 10);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    await client.query(
      `UPDATE legacy.users SET password = $1, username = $2, rol = $3 WHERE username = $4`,
      [hash, newUsername, rol, username]
    );

    await client.query("COMMIT");
    client.release();
    res.json({status: 'ok', message: 'Datos Actualizados! ' });
  } catch (error) {
    console.error("❌ Error actualizar contraseña:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

router.post("/delete_user", can("usuarios.administradores"), async (req, res) => {
  const username = req.body.username;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    await client.query(
      `DELETE FROM legacy.users WHERE username = $1`,
      [username]
    );

    await client.query("COMMIT");
    client.release();
    res.json({status: 'ok', message: 'Usuario Eliminado'});
  } catch (error) {
    console.error("❌ Error eliminando usuario:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

module.exports = router;