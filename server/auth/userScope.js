// Quién puede tocar a quién en Usuarios. Tres reglas:
//   1. Cada permiso alcanza a un tipo de persona (chofer, vendedor, interno).
//   2. Sobre un usuario interno solo actúa quien tiene, como mínimo, todos
//      los accesos de ese usuario: nadie resetea la clave ni cambia los
//      accesos de alguien que puede más que él.
//   3. Los accesos (roles, casillas, perfil) piden usuarios.accesos, nadie se
//      los cambia a sí mismo y nadie da lo que no tiene.
const { pool } = require("../config/database");
const { ROLES, PROFILES } = require("./roles");
const { effectivePermissions, potentialPermissions, computeEffective, PICKER_PROFILE_KEYS } = require("./permissions");

const TYPE_PERMISSION = {
  DRIVER: "usuarios.choferes",
  SELLER: "usuarios.vendedores",
  ADMIN: "usuarios.administradores",
  PROVIDER: "usuarios.administradores",
};
const USER_KEYS = [...new Set(Object.values(TYPE_PERMISSION))];
const ACCESS_KEY = "usuarios.accesos";
const CAPS = ["db_access", "user_access", "warehouse_access", "finance_access"];
const CAP_LABEL = { db_access: "acceso a datos", user_access: "usuarios", warehouse_access: "depósito", finance_access: "liquidaciones" };

async function permissionsOf(req) {
  if (!req.permissions) req.permissions = await effectivePermissions(req.user);
  return req.permissions;
}

// Tipos de usuario que este pedido puede administrar.
async function manageableTypes(req) {
  const mine = await permissionsOf(req);
  return Object.keys(TYPE_PERMISSION).filter((t) => mine.includes(TYPE_PERMISSION[t]));
}

// Se compara como número: «05» o « 5» también es uno mismo (antes, como
// texto, servía para crearse una ficha propia; auditoría 19-nov, NUC-05).
const asUserId = (v) => { const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN; return Number.isInteger(n) && n > 0 ? n : null; };
const isSelf = (req, userId) => { const me = asUserId(req.user?.id); return me !== null && me === asUserId(userId); };

// ¿Ese usuario interno tiene algún acceso que yo no tengo?
async function outranks(req, target) {
  if (!target || target.rol !== ROLES.ADMIN || isSelf(req, target.id)) return false;
  const mine = new Set(await permissionsOf(req));
  const theirs = await potentialPermissions({ id: target.id, rol: target.rol });
  // Lo que da el perfil Picker no cuenta: ese perfil lo da cualquiera que dé accesos.
  return theirs.some((k) => !mine.has(k) && !PICKER_PROFILE_KEYS.includes(k));
}

const OUTRANKS_MESSAGE = "Ese usuario tiene accesos que vos no tenés: lo administra alguien que los tenga.";
const deny = (res, error) => res.status(403).json({ ok: false, error });

async function findUser(id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  const { rows } = await pool.query(`SELECT id, rol FROM public.users WHERE id = $1`, [n]);
  return rows[0] ?? null;
}

// Guard de las rutas /:id de usuarios. `write` aplica la regla 2;
// `allowSelf` deja pasar al propio usuario (su contraseña, sus datos).
function manageUser({ write = false, allowSelf = false, param = "id" } = {}) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ ok: false, error: "No autenticado" });
    // Un id que no es un entero se rechaza acá: si no, seguía hasta la ruta
    // sin control y Postgres podría leerlo distinto (p. ej. «1_0» desde PG16;
    // auditoría 19-nov, NUC-10).
    const rawId = String(req.params[param] ?? "");
    if (!/^\d+$/.test(rawId) || !asUserId(rawId)) {
      return res.status(400).json({ ok: false, error: "Id de usuario inválido" });
    }
    try {
      if (allowSelf && isSelf(req, req.params[param])) return next();
      const types = await manageableTypes(req);
      if (!types.length) return deny(res, "Permiso de usuarios requerido");
      const target = await findUser(req.params[param]);
      // Un id que no existe sigue hasta la ruta, que responde como siempre.
      if (!target) return next();
      if (!types.includes(target.rol)) return deny(res, "No tenés permiso para administrar ese tipo de usuario");
      if (write && (await outranks(req, target))) return deny(res, OUTRANKS_MESSAGE);
      req.targetUser = target;
      next();
    } catch (err) {
      console.error("❌ Error verificando permisos de usuarios:", err.message);
      res.status(500).json({ ok: false, error: "Error verificando permisos" });
    }
  };
}

// Guard para listar o crear: pasa quien administra algún tipo.
function manageAnyUser() {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ ok: false, error: "No autenticado" });
    try {
      req.userTypes = await manageableTypes(req);
      if (!req.userTypes.length) return deny(res, "Permiso de usuarios requerido");
      next();
    } catch (err) {
      console.error("❌ Error verificando permisos de usuarios:", err.message);
      res.status(500).json({ ok: false, error: "Error verificando permisos" });
    }
  };
}

const fichaOf = (row) => ({
  db_access: row?.db_access === true,
  user_access: row?.user_access === true,
  warehouse_access: row?.warehouse_access === true,
  finance_access: row?.finance_access === true,
  profile: row?.profile ?? null,
  warehouse_id: row?.warehouse_id != null ? Number(row.warehouse_id) : null,
});

// ¿Puede este pedido dejar la ficha de `targetUserId` como `next`?
// `current` es la fila de admin_data de hoy (null en un alta). Devuelve null
// si puede, o el motivo.
async function fichaChangeError(req, targetUserId, current, next) {
  const before = fichaOf(current);
  const after = fichaOf(next);
  const mine = await permissionsOf(req);
  const changed = CAPS.some((c) => before[c] !== after[c])
    || before.profile !== after.profile || before.warehouse_id !== after.warehouse_id;
  if (!changed) {
    return mine.includes(TYPE_PERMISSION.ADMIN) || mine.includes(ACCESS_KEY) ? null : "Permiso de usuarios requerido";
  }
  if (!mine.includes(ACCESS_KEY)) return "Cambiar casillas, perfil o depósito de un usuario pide el permiso para dar accesos";
  if (isSelf(req, targetUserId)) return "No podés cambiar tus propios accesos";
  if (await outranks(req, { id: targetUserId, rol: ROLES.ADMIN })) return OUTRANKS_MESSAGE;
  const { rows } = await pool.query(
    `SELECT db_access, user_access, warehouse_access, finance_access, profile
       FROM public.admin_data WHERE user_id = $1 AND active IS NOT FALSE LIMIT 1`,
    [req.user.id]
  );
  const own = fichaOf(rows[0]);
  for (const c of CAPS) {
    if (after[c] && !before[c] && !own[c]) return `No podés dar la casilla «${CAP_LABEL[c]}» porque no la tenés`;
  }
  if (before.profile !== after.profile) {
    const free = [null, PROFILES.PICKER, own.profile];
    if (own.profile !== PROFILES.ADMIN_TOTAL && !free.includes(after.profile)) return "No podés dar un perfil que no tenés";
    // Lo que el perfil nuevo le suma (con sus casillas) tampoco puede ser algo
    // que uno no tiene, salvo lo del Picker (auditoría 19-nov, NUC-09).
    const ctx = (f) => ({ rol: ROLES.ADMIN, admin: { ...f, active: true } });
    const had = computeEffective(ctx(before), []);
    const extra = computeEffective(ctx(after), [])
      .filter((k) => !had.includes(k) && !mine.includes(k) && !PICKER_PROFILE_KEYS.includes(k));
    if (extra.length) return `Ese perfil le daría permisos que no tenés: ${extra.join(", ")}`;
  }
  return null;
}

module.exports = {
  TYPE_PERMISSION, USER_KEYS, ACCESS_KEY,
  permissionsOf, manageableTypes, outranks, manageUser, manageAnyUser, fichaChangeError, isSelf, OUTRANKS_MESSAGE,
};
