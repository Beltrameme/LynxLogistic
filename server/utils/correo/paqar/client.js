// Transporte HTTP de Paq.ar (API 2.0 de Correo Argentino).
//
// Autenticación por header en cada llamada: `Authorization: Apikey <Key>` más
// `agreement` (el código del acuerdo comercial). No hay token que cachear —
// a diferencia de MiCorreo, acá no existe /token.
//
// Sin PAQAR_API_KEY o sin PAQAR_AGREEMENT el módulo corre en MODO SIMULADO
// (ver simulado.js): mismo contrato, respuestas con la forma del manual, sin
// salir a internet. Es el mismo criterio que MP_ACCESS_TOKEN vacío en otras
// integraciones: conectar de verdad es completar el .env, no tocar código.

const dotenv = require("dotenv");
const https = require("https");
const http = require("http");

dotenv.config();

const BASE_URL =
  process.env.PAQAR_BASE_URL ||
  "https://apitest.correoargentino.com.ar/paqar/v1";

// Cuánto se espera a Paq.ar antes de cortar (como utils/ml/client.js con
// Mercado Libre). Sin tope, un alta colgada dejaba la orden en `enviando` y
// la conexión del pool tomada hasta que el socket se rindiera solo.
const TIMEOUT_MS_DEFAULT = 20_000;

function timeoutMs() {
  return Number(process.env.PAQAR_TIMEOUT_MS) || TIMEOUT_MS_DEFAULT;
}

function apiKey() {
  return process.env.PAQAR_API_KEY || "";
}

function agreement() {
  return process.env.PAQAR_AGREEMENT || "";
}

// Se evalúa en cada llamada, no al importar: así los tests (y un .env
// completado sin reiniciar) cambian de modo sin sorpresas.
function esSimulado() {
  return !apiKey() || !agreement();
}

function headersBase() {
  return {
    Authorization: `Apikey ${apiKey()}`,
    agreement: agreement(),
    "Content-Type": "application/json",
  };
}

// Los errores de la API llegan como {timestamp, status, error, message, path}
// y `message` puede venir vacío cuando el código alcanza.
function mensajeDeError(status, data, text) {
  if (data && typeof data === "object") {
    const detalle = [data.error, data.message].filter(Boolean).join(": ");

    if (detalle) return detalle;
  }

  return text || `HTTP ${status}`;
}

// Un error sin respuesta de Paq.ar (red caída o tiempo agotado) lleva
// `sinRespuesta`; uno con respuesta, el `status` HTTP. Para un alta no es lo
// mismo: un rechazo no entró, y un corte pudo haber entrado igual.
function errorSinRespuesta(error) {
  const causa =
    error?.cause?.code || error?.cause?.message || error?.code || error?.name || error?.message || "sin detalle";

  return Object.assign(new Error(`No se pudo conectar con Paq.ar (${causa})`, { cause: error }), {
    sinRespuesta: true,
  });
}

async function fetchConDetalle(url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs()) });
  } catch (error) {
    throw errorSinRespuesta(error);
  }
}

async function request(path, { method = "GET", body, headers } = {}) {
  const response = await fetchConDetalle(`${BASE_URL}${path}`, {
    method,
    headers: { ...headersBase(), ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  // El corte vale también mientras llega el cuerpo.
  const text = await response.text().catch((error) => {
    throw errorSinRespuesta(error);
  });

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!response.ok) {
    throw Object.assign(
      new Error(`Paq.ar ${path} respondió ${response.status}: ${mensajeDeError(response.status, data, text)}`),
      { status: response.status }
    );
  }

  return data ?? text;
}

// GET /v1/tracking lleva el lote de trackingNumbers EN EL CUERPO (así lo
// define el manual, pág. 28). `fetch` prohíbe un GET con cuerpo por
// especificación, así que esa única llamada baja al módulo http de Node.
function requestGetConCuerpo(path, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${BASE_URL}${path}`);
    const transporte = url.protocol === "http:" ? http : https;
    const payload = JSON.stringify(body ?? []);

    const req = transporte.request(
      url,
      {
        method: "GET",
        headers: {
          ...headersBase(),
          ...(headers ?? {}),
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let text = "";

        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => {
          let data;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }

          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(
              Object.assign(
                new Error(`Paq.ar ${path} respondió ${res.statusCode}: ${mensajeDeError(res.statusCode, data, text)}`),
                { status: res.statusCode }
              )
            );
            return;
          }

          resolve(data ?? text);
        });
      }
    );

    req.on("error", (error) => reject(errorSinRespuesta(error)));

    // El mismo corte que el resto de las llamadas: sin respuesta en
    // PAQAR_TIMEOUT_MS, se corta el pedido (y el 'error' de arriba lo rechaza).
    req.setTimeout(timeoutMs(), () => {
      req.destroy(Object.assign(new Error("tiempo agotado"), { code: "ETIMEDOUT" }));
    });

    req.end(payload);
  });
}

// GET /v1/auth: valida credenciales, responde 204 sin cuerpo.
async function validarCredenciales() {
  await request("/auth", { method: "GET" });
  return true;
}

module.exports = {
  BASE_URL,
  esSimulado,
  request,
  requestGetConCuerpo,
  validarCredenciales,
};
