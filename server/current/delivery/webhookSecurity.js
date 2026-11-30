// Fase 5 (Webhooks salientes) -- seguridad del envío. Dos preocupaciones
// separadas a propósito:
//   1. firma (demuestra a Perfectto que el POST viene de Lynx, con el
//      secret de SU suscripción);
//   2. SSRF (una URL de suscripción no puede apuntar a la propia red
//      interna de Lynx ni a un endpoint de metadata de nube).
const crypto = require("crypto");
const dns = require("dns").promises;
const dnsCb = require("dns");
const net = require("net");

// Firma estilo Stripe: header "t=<unix>,v1=<hmac>" sobre "<t>.<rawBody>".
// El timestamp va DENTRO de lo firmado -- sin eso, un atacante que capturó
// una firma válida la podría reenviar para siempre (replay). El receptor
// (ver ejemplo de verificación para Perfectto en el informe) debe rechazar
// un t demasiado viejo, no solo validar el hash.
function signPayload(secret, rawBody, { timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const signedPayload = `${timestamp}.${rawBody}`;
  const v1 = crypto.createHmac("sha256", secret).update(signedPayload, "utf8").digest("hex");
  return { header: `t=${timestamp},v1=${v1}`, timestamp, v1 };
}

// Comparación constant-time -- mismo criterio ya usado para el Store Token
// (auth/middleware.js), nunca `===` sobre un secreto.
function verifySignature(secret, rawBody, signatureHeader, { toleranceSeconds = 300, now = Math.floor(Date.now() / 1000) } = {}) {
  const parts = Object.fromEntries(
    String(signatureHeader ?? "").split(",").map((p) => p.split("=")).filter((p) => p.length === 2)
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(now - t) > toleranceSeconds) return false;
  const expected = signPayload(secret, rawBody, { timestamp: t }).v1;
  const given = Buffer.from(parts.v1 ?? "", "hex");
  const expectedBuf = Buffer.from(expected, "hex");
  if (given.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(given, expectedBuf);
}

// Rangos privados/internos/metadata -- IPv4 e IPv6. No es una lista
// exhaustiva de todo lo "no-público" (eso es inabarcable), pero cubre lo
// que de verdad importa: loopback, LAN, link-local (incluye el metadata
// endpoint de las nubes, 169.254.169.254) y unique-local IPv6.
function isPrivateIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    if (a === 127) return true; // loopback
    if (a === 10) return true; // RFC1918
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true; // link-local, incluye metadata cloud
    if (a === 0) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (Tailscale)
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 192 && b === 0 && c === 0) return true; // IETF
    if (a >= 224) return true; // multicast y reservadas
    return false;
  }
  if (version === 6) {
    const low = ip.toLowerCase();
    if (low === "::1" || low === "::") return true; // loopback / sin especificar
    // IPv4 mapeada (::ffff:10.0.0.1 o ::ffff:a00:1): manda la IPv4 de adentro.
    const mapped = low.match(/^(?:0*:)*:?ffff:(.+)$/);
    if (mapped) {
      const rest = mapped[1];
      if (net.isIP(rest) === 4) return isPrivateIp(rest);
      const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hex) {
        const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
        return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
      return true;
    }
    if (low.startsWith("64:ff9b:")) return true; // NAT64: puede apuntar a una IPv4 interna
    if (low.startsWith("fc") || low.startsWith("fd")) return true; // unique-local
    if (/^fe[89a-f]/.test(low)) return true; // link-local y site-local
    if (low.startsWith("ff")) return true; // multicast
    return false;
  }
  return true; // no es una IP válida -- tratarla como insegura por defecto
}

// `lookup` para http(s).request: resuelve y valida EN LA CONEXIÓN, así la IP
// a la que se conecta es la misma que se revisó. Validar con un dns.lookup
// aparte y después dejar que fetch resuelva de nuevo deja una ventana
// (DNS rebinding) para que la segunda respuesta apunte a una IP interna.
function safeLookup({ allowInsecure = false } = {}) {
  return (hostname, options, callback) => {
    if (typeof options === "function") { callback = options; options = {}; }
    dnsCb.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses.length) return callback(new WebhookUrlError(`El host ${hostname} no resolvió a ninguna dirección`));
      if (!allowInsecure) {
        const bad = addresses.find((a) => isPrivateIp(a.address));
        if (bad) return callback(new WebhookUrlError(`${hostname} resuelve a una dirección privada/interna (${bad.address}), no permitida`));
      }
      if (options && options.all) return callback(null, addresses);
      const first = addresses.find((a) => !options?.family || a.family === options.family) ?? addresses[0];
      return callback(null, first.address, first.family);
    });
  };
}

class WebhookUrlError extends Error {}

// Valida esquema + resuelve DNS + rechaza privado. Se llama al CREAR la
// suscripción (con la URL que mandó el admin) Y de nuevo antes de cada
// envío real (la resolución DNS puede cambiar entre un momento y el otro --
// TOCTOU real, no hipotético). `allowInsecure` relaja TANTO el esquema
// (permite http://) COMO el rechazo de IP privada -- solo para tests/
// desarrollo local contra un receptor propio (NUNCA en producción, ver
// WEBHOOK_ALLOW_INSECURE en el job: ambas cosas son exactamente lo que
// hace falta para apuntar a un servidor de pruebas en localhost).
async function assertSafeWebhookUrl(rawUrl, { allowInsecure = false } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError("URL inválida");
  }
  if (parsed.protocol !== "https:" && !(allowInsecure && parsed.protocol === "http:")) {
    throw new WebhookUrlError("La URL del webhook debe ser https://");
  }
  let addresses;
  try {
    addresses = await dns.lookup(parsed.hostname, { all: true, verbatim: true });
  } catch {
    throw new WebhookUrlError(`No se pudo resolver el host ${parsed.hostname}`);
  }
  if (!addresses.length) throw new WebhookUrlError(`El host ${parsed.hostname} no resolvió a ninguna dirección`);
  if (!allowInsecure) {
    for (const { address } of addresses) {
      if (isPrivateIp(address)) {
        throw new WebhookUrlError(`${parsed.hostname} resuelve a una dirección privada/interna (${address}), no permitida`);
      }
    }
  }
  return parsed;
}

module.exports = { signPayload, verifySignature, isPrivateIp, safeLookup, assertSafeWebhookUrl, WebhookUrlError };
