// Piezas comunes de los routers de /v2: responder un error, correr una
// transacción y leer un id o una fecha de la URL. Antes cada router tenía su
// copia, y en una el 500 mandaba err.message (el texto crudo de Postgres).
//
// La regla de sendError: el mensaje de un error se muestra solo si es de una
// clase conocida (HttpError o las que pasa el router) y su status no es 500.
// Todo lo demás es «Error en el servidor» (o el texto del router) y el
// detalle va al registro del proceso.
//
// Lo usan los routers nuevos (baul, feedback, driver/home, ops/day). Los de
// routes/ y warehouse/ tienen su propio fail() con campos extra y no se
// tocaron para no pisar ramas abiertas.

class HttpError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

const isKnown = (err, known) => err instanceof HttpError || known.some((K) => err instanceof K);

// fields: propiedades del error que viajan en la respuesta si las tiene
// (p. ej. `missing` del Baúl).
function sendError(res, err, { where = "/v2", known = [], message = "Error en el servidor", fields = [] } = {}) {
  const ok = !!err && isKnown(err, known);
  const status = ok ? err.statusCode || 400 : 500;
  if (status === 500) console.error(`❌ ${where}`, err);
  const body = { ok: false, error: status === 500 ? message : err.message };
  if (ok) for (const f of fields) if (err[f] !== undefined) body[f] = err[f];
  return res.status(status).json(body);
}

// Corre fn(client) entre BEGIN y COMMIT y devuelve lo que devuelva; ante
// cualquier error hace ROLLBACK y lo vuelve a tirar.
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

// Un id de la URL o del cuerpo: entero positivo, o null.
const parseId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

// AAAA-MM-DD de un día que exista (ida y vuelta en UTC: 2026-02-31 no pasa,
// y antes llegaba al ::date de la base y era un 500), o null.
function parseDay(v) {
  const s = String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

// Tope de pedidos por usuario en una ventana, en la memoria del proceso: para
// lo que gasta cuota paga (LocationIQ). Con varias instancias el tope es por
// instancia y un reinicio lo vacía; alcanza para frenar un script o un dedo
// pegado. Middleware: va después de verifyToken (usa req.user.id).
function perUserLimit({ max, windowMs, message = "Demasiados pedidos seguidos. Probá de nuevo en unos minutos.", now = () => Date.now() }) {
  const hits = new Map();
  const middleware = (req, res, next) => {
    const key = req.user?.id;
    if (key == null) return next();
    const t = now();
    const recent = (hits.get(key) ?? []).filter((at) => t - at < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      res.set("Retry-After", String(Math.max(1, Math.ceil((recent[0] + windowMs - t) / 1000))));
      return res.status(429).json({ ok: false, error: message });
    }
    recent.push(t);
    hits.set(key, recent);
    // Que el mapa no crezca sin fin con usuarios que ya no piden.
    if (hits.size > 5000) for (const [k, list] of hits) if (!list.some((at) => t - at < windowMs)) hits.delete(k);
    return next();
  };
  middleware.reset = () => hits.clear();
  return middleware;
}

module.exports = { HttpError, sendError, withTransaction, parseId, parseDay, perUserLimit };
