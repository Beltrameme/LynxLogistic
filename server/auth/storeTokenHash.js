// Fase 7.2 (hardening de Store Tokens) -- único lugar que calcula el
// verificador de un Store Token. SHA-256 simple, sin sal ni costo
// deliberado (bcrypt/argon2, etc.): el token YA es un secreto aleatorio de
// alta entropía generado por el servidor (un JWT firmado, nunca algo que
// un humano eligió) -- igual que una API key o un session token, no una
// contraseña. Un algoritmo de contraseñas lento protege contra probar
// contraseñas de diccionario por fuerza bruta; acá no hay diccionario que
// probar, así que ese costo no compra ninguna seguridad real y solo
// agregaría latencia a cada request autenticada. Reutilizado por
// auth/middleware.js (autenticar) y current/seller/store.js (generar).
const crypto = require("crypto");

function hashStoreToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

module.exports = { hashStoreToken };
