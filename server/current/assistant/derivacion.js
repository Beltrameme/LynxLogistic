// A quién deriva el asistente de los usuarios internos cuando no tiene la
// respuesta: a un Administrador Total, por una charla de a uno del chat
// interno (Lean, 23-nov-2026: «que lo direccione hacia los administradores
// totales como Nico, Lautaro o leandev»).
//
// Por defecto son todos los Administradores Totales activos. El que gestiona
// el asistente puede elegir a quiénes (assistant_settings, clave
// «interno_derivar» = { user_ids: [...] }); si ninguno de los elegidos sigue
// activo, vuelve a todos.

const { AssistantError } = require("./errors");
const { ACTIVE_ADMIN, DISPLAY_NAME, adminTotals } = require("../chat/chatAccess");

const KEY = "interno_derivar";
const ONLINE_SECONDS = 120; // igual que el chat
const MAX = 20;

async function chosenIds(db) {
  try {
    const v = (await db.query(`SELECT value FROM public.assistant_settings WHERE key = $1`, [KEY])).rows[0]?.value;
    return Array.isArray(v?.user_ids) ? v.user_ids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
  } catch (e) {
    if (e?.code === "42P01") return []; // la tabla todavía no existe
    throw e;
  }
}

// Las personas a las que se deriva, con si están en línea en el chat.
async function destinations(db, { exceptUserId = null } = {}) {
  const chosen = await chosenIds(db);
  let ids = [];
  if (chosen.length) {
    ids = (await db.query(
      `SELECT u.id FROM public.users u WHERE u.id = ANY($1::int[]) AND ${ACTIVE_ADMIN("u")}`, [chosen])).rows.map((r) => r.id);
  }
  const custom = ids.length > 0;
  if (!custom) ids = (await adminTotals(db)).map((r) => r.id);
  if (exceptUserId != null) ids = ids.filter((id) => id !== exceptUserId);
  if (!ids.length) return { custom, people: [] };
  const { rows } = await db.query(
    `SELECT u.id, ${DISPLAY_NAME("u")} AS name,
            COALESCE(cp.last_seen_at > NOW() - make_interval(secs => ${ONLINE_SECONDS}), FALSE) AS online
       FROM public.users u LEFT JOIN public.chat_presence cp ON cp.user_id = u.id
      WHERE u.id = ANY($1::int[]) ORDER BY 3 DESC, 2, 1`, [ids]);
  return { custom, people: rows };
}

// Para la pantalla de ajustes: los elegidos (vacío = todos los Administradores
// Totales) y la lista de Administradores Totales para elegir.
async function settings(db) {
  const [chosen, totals] = await Promise.all([chosenIds(db), adminTotals(db)]);
  return { user_ids: chosen, admin_totals: totals };
}

// Guarda a quiénes deriva. Lista vacía = todos los Administradores Totales.
async function saveSettings(db, { user_ids, user }) {
  if (!Array.isArray(user_ids)) throw new AssistantError("user_ids tiene que ser una lista", 400, "BAD_VALUE");
  const ids = [...new Set(user_ids.map(Number))];
  if (ids.some((n) => !Number.isSafeInteger(n) || n <= 0)) throw new AssistantError("hay un usuario inválido", 400, "BAD_VALUE");
  if (ids.length > MAX) throw new AssistantError(`son demasiadas personas (máximo ${MAX})`, 400, "BAD_VALUE");
  if (ids.length) {
    const ok = (await db.query(
      `SELECT u.id FROM public.users u WHERE u.id = ANY($1::int[]) AND ${ACTIVE_ADMIN("u")}`, [ids])).rows.map((r) => r.id);
    const faltan = ids.filter((id) => !ok.includes(id));
    if (faltan.length) throw new AssistantError("solo se puede derivar a usuarios internos activos", 400, "NOT_INTERNAL");
  }
  await db.query(
    `INSERT INTO public.assistant_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [KEY, JSON.stringify({ user_ids: ids }), user ?? null]);
  return settings(db);
}

module.exports = { KEY, destinations, settings, saveSettings };
