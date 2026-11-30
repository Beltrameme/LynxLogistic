// Asignaciones de atención (fase 4, decidido el 10-nov-2026): a cada persona
// del equipo interno se le asignan tiendas, zonas y choferes
// (coordinator_assignments). Una zona trae sus choferes (zone_drivers) y las
// tiendas cuyo código postal está en la zona (zone_postal_codes).
//
// La asignación ordena quién atiende; nunca decide quién puede leer:
//   - «Mis chats» de cada uno: sus charlas de a uno, lo asignado a él, lo
//     que no tiene a nadie asignado y las charlas donde ya escribió.
//   - Avisos de lo que escribe un chofer o una tienda: a los asignados y a
//     quien del equipo ya escribió en esa charla; si no hay nadie asignado,
//     a todo el equipo, para que nada quede sin aviso.
// Solo cuentan asignaciones de personas que hoy integran el equipo.
// Las cargan el Administrador Total y quien él habilite (chat_roles 'assign').

const { ChatError } = require("./errors");
const { DISPLAY_NAME, hasRole, teamIds } = require("./chatAccess");

const q = (db, sql, params) => db.query(sql, params);
const MAX_ITEMS = 500;
const TYPES = {
  store: "store_ids",
  zone: "zone_ids",
  driver: "driver_ids",
};

// Los usuarios del equipo asignados a la charla `c` (alias de
// chat_conversations). `team` es el parámetro con los ids del equipo (int[]).
const ASSIGNEES = (c, team) => `
  SELECT DISTINCT ca.user_id FROM public.coordinator_assignments ca
   WHERE ca.user_id = ANY(${team}::int[]) AND (
         (${c}.kind = 'store' AND (ca.store_id = ${c}.store_id OR ca.zone_id IN (
            SELECT zpc.zone_id FROM public.zone_postal_codes zpc
              JOIN public.store_data st ON st.postal_code_norm = zpc.postal_code
             WHERE st.id = ${c}.store_id)))
      OR (${c}.kind = 'driver' AND (
            ca.driver_id IN (SELECT dd.id FROM public.driver_data dd WHERE dd.user_id = ${c}.subject_user_id)
         OR ca.zone_id IN (SELECT zd.zone_id FROM public.zone_drivers zd
                             JOIN public.driver_data dd ON dd.id = zd.driver_id
                            WHERE dd.user_id = ${c}.subject_user_id))))`;

// Lo mismo para una tienda o un chofer sin charla (listas de «sin asignar»).
const STORE_HAS_ASSIGNEE = (st, team) => `EXISTS (
  SELECT 1 FROM public.coordinator_assignments ca
   WHERE ca.user_id = ANY(${team}::int[]) AND (ca.store_id = ${st}.id OR ca.zone_id IN (
         SELECT zpc.zone_id FROM public.zone_postal_codes zpc WHERE zpc.postal_code = ${st}.postal_code_norm)))`;
const DRIVER_HAS_ASSIGNEE = (dd, team) => `EXISTS (
  SELECT 1 FROM public.coordinator_assignments ca
   WHERE ca.user_id = ANY(${team}::int[]) AND (ca.driver_id = ${dd}.id OR ca.zone_id IN (
         SELECT zd.zone_id FROM public.zone_drivers zd WHERE zd.driver_id = ${dd}.id)))`;

// A quién le llega el aviso de lo que escribe el chofer o la tienda.
async function attendants(db, conversationId) {
  const team = await teamIds(db);
  const assigned = (await q(db,
    `SELECT a.user_id FROM public.chat_conversations c, LATERAL (${ASSIGNEES("c", "$2")}) a WHERE c.id = $1`,
    [conversationId, team])).rows.map((r) => r.user_id);
  if (!assigned.length) return team;
  const wrote = (await q(db,
    `SELECT DISTINCT author_user_id AS id FROM public.chat_messages
      WHERE conversation_id = $1 AND author_user_id = ANY($2::int[])`, [conversationId, team])).rows.map((r) => r.id);
  return [...new Set([...assigned, ...wrote])];
}

async function requireAssign(db, userId) {
  if (!(await hasRole(db, userId, "assign"))) {
    throw new ChatError("no tenés permiso para cargar asignaciones", 403, "FORBIDDEN");
  }
}

// Cada persona del equipo con lo que tiene asignado, y lo que no tiene a nadie.
async function listAssignments(db, userId) {
  await requireAssign(db, userId);
  const team = await teamIds(db);
  const people = (await q(db,
    `SELECT u.id, ${DISPLAY_NAME("u")} AS name, u.username,
            (SELECT ad.profile FROM public.admin_data ad WHERE ad.user_id = u.id ORDER BY ad.id LIMIT 1) AS profile
       FROM public.users u WHERE u.id = ANY($1::int[]) ORDER BY 2`, [team])).rows
    .map((p) => ({ ...p, stores: [], zones: [], drivers: [] }));
  const byId = new Map(people.map((p) => [p.id, p]));

  const { rows } = await q(db,
    `SELECT ca.user_id, ca.store_id, ca.zone_id, ca.driver_id,
            COALESCE(NULLIF(TRIM(st.nombre_fantasia), ''), 'Tienda ' || st.id) AS store_name, st.active AS store_active,
            z.name AS zone_name,
            (SELECT COUNT(*)::int FROM public.zone_drivers zd WHERE zd.zone_id = z.id) AS zone_drivers,
            (SELECT COUNT(DISTINCT s2.id)::int FROM public.zone_postal_codes zpc
               JOIN public.store_data s2 ON s2.postal_code_norm = zpc.postal_code AND s2.active IS NOT FALSE
              WHERE zpc.zone_id = z.id) AS zone_stores,
            dd.user_id::int AS driver_user_id, ${DISPLAY_NAME("du")} AS driver_name,
            (du.active IS NOT FALSE AND dd.active IS NOT FALSE) AS driver_active
       FROM public.coordinator_assignments ca
       LEFT JOIN public.store_data st ON st.id = ca.store_id
       LEFT JOIN public.zones z ON z.id = ca.zone_id
       LEFT JOIN public.driver_data dd ON dd.id = ca.driver_id
       LEFT JOIN public.users du ON du.id = dd.user_id
      WHERE ca.user_id = ANY($1::int[])
      ORDER BY 5, 7, 11`, [team]);
  for (const r of rows) {
    const p = byId.get(r.user_id);
    if (!p) continue;
    if (r.store_id) p.stores.push({ id: r.store_id, name: r.store_name, active: r.store_active !== false });
    else if (r.zone_id) p.zones.push({ id: r.zone_id, name: r.zone_name, drivers: r.zone_drivers, stores: r.zone_stores });
    else p.drivers.push({ id: r.driver_id, user_id: r.driver_user_id, name: r.driver_name, active: r.driver_active });
  }

  // Sin nadie: los chats con mensajes (son los que hoy le llegan a todo el
  // equipo) y cuántas tiendas y choferes activos no tienen a nadie.
  const chats = (await q(db,
    `SELECT c.id AS conversation_id, c.kind, c.last_message_at,
            CASE WHEN c.kind = 'store' THEN c.store_id ELSE dd.id END AS id,
            CASE WHEN c.kind = 'store' THEN COALESCE(NULLIF(TRIM(st.nombre_fantasia), ''), 'Tienda ' || st.id)
                 ELSE ${DISPLAY_NAME("su")} END AS name
       FROM public.chat_conversations c
       LEFT JOIN public.store_data st ON st.id = c.store_id
       LEFT JOIN public.users su ON su.id = c.subject_user_id
       LEFT JOIN LATERAL (SELECT d.id FROM public.driver_data d WHERE d.user_id = c.subject_user_id ORDER BY d.id LIMIT 1) dd ON TRUE
      WHERE c.kind IN ('store','driver') AND c.last_message_at IS NOT NULL
        AND (c.kind = 'store' OR dd.id IS NOT NULL)
        AND NOT EXISTS (${ASSIGNEES("c", "$1")})
      ORDER BY c.last_message_at DESC LIMIT 100`, [team])).rows;
  const counts = (await q(db,
    `SELECT (SELECT COUNT(*)::int FROM public.store_data st
              WHERE st.active IS NOT FALSE AND NOT ${STORE_HAS_ASSIGNEE("st", "$1")}) AS stores,
            (SELECT COUNT(*)::int FROM public.driver_data dd JOIN public.users u ON u.id = dd.user_id
              WHERE u.rol = 'DRIVER' AND u.active IS NOT FALSE AND dd.active IS NOT FALSE
                AND NOT ${DRIVER_HAS_ASSIGNEE("dd", "$1")}) AS drivers`, [team])).rows[0];

  return { people, unassigned: { chats, stores: counts.stores, drivers: counts.drivers } };
}

function ids(v, label) {
  if (v == null) return null;
  if (!Array.isArray(v) || v.length > MAX_ITEMS) throw new ChatError(`${label}: lista inválida`, 400, "BAD_VALUE");
  const out = [...new Set(v.map(Number))];
  if (out.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw new ChatError(`${label}: lista inválida`, 400, "BAD_VALUE");
  return out;
}

// Reemplaza lo asignado a una persona del equipo. Cada lista que no viene
// queda como estaba. Correr dentro de una transacción (lo hace la ruta).
async function setAssignments(db, userId, targetId, body = {}) {
  await requireAssign(db, userId);
  if (!(await teamIds(db)).includes(targetId)) {
    throw new ChatError("solo se asigna a alguien del equipo interno", 400, "NOT_TEAM");
  }
  const lists = {
    store: ids(body.store_ids, "tiendas"),
    zone: ids(body.zone_ids, "zonas"),
    driver: ids(body.driver_ids, "choferes"),
  };
  const source = { store: "public.store_data", zone: "public.zones", driver: "public.driver_data" };
  for (const [type, list] of Object.entries(lists)) {
    if (list == null) continue;
    const col = `${type}_id`;
    await q(db, `DELETE FROM public.coordinator_assignments WHERE user_id = $1 AND ${col} IS NOT NULL AND NOT (${col} = ANY($2::int[]))`,
      [targetId, list]);
    // Lo inexistente se ignora (una tienda borrada mientras se editaba).
    await q(db,
      `INSERT INTO public.coordinator_assignments (user_id, ${col}, created_by_user_id)
       SELECT $1, x.id, $3 FROM ${source[type]} x WHERE x.id = ANY($2::int[])
       ON CONFLICT DO NOTHING`, [targetId, list, userId]);
  }
  return listAssignments(db, userId);
}

// Para elegir qué asignar: tiendas y choferes activos, y zonas.
async function options(db, userId, type, text = "") {
  await requireAssign(db, userId);
  if (!TYPES[type]) throw new ChatError("tipo inválido", 400, "BAD_VALUE");
  // Texto literal (position, no LIKE): los usuarios llevan «_» en el nombre.
  const t = String(text ?? "").trim().slice(0, 60);
  let sql;
  if (type === "store") {
    sql = `SELECT st.id, COALESCE(NULLIF(TRIM(st.nombre_fantasia), ''), 'Tienda ' || st.id) AS name
             FROM public.store_data st
            WHERE st.active IS NOT FALSE
              AND ($1 = '' OR position(lower($1) IN lower(COALESCE(st.nombre_fantasia, ''))) > 0 OR st.id::text = $1)
            ORDER BY 2 LIMIT 30`;
  } else if (type === "zone") {
    sql = `SELECT z.id, z.name,
                  (SELECT COUNT(*)::int FROM public.zone_drivers zd WHERE zd.zone_id = z.id) AS drivers,
                  (SELECT COUNT(DISTINCT s2.id)::int FROM public.zone_postal_codes zpc
                     JOIN public.store_data s2 ON s2.postal_code_norm = zpc.postal_code AND s2.active IS NOT FALSE
                    WHERE zpc.zone_id = z.id) AS stores
             FROM public.zones z
            WHERE ($1 = '' OR position(lower($1) IN lower(z.name)) > 0)
            ORDER BY 2 LIMIT 30`;
  } else {
    sql = `SELECT dd.id, dd.user_id::int AS user_id, ${DISPLAY_NAME("u")} AS name, u.username
             FROM public.driver_data dd JOIN public.users u ON u.id = dd.user_id
            WHERE u.rol = 'DRIVER' AND u.active IS NOT FALSE AND dd.active IS NOT FALSE
              AND ($1 = '' OR position(lower($1) IN lower(CONCAT_WS(' ', u.username, u.first_name, u.last_name))) > 0)
            ORDER BY 3 LIMIT 30`;
  }
  return { options: (await q(db, sql, [t])).rows };
}

module.exports = { ASSIGNEES, attendants, listAssignments, setAssignments, options };
