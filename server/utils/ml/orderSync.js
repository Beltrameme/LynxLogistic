// Lista de órdenes de un vendedor desde su cursor (account_data.last_polled).
// Lo usa el poller; el alta de cada envío vive en utils/mercadolibre.js.

const { pool } = require("../../config/database");
const { ML_API, mlRequest, notAuthenticated, bearer } = require("./client");
const { validToken } = require("./tokens");

const PAGE_SIZE = 50;       // máximo de /orders/search
const MAX_PAGES = 100;
// El poller vuelve a mirar un poco hacia atrás en cada ciclo: lo que ya entró
// se descarta barato (por tracking / referencia) y lo que se escapó por un
// borde de ventana se recupera.
const OVERLAP_MS = (Number(process.env.ML_POLL_OVERLAP_MINUTES) || 10) * 60 * 1000;
// Tope de cuánto hacia atrás se mira aunque el cursor sea más viejo.
const MAX_LOOKBACK_MS = (Number(process.env.ML_POLL_MAX_LOOKBACK_HOURS) || 72) * 60 * 60 * 1000;
const DEFAULT_LOOKBACK_MS = 24 * 60 * 60 * 1000; // cuenta sin cursor todavía

// Cursor como instante real en ms. La columna es TIMESTAMPTZ; el CASE tolera
// una base que todavía no corrió esa migración (ahí la conversión la hace
// Postgres con su zona, sin depender de la de Node).
async function readPollCursor(userId) {
  const { rows } = await pool.query(
    `SELECT mt.account_id,
            CASE WHEN pg_typeof(ad.last_polled) = 'timestamp without time zone'::regtype
                 THEN EXTRACT(EPOCH FROM (ad.last_polled AT TIME ZONE current_setting('TimeZone')))
                 ELSE EXTRACT(EPOCH FROM ad.last_polled)
            END * 1000 AS polled_ms
       FROM public.mercado_token mt
       JOIN public.account_data ad ON ad.id = mt.account_id
      WHERE mt.user_id = $1`,
    [userId]
  );
  if (!rows.length) throw notAuthenticated(userId);
  const ms = rows[0].polled_ms === null ? null : Number(rows[0].polled_ms);
  return { accountId: rows[0].account_id, polledAtMs: Number.isFinite(ms) ? ms : null };
}

// Avanza el cursor de UNA cuenta (solo lo llama el poller cuando esa cuenta
// terminó bien).
async function commitPollCursor(accountId, at) {
  await pool.query(
    `UPDATE public.account_data SET last_polled = to_timestamp($2::double precision / 1000.0) WHERE id = $1`,
    [accountId, at.getTime()]
  );
}

// Todas las páginas de órdenes, de la más vieja a la más nueva. `polledUntil`
// es el instante en que se pidió la lista (capturado ANTES de pedirla, así lo
// que se crea mientras el ciclo trabaja cae en la ventana siguiente), o la
// fecha de la última orden si no entraron todas las páginas.
async function syncClient(userId, { now = new Date() } = {}) {
  if (!userId) { const e = new Error("userId is required"); e.statusCode = 400; throw e; }
  const { access_token } = await validToken(userId);
  const { accountId, polledAtMs } = await readPollCursor(userId);

  const toMs = now.getTime();
  const cursorMs = polledAtMs ?? toMs - DEFAULT_LOOKBACK_MS;
  const fromMs = Math.max(cursorMs - OVERLAP_MS, toMs - MAX_LOOKBACK_MS);

  const orders = [];
  let offset = 0, total = Infinity, pages = 0, truncated = false;
  while (offset < total) {
    if (pages >= MAX_PAGES) { truncated = true; break; }
    const params = new URLSearchParams({
      seller: String(userId),
      sort: "date_asc",
      "order.date_created.from": new Date(fromMs).toISOString(),
      "order.date_created.to": now.toISOString(),
      limit: String(PAGE_SIZE),
      offset: String(offset),
    });
    const data = await mlRequest(`${ML_API}/orders/search?${params}`, { headers: bearer(access_token) });
    if (!Array.isArray(data?.results)) {
      const err = new Error("Mercado Libre devolvió una lista de órdenes inválida");
      err.statusCode = 502;
      err.body = { error: "invalid orders payload" };
      throw err;
    }
    pages++;
    orders.push(...data.results);
    total = Number(data.paging?.total ?? data.results.length);
    if (data.results.length === 0) break;
    offset += data.results.length;
  }

  let polledUntil = now;
  if (truncated && orders.length) {
    const last = Date.parse(orders[orders.length - 1]?.date_created);
    if (Number.isFinite(last)) polledUntil = new Date(last);
  }
  return { success: true, data: orders, accountId, polledUntil, truncated, from: new Date(fromMs) };
}

module.exports = { syncClient, commitPollCursor };
