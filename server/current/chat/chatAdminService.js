// Configuración del chat interno (decidida por Lean el 10-nov-2026). Todo lo
// hace solo el Administrador Total:
//   - Permisos, persona por persona (chat_roles): quién integra el equipo
//     interno que atiende los chats de choferes y tiendas ('team'), quién
//     manda difusiones ('broadcast') y quién carga asignaciones ('assign').
//     Solo usuarios internos activos. Las difusiones y las asignaciones las
//     tiene siempre el Administrador Total; el equipo, solo si está vacío.
//   - Vencimiento de los mensajes por tipo de charla (de fábrica 365 días, o
//     sin vencimiento). Al vencer se archivan: la charla deja de verlos y el
//     Administrador Total los consulta en el archivo.

const { ChatError } = require("./errors");
const { ROLES, ACTIVE_ADMIN, DISPLAY_NAME, isAdminTotal, hasRole, teamIds } = require("./chatAccess");
const { shapeReplyTo } = require("./chatService");

const RETENTION_DEFAULT = 365;
const RETENTION_MAX = 3650;
const KINDS = ["driver", "store", "direct"];

const q = (db, sql, params) => db.query(sql, params);
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

async function requireAdminTotal(db, userId) {
  if (!(await isAdminTotal(db, userId))) throw new ChatError("solo el Administrador Total configura el chat", 403, "FORBIDDEN");
}

function roleOf(v) {
  if (!ROLES.includes(v)) throw new ChatError("permiso inexistente", 400, "BAD_VALUE");
  return v;
}

// Para el menú y la página: qué puede hacer el usuario.
async function me(db, userId) {
  const adminTotal = await isAdminTotal(db, userId);
  return {
    admin_total: adminTotal, is_team: await hasRole(db, userId, "team"), can_configure: adminTotal,
    can_assign: await hasRole(db, userId, "assign"),
  };
}

/* ---------- Permisos ---------- */

async function listRoles(db, userId) {
  await requireAdminTotal(db, userId);
  const { rows } = await q(db,
    `SELECT r.role, u.id, ${DISPLAY_NAME("u")} AS name, u.username, a.profile, ${ACTIVE_ADMIN("u")} AS active
       FROM public.chat_roles r JOIN public.users u ON u.id = r.user_id
       LEFT JOIN public.admin_data a ON a.user_id = u.id
      ORDER BY 3`);
  const out = Object.fromEntries(ROLES.map((r) => [r, []]));
  for (const { role, ...u } of rows) out[role].push(u);
  // Mientras nadie integre el equipo, atiende el Administrador Total.
  return { roles: out, team_fallback: !out.team.some((u) => u.active), team_ids: await teamIds(db) };
}

async function addRole(db, userId, role, body = {}) {
  await requireAdminTotal(db, userId);
  const r = roleOf(role);
  const ids = Array.isArray(body.user_ids) ? [...new Set(body.user_ids.map(Number))] : [];
  if (!ids.length || ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw new ChatError("elegí a quién sumar", 400, "BAD_VALUE");
  const res = await q(db,
    `INSERT INTO public.chat_roles (user_id, role, added_by_user_id)
     SELECT u.id, $2, $3 FROM public.users u WHERE u.id = ANY($1::int[]) AND ${ACTIVE_ADMIN("u")}
     ON CONFLICT DO NOTHING`, [ids, r, userId]);
  return { added: res.rowCount };
}

async function removeRole(db, userId, role, memberId) {
  await requireAdminTotal(db, userId);
  const res = await q(db, `DELETE FROM public.chat_roles WHERE user_id = $1 AND role = $2`, [memberId, roleOf(role)]);
  return { removed: res.rowCount };
}

// Usuarios internos activos, para sumarlos a un permiso.
async function searchUsers(db, userId, text = "") {
  await requireAdminTotal(db, userId);
  // Texto literal (position, no LIKE): los usuarios llevan «_» en el nombre.
  const t = String(text ?? "").trim().slice(0, 60);
  const { rows } = await q(db,
    `SELECT u.id, ${DISPLAY_NAME("u")} AS name, u.username, a.profile
       FROM public.users u LEFT JOIN public.admin_data a ON a.user_id = u.id
      WHERE ${ACTIVE_ADMIN("u")}
        AND ($1 = '' OR position(lower($1) IN lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name))) > 0)
      ORDER BY 2 LIMIT 30`, [t]);
  return rows;
}

/* ---------- Vencimiento ---------- */

function retention(v) {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > RETENTION_MAX) throw new ChatError(`el vencimiento va de 1 a ${RETENTION_MAX} días, o sin vencimiento`, 400, "BAD_VALUE");
  return n;
}

// Días por tipo de charla; null = sin vencimiento.
async function retentionDays(db) {
  const v = (await q(db, `SELECT value FROM public.chat_settings WHERE key = 'retention_days'`)).rows[0]?.value ?? {};
  return Object.fromEntries(KINDS.map((k) => [k, has(v, k) ? v[k] : RETENTION_DEFAULT]));
}

async function getSettings(db, userId) {
  await requireAdminTotal(db, userId);
  return { retention_days: await retentionDays(db), retention_default_days: RETENTION_DEFAULT, retention_max_days: RETENTION_MAX };
}

async function updateSettings(db, user, body = {}) {
  await requireAdminTotal(db, user.id);
  if (has(body, "retention_days")) {
    const incoming = body.retention_days;
    if (incoming == null || typeof incoming !== "object") throw new ChatError("vencimiento inválido", 400, "BAD_VALUE");
    const next = await retentionDays(db);
    for (const k of Object.keys(incoming)) {
      if (!KINDS.includes(k)) throw new ChatError("tipo de charla inexistente", 400, "BAD_VALUE");
      next[k] = retention(incoming[k]);
    }
    await q(db,
      `INSERT INTO public.chat_settings (key, value, updated_by, updated_at) VALUES ('retention_days', $1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [JSON.stringify(next), user.username ?? String(user.id)]);
  }
  return getSettings(db, user.id);
}

/* ---------- Archivo (solo el Administrador Total) ---------- */

async function archiveConversations(db, userId) {
  await requireAdminTotal(db, userId);
  const { rows } = await q(db,
    `SELECT c.id, c.kind, ${DISPLAY_NAME("su")} AS subject_name, sd.nombre_fantasia AS store_name,
            (SELECT string_agg(${DISPLAY_NAME("pu")}, ' y ' ORDER BY pu.id) FROM public.chat_participants p
               JOIN public.users pu ON pu.id = p.user_id WHERE p.conversation_id = c.id) AS participants,
            COUNT(m.id)::int AS archived, MAX(m.created_at) AS last_at
       FROM public.chat_messages m
       JOIN public.chat_conversations c ON c.id = m.conversation_id
       LEFT JOIN public.users su ON su.id = c.subject_user_id
       LEFT JOIN public.store_data sd ON sd.id = c.store_id
      WHERE m.archived_at IS NOT NULL
      GROUP BY c.id, su.id, sd.id ORDER BY MAX(m.id) DESC LIMIT 200`);
  return rows.map(({ subject_name: s, store_name: st, participants: p, ...r }) => ({
    ...r, title: r.kind === "driver" ? s : r.kind === "store" ? st : p,
  }));
}

async function archiveMessages(db, userId, conversationId) {
  await requireAdminTotal(db, userId);
  const { rows } = await q(db,
    `SELECT m.id, m.kind, m.body, m.created_at, m.archived_at, m.reply_to_message_id, m.reply_preview,
            ${DISPLAY_NAME("u")} AS author_name
       FROM public.chat_messages m LEFT JOIN public.users u ON u.id = m.author_user_id
      WHERE m.conversation_id = $1 AND m.archived_at IS NOT NULL
      ORDER BY m.id LIMIT 1000`, [conversationId]);
  // Mismo armado que GET/POST de la charla en vivo (chatService.shapeReplyTo):
  // una cita se ve igual en todos los caminos de serialización.
  return rows.map(({ reply_to_message_id, reply_preview, ...m }) => ({ ...m, reply_to: shapeReplyTo(reply_to_message_id, reply_preview) }));
}

/* ---------- Vencimiento (lo corre chatJob.js) ---------- */

// NO borra `reply_preview` de las respuestas que citan algo que se acaba de
// archivar acá (auditoría de seguridad, 24-nov-2026: lo probé y rompía algo
// real). La barrera correcta es `chatService.shapeReplyTo`, en vivo, en cada
// lectura: igual que el archivo administrativo nunca borra el cuerpo del
// mensaje original (el Administrador Total lo sigue leyendo siempre en
// /v2/chat/admin/archive), una cita a un archivado tampoco debe perderse
// para quien SÍ puede verla — solo ocultarse para quien no puede, ahora
// mismo, sin esperar a esta pasada. Borrar el contenido acá le quitaba al
// Administrador Total el acceso a una cita que la propia regla de 2.1 dice
// que puede crear y leer sin límite de tiempo: dos reglas contradictorias
// sobre el mismo dato. `shapeReplyTo` ya resuelve todos los casos solo.
async function archiveExpired(db) {
  const days = await retentionDays(db);
  let archived = 0;
  for (const kind of KINDS) {
    if (days[kind] == null) continue;
    const r = await q(db,
      `UPDATE public.chat_messages m SET archived_at = NOW()
         FROM public.chat_conversations c
        WHERE m.conversation_id = c.id AND c.kind = $1 AND m.archived_at IS NULL
          AND m.created_at < NOW() - make_interval(days => $2::int)`, [kind, days[kind]]);
    archived += r.rowCount;
  }
  return { archived };
}

module.exports = {
  RETENTION_DEFAULT, RETENTION_MAX, KINDS,
  me, listRoles, addRole, removeRole, searchUsers,
  getSettings, updateSettings, retentionDays,
  archiveConversations, archiveMessages, archiveExpired,
};
