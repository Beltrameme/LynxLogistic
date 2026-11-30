// Tokens de Mercado Libre por usuario de ML.
//
// Los refresh tokens son de un solo uso: si dos refrescos del mismo usuario
// corren a la vez, el segundo usa un token ya rotado y falla. Se evita en dos
// niveles:
//   - en este proceso, `refreshLocks` junta los pedidos simultáneos en uno;
//   - entre procesos, el refresco toma el lock de fila y vuelve a mirar si
//     alguien ya lo renovó mientras esperaba.

const { pool } = require("../../config/database");
const { ML_API, mlRequest, notAuthenticated, nowS } = require("./client");

// Se refresca un poco antes de que venza, para que no caduque en plena llamada.
const REFRESH_MARGIN_S = 120;
const refreshLocks = new Map();

const isFresh = (row) => nowS() < Number(row.expires_at) - REFRESH_MARGIN_S;

async function validToken(userId) {
  const { rows } = await pool.query(`SELECT * FROM public.mercado_token WHERE user_id = $1`, [userId]);
  const row = rows[0];
  if (!row) throw notAuthenticated(userId);
  if (!isFresh(row)) return refreshToken(userId);
  return { success: true, access_token: row.access_token };
}

function refreshToken(userId) {
  const key = String(userId);
  const inflight = refreshLocks.get(key);
  if (inflight) return inflight;
  const p = doRefreshToken(userId).finally(() => refreshLocks.delete(key));
  refreshLocks.set(key, p);
  return p;
}

async function requestNewToken(refresh_token) {
  try {
    return await mlRequest(`${ML_API}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: process.env.ML_CLIENT_ID,
        client_secret: process.env.ML_CLIENT_SECRET,
        refresh_token,
      }),
      retries: 0, // si ML ya lo procesó, el token viejo ya no sirve
    });
  } catch (e) {
    if (!e.upstreamStatus) throw e;
    const err = new Error("Failed to refresh token");
    err.statusCode = 502;
    err.upstreamStatus = e.upstreamStatus;
    err.body = { error: "Failed to refresh token", details: e.body };
    throw err;
  }
}

async function doRefreshToken(userId) {
  const client = await pool.connect();
  let inTx = false;
  let broken = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const { rows } = await client.query(`SELECT * FROM public.mercado_token WHERE user_id = $1 FOR UPDATE`, [userId]);
    const row = rows[0];
    if (!row) throw notAuthenticated(userId);

    if (isFresh(row)) { // alguien lo renovó mientras esperábamos el lock
      await client.query("COMMIT");
      inTx = false;
      return { success: true, access_token: row.access_token };
    }

    const t = await requestNewToken(row.refresh_token);
    await client.query(
      `UPDATE public.mercado_token SET access_token = $1, refresh_token = $2, expires_at = $3 WHERE user_id = $4`,
      [t.access_token, t.refresh_token, nowS() + t.expires_in, userId]
    );
    await client.query("COMMIT");
    inTx = false;
    return { success: true, access_token: t.access_token };
  } catch (err) {
    if (inTx) { try { await client.query("ROLLBACK"); } catch (_) { broken = true; } }
    throw err;
  } finally {
    client.release(broken);
  }
}

module.exports = { validToken, refreshToken };
