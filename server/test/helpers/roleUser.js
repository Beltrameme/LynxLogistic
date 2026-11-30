// verifyToken mira al usuario en la base (sesiones revocables, C7): un token
// firmado para un id inventado da 401 antes de llegar al chequeo de rol. Para
// probar un 403 por rol hace falta un usuario real de ese rol; se crea uno
// descartable y se borra al terminar.
const { pool } = require("../../config/database");

async function withRoleUser(rol, fn) {
  const username = `test-rol-${rol.toLowerCase()}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [username, `${username}@test.local`, rol]
  );
  try {
    return await fn(rows[0].id);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [rows[0].id]);
  }
}

module.exports = { withRoleUser };
