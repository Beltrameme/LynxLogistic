const express = require("express");
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const {pool, createDBcurrent, createDBlegacy} = require("../config/database")
const { verifyToken } = require("./middleware");
const { allowRoles, loadWarehouseAssignment } = require("./roles");
const { effectivePermissions } = require("./permissions");
const passwordPolicy = require("./passwordPolicy");
const tempPassword = require("./tempPassword");

const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "8h";

const USER_COLUMNS = "id, username, first_name, last_name, email, phone, rol, active, created_at, updated_at, token_version";

function buildUserPayload(user, mustChangePassword) {
  return {
    id: user.id,
    username: user.username,
    first_name: user.first_name,
    last_name: user.last_name,
    email: user.email,
    phone: user.phone,
    rol: user.rol,
    active: user.active,
    created_at: user.created_at,
    updated_at: user.updated_at,
    must_change_password: mustChangePassword,
  };
}

// `ver` ata el token a users.token_version: ver verifyToken.
function signSession(userPayload, tokenVersion) {
  return jwt.sign({ ...userPayload, ver: tokenVersion }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

router.post("/login", async (req, res) => {
  const { username, password } = req.body;

  let client;
  try {
    client = await pool.connect();

    // Mientras queden nombres de usuario repetidos de antes del índice
    // uq_users_username_lower, entra el que tenga ESA contraseña. Antes era
    // `LIMIT 1` sin orden: la base devolvía uno cualquiera y el otro no podía
    // entrar nunca. Sin coincidencia, el mensaje sale del primero (por id).
    const result = await client.query(
      `SELECT ${USER_COLUMNS}, password,
              temp_password_expires_at IS NOT NULL AS password_temporary,
              COALESCE(temp_password_expires_at < NOW(), false) AS temp_password_expired
       FROM public.users
       WHERE username = $1
       ORDER BY id`,
      [username]
    );

    client.release();

    if (!result.rows.length) {
      return res.status(401).json({ ok: false, error: "Usuario no encontrado" });
    }

    let user = result.rows[0];
    let isValid = false;
    for (const candidate of result.rows) {
      if (await bcrypt.compare(password, candidate.password)) {
        user = candidate;
        isValid = true;
        break;
      }
    }
    if (!user.active) {
      return res.status(401).json({ ok: false, error: "Usuario Inactivo" });
    }
    if (!isValid) {
      return res.status(401).json({ ok: false, error: "Contraseña incorrecta" });
    }

    // Ver informe "LYNX — Fase 1.2.9": si la contraseña con la que acaba de
    // entrar (ya verificada arriba, en texto plano solo en este momento) no
    // cumple la política actual, se marca para que el frontend lo obligue a
    // cambiarla antes de poder usar el sistema — nunca se persiste ni se
    // loguea el texto plano, solo se evalúa acá y se descarta.
    //
    // Clave temporal (reseteo): vencida no entra; vigente entra, pero obligada
    // a cambiarla (y verifyToken no la deja hacer otra cosa hasta entonces).
    if (user.password_temporary && user.temp_password_expired) {
      return res.status(401).json({ ok: false, error: tempPassword.EXPIRED_MESSAGE });
    }
    const mustChangePassword = user.password_temporary === true || !passwordPolicy.validate(password).valid;

    const userPayload = buildUserPayload(user, mustChangePassword);
    // Aparte de must_change_password (que también marca una clave vieja que
    // no cumple la política): la app solo obliga a cambiar la temporal.
    if (user.password_temporary === true) userPayload.password_temporary = true;
    const token = signSession(userPayload, user.token_version);

    return res.status(200).json({
      ok: true,
      token,
      user: userPayload,
    });

  } catch (error) {
    console.error("❌ Error en login:", error);
    client?.release?.();
    return res.status(500).json({ ok: false, error: "Error en el servidor" });
  }
});

// Renovación de la sesión (C7). Con un token todavía válido devuelve otro con
// la vida completa, así la app (y la tarea de GPS en segundo plano) no se
// queda afuera a mitad de un turno largo. verifyToken ya comprobó que el
// usuario sigue activo y que la sesión no fue revocada. must_change_password
// pasa tal cual: solo el login puede evaluarlo (necesita la clave en claro).
router.post("/renew", verifyToken, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${USER_COLUMNS} FROM public.users WHERE id = $1`,
      [req.user.id]
    );
    const user = rows[0];
    // Se vuelve a comparar la versión: si la revocaron entre verifyToken y
    // esta consulta, firmar con la versión nueva la resucitaría.
    if (!user || !user.active || user.token_version !== (req.user.ver ?? 0)) {
      return res.status(401).json({ ok: false, error: "Sesión revocada" });
    }
    const userPayload = buildUserPayload(user, req.user.must_change_password === true);
    const token = signSession(userPayload, user.token_version);
    return res.status(200).json({ ok: true, token, user: userPayload });
  } catch (error) {
    console.error("❌ Error renovando sesión:", error);
    return res.status(500).json({ ok: false, error: "Error en el servidor" });
  }
});

// Capacidades del propio usuario logueado (admin_data). El frontend la usa
// para decidir qué mostrar (p.ej. la sección Liquidaciones en el sidebar)
// sin depender de un intento fallido — la autoridad real sigue siendo
// requireAdminPermit en cada endpoint financiero, esto es solo para no
// mostrar una puerta que el backend igual va a cerrar.
router.get("/capabilities", verifyToken, allowRoles("ADMIN"), async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT db_access, user_access, warehouse_access, finance_access, profile
         FROM public.admin_data WHERE user_id = $1 LIMIT 1`,
      [req.user.id]
    );
    // `permissions` es la lista efectiva (lo que ya tiene por admin_data más
    // lo que le den los roles): con ella el panel arma el menú. `capabilities`
    // sigue igual para las pantallas y las versiones de la app que la leen.
    const permissions = await effectivePermissions(req.user);
    // El depósito asignado (o null): sin él la app no le muestra el principal
    // como si fuera el suyo (auditoría 19-nov, APP-04).
    const assigned = await loadWarehouseAssignment(req.user.id);
    const assigned_warehouse = assigned?.warehouse_id
      ? { id: assigned.warehouse_id, name: assigned.warehouse_name ?? null, active: assigned.warehouse_active !== false }
      : null;
    res.json({ ok: true, capabilities: rows[0] || {}, permissions, assigned_warehouse });
  } catch (error) {
    console.error("❌ Error en GET /v2/auth/capabilities:", error);
    res.status(500).json({ ok: false, error: "Error obteniendo capacidades" });
  }
});

module.exports = router;