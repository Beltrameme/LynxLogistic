// HTTP hacia Mercado Libre. Todo pedido a ML pasa por mlRequest.
//
// Un status no-2xx es un error: statusCode 502 (para que ningún handler lo
// confunda con una sesión vencida de Lynx), upstreamStatus con el código real
// de ML y body con su respuesta. 429 y 5xx se reintentan unas veces.

// Configurable para probar contra un Mercado Libre falso; en producción no
// hay que tocar nada.
const ML_API = process.env.ML_BASE_URL || "https://api.mercadolibre.com";
const ML_TIMEOUT_MS = Number(process.env.ML_HTTP_TIMEOUT_MS) || 20000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const bearer = (accessToken) => ({ Authorization: `Bearer ${accessToken}` });

async function mlRequest(url, { method = "GET", headers = {}, body, retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(ML_TIMEOUT_MS) });
    } catch (e) {
      const err = new Error(`Mercado Libre no respondió: ${e.message}`);
      err.statusCode = 502;
      err.body = { error: "Mercado Libre unreachable", details: e.message };
      if (attempt < retries) { await sleep(500 * (attempt + 1)); continue; }
      throw err;
    }
    let data = null;
    try { data = await res.json(); } catch (_) { data = null; }
    if (res.ok) return data;

    const err = new Error(data?.message || `Mercado Libre respondió ${res.status}`);
    err.statusCode = 502;
    err.upstreamStatus = res.status;
    err.body = data;
    if ((res.status === 429 || res.status >= 500) && attempt < retries) { await sleep(500 * (attempt + 1)); continue; }
    throw err;
  }
}

function notAuthenticated(userId) {
  const err = new Error("User not authenticated");
  err.statusCode = 404;
  err.body = { error: "User not authenticated", user_id: userId };
  return err;
}

module.exports = { ML_API, mlRequest, notAuthenticated, bearer, nowS, sleep };
