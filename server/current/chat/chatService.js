// Chat interno: lo que usa cualquiera que chatea (web y app). Los permisos
// del chat, el vencimiento y el archivo están en chatAdminService.js.
//
// Modelo (ver chatAccess.js): cada charla tiene un tipo y el tipo dice quién
// participa.
//   chat_conversations   kind 'driver' (una por chofer), 'store' (una por
//                        tienda y tema) o 'direct' (dos personas)
//   chat_participants    las dos personas de una charla de a uno
//   chat_messages        archived_at = vencido el plazo de su tipo de charla
//   chat_reads           hasta qué mensaje leyó cada uno
//
// Los avisos (push) salen después de guardar y no se esperan: un push que
// falla nunca rompe el envío del mensaje.

const { ChatError } = require("./errors");
const { ACTIVE_ADMIN, DISPLAY_NAME, TEAM_TITLE, conversationAccess, hasRole, isAdminTotal, isSellerOf, teamIds, titleOf } = require("./chatAccess");
const { ASSIGNEES, attendants } = require("./chatAssignments");
// Mismo helper de transacciones que ya usa cancelService.js para Turbo: evita
// reinventar BEGIN/COMMIT/ROLLBACK acá.
const { withTx } = require("../delivery/opsService");

const MAX_MENSAJE = 2000;
const PAGE = 50;
// En línea: el panel consulta /v2/chat/unread cada 30 s mientras está abierto,
// y cada consulta al chat lo marca como visto (touchPresence, como mucho una
// vez por minuto). Visto en los últimos 2 minutos = en línea.
const ONLINE_SECONDS = 120;
const PRESENCE_EVERY_MS = 60_000;

const q = (db, sql, params) => db.query(sql, params);

function texto(v) {
  if (typeof v !== "string" || !v.trim()) throw new ChatError("escribí un mensaje", 400, "EMPTY");
  const t = v.trim();
  if (t.length > MAX_MENSAJE) throw new ChatError(`el mensaje es muy largo (máximo ${MAX_MENSAJE} caracteres)`, 400, "TOO_LONG");
  return t;
}

const preview = (s, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

const safeId = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };

// Misma forma para GET, POST y el archivo administrativo: un mensaje con
// cita siempre se ve igual, venga de donde venga.
//
// La barrera real es `targetArchived && !readerCanSeeArchived`, calculada EN
// VIVO en cada lectura (auditoría de seguridad, 24-nov-2026). Cierra lo que
// una limpieza periódica nunca puede cerrar sola:
//   a) no depende de que corra ninguna pasada: funciona desde el primer
//      instante en que el original se archiva, sin ninguna ventana de espera;
//   b) es POR QUIEN LEE, no por quien escribió la respuesta: si el
//      Administrador Total cita un archivado dentro de una charla GRUPAL
//      (chofer o tienda), cualquier otro integrante del equipo que lea esa
//      misma charla no ve el contenido citado, aunque la respuesta en sí sea
//      un mensaje nuevo y visible para todos.
// `replyPreview.redacted` queda como una vía manual aparte (nada la pone hoy:
// se probó ponerla sola cuando el original se archiva y rompía algo real —
// un Administrador Total perdía el acceso a una cita que la regla de 2.1
// dice que puede crear y leer sin límite de tiempo, igual que ya puede leer
// el original siempre en /v2/chat/admin/archive). Queda por si alguna vez
// hace falta borrar el contenido de una cita puntual a mano.
function shapeReplyTo(replyToId, replyPreview, { targetArchived = false, readerCanSeeArchived = true } = {}) {
  if (replyToId == null) return null;
  if (!replyPreview) return { id: replyToId, available: false };
  const oculto = replyPreview.redacted === true || (targetArchived && !readerCanSeeArchived);
  if (oculto) return { id: replyToId, available: false };
  return {
    id: replyToId, available: true,
    author_id: replyPreview.author_id, author_name: replyPreview.author_name,
    kind: replyPreview.kind, body: replyPreview.body,
  };
}

// Valida y arma la cita ANTES de insertar la respuesta, dentro de la misma
// transacción (FOR SHARE: si archiveExpired() está corriendo justo ahora
// sobre esta fila, espera a que termine en vez de dejar una foto que ya
// quedó vieja apenas se confirma). Nunca usa nada que mande el cliente más
// allá del id: el autor, el texto y si estaba archivado se leen de la base.
//
// Regla (decidida con Vale, 24-nov-2026): citar un mensaje pide, además de
// que sea de la misma conversación, que quien responde pueda LEERLO en ese
// momento. Un mensaje ya archivado solo lo puede leer el Administrador Total
// (es la misma regla que ya usa /v2/chat/admin/archive); si no lo es, se
// trata exactamente igual que "no existe" o "es de otra charla": un único
// error genérico, para no poder usar reply_to_message_id para averiguar si
// un id ajeno existe o en qué charla está.
async function resolveReply(client, conversationId, userId, replyToMessageId) {
  if (replyToMessageId == null) return null;
  const rid = safeId(replyToMessageId);
  if (rid == null) throw new ChatError("reply_to_message_id inválido", 400, "BAD_VALUE");
  const { rows } = await q(client,
    `SELECT m.conversation_id, m.kind, m.body, m.archived_at, m.author_user_id, ${DISPLAY_NAME("u")} AS author_name
       FROM public.chat_messages m LEFT JOIN public.users u ON u.id = m.author_user_id
      WHERE m.id = $1 FOR SHARE OF m`, [rid]);
  const target = rows[0];
  const mismaCharla = !!target && target.conversation_id === conversationId;
  const archivado = !!target && target.archived_at != null;
  const puedeVerArchivado = archivado ? await isAdminTotal(client, userId) : true;
  if (!target || !mismaCharla || (archivado && !puedeVerArchivado)) {
    throw new ChatError("no se puede responder a ese mensaje", 400, "BAD_REPLY");
  }
  return {
    reply_to_message_id: rid,
    reply_preview: {
      author_id: target.author_user_id, author_name: target.author_name,
      kind: target.kind, body: preview(target.body, 160), archived_at_reply_time: archivado,
    },
  };
}

// Lista de chats del usuario, con el último mensaje y los no leídos.
//   - El equipo ve los chats de choferes y tiendas que ya tienen mensajes.
//   - El chofer ve siempre el suyo (se crea al abrir la lista), para poder
//     escribir aunque nadie le haya escrito antes.
//   - Un seller ve siempre el de cada tienda suya activa (se crean al abrir
//     la lista), para poder escribir aunque nadie le haya escrito antes.
//   - De a uno, cada uno ve los suyos
//     desde el primer mensaje (abrir el directorio y salir sin escribir no le
//     deja una charla vacía al otro).
// Para el equipo, cada chat de tienda o chofer dice a quién está asignado,
// si es de «Mis chats» (mine) y si espera respuesta (el último mensaje es
// del chofer o de la tienda). El contador suma solo «Mis chats»; lo que no
// es del equipo (de a uno, el chofer, el seller) es siempre suyo.
async function inbox(db, user) {
  const teamList = await teamIds(db);
  const team = teamList.includes(user.id);
  if (user.rol === "DRIVER") await driverConversation(db, user.id);
  if (user.rol === "SELLER") await sellerStoreConversations(db, user.id);
  const { rows } = await q(db,
    `WITH visible AS (
       SELECT c.id, c.kind, c.subject_user_id, c.store_id, c.topic,
              CASE WHEN c.kind <> 'direct' AND $2 THEN 'team' ELSE 'member' END AS role
         FROM public.chat_conversations c
        WHERE (c.kind = 'direct' AND c.last_message_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.chat_participants p WHERE p.conversation_id = c.id AND p.user_id = $1))
           OR (c.kind IN ('driver','store') AND $2 AND c.last_message_at IS NOT NULL)
           OR (c.kind = 'driver' AND c.subject_user_id = $1)
           OR (c.kind = 'store' AND c.store_id IN (
                SELECT shs.store_id FROM public.seller_has_stores shs
                  JOIN public.seller_data sd ON sd.id = shs.seller_id AND sd.active IS NOT FALSE
                 WHERE sd.user_id = $1))
     )
     SELECT v.id, v.kind, v.role, v.subject_user_id, v.store_id,
            ${DISPLAY_NAME("su")} AS subject_name, sd.nombre_fantasia AS store_name,
            (SELECT ${DISPLAY_NAME("ou")} FROM public.chat_participants p JOIN public.users ou ON ou.id = p.user_id
              WHERE p.conversation_id = v.id AND p.user_id <> $1 ORDER BY p.user_id LIMIT 1) AS other_name,
            (SELECT p.user_id FROM public.chat_participants p
              WHERE p.conversation_id = v.id AND p.user_id <> $1 ORDER BY p.user_id LIMIT 1) AS other_id,
            COALESCE((SELECT cp.last_seen_at > NOW() - make_interval(secs => ${ONLINE_SECONDS})
                        FROM public.chat_participants p JOIN public.chat_presence cp ON cp.user_id = p.user_id
                       WHERE p.conversation_id = v.id AND p.user_id <> $1 ORDER BY p.user_id LIMIT 1), FALSE) AS other_online,
            lm.id AS last_id, lm.body AS last_body, lm.created_at AS last_at, ${DISPLAY_NAME("au")} AS last_author,
            COALESCE(au.rol IN ('DRIVER','SELLER'), FALSE) AS awaiting_reply,
            CASE WHEN v.role = 'team' THEN (
              SELECT json_agg(json_build_object('id', x.id, 'name', ${DISPLAY_NAME("x")}) ORDER BY x.id)
                FROM public.users x WHERE x.id IN (${ASSIGNEES("v", "$3")})) END AS assigned_to,
            (v.role = 'team' AND EXISTS (SELECT 1 FROM public.chat_messages m
              WHERE m.conversation_id = v.id AND m.author_user_id = $1)) AS i_wrote,
            (SELECT COUNT(*)::int FROM public.chat_messages m
              WHERE m.conversation_id = v.id AND m.archived_at IS NULL
                AND m.author_user_id IS DISTINCT FROM $1
                AND m.id > COALESCE((SELECT r.last_read_message_id FROM public.chat_reads r
                                      WHERE r.conversation_id = v.id AND r.user_id = $1), 0)) AS unread
       FROM visible v
       LEFT JOIN public.users su ON su.id = v.subject_user_id
       LEFT JOIN public.store_data sd ON sd.id = v.store_id
       LEFT JOIN LATERAL (SELECT m.id, m.body, m.created_at, m.author_user_id FROM public.chat_messages m
                           WHERE m.conversation_id = v.id AND m.archived_at IS NULL
                           ORDER BY m.id DESC LIMIT 1) lm ON TRUE
       LEFT JOIN public.users au ON au.id = lm.author_user_id
      ORDER BY lm.id DESC NULLS LAST, v.id DESC`, [user.id, team, teamList]);

  const conversations = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    role: r.role,
    title: titleOf(r, r.role),
    subject: r.subject_user_id ? { id: r.subject_user_id, name: r.subject_name } : null,
    store: r.store_id ? { id: r.store_id, name: r.store_name } : null,
    // De a uno: la otra persona y si está en línea.
    other: r.kind === "direct" && r.other_id ? { id: r.other_id, name: r.other_name, online: r.other_online } : null,
    can_write: true,
    last_message: r.last_id ? { id: r.last_id, body: preview(r.last_body), author_name: r.last_author, created_at: r.last_at } : null,
    unread: r.unread,
    // Para el equipo: «Mis chats», a quién está asignada y si espera respuesta.
    ...(r.role === "team" ? {
      assigned_to: r.assigned_to ?? [],
      mine: !r.assigned_to || r.assigned_to.some((a) => a.id === user.id) || r.i_wrote,
      awaiting_reply: r.awaiting_reply,
    } : { mine: true }),
  }));
  return {
    conversations, is_team: team,
    unread_total: conversations.reduce((s, c) => s + (c.mine ? c.unread : 0), 0),
  };
}

async function unreadTotal(db, user) {
  return (await inbox(db, user)).unread_total;
}

async function messages(db, userId, conversationId, { before = null, limit = PAGE } = {}) {
  const { conv, role, canWrite, title } = await conversationAccess(db, userId, conversationId);
  const n = Math.min(Math.max(Number(limit) || PAGE, 1), 100);
  // from_team: lo escribió alguien de Lynx (un usuario interno), no el chofer ni la tienda.
  // `rt.archived_at` es el estado EN VIVO del mensaje citado (no lo que
  // guardó reply_preview al responder): si se archivó después, se oculta
  // para quien no pueda verlo ahora, no para quien lo citó en su momento.
  const { rows } = await q(db,
    `SELECT m.id, m.kind, m.body, m.created_at, m.author_user_id, m.reply_to_message_id, m.reply_preview,
            rt.archived_at IS NOT NULL AS reply_target_archived,
            ${DISPLAY_NAME("u")} AS author_name, COALESCE(u.rol = 'ADMIN', FALSE) AS from_team
       FROM public.chat_messages m LEFT JOIN public.users u ON u.id = m.author_user_id
       LEFT JOIN public.chat_messages rt ON rt.id = m.reply_to_message_id
      WHERE m.conversation_id = $1 AND m.archived_at IS NULL AND ($2::int IS NULL OR m.id < $2)
      ORDER BY m.id DESC LIMIT $3`, [conversationId, before, n + 1]);
  const more = rows.length > n;
  const pagina = rows.slice(0, n);
  // Solo se pregunta si hace falta: la mayoría de las páginas no citan nada
  // archivado y no necesitan saber si quien lee es Administrador Total.
  const puedeVerArchivado = pagina.some((m) => m.reply_target_archived) ? await isAdminTotal(db, userId) : true;
  const list = pagina.reverse().map((m) => ({
    id: m.id, kind: m.kind, body: m.body, created_at: m.created_at,
    author: m.author_user_id ? { id: m.author_user_id, name: m.author_name } : null,
    mine: m.author_user_id === userId,
    from_team: m.from_team,
    reply_to: shapeReplyTo(m.reply_to_message_id, m.reply_preview, { targetArchived: m.reply_target_archived, readerCanSeeArchived: puedeVerArchivado }),
  }));
  return {
    conversation: {
      id: conv.id, kind: conv.kind, role, can_write: canWrite, title,
      subject: conv.subject_user_id ? { id: conv.subject_user_id, name: conv.subject_name } : null,
      store: conv.store_id ? { id: conv.store_id, name: conv.store_name } : null,
    },
    messages: list,
    has_more: more,
  };
}

async function insertMessage(db, { conversationId, authorId, body, kind = "text", meta = null, reply = null }) {
  const { rows } = await q(db,
    `INSERT INTO public.chat_messages (conversation_id, author_user_id, kind, body, meta, reply_to_message_id, reply_preview)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, kind, body, created_at, reply_to_message_id, reply_preview`,
    [conversationId, authorId, kind, body, meta ? JSON.stringify(meta) : null,
      reply?.reply_to_message_id ?? null, reply ? JSON.stringify(reply.reply_preview) : null]);
  await q(db, `UPDATE public.chat_conversations SET last_message_at = NOW() WHERE id = $1`, [conversationId]);
  // Lo propio queda leído.
  await markReadUpTo(db, authorId, conversationId, rows[0].id);
  return rows[0];
}

// `replyToMessageId` va DENTRO de las opciones (no como parámetro nuevo
// aparte): así ningún llamado existente de `send(db, user, id, body, {notify,
// waitNotify})` se corre de lugar. Opcional: compatible con clientes viejos,
// que no lo mandan. Todo lo que decide si la cita es válida y qué guarda
// corre dentro de UNA transacción (conversationAccess, resolveReply e
// insertMessage con el mismo `client`): si archiveExpired() archiva el
// mensaje citado justo en el medio, FOR SHARE de resolveReply lo espera,
// nunca deja una foto ya vieja.
async function send(db, user, conversationId, rawBody, { notify = null, waitNotify = false, replyToMessageId = null } = {}) {
  const body = texto(rawBody);
  const { msg, access } = await withTx(db, async (client) => {
    const acc = await conversationAccess(client, user.id, conversationId);
    if (!acc.canWrite) throw new ChatError("en esta charla no podés escribir", 403, "READ_ONLY");
    const reply = await resolveReply(client, conversationId, user.id, replyToMessageId);
    const m = await insertMessage(client, { conversationId, authorId: user.id, body, reply });
    return { msg: m, access: acc };
  });
  const avisos = notifyNewMessage(db, { access, authorId: user.id, body, notify });
  if (waitNotify) await avisos; // solo las pruebas esperan los avisos
  return {
    id: msg.id, kind: msg.kind, body: msg.body, created_at: msg.created_at, mine: true, from_team: user.rol === "ADMIN",
    reply_to: shapeReplyTo(msg.reply_to_message_id, msg.reply_preview),
  };
}

async function markReadUpTo(db, userId, conversationId, messageId) {
  await q(db,
    `INSERT INTO public.chat_reads (conversation_id, user_id, last_read_message_id, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (conversation_id, user_id) DO UPDATE
       SET last_read_message_id = GREATEST(public.chat_reads.last_read_message_id, EXCLUDED.last_read_message_id),
           updated_at = NOW()`, [conversationId, userId, messageId]);
}

async function markRead(db, userId, conversationId, messageId = null) {
  await conversationAccess(db, userId, conversationId);
  let upTo = messageId;
  if (upTo == null) {
    const { rows } = await q(db, `SELECT MAX(id) AS id FROM public.chat_messages WHERE conversation_id = $1`, [conversationId]);
    upTo = rows[0].id;
  }
  if (upTo != null) await markReadUpTo(db, userId, conversationId, upTo);
  return { last_read_message_id: upTo };
}

// La charla fija de un chofer (se crea la primera vez).
async function driverConversation(db, driverUserId) {
  await q(db,
    `INSERT INTO public.chat_conversations (kind, subject_user_id) VALUES ('driver', $1) ON CONFLICT DO NOTHING`, [driverUserId]);
  return (await q(db,
    `SELECT id FROM public.chat_conversations WHERE kind = 'driver' AND subject_user_id = $1`, [driverUserId])).rows[0].id;
}

// La charla fija de una tienda (tema «general»; se crea la primera vez).
async function storeConversation(db, storeId, topic = "general") {
  await q(db,
    `INSERT INTO public.chat_conversations (kind, store_id, topic) VALUES ('store', $1, $2) ON CONFLICT DO NOTHING`, [storeId, topic]);
  return (await q(db,
    `SELECT id FROM public.chat_conversations WHERE kind = 'store' AND store_id = $1 AND topic = $2`, [storeId, topic])).rows[0].id;
}

// Las de todas las tiendas activas del seller, en una sola consulta.
async function sellerStoreConversations(db, sellerUserId) {
  await q(db,
    `INSERT INTO public.chat_conversations (kind, store_id, topic)
     SELECT DISTINCT 'store', shs.store_id, 'general'
       FROM public.seller_has_stores shs
       JOIN public.seller_data sd ON sd.id = shs.seller_id AND sd.active IS NOT FALSE
       JOIN public.store_data st ON st.id = shs.store_id AND st.active IS NOT FALSE
      WHERE sd.user_id = $1
     ON CONFLICT DO NOTHING`, [sellerUserId]);
}

async function requireTeam(db, userId) {
  if (!(await hasRole(db, userId, "team"))) {
    throw new ChatError("no sos parte del equipo que atiende a choferes y tiendas", 403, "NOT_TEAM");
  }
}

// Para el equipo: los choferes activos, para abrir la charla de cualquiera.
async function drivers(db, userId, text = "") {
  await requireTeam(db, userId);
  // Texto literal (position, no LIKE): los usuarios llevan «_» en el nombre.
  const t = String(text ?? "").trim().slice(0, 60);
  const { rows } = await q(db,
    `SELECT u.id, ${DISPLAY_NAME("u")} AS name, c.id AS conversation_id
       FROM public.users u
       LEFT JOIN public.chat_conversations c ON c.kind = 'driver' AND c.subject_user_id = u.id
      WHERE u.rol = 'DRIVER' AND u.active IS NOT FALSE
        AND ($1 = '' OR position(lower($1) IN lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name))) > 0)
      ORDER BY 2 LIMIT 30`, [t]);
  return { drivers: rows };
}

// El equipo abre (o retoma) la charla con un chofer.
async function openDriver(db, userId, driverUserId) {
  await requireTeam(db, userId);
  const { rows } = await q(db, `SELECT rol, active FROM public.users WHERE id = $1`, [driverUserId]);
  if (!rows[0] || rows[0].rol !== "DRIVER") throw new ChatError("chofer inexistente", 404, "NOT_FOUND");
  if (rows[0].active === false) {
    const existing = await q(db, `SELECT id FROM public.chat_conversations WHERE kind = 'driver' AND subject_user_id = $1`, [driverUserId]);
    if (!existing.rows[0]) throw new ChatError("el chofer está dado de baja", 409, "INACTIVE");
    return { conversation_id: existing.rows[0].id };
  }
  return { conversation_id: await driverConversation(db, driverUserId) };
}

// Para el equipo: las tiendas activas, para abrir el chat de cualquiera.
// Busca por nombre o por número de tienda.
async function stores(db, userId, text = "") {
  await requireTeam(db, userId);
  const t = String(text ?? "").trim().slice(0, 60);
  const { rows } = await q(db,
    `SELECT st.id, COALESCE(NULLIF(TRIM(st.nombre_fantasia), ''), 'Tienda ' || st.id) AS name, c.id AS conversation_id,
            (SELECT COUNT(DISTINCT sd.user_id)::int FROM public.seller_has_stores shs
               JOIN public.seller_data sd ON sd.id = shs.seller_id AND sd.active IS NOT FALSE
              WHERE shs.store_id = st.id) AS sellers
       FROM public.store_data st
       LEFT JOIN public.chat_conversations c ON c.kind = 'store' AND c.store_id = st.id AND c.topic = 'general'
      WHERE st.active IS NOT FALSE
        AND ($1 = '' OR position(lower($1) IN lower(COALESCE(st.nombre_fantasia, ''))) > 0 OR st.id::text = $1)
      ORDER BY 2 LIMIT 30`, [t]);
  return { stores: rows };
}

// Abre (o retoma) el chat de una tienda: el equipo, cualquiera; un seller,
// solo las suyas (a cualquier otra, 404 como si no existiera).
async function openStore(db, userId, storeId) {
  const team = await hasRole(db, userId, "team");
  if (!team && !(await isSellerOf(db, userId, storeId))) throw new ChatError("tienda inexistente", 404, "NOT_FOUND");
  const { rows } = await q(db, `SELECT active FROM public.store_data WHERE id = $1`, [storeId]);
  if (!rows[0]) throw new ChatError("tienda inexistente", 404, "NOT_FOUND");
  if (rows[0].active === false) {
    const existing = await q(db, `SELECT id FROM public.chat_conversations WHERE kind = 'store' AND store_id = $1 AND topic = 'general'`, [storeId]);
    if (!existing.rows[0]) throw new ChatError("la tienda está dada de baja", 409, "INACTIVE");
    return { conversation_id: existing.rows[0].id };
  }
  return { conversation_id: await storeConversation(db, storeId) };
}

/* ---------- Charlas de a uno (usuarios internos) ---------- */

async function requireInternal(db, userId) {
  const { rows } = await q(db, `SELECT 1 FROM public.users u WHERE u.id = $1 AND ${ACTIVE_ADMIN("u")}`, [userId]);
  if (!rows.length) throw new ChatError("las charlas de a uno son entre usuarios internos", 403, "NOT_INTERNAL");
}

// Directorio: los usuarios internos activos (administración, coordinación,
// pickers, liquidaciones), con si están en línea y la charla que ya hay con
// cada uno. Primero los que están en línea.
async function people(db, userId, text = "") {
  await requireInternal(db, userId);
  // Texto literal (position, no LIKE): los usuarios llevan «_» en el nombre.
  const t = String(text ?? "").trim().slice(0, 60);
  const { rows } = await q(db,
    `SELECT u.id, ${DISPLAY_NAME("u")} AS name, a.profile, cp.last_seen_at,
            COALESCE(cp.last_seen_at > NOW() - make_interval(secs => ${ONLINE_SECONDS}), FALSE) AS online,
            c.id AS conversation_id
       FROM public.users u
       LEFT JOIN LATERAL (SELECT ad.profile FROM public.admin_data ad WHERE ad.user_id = u.id ORDER BY ad.id LIMIT 1) a ON TRUE
       LEFT JOIN public.chat_presence cp ON cp.user_id = u.id
       LEFT JOIN public.chat_conversations c ON c.kind = 'direct' AND c.direct_key = LEAST(u.id, $1)::text || ':' || GREATEST(u.id, $1)::text
      WHERE ${ACTIVE_ADMIN("u")} AND u.id <> $1
        AND ($2 = '' OR position(lower($2) IN lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name))) > 0)
      ORDER BY 5 DESC, 2 LIMIT 50`, [userId, t]);
  return { people: rows };
}

// Abre (o retoma) la charla de a uno con otra persona del equipo.
async function openDirect(db, userId, otherId) {
  await requireInternal(db, userId);
  if (otherId === userId) throw new ChatError("no podés abrir una charla con vos mismo", 400, "BAD_VALUE");
  const { rows } = await q(db, `SELECT 1 FROM public.users u WHERE u.id = $1 AND ${ACTIVE_ADMIN("u")}`, [otherId]);
  if (!rows.length) throw new ChatError("esa persona no es un usuario interno activo", 404, "NOT_FOUND");
  const key = `${Math.min(userId, otherId)}:${Math.max(userId, otherId)}`;
  await q(db, `INSERT INTO public.chat_conversations (kind, direct_key) VALUES ('direct', $1) ON CONFLICT DO NOTHING`, [key]);
  const id = (await q(db, `SELECT id FROM public.chat_conversations WHERE kind = 'direct' AND direct_key = $1`, [key])).rows[0].id;
  await q(db,
    `INSERT INTO public.chat_participants (conversation_id, user_id) VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`,
    [id, userId, otherId]);
  return { conversation_id: id };
}

// Marca al usuario como visto. Como mucho una vez por minuto y por proceso:
// el panel consulta el chat cada 30 s. Un error acá nunca corta el pedido.
const lastTouch = new Map();
async function touchPresence(db, userId, now = Date.now()) {
  if (now - (lastTouch.get(userId) ?? 0) < PRESENCE_EVERY_MS) return false;
  lastTouch.set(userId, now);
  await q(db,
    `INSERT INTO public.chat_presence (user_id, last_seen_at) VALUES ($1, NOW())
     ON CONFLICT (user_id) DO UPDATE SET last_seen_at = NOW()`, [userId]);
  return true;
}

// Derivación del asistente de choferes: deja en el chat fijo del chofer la
// pregunta y lo que respondió el asistente, y le avisa al equipo. La misma
// respuesta derivada dos veces no se repite.
async function handoff(db, user, assistantMessageId, { notify = null, waitNotify = false } = {}) {
  const am = (await q(db,
    `SELECT id, conversation_id, content FROM public.assistant_messages
      WHERE id = $1 AND user_id = $2 AND role = 'assistant'`, [assistantMessageId, user.id])).rows[0];
  if (!am) throw new ChatError("respuesta del asistente inexistente", 404, "NOT_FOUND");
  const question = (await q(db,
    `SELECT content FROM public.assistant_messages
      WHERE conversation_id = $1 AND role = 'user' AND id < $2 AND error IS NULL
      ORDER BY id DESC LIMIT 1`, [am.conversation_id, am.id])).rows[0]?.content ?? null;

  const conversationId = await driverConversation(db, user.id);
  const dup = await q(db,
    `SELECT id FROM public.chat_messages WHERE conversation_id = $1 AND kind = 'handoff'
        AND meta->>'assistant_message_id' = $2`, [conversationId, String(am.id)]);
  if (!dup.rows[0]) {
    const body = `${question ? `Pregunta al asistente: ${question}\n\n` : ""}Respuesta del asistente: ${am.content}`;
    await insertMessage(db, { conversationId, authorId: user.id, body, kind: "handoff", meta: { assistant_message_id: am.id } });
    const access = await conversationAccess(db, user.id, conversationId);
    const avisos = notifyNewMessage(db, { access, authorId: user.id, body: question ?? "Consulta derivada por el asistente", notify });
    if (waitNotify) await avisos;
  }
  return { conversation_id: conversationId, title: TEAM_TITLE };
}

// Derivación del asistente de los usuarios internos: abre (o retoma) la charla
// de a uno con la persona elegida (un Administrador Total, por defecto) y deja
// ahí la pregunta y lo que respondió el asistente. La misma respuesta
// derivada dos veces a la misma persona no se repite.
async function handoffInterno(db, user, assistantMessageId, targetUserId, { notify = null, waitNotify = false } = {}) {
  await requireInternal(db, user.id);
  const am = (await q(db,
    `SELECT m.id, m.conversation_id, m.content FROM public.assistant_messages m
       JOIN public.assistant_conversations c ON c.id = m.conversation_id AND c.audience = 'interno'
      WHERE m.id = $1 AND m.user_id = $2 AND m.role = 'assistant'`, [assistantMessageId, user.id])).rows[0];
  if (!am) throw new ChatError("respuesta del asistente inexistente", 404, "NOT_FOUND");
  const question = (await q(db,
    `SELECT content FROM public.assistant_messages
      WHERE conversation_id = $1 AND role = 'user' AND id < $2 AND error IS NULL
      ORDER BY id DESC LIMIT 1`, [am.conversation_id, am.id])).rows[0]?.content ?? null;

  const { conversation_id: conversationId } = await openDirect(db, user.id, targetUserId);
  const dup = await q(db,
    `SELECT id FROM public.chat_messages WHERE conversation_id = $1 AND kind = 'handoff'
        AND meta->>'assistant_message_id' = $2`, [conversationId, String(am.id)]);
  if (!dup.rows[0]) {
    const body = `${question ? `Pregunta al asistente: ${question}\n\n` : ""}Respuesta del asistente: ${am.content}`;
    await insertMessage(db, { conversationId, authorId: user.id, body, kind: "handoff", meta: { assistant_message_id: am.id } });
    const access = await conversationAccess(db, user.id, conversationId);
    const avisos = notifyNewMessage(db, { access, authorId: user.id, body: question ?? "Consulta derivada por el asistente", notify });
    if (waitNotify) await avisos;
  }
  return { conversation_id: conversationId };
}

// Push a los del otro lado. Lo que escribe el chofer o la tienda le llega a
// quienes la atienden (chatAssignments.attendants: los asignados y quien ya
// escribió; sin nadie asignado, todo el equipo); lo que escribe el equipo, al
// chofer o a los sellers de la tienda; de a uno, a la otra persona. No se espera.
function notifyNewMessage(db, { access, authorId, body, notify }) {
  if (!notify) return Promise.resolve();
  const { conv, role } = access;
  return (async () => {
    let recipients;
    if (conv.kind === "direct") {
      recipients = (await q(db, `SELECT user_id FROM public.chat_participants WHERE conversation_id = $1`, [conv.id])).rows.map((r) => r.user_id);
    } else if (role === "member") {
      recipients = await attendants(db, conv.id);
    } else if (conv.kind === "driver") {
      recipients = [conv.subject_user_id];
    } else {
      recipients = (await q(db,
        `SELECT DISTINCT sd.user_id::int AS user_id FROM public.seller_has_stores shs
           JOIN public.seller_data sd ON sd.id = shs.seller_id AND sd.active IS NOT FALSE
           JOIN public.users u ON u.id = sd.user_id AND u.active IS NOT FALSE
          WHERE shs.store_id = $1`, [conv.store_id])).rows.map((r) => r.user_id);
    }
    const author = (await q(db, `SELECT ${DISPLAY_NAME("u")} AS name FROM public.users u WHERE u.id = $1`, [authorId])).rows[0]?.name ?? "";
    // El título es el de la charla como la ve quien recibe el aviso.
    const title = conv.kind === "direct" ? author : titleOf(conv, role === "member" ? "team" : "member");
    for (const uid of new Set(recipients)) {
      if (uid == null || uid === authorId) continue;
      try {
        await notify(uid, {
          type: "CHAT_MESSAGE", recipient: "USER", title,
          body: preview(`${author}: ${body}`, 140),
          data: { conversationId: conv.id, kind: conv.kind },
        }, { log: false });
      } catch (err) { console.error("[chat] aviso:", err?.message ?? err); }
    }
  })().catch((err) => console.error("[chat] avisos:", err?.message ?? err));
}

module.exports = {
  MAX_MENSAJE, ONLINE_SECONDS, inbox, unreadTotal, messages, send, markRead, drivers, openDriver, handoff, handoffInterno,
  driverConversation, storeConversation, stores, openStore, people, openDirect, touchPresence, shapeReplyTo,
};
