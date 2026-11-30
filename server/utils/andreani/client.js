// Transporte HTTP de la API de Andreani.
//
// Autenticación: `GET /login` con Basic (usuario:contraseña) devuelve el JWT
// en el header `x-authorization-token` (verificado contra apisqa el 26-sep),
// y ese mismo header va en cada llamada. El token se guarda en memoria y se
// renueva solo si Andreani contesta 401.
//
// Además del usuario, cada cotización y cada alta llevan el CÓDIGO DE
// CLIENTE (CL000…) y el NÚMERO DE CONTRATO del servicio: domicilio y sucursal
// son contratos distintos. Sin usuario, sin cliente o sin ningún contrato el
// módulo corre en MODO SIMULADO (ver simulado.js), igual que Paq.ar: conectar
// de verdad es completar el .env, no tocar código.

const dotenv = require("dotenv");

dotenv.config();

function config() {
  return {
    baseUrl: (process.env.ANDREANI_BASE_URL || "https://apisqa.andreani.com").replace(/\/+$/, ""),
    user: process.env.ANDREANI_USER || "",
    password: process.env.ANDREANI_PASSWORD || "",
    cliente: process.env.ANDREANI_CLIENT_CODE || "",
    contratos: {
      D: process.env.ANDREANI_CONTRACT_DOMICILIO || "",
      S: process.env.ANDREANI_CONTRACT_SUCURSAL || "",
    },
  };
}

// Se evalúa en cada llamada, no al importar: los tests (y un .env completado
// sin reiniciar) cambian de modo sin sorpresas.
function esSimulado() {
  const c = config();
  return !c.user || !c.password || !c.cliente || (!c.contratos.D && !c.contratos.S);
}

// Qué modalidades se pueden ofrecer: una por contrato cargado. En simulado,
// las dos.
function modalidades() {
  if (esSimulado()) return ["D", "S"];
  const { contratos } = config();
  return ["D", "S"].filter((m) => contratos[m]);
}

// Cuánto se espera a Andreani antes de cortar (como utils/ml/client.js con
// Mercado Libre). Sin tope, un alta colgada dejaba la orden en `enviando` y
// la conexión del pool tomada hasta que el socket se rindiera solo.
const TIMEOUT_MS_DEFAULT = 20_000;

function timeoutMs() {
  return Number(process.env.ANDREANI_TIMEOUT_MS) || TIMEOUT_MS_DEFAULT;
}

let token = null;

function invalidarToken() {
  token = null;
}

async function login() {
  const c = config();
  const basic = Buffer.from(`${c.user}:${c.password}`).toString("base64");
  const res = await fetchConDetalle(`${c.baseUrl}/login`, { headers: { Authorization: `Basic ${basic}` } });
  const nuevo = res.headers.get("x-authorization-token");
  if (!res.ok || !nuevo) {
    throw Object.assign(
      new Error(`Andreani /login respondió ${res.status}: ${res.ok ? "sin token" : "credenciales rechazadas"}`),
      { status: res.status }
    );
  }
  token = nuevo;
  return token;
}

// Un error sin respuesta de Andreani (red caída o tiempo agotado) lleva
// `sinRespuesta`; uno con respuesta, el `status` HTTP. Para un alta no es lo
// mismo: un rechazo no entró, y un corte pudo haber entrado igual.
function errorSinRespuesta(error) {
  const causa = error?.cause?.code || error?.cause?.message || error?.name || error?.message;
  return Object.assign(new Error(`No se pudo conectar con Andreani (${causa})`), { sinRespuesta: true });
}

async function fetchConDetalle(url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs()) });
  } catch (error) {
    throw errorSinRespuesta(error);
  }
}

// El corte vale también mientras llega el cuerpo.
const leerCuerpo = (lectura) => lectura.catch((error) => { throw errorSinRespuesta(error); });

// Los errores llegan como problem+json: {title, detail, status, errors}.
function mensajeDeError(status, data, text) {
  if (data && typeof data === "object") {
    const detalle = [data.title, data.detail].filter(Boolean).join(": ");
    if (detalle) return detalle;
  }
  return text || `HTTP ${status}`;
}

// Llamada autenticada. `binario` devuelve el cuerpo como Buffer (etiquetas).
async function request(path, { method = "GET", body, binario = false, reintento = true } = {}) {
  const c = config();
  const tok = token ?? (await login());
  const headers = { "x-authorization-token": tok };
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetchConDetalle(`${c.baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (res.status === 401 && reintento) {
    invalidarToken();
    return request(path, { method, body, binario, reintento: false });
  }

  if (binario && res.ok) return Buffer.from(await leerCuerpo(res.arrayBuffer()));

  const text = await leerCuerpo(res.text());
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }

  if (!res.ok) {
    throw Object.assign(
      new Error(`Andreani ${path.split("?")[0]} respondió ${res.status}: ${mensajeDeError(res.status, data, text)}`),
      { status: res.status }
    );
  }
  return data;
}

module.exports = { config, esSimulado, modalidades, request, login, invalidarToken };
