// Quién es quién en el chat interno. Todo permiso se calcula acá, en el
// servidor; la web y la app solo muestran lo que esto deja.
//
// Modelo (Nico y Lean, 10-nov-2026): cada charla tiene un tipo y el tipo dice
// quién participa, a partir de datos que Lynx ya tiene. No hay listas de
// miembros que mantener:
//   driver  el chofer y el equipo interno
//   store   los sellers de la tienda (seller_has_stores) y el equipo interno
//   direct  las dos personas de chat_participants
// El equipo interno lo elige el Administrador Total persona por persona
// (chat_roles, role 'team'); mientras esté vacío, atiende el Administrador
// Total. Un usuario dado de baja queda en las charlas (su nombre y sus
// mensajes) pero sin sus funciones: no cuenta para el equipo ni ve nada.

const { ChatError } = require("./errors");

const q = (db, sql, params) => db.query(sql, params);

// Los permisos que reparte el Administrador Total.
const ROLES = ["team", "broadcast", "assign"];

// Cómo ve su charla fija el chofer: del otro lado está todo el equipo.
const TEAM_TITLE = "Lynx";

const DISPLAY_NAME = (alias) =>
  `COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ${alias}.first_name, ${alias}.last_name)), ''), ${alias}.username)`;

// Un usuario interno con su ficha de admin activa.
const ACTIVE_ADMIN = (alias) =>
  `(${alias}.rol = 'ADMIN' AND ${alias}.active IS NOT FALSE AND EXISTS (
     SELECT 1 FROM public.admin_data ad WHERE ad.user_id = ${alias}.id AND ad.active IS NOT FALSE))`;

// Administrador Total del chat: el perfil viejo (admin_data.profile) o un rol
// nuevo que da «usuarios.accesos» (el que reparte accesos, como el rol
// «Administrador total»). Mientras el chat no pase al catálogo de permisos,
// valen los dos.
const ROLE_TOTAL = (alias) =>
  `EXISTS (SELECT 1 FROM public.access_user_roles ur
             JOIN public.access_role_permissions rp ON rp.role_id = ur.role_id
            WHERE ur.user_id = ${alias}.id AND rp.permission = 'usuarios.accesos')`;

async function isAdminTotal(db, userId) {
  const { rows } = await q(db,
    `SELECT 1 FROM public.users u JOIN public.admin_data a ON a.user_id = u.id
      WHERE u.id = $1 AND u.rol = 'ADMIN' AND u.active IS NOT FALSE
        AND a.active IS NOT FALSE AND (a.profile = 'ADMIN_TOTAL' OR ${ROLE_TOTAL("u")}) LIMIT 1`, [userId]);
  return rows.length > 0;
}

// El equipo interno que atiende los chats de choferes y tiendas.
async function teamIds(db) {
  const { rows } = await q(db,
    `SELECT u.id FROM public.chat_roles r JOIN public.users u ON u.id = r.user_id
      WHERE r.role = 'team' AND ${ACTIVE_ADMIN("u")} ORDER BY u.id`);
  if (rows.length) return rows.map((r) => r.id);
  const fallback = await q(db,
    `SELECT DISTINCT u.id FROM public.users u JOIN public.admin_data a ON a.user_id = u.id
      WHERE u.rol = 'ADMIN' AND u.active IS NOT FALSE AND a.active IS NOT FALSE AND (a.profile = 'ADMIN_TOTAL' OR ${ROLE_TOTAL("u")})
      ORDER BY u.id`);
  return fallback.rows.map((r) => r.id);
}

// 'team' sale de teamIds; 'broadcast' y 'assign' los tiene siempre el
// Administrador Total y, además, quien él habilite.
async function hasRole(db, userId, role) {
  if (role === "team") return (await teamIds(db)).includes(userId);
  if (await isAdminTotal(db, userId)) return true;
  const { rows } = await q(db,
    `SELECT 1 FROM public.chat_roles r JOIN public.users u ON u.id = r.user_id
      WHERE r.user_id = $1 AND r.role = $2 AND ${ACTIVE_ADMIN("u")}`, [userId, role]);
  return rows.length > 0;
}

async function isSellerOf(db, userId, storeId) {
  const { rows } = await q(db,
    `SELECT 1 FROM public.seller_has_stores shs
       JOIN public.seller_data sd ON sd.id = shs.seller_id AND sd.active IS NOT FALSE
       JOIN public.users u ON u.id = sd.user_id AND u.active IS NOT FALSE
      WHERE sd.user_id = $1 AND shs.store_id = $2 LIMIT 1`, [userId, storeId]);
  return rows.length > 0;
}

// La charla y el papel del usuario en ella, o 404 si no la puede ver.
//   team    es del equipo interno (charlas de chofer y de tienda)
//   member  es el chofer, un seller de la tienda o una de las dos personas
// El título es el que ve ese usuario: el equipo ve el nombre del chofer, el
// chofer ve «Lynx», en una tienda todos ven la tienda y de a uno, al otro.
async function conversationAccess(db, userId, conversationId) {
  const { rows } = await q(db,
    `SELECT c.id, c.kind, c.subject_user_id, c.store_id, c.topic,
            ${DISPLAY_NAME("su")} AS subject_name, sd.nombre_fantasia AS store_name,
            EXISTS (SELECT 1 FROM public.chat_participants p WHERE p.conversation_id = c.id AND p.user_id = $2) AS participant,
            (SELECT ${DISPLAY_NAME("ou")} FROM public.chat_participants p JOIN public.users ou ON ou.id = p.user_id
              WHERE p.conversation_id = c.id AND p.user_id <> $2 ORDER BY p.user_id LIMIT 1) AS other_name
       FROM public.chat_conversations c
       LEFT JOIN public.users su ON su.id = c.subject_user_id
       LEFT JOIN public.store_data sd ON sd.id = c.store_id
      WHERE c.id = $1`, [conversationId, userId]);
  const conv = rows[0];
  if (!conv) throw new ChatError("charla inexistente", 404, "NOT_FOUND");
  let role = null;
  if (conv.kind === "direct") {
    if (conv.participant) role = "member";
  } else if (await hasRole(db, userId, "team")) {
    role = "team";
  } else if (conv.kind === "driver" && conv.subject_user_id === userId) {
    role = "member";
  } else if (conv.kind === "store" && await isSellerOf(db, userId, conv.store_id)) {
    role = "member";
  }
  if (!role) throw new ChatError("charla inexistente", 404, "NOT_FOUND");
  return { conv, role, canWrite: true, title: titleOf(conv, role) };
}

function titleOf(c, role) {
  if (c.kind === "driver") return role === "team" ? c.subject_name : TEAM_TITLE;
  if (c.kind === "store") return c.store_name;
  return c.other_name;
}

// Los Administradores Totales activos (perfil viejo o rol nuevo), con su nombre.
async function adminTotals(db) {
  const { rows } = await q(db,
    `SELECT DISTINCT u.id, ${DISPLAY_NAME("u")} AS name FROM public.users u JOIN public.admin_data a ON a.user_id = u.id
      WHERE u.rol = 'ADMIN' AND u.active IS NOT FALSE AND a.active IS NOT FALSE AND (a.profile = 'ADMIN_TOTAL' OR ${ROLE_TOTAL("u")})
      ORDER BY 2, 1`);
  return rows;
}

module.exports = {
  ROLES, TEAM_TITLE, DISPLAY_NAME, ACTIVE_ADMIN, ROLE_TOTAL, adminTotals,
  isAdminTotal, teamIds, hasRole, isSellerOf, conversationAccess, titleOf,
};
