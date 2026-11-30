// Webhooks de Mercado Pago y Novedades Push de Andreani. Este router se
// monta en server/index.js POR SEPARADO del resto de LynxPack y SIN
// verifyToken: ni Mercado Pago ni Andreani mandan nuestro JWT, así que
// detrás del middleware las notificaciones rebotarían con 401 y el pago
// quedaría aprobado allá y pendiente acá.
//
// El aviso es solo un DISPARADOR: del cuerpo NO SE CREE NADA. Se toma el id
// del pago y se lo consulta con un GET a la API de Mercado Pago, con nuestro
// token; lo que responda Mercado Pago (estado, monto, a qué orden pertenece)
// es lo único que mueve la orden. Un atacante que postee acá un "pago
// aprobado" inventado solo consigue que le preguntemos a Mercado Pago por un
// pago que no existe o que no es de nuestras órdenes.
//
// Por eso la firma x-signature ya no es una puerta: si no coincide (clave de
// otro modo o de otra aplicación, avisos IPN viejos que no la traen) se deja
// constancia en el log y se verifica igual contra la API. Antes se rechazaba
// con 401 y el pago quedaba aprobado en Mercado Pago y pendiente acá.

const crypto = require("crypto");
const net = require("net");
const express = require("express");
const router = express.Router();
const { pool } = require("../../config/database");
const mercadopago = require("../../utils/mercadopago");
const pagos = require("./pagos");
const novedades = require("./novedades");
const audit = console; // el proyecto no tiene logger propio; console va a los logs del proceso

// Mercado Pago manda la notificación en dos formatos según la antigüedad de
// la integración: `?type=payment&data.id=123` (y el JSON {type, data:{id}}),
// o el viejo `?topic=payment&id=123`. Se aceptan los dos.
function extraerNotificacion(req) {
  const tipo =
    req.query.type ?? req.body?.type ?? req.query.topic ?? req.body?.topic ?? "";

  const dataId =
    req.query["data.id"] ??
    req.body?.data?.id ??
    (String(tipo).includes("payment") ? req.query.id ?? req.body?.resource : null);

  return { tipo: String(tipo), dataId: dataId != null ? String(dataId) : null };
}

// Primero se le pregunta a Mercado Pago por el pago y RECIÉN DESPUÉS se pide
// una conexión al pool, solo para escribir. Antes la conexión se tomaba
// antes del GET y quedaba retenida mientras se esperaba a la red: un Mercado
// Pago lento o una ráfaga de avisos con ids inventados (el webhook es
// público) dejaban al resto del sistema sin conexiones. `db`, `mp` y
// `aplicar` se inyectan en las pruebas.
function receptorMercadoPago({ db = pool, mp = mercadopago, aplicar = pagos.aplicarPago } = {}) {
  return async (req, res) => {
    const { tipo, dataId } = extraerNotificacion(req);

    const firma = mp.validarFirmaWebhook({
      xSignature: req.headers["x-signature"],
      xRequestId: req.headers["x-request-id"],
      dataId,
    });

    if (!firma.valida) {
      audit.warn(`⚠ Webhook de Mercado Pago sin firma válida (${firma.motivo}): se verifica el pago contra la API`);
    }

    // Notificaciones que no son de pagos (merchant_order, plan, etc.): se
    // contestan 200 para que Mercado Pago no las reintente eternamente.
    if (!tipo.includes("payment") || !dataId) {
      return res.status(200).json({ ok: true, ignorada: true });
    }

    let pago;

    try {
      pago = await mp.obtenerPago(dataId);
    } catch (error) {
      // Un pago que Mercado Pago no conoce (404) no se va a arreglar
      // reintentando: pasa con la prueba de URL del panel de MP (manda un id
      // inventado), con un aviso falso o con un id que no es de Mercado
      // Pago. Se contesta 200 y se deja constancia.
      if (error?.status === 404) {
        audit.warn(`⚠ Webhook de Mercado Pago: el pago ${String(dataId).slice(0, 40)} no existe en Mercado Pago, se ignora`);
        return res.status(200).json({ ok: true, ignorada: true, motivo: "pago inexistente" });
      }

      // Mercado Pago sin responder o caído: 500 para que reintente más tarde.
      audit.error("❌ Error consultando el pago en Mercado Pago:", error.message);

      return res.status(500).json({ ok: false });
    }

    let client;

    try {
      client = await db.connect();

      const resultado = await aplicar(client, pago);

      if (!resultado.ok) {
        // Un descarte o un conflicto no es transitorio: reintentar no lo va a
        // arreglar. Se deja constancia y se contesta 200 para frenar los
        // reintentos; el motivo queda en el log y el pago en la tabla.
        audit.warn(`⚠ Webhook de pago ${dataId}: ${resultado.accion} — ${resultado.motivo ?? ""}`);
      }

      return res.status(200).json({ ok: true, accion: resultado.accion });
    } catch (error) {
      // Esto sí puede ser transitorio (la base caída): 500 para que Mercado
      // Pago reintente más tarde.
      audit.error("❌ Error procesando webhook de Mercado Pago:", error.message);

      return res.status(500).json({ ok: false });
    } finally {
      client?.release();
    }
  };
}

router.post("/mercadopago", receptorMercadoPago());

// Novedades Push de Andreani (ver novedades.js): por ahora solo se registran.
//
// Andreani autentica con un token que le damos nosotros (respuesta del
// 21-oct: "URL + credencial/token"): viene en ANDREANI_WEBHOOK_HEADER, con o
// sin "Bearer ". ANDREANI_WEBHOOK_TOKEN admite dos valores separados por
// coma para rotarlo sin perder avisos. Sin token configurado contesta 503 y
// con uno incorrecto 401, siempre antes de leer el cuerpo y de escribir.
const LIMITE_NOVEDAD = 256 * 1024;

function tokensAndreani(env) {
  return String(env.ANDREANI_WEBHOOK_TOKEN ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function encabezadoAndreani(env) {
  return String(env.ANDREANI_WEBHOOK_HEADER || "authorization").trim().toLowerCase();
}

// Se comparan los SHA-256 (siempre 32 bytes) con timingSafeEqual, y contra
// todos los tokens, para que el tiempo no diga cuánto acertó.
function tokenValido(recibido, tokens) {
  const valor = String(recibido ?? "").trim().replace(/^bearer\s+/i, "");
  if (!valor) return false;
  const hash = crypto.createHash("sha256").update(valor).digest();
  let valido = false;
  for (const token of tokens) {
    const esperado = crypto.createHash("sha256").update(token).digest();
    valido = crypto.timingSafeEqual(hash, esperado) || valido;
  }
  return valido;
}

// IP de quien manda el aviso. Detrás de nuestros proxies el socket es el
// del último; LYNXPACK_PROXY_HOPS dice cuántos son (como `trust proxy` de
// Express, sin tocarlo para todo el server): se recorre x-forwarded-for de
// derecha a izquierda y la primera dirección que no agregó uno de ellos es
// la del cliente. Lo que no es una IP no se guarda.
function ipDelAviso(req, env) {
  const saltos = Math.max(0, Number.parseInt(env.LYNXPACK_PROXY_HOPS ?? "0", 10) || 0);
  const reenviadas = String(req.headers["x-forwarded-for"] ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  const cadena = [req.socket?.remoteAddress, ...reenviadas.reverse()].filter(Boolean);
  const ip = cadena[Math.min(saltos, cadena.length - 1)];
  return ip && net.isIP(ip) ? ip : null;
}

// express.json ya parseó el cuerpo si vino como JSON (con el límite global
// de index.js); el parser de texto toma cualquier otro formato para no
// perder el aviso. El tope propio se mira por content-length antes de leer
// y por el tamaño del JSON ya parseado. 200 apenas queda guardado; 500 si
// la base falla, para que Andreani reintente.
function receptorAndreani({ db = pool, env = process.env } = {}) {
  const autenticar = (req, res, next) => {
    const tokens = tokensAndreani(env);
    if (!tokens.length) {
      audit.error("❌ Novedad de Andreani rechazada: falta ANDREANI_WEBHOOK_TOKEN");
      return res.status(503).json({ ok: false });
    }
    if (!tokenValido(req.headers[encabezadoAndreani(env)], tokens)) {
      audit.warn(`⚠ Novedad de Andreani rechazada: token ausente o incorrecto (${ipDelAviso(req, env) ?? "sin IP"})`);
      return res.status(401).json({ ok: false });
    }
    return next();
  };

  const tope = (req, res, next) => {
    if (Number(req.headers["content-length"]) > LIMITE_NOVEDAD) {
      return res.status(413).json({ ok: false });
    }
    return next();
  };

  const registrar = async (req, res) => {
    if (req.body != null && typeof req.body === "object"
        && Buffer.byteLength(JSON.stringify(req.body)) > LIMITE_NOVEDAD) {
      return res.status(413).json({ ok: false });
    }

    try {
      const { id, trackingNumber } = await novedades.registrarNovedad(db, {
        headers: req.headers,
        query: req.query,
        body: req.body,
        ip: ipDelAviso(req, env),
        encabezadoAuth: encabezadoAndreani(env),
      });

      audit.log(`📦 Novedad de Andreani registrada (#${id}, envío ${trackingNumber ?? "sin número"})`);

      return res.status(200).json({ ok: true });
    } catch (error) {
      audit.error("❌ Error registrando novedad de Andreani:", error.message);

      return res.status(500).json({ ok: false });
    }
  };

  return [autenticar, tope, express.text({ type: () => true, limit: LIMITE_NOVEDAD }), registrar];
}

router.post("/andreani", ...receptorAndreani());

module.exports = router;
module.exports.receptorAndreani = receptorAndreani;
module.exports.receptorMercadoPago = receptorMercadoPago;
