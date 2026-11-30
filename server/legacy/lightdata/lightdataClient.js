// Cliente HTTP del endpoint REAL de Lightdata (envios-colectados). Es el
// ÚNICO archivo que conoce la forma de esa API (URL, parámetros, forma de
// la respuesta cruda). Nada más debería importar esto directamente — el
// poller pasa por lightdataPollerService.js.
//
// Distinto de lightdata.mapper.js / lightdata.repository.js: esos sirven al
// contrato camelCase del COLLECTOR EXTERNO que hace POST /v1/lightdata/sync
// (dirección entrante). Este archivo es la dirección SALIENTE nueva: Lynx
// llamando a Lightdata. Por eso usa un token distinto (LIGHTDATA_API_TOKEN,
// nunca LIGHTDATA_SYNC_TOKEN, que es el que Lynx exige a QUIEN le pega a
// /v1/lightdata/sync — es la dirección opuesta).
//
// LIGHTDATA_API_BASE_URL permite apuntar a un servidor falso en los tests,
// mismo patrón que LOCATIONIQ_BASE_URL/ML_BASE_URL en el resto del backend.

const BASE_URL = process.env.LIGHTDATA_API_BASE_URL || "https://apiexterna.lightdata.com.ar/externa";

// Sin variable de entorno propia: no es una perilla que el negocio necesite
// tocar, es una salvaguarda técnica para que un tick nunca quede colgado
// más allá de la ventana entre corridas (el poller vuelve a intentar en el
// próximo tick de todos modos).
const DEFAULT_TIMEOUT_MS = 25_000;

class LightdataApiError extends Error {
  constructor(message, statusCode = 502, retryAfterSeconds = null) {
    super(message);
    this.name = "LightdataApiError";
    this.statusCode = statusCode;
    // retryAfterSeconds (ver documentación oficial de rate-limit de
    // Lightdata): solo se completa en el 429 -- null en cualquier otro
    // error. Deliberadamente SOLO informativo acá (queda en el mensaje
    // guardado en legacy.lightdata_sync_runs.error, visible para quien
    // audite) -- no dispara ningún retry automático, a propósito (ver
    // "LYNX — Validación integral pre-deploy": "no implementar retries
    // agresivos"). El próximo intento real ya lo cubre el tick normal de
    // 5' del poller.
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// Éxito: HTTP 2xx + JSON válido + success === true + data es un array
// (vacío incluido: cero resultados es una sincronización válida). Cualquier
// otra cosa (success:false, data ausente, data que no es array) es error,
// tal cual lo pidió el negocio — no se infiere éxito de una respuesta
// ambigua.
function assertSuccessShape(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new LightdataApiError("Respuesta de Lightdata con forma inesperada (no es un objeto JSON)");
  }
  if (body.success !== true) {
    throw new LightdataApiError(`Lightdata respondió success=${JSON.stringify(body.success)}`);
  }
  if (!Array.isArray(body.data)) {
    throw new LightdataApiError("Lightdata respondió sin 'data' (o 'data' no es un array)");
  }
}

// fecha_desde/fecha_hasta ya vienen armados por el job ("YYYY-MM-DD HH:MM:SS"
// en hora Argentina) — este cliente no calcula fechas, solo las manda.
async function fetchEnviosColectados({ fechaDesde, fechaHasta, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const token = process.env.LIGHTDATA_API_TOKEN;
  if (!token) {
    throw new LightdataApiError("LIGHTDATA_API_TOKEN no está configurada", 500);
  }
  if (!fechaDesde || !fechaHasta) {
    throw new LightdataApiError("fechaDesde y fechaHasta son requeridos", 400);
  }

  const params = new URLSearchParams({ fecha_desde: fechaDesde, fecha_hasta: fechaHasta });
  const url = `${BASE_URL}/envios-colectados?${params.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === "AbortError") {
      throw new LightdataApiError(`Timeout consultando Lightdata (${timeoutMs}ms)`, 504);
    }
    // El mensaje de fetch() nunca incluye el token (va en un header aparte,
    // no en la URL), así que es seguro loguearlo/propagarlo tal cual.
    throw new LightdataApiError(`No se pudo contactar a Lightdata: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    // 429 (ver documentación oficial de Lightdata: límite de 10
    // consultas/minuto por empresa) es el único error HTTP donde sí vale
    // la pena leer el body -- Lightdata manda retryAfterSeconds ahí. Se
    // lee de forma tolerante (nunca puede romper el flujo de error si el
    // body no es JSON válido) -- en cualquier otro status seguimos sin
    // leer el body, mismo criterio de siempre.
    if (res.status === 429) {
      let retryAfterSeconds = null;
      try {
        const body = await res.json();
        if (typeof body?.retryAfterSeconds === "number") retryAfterSeconds = body.retryAfterSeconds;
      } catch {
        // body no leíble/no JSON -- seguimos sin el dato, no es crítico.
      }
      const suffix = retryAfterSeconds != null ? ` (retryAfterSeconds=${retryAfterSeconds})` : "";
      throw new LightdataApiError(`Lightdata respondió HTTP 429${suffix}`, 429, retryAfterSeconds);
    }
    throw new LightdataApiError(`Lightdata respondió HTTP ${res.status}`, res.status >= 500 ? 502 : 400);
  }

  let body;
  try {
    body = await res.json();
  } catch (err) {
    throw new LightdataApiError(`Respuesta de Lightdata no es JSON válido: ${err.message}`);
  }

  assertSuccessShape(body);
  return body.data;
}

module.exports = { fetchEnviosColectados, LightdataApiError, DEFAULT_TIMEOUT_MS };
