const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { pool } = require("../config/database");
const { hashStoreToken } = require("./storeTokenHash");
const tempPassword = require("./tempPassword");

const JWT_SECRET = process.env.JWT_SECRET;

// Además de la firma, cada pedido mira al usuario en la base: si lo
// desactivaron o si su token_version ya no coincide con el `ver` del token
// (cambió la contraseña, el rol o el estado; ver el trigger en migration), la
// sesión se corta en el acto en vez de seguir viva hasta que venza.
// Los tokens emitidos antes de token_version no traen `ver`: valen como 0.
async function verifyToken(req, res, next) {
  const authHeader = req.headers["authorization"];

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ ok: false, error: "Token no proporcionado" });
  }

  const token = authHeader.split(" ")[1];

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ ok: false, error: "Token expirado" });
    }
    return res.status(401).json({ ok: false, error: "Token inválido" });
  }

  // Un token de API de tienda (type: store_external) no es una sesión de
  // usuario: tiene su propia puerta (verifyStoreToken).
  if (decoded.type || !decoded.id) {
    return res.status(401).json({ ok: false, error: "Token inválido" });
  }

  try {
    const { rows } = await pool.query(
      `SELECT active, token_version, temp_password_expires_at IS NOT NULL AS password_temporary
         FROM public.users WHERE id = $1`,
      [decoded.id]
    );
    const user = rows[0];
    if (!user || !user.active || (decoded.ver ?? 0) !== user.token_version) {
      return res.status(401).json({ ok: false, error: "Sesión revocada" });
    }
    // Clave temporal sin cambiar: la sesión solo sirve para definir la propia.
    if (user.password_temporary && !tempPassword.allowedWhileTemporary(req, decoded.id)) {
      return res.status(403).json({
        ok: false,
        code: tempPassword.CHANGE_REQUIRED_CODE,
        error: tempPassword.CHANGE_REQUIRED_MESSAGE,
      });
    }
  } catch (err) {
    console.error("❌ Error validando sesión:", err.message);
    return res.status(500).json({ ok: false, error: "Error verificando token" });
  }

  req.user = decoded;
  next();
}

// Fase 0.5-D: visibilidad operativa de rechazos de autenticación de la
// External API, sin construir una tabla de auditoría nueva para esto (ver
// brief: "no construir un sistema general de auditoría administrativa si no
// es necesario para este alcance") -- un console.warn alcanza para detectar
// patrones de abuso/credenciales mal configuradas desde los logs.
function warnStoreAuthRejected(req, reason, storeId = null) {
  console.warn(
    `⚠️ External API: auth rechazada (${reason})`,
    { path: req.originalUrl, storeId }
  );
}

async function verifyStoreToken(req, res, next) {
  const authHeader = req.headers["authorization"];
  if (!authHeader?.startsWith("Bearer ")) {
    warnStoreAuthRejected(req, "sin token");
    return res.status(401).json({ ok: false, error: "Token no proporcionado" });
  }

  const token = authHeader.split(" ")[1];

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    warnStoreAuthRejected(req, "jwt inválido");
    return res.status(401).json({ ok: false, error: "Token inválido" });
  }

  if (decoded.type !== "store_external") {
    warnStoreAuthRejected(req, "tipo de token incorrecto", decoded.store_id);
    return res.status(403).json({ ok: false, error: "Token no es de tipo store_external" });
  }

  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT external_token_hash, active FROM public.store_data WHERE id = $1`,
      [decoded.store_id]
    );
    client.release();

    if (!result.rows.length) {
      warnStoreAuthRejected(req, "store no encontrado", decoded.store_id);
      return res.status(401).json({ ok: false, error: "Store no encontrado" });
    }

    const { external_token_hash, active } = result.rows[0];

    if (!active) {
      warnStoreAuthRejected(req, "store inactivo", decoded.store_id);
      return res.status(403).json({ ok: false, error: "Store inactivo" });
    }

    // Comparación en tiempo constante, igual criterio de siempre (Fase
    // 0.5-A): un `!==` filtra por timing cuántos caracteres iniciales
    // coinciden. Si difieren en longitud ya sabemos que no matchean --
    // timingSafeEqual tira si los buffers no son del mismo largo, así que
    // esa rama corta directo sin comparar byte a byte.
    //
    // Fase 7.2 (simplificación definitiva, 11-nov): única credencial
    // persistida es el hash -- sin fallback a texto plano, sin backfill
    // oportunista. Decisión de producto: no se conserva ningún token
    // legacy, se acepta reemitir credenciales a los integradores
    // existentes al activar. Una Store sin external_token_hash
    // simplemente no puede autenticar, sin importar qué traiga el
    // request -- no hay ninguna segunda rama que intentar.
    const storedBuf = Buffer.from(external_token_hash ?? "", "hex");
    const givenBuf = Buffer.from(hashStoreToken(token), "hex");
    const tokenMatches = storedBuf.length === givenBuf.length && crypto.timingSafeEqual(storedBuf, givenBuf);
    if (!tokenMatches) {
      warnStoreAuthRejected(req, "token revocado o reemplazado", decoded.store_id);
      return res.status(401).json({ ok: false, error: "Token revocado o reemplazado" });
    }

    req.store = decoded;
    next();
  } catch (err) {
    console.error("❌ Error validando store token:", err.message);
    client?.release?.();
    return res.status(500).json({ ok: false, error: "Error verificando token" });
  }
}

// External API 2.0 -- modelo Account (identidad de autenticación y
// autorización, aprobado por el usuario 2026-11-17). NO modifica
// verifyStoreToken: el mecanismo anterior (Store Token) sigue funcionando
// exactamente igual, en paralelo, para los integradores que todavía no
// migraron. Esta es la puerta NUEVA, montada en vez de verifyStoreToken
// en /v2/store/external (server/index.js) -- decide, por el `type` del
// JWT, cuál de las dos identidades aplica:
//   - type: "account_external" -> req.account (identidad nueva)
//   - type: "store_external"   -> req.store (idéntico a verifyStoreToken,
//     literalmente el mismo bloque de código, duplicado a propósito en
//     vez de llamar a verifyStoreToken para no atar el ciclo de vida de
//     esta puerta nueva al de la vieja).
async function verifyExternalIdentity(req, res, next) {
  const authHeader = req.headers["authorization"];
  if (!authHeader?.startsWith("Bearer ")) {
    warnStoreAuthRejected(req, "sin token");
    return res.status(401).json({ ok: false, error: "Token no proporcionado" });
  }

  const token = authHeader.split(" ")[1];

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    warnStoreAuthRejected(req, "jwt inválido");
    return res.status(401).json({ ok: false, error: "Token inválido" });
  }

  if (decoded.type === "store_external") {
    return verifyStoreToken(req, res, next);
  }

  if (decoded.type !== "account_external") {
    warnStoreAuthRejected(req, "tipo de token incorrecto");
    return res.status(403).json({ ok: false, error: "Token no es de tipo account_external ni store_external" });
  }

  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT external_token_hash, active FROM public.account_data WHERE id = $1`,
      [decoded.account_id]
    );

    if (!result.rows.length) {
      client.release();
      warnStoreAuthRejected(req, "account no encontrada", decoded.account_id);
      return res.status(401).json({ ok: false, error: "Account no encontrada" });
    }

    const { external_token_hash, active } = result.rows[0];

    if (!active) {
      client.release();
      warnStoreAuthRejected(req, "account inactiva", decoded.account_id);
      return res.status(403).json({ ok: false, error: "Account inactiva" });
    }

    const storedBuf = Buffer.from(external_token_hash ?? "", "hex");
    const givenBuf = Buffer.from(hashStoreToken(token), "hex");
    const tokenMatches = storedBuf.length === givenBuf.length && crypto.timingSafeEqual(storedBuf, givenBuf);
    if (!tokenMatches) {
      client.release();
      warnStoreAuthRejected(req, "token revocado o reemplazado", decoded.account_id);
      return res.status(401).json({ ok: false, error: "Token revocado o reemplazado" });
    }

    // MVP (aprobado por el usuario, 2026-11-17): se resuelve una única
    // Store "operativa" por Account -- nunca una restricción de esquema
    // (store_has_accounts sigue siendo muchos-a-muchos sin UNIQUE; una
    // futura relación con varias Stores no requiere ninguna migración,
    // solo cambiar esta resolución). Ajuste del usuario (2026-11-17,
    // segunda ronda): si hay MÁS DE UNA Store activa vinculada, nunca se
    // elige la primera en silencio -- se rechaza con un error explícito.
    // Se trae hasta 2 filas (nunca todas) solo para distinguir "ninguna"
    // de "más de una" sin pagar el costo de traer N filas que después se
    // descartan.
    const storeRows = await client.query(
      `SELECT s.id AS store_id, s.nombre_fantasia
         FROM public.store_has_accounts sha
         JOIN public.store_data s ON s.id = sha.store_id
        WHERE sha.account_id = $1 AND s.active = TRUE
        ORDER BY sha.id ASC
        LIMIT 2`,
      [decoded.account_id]
    );
    client.release();

    if (!storeRows.rows.length) {
      warnStoreAuthRejected(req, "account sin store operativa vinculada", decoded.account_id);
      return res.status(409).json({ ok: false, error: "Esta Account no tiene ninguna Store activa vinculada" });
    }

    if (storeRows.rows.length > 1) {
      warnStoreAuthRejected(req, "account con mas de una store activa vinculada -- ambiguo", decoded.account_id);
      return res.status(409).json({
        ok: false,
        error: "Esta Account tiene más de una Store activa vinculada -- no se puede resolver cuál operar sin ambigüedad. Desvinculá las que no correspondan.",
      });
    }

    req.account = {
      account_id: decoded.account_id,
      store_id: storeRows.rows[0].store_id,
      nombre_fantasia: storeRows.rows[0].nombre_fantasia,
    };
    next();
  } catch (err) {
    console.error("❌ Error validando account token:", err.message);
    client?.release?.();
    return res.status(500).json({ ok: false, error: "Error verificando token" });
  }
}

// Autenticación máquina a máquina para el collector externo de Lightdata.
// Deliberadamente NO usa jwt.verify: es un token estático de servicio
// (LIGHTDATA_SYNC_TOKEN), no un JWT de usuario, para no acoplar este
// integración al ciclo de vida de sesiones de ADMIN.
function verifyLightdataToken(req, res, next) {
  const authHeader = req.headers["authorization"];

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ ok: false, error: "Token no proporcionado" });
  }

  const token = authHeader.slice("Bearer ".length).trim();
  const expected = process.env.LIGHTDATA_SYNC_TOKEN;

  if (!expected) {
    console.error("❌ LIGHTDATA_SYNC_TOKEN no está configurado en el entorno");
    return res.status(500).json({ ok: false, error: "Sincronización Lightdata no configurada" });
  }

  const tokenBuf = Buffer.from(token);
  const expectedBuf = Buffer.from(expected);

  // timingSafeEqual exige buffers del mismo largo; si difieren ya sabemos
  // que no matchea, pero igual comparamos contra sí mismo para no filtrar
  // el largo del token real por timing.
  const isValid =
    tokenBuf.length === expectedBuf.length
      ? crypto.timingSafeEqual(tokenBuf, expectedBuf)
      : (crypto.timingSafeEqual(expectedBuf, expectedBuf), false);

  if (!isValid) {
    return res.status(403).json({ ok: false, error: "Token inválido" });
  }

  next();
}

module.exports = { verifyToken, verifyStoreToken, verifyExternalIdentity, verifyLightdataToken };
