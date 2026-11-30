// Clave temporal del reseteo. Antes el reseteo ponía una clave fija
// (RESET_PASSWORD) que conocían todos los operadores y que servía para entrar
// a cualquier cuenta recién reseteada. Ahora cada reseteo genera una al azar:
//  - se muestra UNA vez a quien resetea (la base guarda solo el hash);
//  - vence (TEMP_PASSWORD_HOURS, 24 por defecto);
//  - mientras esté vigente, la sesión solo puede cambiar la contraseña
//    (verifyToken corta todo lo demás con PASSWORD_CHANGE_REQUIRED);
//  - al definir la propia deja de servir (trigger users_bump_token_version).
const crypto = require("crypto");

// Sin caracteres que se confunden al dictarlos o copiarlos (0/O, 1/l/I).
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnpqrstuvwxyz";
const DIGIT = "23456789";
const LENGTH = 10;

const pick = (chars) => chars[crypto.randomInt(chars.length)];

// Cumple la política (mayúscula, minúscula, número, 8+): si no, el propio
// login la marcaría como insegura por otro motivo.
function generate() {
  const all = UPPER + LOWER + DIGIT;
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT)];
  while (chars.length < LENGTH) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function hours() {
  const n = Number(process.env.TEMP_PASSWORD_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 24;
}

const CHANGE_REQUIRED_CODE = "PASSWORD_CHANGE_REQUIRED";
const CHANGE_REQUIRED_MESSAGE = "Tu clave es temporal: definí una nueva antes de seguir.";
const EXPIRED_MESSAGE = "La clave temporal venció. Pedí que te la restablezcan de nuevo.";

// Con clave temporal solo se puede cambiar la propia contraseña y lo que
// necesita la pantalla de cambio para armarse (/v2/auth: renovar, permisos).
function allowedWhileTemporary(req, userId) {
  const path = String(req.originalUrl || "").split("?")[0].replace(/\/+$/, "");
  if (path.startsWith("/v2/auth/")) return true;
  return req.method === "PUT" && path === `/v2/users/${userId}/change-password`;
}

module.exports = {
  generate, hours, allowedWhileTemporary,
  CHANGE_REQUIRED_CODE, CHANGE_REQUIRED_MESSAGE, EXPIRED_MESSAGE,
};
