const dotenv = require("dotenv");

dotenv.config();

const BASE_URL =
  process.env.MICORREO_BASE_URL ||
  "https://api.correoargentino.com.ar/micorreo/v1";

const USER = process.env.MICORREO_USER;
const PASSWORD = process.env.MICORREO_PASSWORD;
const CUSTOMER_ID = process.env.MICORREO_CUSTOMER_ID;

// Medido contra la API: el token dura 150 minutos. Cinco de margen es el 3%.
const RENEW_MARGIN_MS = 5 * 60_000;

// Solo se usa si no se puede determinar el vencimiento real.
const FALLBACK_TTL_MS = 10 * 60_000;

let cachedToken = null;
let cachedExpiresAt = 0;

function assertCredentials() {
  const missing = [];

  if (!USER) missing.push("MICORREO_USER");
  if (!PASSWORD) missing.push("MICORREO_PASSWORD");
  if (!CUSTOMER_ID) missing.push("MICORREO_CUSTOMER_ID");

  if (missing.length) {
    throw new Error(
      `Faltan variables de entorno de MiCorreo: ${missing.join(", ")}`
    );
  }
}

function buildBasicAuth() {
  return `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;
}

// El vencimiento se toma del claim `exp` del propio JWT: viene en epoch UTC,
// sin ambigüedad de zona horaria y sin depender del nombre del campo.
//
// (La documentación de Correo dice que la respuesta trae "expires"; la API
// devuelve "expire". Por eso no conviene confiar en ese campo.)
function expiresAtFromJwt(token) {
  try {
    const payload = String(token).split(".")[1];
    if (!payload) return null;

    const claims = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));

    if (typeof claims.exp === "number") return claims.exp * 1000;
  } catch {
    // Un token que no se puede inspeccionar igual puede ser válido:
    // se cae al respaldo en vez de fallar.
  }

  return null;
}

function resolveExpiresAt(data) {
  const desdeJwt = expiresAtFromJwt(data.token);

  if (desdeJwt && desdeJwt > Date.now()) return desdeJwt;

  return Date.now() + FALLBACK_TTL_MS;
}

// `fetch` de Node tira siempre "fetch failed" y guarda el motivo real en
// `error.cause`. Sin esto, un ECONNRESET y un fallo de TLS son indistinguibles.
async function fetchConDetalle(url, options) {
  try {
    return await fetch(url, options);
  } catch (error) {
    const causa =
      error?.cause?.code || error?.cause?.message || error.message || "sin detalle";

    throw new Error(`No se pudo conectar con MiCorreo (${causa})`, {
      cause: error,
    });
  }
}

function isTokenVigente() {
  return Boolean(cachedToken) && Date.now() < cachedExpiresAt - RENEW_MARGIN_MS;
}

async function getToken() {
  assertCredentials();

  if (isTokenVigente()) return cachedToken;

  const response = await fetchConDetalle(`${BASE_URL}/token`, {
    method: "POST",
    headers: { Authorization: buildBasicAuth() },
  });

  const text = await response.text();

  if (!response.ok) {
    throw new Error(`MiCorreo /token respondió ${response.status}: ${text}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("MiCorreo /token no devolvió un JSON válido");
  }

  if (!data || !data.token) {
    throw new Error("MiCorreo /token no devolvió el campo 'token'");
  }

  cachedToken = data.token;
  cachedExpiresAt = resolveExpiresAt(data);

  return cachedToken;
}

// Fuerza pedir un token nuevo en la próxima llamada.
function invalidateToken() {
  cachedToken = null;
  cachedExpiresAt = 0;
}

async function request(path, { method = "POST", body } = {}) {
  const token = await getToken();

  const response = await fetchConDetalle(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const text = await response.text();

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }

  if (response.status === 401) {
    invalidateToken();
  }

  if (!response.ok) {
    const detalle =
      data && typeof data === "object" && data.message ? data.message : text;

    throw new Error(`MiCorreo ${path} respondió ${response.status}: ${detalle}`);
  }

  return data;
}

function getCustomerId() {
  assertCredentials();
  return CUSTOMER_ID;
}

module.exports = {
  BASE_URL,
  getToken,
  invalidateToken,
  request,
  getCustomerId,
};
