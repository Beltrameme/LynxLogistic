// Fase 6 (Tracking público) -- identidad de seguimiento de un Delivery.
// `lynx_code` es secuencial (lynx_code_seq, ya auditado) y nunca sirve como
// credencial pública: cualquiera podría recorrer IDs. Este token es
// independiente, aleatorio, alta entropía, y vive en su propia tabla (no
// una columna en `deliveries`) para soportar regeneración/revocación sin
// perder historial.
//
// Se guarda CRUDO, no un hash: a diferencia de un secret verificado por
// quien ya lo tiene (whsec_ de Fase 5) o una contraseña, el mismo enlace
// tiene que poder devolverse en cada GET subsiguiente ("no se genera un
// token diferente en cada consulta") -- un hash de una sola vía lo haría
// imposible por diseño. Mismo tratamiento operativo que cualquier otro
// secreto del proyecto: nunca en logs, nunca en mensajes de error.
const crypto = require("crypto");

// 24 bytes = 192 bits de entropía, codificados base64url (URL-safe, sin
// padding) -- no derivable del id ni del lynx_code, no secuencial.
function generateTrackingToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function buildTrackingUrl(token) {
  if (!token) return null;
  const base = process.env.PUBLIC_TRACKING_BASE_URL;
  if (!base) return null; // sin configurar -- "se devuelve un enlace cuando la configuración esté disponible"
  return `${base.replace(/\/+$/, "")}/track/${token}`;
}

// ¿Está configurada la URL pública? Sin ella buildTrackingUrl devuelve null
// aunque el token exista -- la WebApp lo informa en vez de mostrar un link roto.
function isTrackingConfigured() {
  return Boolean(process.env.PUBLIC_TRACKING_BASE_URL);
}

// Token activo de un Delivery, o null. SOLO lectura: nunca crea ni
// regenera nada. Lo usan las consultas de la WebApp (GET), que por regla
// no escriben -- habilitar el seguimiento de un envío sin token es un POST
// explícito aparte (ensureTrackingToken).
async function getActiveTrackingToken(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT token FROM public.delivery_tracking_tokens WHERE delivery_id = $1 AND active = TRUE`,
    [deliveryId]
  );
  return rows[0]?.token ?? null;
}

// Devuelve el token activo de un Delivery, creándolo si todavía no existe
// (compatibilidad con envíos históricos, sin backfill masivo: se genera la
// primera vez que se necesita, nunca con una migración de datos aparte).
// Race-safe: el índice único parcial (delivery_id) WHERE active resuelve
// dos requests concurrentes para el mismo Delivery -- ON CONFLICT DO
// NOTHING + relectura, nunca dos tokens activos a la vez.
async function ensureTrackingToken(client, deliveryId) {
  const existing = await client.query(
    `SELECT token FROM public.delivery_tracking_tokens WHERE delivery_id = $1 AND active = TRUE`,
    [deliveryId]
  );
  if (existing.rows.length) return existing.rows[0].token;

  const token = generateTrackingToken();
  await client.query(
    `INSERT INTO public.delivery_tracking_tokens (delivery_id, token) VALUES ($1, $2)
     ON CONFLICT (delivery_id) WHERE active DO NOTHING`,
    [deliveryId, token]
  );
  const row = await client.query(
    `SELECT token FROM public.delivery_tracking_tokens WHERE delivery_id = $1 AND active = TRUE`,
    [deliveryId]
  );
  return row.rows[0]?.token ?? null;
}

// Variante en lote para GET /deliveries (list): evita N round-trips cuando
// hay que backfillear varios Deliveries históricos sin token a la vez.
// Devuelve un Map(deliveryId -> token).
async function ensureTrackingTokensBulk(client, deliveryIds) {
  const ids = [...new Set(deliveryIds)];
  if (!ids.length) return new Map();

  const existing = await client.query(
    `SELECT delivery_id, token FROM public.delivery_tracking_tokens
      WHERE delivery_id = ANY($1::bigint[]) AND active = TRUE`,
    [ids]
  );
  const map = new Map(existing.rows.map((r) => [Number(r.delivery_id), r.token]));
  const missing = ids.filter((id) => !map.has(id));
  if (!missing.length) return map;

  const tokens = missing.map(() => generateTrackingToken());
  await client.query(
    `INSERT INTO public.delivery_tracking_tokens (delivery_id, token)
     SELECT * FROM UNNEST($1::bigint[], $2::text[])
     ON CONFLICT (delivery_id) WHERE active DO NOTHING`,
    [missing, tokens]
  );
  const fresh = await client.query(
    `SELECT delivery_id, token FROM public.delivery_tracking_tokens
      WHERE delivery_id = ANY($1::bigint[]) AND active = TRUE`,
    [missing]
  );
  for (const r of fresh.rows) map.set(Number(r.delivery_id), r.token);
  return map;
}

// Revoca el token activo de un Delivery (si hay uno). No borra la fila --
// auditoría básica: queda el historial de cuándo se creó y cuándo se
// revocó. Devuelve true si había un token activo para revocar.
// Tokens activos de varios Deliveries, sin crear ninguno: Map(id -> token).
async function activeTrackingTokensBulk(db, deliveryIds) {
  const map = new Map();
  if (!deliveryIds.length) return map;
  const { rows } = await db.query(
    `SELECT delivery_id::int AS delivery_id, token FROM public.delivery_tracking_tokens
      WHERE delivery_id = ANY($1::bigint[]) AND active = TRUE`,
    [deliveryIds]
  );
  for (const r of rows) map.set(r.delivery_id, r.token);
  return map;
}

async function revokeTrackingToken(client, deliveryId) {
  const result = await client.query(
    `UPDATE public.delivery_tracking_tokens SET active = FALSE, revoked_at = NOW()
      WHERE delivery_id = $1 AND active = TRUE`,
    [deliveryId]
  );
  return result.rowCount > 0;
}

// Revoca el token vigente (si existe) y emite uno nuevo -- para un enlace
// que se filtró o hay que renovar. El anterior deja de resolver de
// inmediato (no queda un período de gracia).
async function regenerateTrackingToken(client, deliveryId) {
  await revokeTrackingToken(client, deliveryId);
  return ensureTrackingToken(client, deliveryId);
}

// Resuelve un token crudo (tal cual llega en la URL pública) al Delivery
// que identifica. Null tanto si el token nunca existió como si está
// revocado -- misma respuesta pública en ambos casos (ver publicTracking.js),
// para no dar pistas que faciliten enumeración.
async function resolveTrackingToken(db, rawToken) {
  if (typeof rawToken !== "string" || !rawToken.length || rawToken.length > 64) return null;
  const { rows } = await db.query(
    `SELECT delivery_id FROM public.delivery_tracking_tokens WHERE token = $1 AND active = TRUE`,
    [rawToken]
  );
  // delivery_id es BIGINT -- el driver de pg lo devuelve como string; se
  // castea a Number acá (mismo criterio que ensureTrackingTokensBulk) para
  // que el caller pueda compararlo con `===` sin sorpresas.
  return rows[0] ? Number(rows[0].delivery_id) : null;
}

module.exports = {
  generateTrackingToken,
  buildTrackingUrl,
  isTrackingConfigured,
  getActiveTrackingToken,
  activeTrackingTokensBulk,
  ensureTrackingToken,
  ensureTrackingTokensBulk,
  revokeTrackingToken,
  regenerateTrackingToken,
  resolveTrackingToken,
};
