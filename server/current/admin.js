const express = require("express");
const router = express.Router();
const {pool} = require("../config/database")
const {allowRoles, PROFILES} = require("../auth/roles")
const { can, hasAny } = require("../auth/permissions")
const { fichaChangeError, outranks, isSelf, OUTRANKS_MESSAGE } = require("../auth/userScope")

const adminsGuard = can("usuarios.administradores", "usuarios.accesos")

// Borrar o activar la ficha de alguien que puede más que uno: no.
// Id de ficha: solo dígitos (NUC-10, igual que el de usuario).
const fichaIdValido = (v) => /^\d+$/.test(String(v ?? "")) && Number(v) > 0;

async function fichaOutranks(req, adminId) {
  const n = Number(adminId);
  if (!Number.isInteger(n) || n <= 0) return false;
  const { rows } = await pool.query(`SELECT user_id FROM public.admin_data WHERE id = $1`, [n]);
  return rows[0] ? outranks(req, { id: rows[0].user_id, rol: "ADMIN" }) : false;
}

const VALID_PROFILES = Object.values(PROFILES);

// Casillas congeladas (tanda 8, 19-nov-2026): los accesos nuevos se dan con
// roles. Una casilla se puede QUITAR (reduce acceso) pero nunca DAR. Lo que se
// guarda sale de la ficha actual, no del pedido: así no importa cómo llegue el
// dato (cierra la escalada de la auditoría, SEC-01).
const CASILLAS = ["db_access", "user_access", "warehouse_access", "finance_access"];
const CASILLA_LABEL = { db_access: "Acceso a datos", user_access: "Usuarios", warehouse_access: "Depósito", finance_access: "Liquidaciones" };
const marcada = (v) => v === true || v === "true" || v === 1 || v === "1";
class CasillaError extends Error {}
// `actual`: la ficha de hoy (null en un alta). `pedido`: lo que manda el panel.
function casillasCongeladas(actual, pedido, { picker = false } = {}) {
  const out = {};
  for (const c of CASILLAS) {
    const hoy = actual ? actual[c] === true : false;
    // Al Picker se le quitan datos, usuarios y liquidaciones: lo que pida se ignora.
    if (picker && c !== "warehouse_access") { out[c] = false; continue; }
    const quiere = pedido?.[c] === undefined ? hoy : marcada(pedido[c]);
    if (quiere && !hoy) throw new CasillaError(`La casilla «${CASILLA_LABEL[c]}» ya no se puede dar: los accesos nuevos se dan con roles`);
    out[c] = hoy && quiere;
  }
  return out;
}

//create
router.post("/",adminsGuard, async (req, res) => {
  // Una sola ficha por persona (índice único ux_admin_data_user_id), y el alta
  // controla lo mismo que la edición aunque la ficha venga vacía: antes, con
  // solo usuarios.administradores se le creaba a un superior una segunda ficha
  // vacía que podía esconder sus accesos (auditoría 19-nov, NUC-01).
  const n = Number(req.body.userID);
  const userID = (typeof req.body.userID === "number" || typeof req.body.userID === "string") && Number.isInteger(n) && n > 0 ? n : null;
  if (!userID) return res.status(400).json({ ok: false, error: "userID inválido" });
  try {
    const target = await pool.query(`SELECT id, rol FROM public.users WHERE id = $1`, [userID]);
    if (!target.rows.length) return res.status(404).json({ ok: false, error: "El usuario no existe" });
    if (target.rows[0].rol !== "ADMIN") return res.status(400).json({ ok: false, error: "Solo un usuario interno tiene ficha de administrador" });
    const ya = await pool.query(`SELECT id FROM public.admin_data WHERE user_id = $1 LIMIT 1`, [userID]);
    if (ya.rows.length) return res.status(409).json({ ok: false, error: "Ese usuario ya tiene ficha: editala", adminID: ya.rows[0].id });
    if (isSelf(req, userID)) return res.status(403).json({ ok: false, error: "No podés crearte tu propia ficha" });
    if (await outranks(req, { id: userID, rol: "ADMIN" })) return res.status(403).json({ ok: false, error: OUTRANKS_MESSAGE });
  } catch (error) {
    console.error("❌ Error verificando el alta de ficha:", error);
    return res.status(500).json({ ok: false, error: "Error verificando permisos" });
  }
  const profile = req.body.profile ?? null;
  if (profile !== null && !VALID_PROFILES.includes(profile)) {
    return res.status(400).json({ ok: false, error: `profile debe ser uno de: ${VALID_PROFILES.join(", ")}, o null` });
  }
  // Picker NUNCA hereda db_access/user_access/finance_access, aunque el
  // cliente los mande en true -- ver informe "LYNX — Multi-Warehouse,
  // Dropoffs, Pickers y Estanterías", PR 2, criterio 6. El frontend ya
  // precarga el preset en false; esto es la defensa en el servidor,
  // la que no se puede evitar cambiando el cliente.
  const isPicker = profile === "PICKER";
  let casillas;
  try {
    casillas = casillasCongeladas(null, req.body, { picker: isPicker });
  } catch (e) {
    if (e instanceof CasillaError) return res.status(400).json({ ok: false, error: e.message });
    throw e;
  }
  const { db_access, user_access, warehouse_access, finance_access } = casillas;
  // warehouse_id: el depósito donde opera. Lo puede tener cualquier usuario
  // interno (uno solo por persona); antes era exclusivo del perfil Picker.
  const warehouse_id = req.body.warehouse_id != null ? Number(req.body.warehouse_id) : null;
  try {
    const motivo = await fichaChangeError(req, userID, null, { db_access, user_access, warehouse_access, finance_access, profile, warehouse_id });
    if (motivo) return res.status(403).json({ ok: false, error: motivo });
  } catch (error) {
    console.error("❌ Error verificando accesos:", error);
    return res.status(500).json({ ok: false, error: "Error verificando permisos" });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    if (warehouse_id !== null) {
      const w = await client.query(`SELECT 1 FROM public.warehouses WHERE id = $1`, [warehouse_id]);
      if (!w.rows.length) {
        await client.query("ROLLBACK"); client.release();
        return res.status(400).json({ ok: false, error: `El Warehouse ${warehouse_id} no existe` });
      }
    }
    const result = await client.query(
      `INSERT INTO public.admin_data
      (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [userID,db_access,user_access,warehouse_access,finance_access,profile,warehouse_id]
    );
    const adminID = result.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Admin creado Exitosamente", adminID:adminID});
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    // Dos altas a la vez para la misma persona: gana una, la otra choca con el índice.
    if (error.code === "23505") return res.status(409).json({ ok: false, error: "Ese usuario ya tiene ficha: editala" });
    console.error("❌ Error creando admin:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all
router.get("/",adminsGuard, async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const admins = await client.query(
      `SELECT * FROM public.admin_data`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Admins", admins: admins.rows});
  } catch (error) {
    console.error("❌ Error obteniendo admins:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get admin
router.get("/:id",allowRoles("ADMIN"), async (req, res) => {
  const adminId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const admin = await client.query(
      `SELECT * FROM public.admin_data WHERE id = $1`,
      [adminId]
    );
    client.release();
    // La ficha propia la lee cualquiera; la de otro (sus casillas y perfil),
    // solo quien administra usuarios internos o da accesos.
    const row = admin.rows[0];
    if (row && Number(row.user_id) !== Number(req.user.id)
        && !(await hasAny(req.user, "usuarios.administradores", "usuarios.accesos"))) {
      return res.status(403).json({ ok: false, error: "Permiso de usuarios requerido" });
    }
    res.status(200).json({ok: true, message: `Trayendo Admin ID: ${adminId}`, admin: row});
  } catch (error) {
    console.error("❌ Error obteniendo admin:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update admin — también el único lugar para editar capacidades de un admin
// YA creado (antes no existía ningún camino para eso, ver informe "Sprint
// Operativo" Parte 3: Users.tsx solo dejaba elegirlas al alta).
router.put("/:id",adminsGuard, async (req, res) => {
  const adminId = req.params.id;
  const admin = req.body.admin;
  if (admin.profile !== undefined && admin.profile !== null && !VALID_PROFILES.includes(admin.profile)) {
    return res.status(400).json({ ok: false, error: `profile debe ser uno de: ${VALID_PROFILES.join(", ")}, o null` });
  }
  const profile = admin.profile ?? null;
  const warehouse_id = admin.warehouse_id != null ? Number(admin.warehouse_id) : null;
  // Mismo clamp que en el alta: Picker nunca termina con db_access/
  // user_access/finance_access por un payload mal armado.
  const isPicker = profile === "PICKER";
  if (!/^\d+$/.test(String(adminId))) return res.status(400).json({ ok: false, error: "Id de ficha inválido" });
  let db_access, user_access, warehouse_access, finance_access;
  try {
    const cur = await pool.query(`SELECT * FROM public.admin_data WHERE id = $1`, [Number(adminId)]);
    if (!cur.rows[0]) return res.status(404).json({ ok: false, error: "Ficha inexistente" });
    try {
      ({ db_access, user_access, warehouse_access, finance_access } = casillasCongeladas(cur.rows[0], admin, { picker: isPicker }));
    } catch (e) {
      if (e instanceof CasillaError) return res.status(400).json({ ok: false, error: e.message });
      throw e;
    }
    const motivo = await fichaChangeError(req, cur.rows[0].user_id, cur.rows[0],
      { db_access, user_access, warehouse_access, finance_access, profile, warehouse_id });
    if (motivo) return res.status(403).json({ ok: false, error: motivo });
  } catch (error) {
    console.error("❌ Error verificando accesos:", error);
    return res.status(500).json({ ok: false, error: "Error verificando permisos" });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    if (warehouse_id !== null) {
      const w = await client.query(`SELECT 1 FROM public.warehouses WHERE id = $1`, [warehouse_id]);
      if (!w.rows.length) {
        await client.query("ROLLBACK"); client.release();
        return res.status(400).json({ ok: false, error: `El Warehouse ${warehouse_id} no existe` });
      }
    }
    await client.query(
      `UPDATE public.admin_data
      SET db_access = $2,
      user_access = $3,
      warehouse_access = $4,
      finance_access = $5,
      profile = $6,
      warehouse_id = $7,
      updated_at = NOW()
      WHERE id = $1`,
      [Number(adminId), db_access, user_access, warehouse_access, finance_access, profile, warehouse_id]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Admin ID: ${adminId}`});
  } catch (error) {
    console.error("❌ Error actualizando admin:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

//delete admin
router.delete("/:id",can("usuarios.administradores"), async (req, res) => {
  const adminId = req.params.id;
  if (!fichaIdValido(adminId)) return res.status(400).json({ ok: false, error: "Id de ficha inválido" });
  if (await fichaOutranks(req, adminId)) return res.status(403).json({ ok: false, error: OUTRANKS_MESSAGE });
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.admin_data WHERE id = $1`,
      [adminId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Admin: ${adminId}`});
  } catch (error) {
    console.error("❌ Error eliminando admin:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//activate toggle
router.put("/:id/activate",can("usuarios.administradores"), async (req, res) => {
  const adminId = req.params.id;
  if (!fichaIdValido(adminId)) return res.status(400).json({ ok: false, error: "Id de ficha inválido" });
  if (await fichaOutranks(req, adminId)) return res.status(403).json({ ok: false, error: OUTRANKS_MESSAGE });
  let client;
  try {
    client = await pool.connect();
    // Reactivar devuelve casillas, perfil y roles que alguien quitó: pide
    // dar accesos, y nunca la propia. Desactivar sigue igual (NUC-08).
    const { rows: [ficha] } = await client.query(`SELECT user_id, active FROM public.admin_data WHERE id = $1`, [adminId]);
    if (ficha && ficha.active === false) {
      if (!(await hasAny(req.user, "usuarios.accesos"))) {
        client.release();
        return res.status(403).json({ ok: false, error: "Reactivar una ficha pide el permiso para dar accesos" });
      }
      if (isSelf(req, ficha.user_id)) {
        client.release();
        return res.status(403).json({ ok: false, error: "No podés reactivar tu propia ficha" });
      }
    }
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.admin_data
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [adminId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Admin: ${adminId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando admin:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

module.exports = router;