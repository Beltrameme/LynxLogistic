// Rate limiting por Store+bucket para la External API (Fase 0.5-B de "LYNX —
// Master Plan: External API 2.0"). Respaldado en Postgres, no en memoria de
// proceso: el stack no tiene Redis ni ningún otro store compartido, y la
// pieza que de verdad comparten todas las instancias del backend es la
// misma base de datos que ya usa todo lo demás -- no hace falta agregar
// infraestructura nueva para esto.
//
// Ventana FIJA (no deslizante): el `window_start` se redondea hacia abajo al
// múltiplo de `windowSeconds` más cercano, así que todas las requests dentro
// de la misma ventana caen en la misma fila de
// `external_api_rate_limit(store_id, bucket, window_start)`. El INSERT ...
// ON CONFLICT DO UPDATE es atómico por sí mismo (Postgres serializa el
// upsert a nivel fila) -- no hace falta ningún lock manual ni transacción
// explícita para que el conteo sea correcto bajo concurrencia.
const { pool } = require("../../config/database");

function windowStartFor(now, windowSeconds) {
  const epochSeconds = Math.floor(now.getTime() / 1000);
  const bucketStart = epochSeconds - (epochSeconds % windowSeconds);
  return new Date(bucketStart * 1000);
}

// Barrido perezoso de ventanas ya cerradas: 1 de cada ~50 llamadas dispara un
// DELETE de filas viejas en vez de un cron nuevo. No afecta la corrección
// (una fila vieja nunca se vuelve a leer, solo ocupa espacio) -- es
// housekeeping, no parte del contrato de limitar.
const CLEANUP_PROBABILITY = 1 / 50;
const CLEANUP_RETENTION = "1 day";

async function maybeCleanup(db) {
  if (Math.random() >= CLEANUP_PROBABILITY) return;
  try {
    await db.query(
      `DELETE FROM public.external_api_rate_limit WHERE window_start < NOW() - INTERVAL '${CLEANUP_RETENTION}'`
    );
  } catch (err) {
    // El barrido es housekeeping best-effort -- si falla, no debe tirar
    // abajo la request que lo disparó de paso.
    console.error("⚠️ Error en barrido de external_api_rate_limit:", err.message);
  }
}

// Devuelve { allowed, count, limit, retryAfterSeconds }. `retryAfterSeconds`
// siempre viene seteado (0 si allowed=true) para que el caller pueda decidir
// si lo manda como header sin tener que recalcularlo.
async function checkAndConsume(db, { storeId, bucket, limit, windowSeconds }) {
  const now = new Date();
  const windowStart = windowStartFor(now, windowSeconds);
  const windowEnd = new Date(windowStart.getTime() + windowSeconds * 1000);
  const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd.getTime() - now.getTime()) / 1000));

  const { rows } = await db.query(
    `INSERT INTO public.external_api_rate_limit (store_id, bucket, window_start, count)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (store_id, bucket, window_start)
       DO UPDATE SET count = public.external_api_rate_limit.count + 1
     RETURNING count`,
    [storeId, bucket, windowStart]
  );
  const count = rows[0].count;

  await maybeCleanup(db);

  if (count > limit) {
    return { allowed: false, count, limit, retryAfterSeconds };
  }
  return { allowed: true, count, limit, retryAfterSeconds: 0 };
}

// Límites configurables por variable de entorno, con default sensato si no
// se define ninguna -- nunca un límite arbitrario que bloquee integraciones
// legítimas sin que se pueda ajustar sin tocar código.
function envLimit(name, fallback) {
  const raw = process.env[name];
  const parsed = raw !== undefined ? Number(raw) : NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Los defaults no son arbitrarios: se calibraron contra el volumen real que
// genera la propia suite de regresión de la External API
// (storeExternalApi.test.js) sobre una única Store reusada en decenas de
// tests -- un primer intento con límites más bajos (30/min) bloqueaba esa
// secuencia LEGÍTIMA de requests con 429, exactamente el modo de falla que
// este diseño tiene que evitar. Quedan generosos a propósito: el objetivo es
// contener abuso sostenido (cientos/miles de req/min), no acotar el uso
// normal de un integrador activo.
const BUCKET_DEFAULTS = {
  quote: { limit: envLimit("EXTERNAL_API_RATE_QUOTE", 120), windowSeconds: 60 },
  create: { limit: envLimit("EXTERNAL_API_RATE_CREATE", 150), windowSeconds: 60 },
  read: { limit: envLimit("EXTERNAL_API_RATE_READ", 300), windowSeconds: 60 },
  cancel: { limit: envLimit("EXTERNAL_API_RATE_CANCEL", 60), windowSeconds: 60 },
};

// Middleware Express: `bucket` tiene que existir en BUCKET_DEFAULTS. Se
// monta DESPUÉS de verifyStoreToken -- necesita req.store.store_id ya
// resuelto.
function rateLimitMiddleware(bucket) {
  const config = BUCKET_DEFAULTS[bucket];
  if (!config) {
    throw new Error(`rateLimitMiddleware: bucket desconocido "${bucket}"`);
  }
  return async function (req, res, next) {
    try {
      const result = await checkAndConsume(pool, {
        storeId: req.store.store_id,
        bucket,
        limit: config.limit,
        windowSeconds: config.windowSeconds,
      });
      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        return res.status(429).json({ ok: false, error: "Límite de solicitudes excedido" });
      }
      next();
    } catch (err) {
      console.error("❌ Error en rate limiting de External API:", err.message);
      // Un fallo del propio limitador (p. ej. DB momentáneamente caída) no
      // debe bloquear tráfico legítimo -- se deja pasar la request en vez
      // de devolver un 500 por una pieza defensiva.
      next();
    }
  };
}

// External API 2.0 -- modelo Account (aprobado por el usuario,
// 2026-11-17). Tabla NUEVA y SEPARADA (account_api_rate_limit): dos
// Accounts sobre la misma Store ya no deben compartir balde, y
// checkAndConsume()/external_api_rate_limit sigue siendo exclusivamente
// del camino Store Token legacy, sin ningún cambio. Mismo algoritmo
// (ventana fija, upsert atómico), duplicado a propósito -- no se
// generaliza checkAndConsume() con un nombre de tabla/columna parametrizado
// para no arriesgar el camino ya probado en producción.
async function maybeCleanupAccount(db) {
  if (Math.random() >= CLEANUP_PROBABILITY) return;
  try {
    await db.query(
      `DELETE FROM public.account_api_rate_limit WHERE window_start < NOW() - INTERVAL '${CLEANUP_RETENTION}'`
    );
  } catch (err) {
    console.error("⚠️ Error en barrido de account_api_rate_limit:", err.message);
  }
}

async function checkAndConsumeAccount(db, { accountId, bucket, limit, windowSeconds }) {
  const now = new Date();
  const windowStart = windowStartFor(now, windowSeconds);
  const windowEnd = new Date(windowStart.getTime() + windowSeconds * 1000);
  const retryAfterSeconds = Math.max(1, Math.ceil((windowEnd.getTime() - now.getTime()) / 1000));

  const { rows } = await db.query(
    `INSERT INTO public.account_api_rate_limit (account_id, bucket, window_start, count)
     VALUES ($1, $2, $3, 1)
     ON CONFLICT (account_id, bucket, window_start)
       DO UPDATE SET count = public.account_api_rate_limit.count + 1
     RETURNING count`,
    [accountId, bucket, windowStart]
  );
  const count = rows[0].count;

  await maybeCleanupAccount(db);

  if (count > limit) {
    return { allowed: false, count, limit, retryAfterSeconds };
  }
  return { allowed: true, count, limit, retryAfterSeconds: 0 };
}

// Middleware único para ambas identidades: lee req.account (nuevo) o
// req.store (legacy) -- lo que haya puesto verifyExternalIdentity -- y
// limita contra la tabla/clave correspondiente. Mismos BUCKET_DEFAULTS
// para las dos, sin un límite especial por modelo.
function rateLimitMiddlewareForExternalIdentity(bucket) {
  const config = BUCKET_DEFAULTS[bucket];
  if (!config) {
    throw new Error(`rateLimitMiddlewareForExternalIdentity: bucket desconocido "${bucket}"`);
  }
  return async function (req, res, next) {
    try {
      const result = req.account
        ? await checkAndConsumeAccount(pool, { accountId: req.account.account_id, bucket, limit: config.limit, windowSeconds: config.windowSeconds })
        : await checkAndConsume(pool, { storeId: req.store.store_id, bucket, limit: config.limit, windowSeconds: config.windowSeconds });
      if (!result.allowed) {
        res.set("Retry-After", String(result.retryAfterSeconds));
        return res.status(429).json({ ok: false, error: "Límite de solicitudes excedido" });
      }
      next();
    } catch (err) {
      console.error("❌ Error en rate limiting de External API:", err.message);
      next();
    }
  };
}

module.exports = {
  checkAndConsume, rateLimitMiddleware, windowStartFor, BUCKET_DEFAULTS,
  checkAndConsumeAccount, rateLimitMiddlewareForExternalIdentity,
};
