// Asistente de ayuda de la app del chofer (fase 1): responde dudas de uso con
// los instructivos y las preguntas frecuentes. No ve ni toca datos del chofer.
//
// Cada pregunta y cada respuesta quedan en assistant_messages (con los tokens
// y la latencia, para ver el costo); las de un mismo hilo, en una
// assistant_conversations. Hay un límite de preguntas por chofer y por día.

const { AssistantError } = require("./errors");
const prompt = require("./prompt");
const material = require("./material");
const derivacion = require("./derivacion");

const MAX_PREGUNTA = 1000;          // caracteres
const HISTORIAL = 12;               // mensajes previos del hilo que van al modelo
const TZ = "America/Argentina/Buenos_Aires";

const NO_SE = "No pude responder eso ahora. Probá de nuevo en un rato o escribile a coordinación.";
const RECHAZO = "No puedo ayudarte con eso desde acá. Si es por la app, escribile a coordinación.";
// Los mismos, para el asistente de los usuarios internos (deriva a un Administrador Total).
const NO_SE_INTERNO = "No pude responder eso ahora. Probá de nuevo en un rato o escribile a un Administrador Total.";
const RECHAZO_INTERNO = "No puedo ayudarte con eso desde acá. Si es por Lynx, escribile a un Administrador Total.";
const textos = (audience) => (audience === "interno" ? { noSe: NO_SE_INTERNO, rechazo: RECHAZO_INTERNO } : { noSe: NO_SE, rechazo: RECHAZO });

// La configuración sale del entorno en cada pedido (así se cambia sin tocar
// código y las pruebas la pasan por `deps.config`).
function configFromEnv(env = process.env) {
  const limite = Number(env.ASSISTANT_DAILY_LIMIT);
  const limiteInterno = Number(env.ASSISTANT_DAILY_LIMIT_INTERNO);
  return {
    apiKey: env.ASSISTANT_API_KEY || env.ANTHROPIC_API_KEY || null,
    model: env.ASSISTANT_MODEL || "claude-haiku-5-5",
    effort: env.ASSISTANT_EFFORT || "low",
    dailyLimit: Number.isInteger(limite) && limite > 0 ? limite : 30,
    // Los internos preguntan más (y de más módulos): su propio límite.
    dailyLimitInterno: Number.isInteger(limiteInterno) && limiteInterno > 0 ? limiteInterno : 60,
    whatsapp: (env.ASSISTANT_WHATSAPP || "").replace(/\D/g, "") || null,
  };
}

// Saca la marca de derivación de la última línea.
function parseReply(text) {
  const t = String(text ?? "").trim();
  const lineas = t.split("\n");
  const ultima = (lineas[lineas.length - 1] ?? "").trim();
  if (ultima === prompt.DERIVAR) return { text: lineas.slice(0, -1).join("\n").trim(), escalated: true };
  if (t.includes(prompt.DERIVAR)) return { text: t.split(prompt.DERIVAR).join("").trim(), escalated: true };
  return { text: t, escalated: false };
}

// La app muestra texto plano: si el modelo igual manda formato de markdown,
// se saca acá (negritas, cursivas, títulos y viñetas con asterisco).
function sinFormato(text) {
  return String(text ?? "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/(^|[\s(«])\*([^*\n]+)\*(?=$|[\s.,;:!?)»])/gm, "$1$2")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^(\s*)[*•]\s+/gm, "$1- ")
    .replace(/\*\*/g, "");
}

// Link de WhatsApp a coordinación con la pregunta ya escrita.
function whatsappUrl(numero, { username = null, pregunta = null } = {}) {
  if (!numero) return null;
  const quien = username ? `Hola, soy ${username}.` : "Hola.";
  const texto = pregunta ? `${quien} Necesito ayuda con la app: ${pregunta}` : `${quien} Necesito ayuda con la app.`;
  return `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`;
}

// Los mensajes previos del hilo como `messages` de la API: alternando, sin
// los intentos que fallaron y empezando por una pregunta.
function historyToMessages(rows) {
  const out = [];
  for (const r of rows) {
    if (r.error || !r.content) continue;
    const role = r.role === "assistant" ? "assistant" : "user";
    if (!out.length && role === "assistant") continue;
    if (out.length && out[out.length - 1].role === role) out[out.length - 1] = { role, content: r.content };
    else out.push({ role, content: r.content });
  }
  return out;
}

async function usedToday(db, userId, tz = TZ) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM public.assistant_messages
      WHERE user_id = $1 AND role = 'user'
        AND created_at >= (date_trunc('day', NOW() AT TIME ZONE $2) AT TIME ZONE $2)`,
    [userId, tz]
  );
  return rows[0].n;
}

const limitFor = (cfg, audience) => (audience === "interno" ? cfg.dailyLimitInterno ?? cfg.dailyLimit : cfg.dailyLimit);

async function status(db, { userId, audience = "chofer" }, deps = {}) {
  const cfg = deps.config ?? configFromEnv();
  const used = await usedToday(db, userId);
  const limit = limitFor(cfg, audience);
  const out = {
    enabled: !!(deps.callModel || cfg.apiKey),
    audience,
    daily_limit: limit,
    remaining_today: Math.max(limit - used, 0),
    whatsapp_url: audience === "interno" ? null : whatsappUrl(cfg.whatsapp, { username: deps.username ?? null }),
  };
  if (audience === "interno") out.derivar_a = (await derivacion.destinations(db, { exceptUserId: userId })).people;
  return out;
}

// El último hilo del chofer con sus mensajes (para reabrir la pantalla).
async function latestConversation(db, { userId, audience = "chofer" }) {
  const c = (await db.query(
    `SELECT id::int AS id, created_at, updated_at FROM public.assistant_conversations
      WHERE user_id = $1 AND audience = $2 ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [userId, audience]
  )).rows[0];
  if (!c) return null;
  const { rows } = await db.query(
    `SELECT id::int AS id, role, content, escalated, created_at FROM public.assistant_messages
      WHERE conversation_id = $1 AND error IS NULL ORDER BY id`,
    [c.id]
  );
  return { ...c, messages: rows };
}

async function ownConversation(db, conversationId, userId) {
  const { rows } = await db.query(
    `SELECT id::int AS id, user_id FROM public.assistant_conversations WHERE id = $1`,
    [conversationId]
  );
  if (!rows.length || rows[0].user_id !== userId) throw new AssistantError("esa conversación no existe", 404, "NOT_FOUND");
  return rows[0].id;
}

async function ask(db, { userId, username = null, conversationId = null, text, audience = "chofer" }, deps = {}) {
  const cfg = deps.config ?? configFromEnv();
  if (text != null && typeof text !== "string") throw new AssistantError("la pregunta tiene que ser texto", 400, "BAD_VALUE");
  const pregunta = String(text ?? "").trim();
  if (!pregunta) throw new AssistantError("escribí tu pregunta", 400, "EMPTY");
  if (pregunta.length > MAX_PREGUNTA) throw new AssistantError(`la pregunta es muy larga (máximo ${MAX_PREGUNTA} caracteres)`, 400, "TOO_LONG");

  const callModel = deps.callModel ?? (cfg.apiKey ? deps.makeClient?.(cfg) : null);
  if (!callModel) throw new AssistantError("el asistente todavía no está configurado", 503, "DISABLED");

  const used = await usedToday(db, userId);
  const limit = limitFor(cfg, audience);
  if (used >= limit) {
    throw new AssistantError(`llegaste al límite de ${limit} preguntas por hoy`, 429, "DAILY_LIMIT");
  }
  // El material publicado desde el panel (o los archivos): antes de guardar nada.
  const system = deps.systemPrompt ?? await material.systemPrompt(db, audience);

  let convId;
  if (conversationId != null) convId = await ownConversation(db, conversationId, userId);
  else {
    convId = (await db.query(
      `INSERT INTO public.assistant_conversations (user_id, audience) VALUES ($1, $2) RETURNING id::int AS id`, [userId, audience]
    )).rows[0].id;
  }

  const previos = (await db.query(
    `SELECT role, content, error FROM (
       SELECT id, role, content, error FROM public.assistant_messages
        WHERE conversation_id = $1 ORDER BY id DESC LIMIT $2) x ORDER BY id`,
    [convId, HISTORIAL]
  )).rows;
  const userMsgId = (await db.query(
    `INSERT INTO public.assistant_messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', $3) RETURNING id::int AS id`,
    [convId, userId, pregunta]
  )).rows[0].id;
  await db.query(`UPDATE public.assistant_conversations SET updated_at = NOW() WHERE id = $1`, [convId]);

  const messages = [...historyToMessages(previos), { role: "user", content: pregunta }];
  // Si el último previo era otra pregunta (un intento fallido), queda una sola.
  const limpios = historyToMessages(messages.map((m) => ({ ...m, error: null })));

  const t0 = Date.now();
  let r;
  try {
    r = await callModel({ system, messages: limpios });
  } catch (err) {
    const e = err instanceof AssistantError ? err : new AssistantError("error al consultar el modelo", 503, "MODEL_ERROR", { cause: err });
    await db.query(`UPDATE public.assistant_messages SET error = $2 WHERE id = $1`, [userMsgId, `${e.code}: ${e.message}`.slice(0, 500)]);
    throw e;
  }
  const latency = Date.now() - t0;

  let reply;
  const t = textos(audience);
  if (r.stop_reason === "refusal") reply = { text: t.rechazo, escalated: true };
  else {
    reply = parseReply(r.text);
    reply.text = sinFormato(reply.text).trim();
    if (!reply.text) reply = { text: t.noSe, escalated: true };
  }

  const u = r.usage ?? {};
  const saved = (await db.query(
    `INSERT INTO public.assistant_messages
       (conversation_id, user_id, role, content, escalated, model, stop_reason,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, latency_ms)
     VALUES ($1, $2, 'assistant', $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id::int AS id, created_at`,
    [convId, userId, reply.text, reply.escalated, r.model ?? cfg.model, r.stop_reason ?? null,
      u.input_tokens ?? null, u.output_tokens ?? null, u.cache_read_tokens ?? null, u.cache_write_tokens ?? null, latency]
  )).rows[0];

  const out = {
    conversation_id: convId,
    message: { id: saved.id, role: "assistant", content: reply.text, escalated: reply.escalated, created_at: saved.created_at },
    whatsapp_url: reply.escalated && audience !== "interno" ? whatsappUrl(cfg.whatsapp, { username, pregunta }) : null,
    remaining_today: Math.max(limit - used - 1, 0),
  };
  // El de internos ofrece escribirle por el chat a un Administrador Total.
  if (audience === "interno" && reply.escalated) out.derivar_a = (await derivacion.destinations(db, { exceptUserId: userId })).people;
  return out;
}

module.exports = {
  ask, status, latestConversation, configFromEnv, parseReply, sinFormato, whatsappUrl, historyToMessages,
  MAX_PREGUNTA, HISTORIAL, NO_SE, RECHAZO, NO_SE_INTERNO, RECHAZO_INTERNO, textos, limitFor,
};
