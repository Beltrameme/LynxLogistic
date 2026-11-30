// Política de contraseña — única fuente de verdad del lado servidor (ver
// informe "LYNX — Fase 1.1: Usuarios y Seguridad"). El frontend
// (src/utils/passwordPolicy.ts) replica el mismo contrato para dar
// feedback inmediato, pero el servidor SIEMPRE vuelve a validar acá antes
// de crear un usuario o cambiar una contraseña — nunca confía en lo que
// ya validó React.
//
// Regla inicial (deliberadamente simple, ver informe): 8+ caracteres, al
// menos 1 mayúscula, 1 minúscula, 1 número. Nada más todavía.
const MIN_LENGTH = 8;

function validate(password) {
  if (typeof password !== "string" || password.length === 0) {
    return { valid: false, message: "La contraseña es obligatoria." };
  }
  if (password.length < MIN_LENGTH) {
    return { valid: false, message: `Debe tener al menos ${MIN_LENGTH} caracteres.` };
  }
  if (!/[A-Z]/.test(password)) {
    return { valid: false, message: "Debe contener al menos una mayúscula." };
  }
  if (!/[a-z]/.test(password)) {
    return { valid: false, message: "Debe contener al menos una minúscula." };
  }
  if (!/[0-9]/.test(password)) {
    return { valid: false, message: "Debe contener al menos un número." };
  }
  return { valid: true, message: null };
}

module.exports = { validate, MIN_LENGTH };
