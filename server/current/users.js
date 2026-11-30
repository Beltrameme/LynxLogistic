const express = require("express");
const router = express.Router();
const bcrypt = require('bcryptjs');
const {pool} = require("../config/database")
const passwordPolicy = require("../auth/passwordPolicy")
const tempPassword = require("../auth/tempPassword")
const { manageUser, manageAnyUser, manageableTypes, isSelf } = require("../auth/userScope")
const { ROLES } = require("../auth/roles")

// El hash de la contraseña no sale nunca en una respuesta: ningún cliente lo
// usa, y con él se puede probar claves offline.
function withoutPassword(row) {
  if (!row) return row;
  const { password, ...safe } = row;
  return safe;
}

// Nombre de usuario único, sin distinguir mayúsculas ni espacios en los
// bordes. El login busca por username: con dos usuarios iguales entraba uno
// solo (el que devolviera la base) y el otro recibía «Contraseña incorrecta»
// con la clave bien puesta. El índice uq_users_username_lower (server/migration)
// lo garantiza en la base; este chequeo da antes un mensaje claro al panel.
function usernameTakenMessage(username) {
  return `Ya existe un usuario con el nombre de usuario «${String(username).trim()}». Elegí otro.`;
}

async function usernameTaken(client, username, exceptId = null) {
  const { rows } = await client.query(
    `SELECT 1 FROM public.users
      WHERE lower(btrim(username)) = lower(btrim($1))
        AND ($2::int IS NULL OR id <> $2::int)
      LIMIT 1`,
    [username, exceptId]
  );
  return rows.length > 0;
}

// Una violación de los únicos de users (una carrera entre dos altas, o el
// email repetido) como mensaje legible en vez del texto de Postgres.
function uniqueViolationMessage(error, username) {
  if (error?.code !== "23505") return null;
  if (error.constraint === "users_email_key") return "Ya existe un usuario con ese email.";
  if (error.constraint === "uq_users_username_lower") return usernameTakenMessage(username);
  return null;
}

//create
router.post("/", manageAnyUser(), async (req, res) => {
  // Cada permiso crea solo su tipo de usuario.
  if (!req.userTypes.includes(req.body.rol)) {
    return res.status(403).json({ ok: false, error: "No tenés permiso para crear ese tipo de usuario" });
  }
  const username = req.body.username;
  const first_name = req.body.first_name
  const last_name = req.body.last_name
  const email = req.body.email;
  const phone = req.body.phone
  const rol = req.body.rol;
  const password = req.body.password;

  if (typeof username !== "string" || !username.trim()) {
    return res.status(400).json({ ok: false, error: "Falta el nombre de usuario." });
  }

  // Política de contraseña (ver informe "LYNX — Fase 1.1: Usuarios y
  // Seguridad"): el servidor es la fuente de verdad real — el frontend
  // valida para feedback inmediato, pero nunca se confía en eso acá.
  const policyResult = passwordPolicy.validate(password);
  if (!policyResult.valid) {
    return res.status(400).json({ ok: false, error: policyResult.message });
  }

  const hash = await bcrypt.hash(password, 10);

  let client;
  try {
    client = await pool.connect();
    if (await usernameTaken(client, username)) {
      client.release();
      return res.status(409).json({ ok: false, error: usernameTakenMessage(username) });
    }
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.users
      (username, first_name, last_name, email, phone, password, rol) 
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [username,first_name, last_name,email, phone,hash,rol]
    );
    const userID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Usuario creado Exitosamente", userID:userID});
  } catch (error) {
    console.error("❌ Error creando usuario:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    const unique = uniqueViolationMessage(error, username);
    res.status(unique ? 409 : 400).json({ ok: false, error: unique || error.message });
  }
});

//get all
router.get("/", manageAnyUser(), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const users = await client.query(
      `SELECT * FROM public.users WHERE rol::text = ANY($1::text[])`,
      [req.userTypes]
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Usuarios", usuarios: users.rows.map(withoutPassword)});
  } catch (error) {
    console.error("❌ Error obteniendo usuarios:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get user
// Uno mismo o un admin con user_access (antes cualquier chofer o tienda
// leía a cualquier usuario, con el hash de su contraseña). Los clientes
// piden siempre el propio; el panel de Usuarios usa el listado.
router.get("/:id", manageUser({ allowSelf: true }), async (req, res) => {
  const userId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const user = await client.query(
      `SELECT * FROM public.users WHERE id = $1`,
      [userId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Usuario ID: ${userId}`, user: withoutPassword(user.rows[0])});
  } catch (error) {
    console.error("❌ Error obteniendo usuario:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update user
router.put("/:id", manageUser({ write: true }), async (req, res) => {
  const userId = req.params.id;
  const user = req.body.user;
  // Cambiarle el tipo pide también el permiso del tipo nuevo.
  if (user?.rol && req.targetUser && user.rol !== req.targetUser.rol && !(await manageableTypes(req)).includes(user.rol)) {
    return res.status(403).json({ ok: false, error: "No tenés permiso para pasar el usuario a ese tipo" });
  }
  // Un interno no pasa a chofer o vendedor, ni al revés: sus roles y su ficha
  // quedarían guardados y revivirían al volver (auditoría 19-nov, NUC-06).
  if (req.targetUser && (req.targetUser.rol === ROLES.ADMIN) !== (user?.rol === ROLES.ADMIN)) {
    return res.status(409).json({ ok: false, error: "Un usuario interno no se puede pasar a chofer o vendedor, ni al revés: creá otro usuario." });
  }
  let client;
  try {
    client = await pool.connect();
    // Solo si el nombre cambia: editar otros datos de un usuario que hoy está
    // repetido (de antes de este chequeo) no debe quedar bloqueado.
    const current = await client.query(`SELECT username FROM public.users WHERE id = $1`, [userId]);
    const before = current.rows[0]?.username;
    const changed = before == null
      || String(before).trim().toLowerCase() !== String(user?.username ?? "").trim().toLowerCase();
    if (changed) {
      if (typeof user?.username !== "string" || !user.username.trim()) {
        client.release();
        return res.status(400).json({ ok: false, error: "Falta el nombre de usuario." });
      }
      if (await usernameTaken(client, user.username, userId)) {
        client.release();
        return res.status(409).json({ ok: false, error: usernameTakenMessage(user.username) });
      }
    }
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.users 
      SET username = $2,
      first_name = $3,
      last_name = $4,
      email = $5,
      phone = $6,
      rol = $7,
      updated_at = NOW()
      WHERE id = $1`,
      [userId, user.username, user.first_name, user.last_name, user.email, user.phone, user.rol]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Usuario ID: ${userId}`});
  } catch (error) {
    console.error("❌ Error actualizando usuario:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    const unique = uniqueViolationMessage(error, user?.username);
    res.status(unique ? 409 : 500).json({ ok: false, error: unique || error.message });
  }
});

//delete user
router.delete("/:id", manageUser({ write: true }), async (req, res) => {
  const userId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.users WHERE id = $1`,
      [userId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Usuario: ${userId}`});
  } catch (error) {
    console.error("❌ Error eliminando usuario:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Desactivar y reactivar dejan el estado que dicen aunque se pidan dos veces
// o la lista del panel esté vieja (el botón «Desactivar» llamaba a una ruta
// que no existía; auditoría 19-nov, PAN-02). Mismos controles que el resto.
for (const [path, active, verbo] of [["deactivate", false, "desactivar"], ["reactivate", true, "reactivar"]]) {
  router.put(`/:id/${path}`, manageUser({ write: true }), async (req, res) => {
    if (isSelf(req, req.params.id)) {
      return res.status(403).json({ ok: false, error: `No podés ${verbo}te a vos mismo` });
    }
    try {
      const { rowCount } = await pool.query(
        `UPDATE public.users SET active = $2, updated_at = NOW() WHERE id = $1`,
        [req.targetUser?.id ?? null, active]
      );
      if (!rowCount) return res.status(404).json({ ok: false, error: "Usuario no encontrado" });
      res.status(200).json({ ok: true, active });
    } catch (error) {
      console.error(`❌ Error al ${verbo} usuario:`, error);
      res.status(500).json({ ok: false, error: error.message });
    }
  });
}

//activate toggle
router.put("/:id/activate", manageUser({ write: true }), async (req, res) => {
  const userId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.users
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [userId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Usuario: ${userId}`});
  } catch (error) {
    console.error("❌ Error Activando/Desactivando usuario:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

//reset user password
// Genera una clave temporal al azar (ver server/auth/tempPassword.js) y la
// devuelve UNA sola vez, en esta respuesta: la base guarda solo el hash. No
// se escribe en logs.
router.put("/:id/reset-password", manageUser({ write: true }), async (req, res) => {
  const userId = req.params.id;
  const temporary = tempPassword.generate();
  const hash = await bcrypt.hash(temporary, 10);
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE public.users
      SET
      password = $2,
      temp_password_expires_at = NOW() + ($3::numeric * INTERVAL '1 hour'),
      updated_at = NOW()
      WHERE id = $1
      RETURNING temp_password_expires_at`,
      [userId, hash, tempPassword.hours()]
    );
    await client.query("COMMIT");
    client.release();
    if (!updated.rows.length) {
      return res.status(404).json({ ok: false, error: "Usuario no encontrado" });
    }
    res.status(200).json({
      ok: true,
      message: `Contraseña Reestablecida para ${userId}`,
      temp_password: temporary,
      expires_at: updated.rows[0].temp_password_expires_at,
      hours: tempPassword.hours(),
    });
  } catch (error) {
    console.error("❌ Error reestableciendo contraseña:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

//change user password
// Autoservicio (ver informe "LYNX — Fase 1.2.9"): cualquier usuario
// autenticado puede cambiar SU PROPIA contraseña (comparando req.user.id
// contra el :id de la URL) — necesario para el cambio obligatorio tras un
// login con contraseña insegura, donde el usuario todavía no tiene por qué
// tener user_access (puede ser un DRIVER/SELLER). Un admin editando la
// contraseña de OTRO usuario sigue exigiendo user_access exactamente igual
// que antes — nada cambió para ese caso.
const selfOrManager = manageUser({ write: true, allowSelf: true });

// Auditoría de permisos 19-nov-2026, NUC-07: la clave se cambia solo la
// propia, y pidiendo la actual salvo en el cambio obligado (clave temporal o
// una vieja que no cumple la política: la sesión viene marcada del login). A
// otro se le resetea: la temporal no la conoce quien resetea como definitiva.
router.put("/:id/change-password", selfOrManager, async (req, res) => {
  const userId = req.params.id;
  if (!isSelf(req, userId)) {
    return res.status(403).json({ ok: false, error: "La clave de otra persona no se cambia: usá «Resetear clave», que le da una temporal." });
  }

  // Misma política que la creación (ver informe "LYNX — Fase 1.1") —
  // única fuente de verdad server-side, nunca confía en la validación de
  // React.
  const policyResult = passwordPolicy.validate(req.body.password);
  if (!policyResult.valid) {
    return res.status(400).json({ ok: false, error: policyResult.message });
  }

  const hash = await bcrypt.hash(req.body.password, 10);
  let client;
  try {
    client = await pool.connect();
    // Una clave temporal no se puede «cambiar» por ella misma: seguiría
    // siendo la que vio quien la reseteó.
    const current = await client.query(
      `SELECT password, temp_password_expires_at IS NOT NULL AS password_temporary
         FROM public.users WHERE id = $1`,
      [userId]
    );
    if (current.rows[0]?.password_temporary
        && await bcrypt.compare(req.body.password, current.rows[0].password)) {
      client.release();
      return res.status(400).json({ ok: false, error: "La nueva contraseña no puede ser la clave temporal." });
    }
    const obligado = req.user?.must_change_password === true || current.rows[0]?.password_temporary === true;
    if (!obligado) {
      const actual = req.body?.current_password;
      if (typeof actual !== "string" || !actual || !current.rows[0]
          || !(await bcrypt.compare(actual, current.rows[0].password))) {
        client.release();
        return res.status(400).json({ ok: false, error: "La contraseña actual no es correcta." });
      }
    }
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.users
      SET
      password = $2,
      temp_password_expires_at = NULL,
      updated_at = NOW()
      WHERE id = $1`,
      [userId, hash]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Contraseña Cambiada para ${userId}`});
  } catch (error) {
    console.error("❌ Error cambiando contraseña:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

//get user devices
// Uno mismo (la app busca acá su dispositivo para anotar el token) o un admin
// con user_access (la ficha del chofer en Usuarios). Sin el token de push.
router.get("/:id/devices", manageUser({ allowSelf: true }), async (req, res) => {
  const userId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const devices = await client.query(
      `SELECT * FROM public.devices WHERE user_id = $1`,
      [userId]
    );
    client.release();
    const device = devices.rows[0];
    if (device) { delete device.push_token; delete device.web_push_subscription; }
    res.status(200).json({ok: true, message: `Trayendo Devices de Usuario ID: ${userId}`, devices: device});
  } catch (error) {
    console.error("❌ Error obteniendo devices:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// get user role data
// Uno mismo o un admin con user_access: la ficha del rol trae DNI, CUIL y
// CBU del chofer o el CUIT de la tienda.
router.get("/:id/role", manageUser({ allowSelf: true }), async (req, res) => {
  const userId = req.params.id;
  let client;
  try {
    client = await pool.connect();

    const userResult = await client.query(
      `SELECT rol FROM public.users WHERE id = $1`,
      [userId]
    );

    if (userResult.rows.length === 0) {
      client.release();
      return res.status(404).json({ ok: false, error: "Usuario no encontrado" });
    }

    const rol = userResult.rows[0].rol;

    const tableMap = {
      ADMIN:    "admin_data",
      DRIVER:   "driver_data",
      SELLER:   "seller_data",
      PROVIDER: "provider_data",
    };

    const table = tableMap[rol];
    if (!table) {
      client.release();
      return res.status(400).json({ ok: false, error: `Rol desconocido: ${rol}` });
    }

    const roleResult = await client.query(
      `SELECT * FROM public.${table} WHERE user_id = $1`,
      [userId]
    );

    client.release();
    res.status(200).json({
      ok: true,
      message: `Trayendo datos de rol para Usuario ID: ${userId}`,
      rol,
      data: roleResult.rows[0] ?? null,
    });
  } catch (error) {
    console.error("❌ Error obteniendo rol de usuario:", error);
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

module.exports = router;