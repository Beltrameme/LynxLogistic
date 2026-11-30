// Una cuenta con Mercado Libre vinculado decide de qué tienda son las ventas
// que entran solas: moverla, borrarla (borra también la vinculación) o
// cambiarle el usuario de ML o el tipo pide el permiso de credenciales, no
// solo el de editar tiendas (auditoría de permisos 19-nov-2026, RUT-04). Las
// cuentas sin ML siguen con el permiso de tiendas.
const { pool } = require("../../config/database");
const { hasAny } = require("../../auth/permissions");

const ML_LINKED_MESSAGE = "Esa cuenta tiene Mercado Libre vinculado: lo hace quien tiene permiso de credenciales";

async function accountHasMl(db, accountId) {
  const n = Number(accountId);
  if (!Number.isInteger(n) || n <= 0) return false;
  const { rows } = await db.query(`SELECT 1 FROM public.mercado_token WHERE account_id = $1 LIMIT 1`, [n]);
  return rows.length > 0;
}

// Middleware: `pick(req)` da el id de la cuenta; `when(req, db)` (opcional)
// decide si lo que se pide toca lo protegido.
function credsIfMl(pick, when = null) {
  return async (req, res, next) => {
    try {
      const accountId = pick(req);
      if (!(await accountHasMl(pool, accountId))) return next();
      if (when && !(await when(req, pool, accountId))) return next();
      if (await hasAny(req.user, "tiendas.credenciales")) return next();
      return res.status(403).json({ ok: false, error: ML_LINKED_MESSAGE });
    } catch (err) {
      console.error("❌ Error verificando la cuenta:", err.message);
      return res.status(500).json({ ok: false, error: "Error verificando permisos" });
    }
  };
}

// En la edición, solo si cambia el usuario de ML o el tipo de cuenta.
async function changesMlOrProvider(req, db, accountId) {
  const body = req.body?.account ?? {};
  const { rows } = await db.query(`SELECT ml_user_id, provider FROM public.account_data WHERE id = $1`, [Number(accountId)]);
  if (!rows.length) return false;
  const same = (a, b) => String(a ?? "") === String(b ?? "");
  return !same(rows[0].ml_user_id, body.MLUserID) || !same(rows[0].provider, body.provider);
}

module.exports = { accountHasMl, credsIfMl, changesMlOrProvider, ML_LINKED_MESSAGE };
