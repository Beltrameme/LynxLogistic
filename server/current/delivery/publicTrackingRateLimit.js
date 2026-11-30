// Fase 6 (Tracking público) -- rate limiting del endpoint sin Store Token.
// Mismo patrón de ventana fija que rateLimitService.js (Fase 0.5-B), pero
// en su propia tabla: esa clavea por store_id (BIGINT, resuelto desde un
// Store Token que este endpoint no tiene) -- acá la clave es el cliente.
//
// No se usa `req.ip` tal cual: este backend no declara `trust proxy`, así
// que detrás de nginx todas las requests llegarían con la misma IP (la del
// proxy), lo que volvería el límite inútil o, peor, compartido entre todos
// los visitantes. Se lee X-Forwarded-For directamente, scopeado a este
// archivo -- no se toca la configuración global de Express (eso afectaría
// cualquier otro código que dependa de req.ip, fuera de alcance de esta
// fase). La IP nunca se guarda cruda (ver sql, Fase 6): se persiste un hash.
const crypto = require("crypto");
const { pool } = require("../../config/database");
const { windowStartFor } = require("./rateLimitService");

// La IP la agrega cada proxy AL FINAL de X-Forwarded-For; lo de la izquierda
// lo puede poner cualquiera. PUBLIC_TRACKING_PROXY_HOPS dice cuántos proxies
// nuestros hay delante (prod: LiteSpeed; lynxtest y AWS: nginx → 1, el valor
// por defecto). Se recorre de derecha a izquierda, igual que
// lynxpack/webhooks.js (LYNXPACK_PROXY_HOPS). Sin proxy (0) cuenta el socket.
function proxyHops(env = process.env) {
  const n = Number.parseInt(env.PUBLIC_TRACKING_PROXY_HOPS ?? "1", 10);
  return Number.isInteger(n) && n >= 0 ? n : 1;
}

function clientIpFor(req, env = process.env) {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  const chain = [req.socket?.remoteAddress, ...forwarded.reverse()].filter(Boolean);
  if (!chain.length) return "unknown";
  return chain[Math.min(proxyHops(env), chain.length - 1)];
}

function hashKey(ip) {
  return crypto.createHash("sha256").update(ip).digest("hex");
}

// Leído por llamada (no una constante de módulo): así un test puede
// pasar `limit`/`windowSeconds` explícitos sin depender de la env var,
// mismo criterio que `checkAndConsume` de rateLimitService.js (que recibe
// `limit` como parámetro en vez de leer BUCKET_DEFAULTS adentro).
function defaultLimit() {
  const raw = Number(process.env.PUBLIC_TRACKING_RATE_LIMIT);
  return Number.isInteger(raw) && raw > 0 ? raw : 120; // generoso: disuade abuso sostenido, no uso normal
}
const DEFAULT_WINDOW_SECONDS = 60;

async function checkAndConsume(clientKey, { limit = defaultLimit(), windowSeconds = DEFAULT_WINDOW_SECONDS } = {}) {
  const now = new Date();
  const windowStart = windowStartFor(now, windowSeconds);
  const windowEnd = new Date(windowStart.getTime() + windowSeconds * 1000);
  const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd.getTime() - now.getTime()) / 1000));

  const { rows } = await pool.query(
    `INSERT INTO public.public_tracking_rate_limit (client_key, window_start, count)
     VALUES ($1, $2, 1)
     ON CONFLICT (client_key, window_start)
       DO UPDATE SET count = public.public_tracking_rate_limit.count + 1
     RETURNING count`,
    [clientKey, windowStart]
  );

  if (Math.random() < 1 / 50) {
    pool.query(`DELETE FROM public.public_tracking_rate_limit WHERE window_start < NOW() - INTERVAL '1 day'`)
      .catch((err) => console.error("⚠️ Error en barrido de public_tracking_rate_limit:", err.message));
  }

  if (rows[0].count > limit) return { allowed: false, retryAfterSeconds };
  return { allowed: true, retryAfterSeconds: 0 };
}

function publicTrackingRateLimit() {
  return async function (req, res, next) {
    try {
      const key = hashKey(clientIpFor(req));
      const result = await checkAndConsume(key);
      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        return res.status(429).json({ ok: false, error: "Límite de solicitudes excedido" });
      }
      next();
    } catch (err) {
      console.error("❌ Error en rate limiting de tracking público:", err.message);
      next(); // defensivo, igual que rateLimitService -- no bloquear tráfico legítimo por una falla propia
    }
  };
}

module.exports = { publicTrackingRateLimit, checkAndConsume, clientIpFor, hashKey };
