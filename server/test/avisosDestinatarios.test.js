// A quién le llegan los avisos de la campanita (auditoría de permisos
// 19-nov-2026): perfil como siempre, más quien tiene el permiso por un rol
// (o uno que lo incluya), y solo usuarios y fichas activos. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { adminRecipients } = require("../utils/notify");

const TAG = `av${Date.now().toString(36)}`;
const ids = {};
let dbOk = true;

async function persona(name, { profile = null, rol = "ADMIN", active = true, fichaActiva = true, permisos = [], ficha = true } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', $3, $4) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol, active]
  );
  ids[name] = Number(rows[0].id);
  if (ficha) {
    await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile) VALUES ($1, TRUE, TRUE, TRUE, TRUE, $2, $3)`, [ids[name], fichaActiva, profile]);
  }
  if (permisos.length) {
    const r = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
    await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [r.rows[0].id, permisos]);
    await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [ids[name], r.rows[0].id]);
  }
  await pool.query(`INSERT INTO public.devices (user_id, push_token) VALUES ($1, $2)`, [ids[name], `ExponentPushToken[${TAG}-${name}]`]);
}

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await persona("coord", { profile: "COORDINADOR" });
  await persona("operadorTurbo", { permisos: ["turbo.despachar"] });
  await persona("casillas"); // todas las casillas, sin perfil ni roles
  await persona("coordBaja", { profile: "COORDINADOR", active: false });
  await persona("coordFichaOff", { profile: "COORDINADOR", fichaActiva: false });
  await persona("aprueba", { permisos: ["reportes.aprobar"] });
  await persona("ajusta", { permisos: ["liquidaciones.ajustar"] });
});

test.after(async () => {
  if (dbOk) {
    await pool.query(`DELETE FROM public.devices WHERE push_token LIKE $1`, [`ExponentPushToken[${TAG}-%`]);
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };
const mios = (lista) => Object.keys(ids).filter((k) => lista.includes(ids[k])).sort();

test("Turbo: el perfil y quien despacha por rol; no las casillas solas ni los dados de baja", async (t) => {
  if (skip(t)) return;
  const r = await adminRecipients(pool, ["COORDINADOR", "ADMIN_TOTAL"], ["turbo.despachar"]);
  assert.deepEqual(mios(r), ["coord", "operadorTurbo"]);
});

test("reportes: quien aprueba por rol; cobros: quien corrige importes por rol", async (t) => {
  if (skip(t)) return;
  assert.deepEqual(mios(await adminRecipients(pool, ["LIQUIDACIONES", "ADMIN_TOTAL"], ["reportes.aprobar"])), ["aprueba"]);
  assert.deepEqual(mios(await adminRecipients(pool, ["LIQUIDACIONES", "ADMIN_TOTAL"], ["liquidaciones.ajustar", "liquidaciones.gestionar"])), ["ajusta"]);
});

test("un permiso que incluye al pedido también cuenta (aprobar reportes trae ver todos)", async (t) => {
  if (skip(t)) return;
  assert.deepEqual(mios(await adminRecipients(pool, [], ["reportes.ver_todos"])), ["aprueba"]);
});

test("sin permisos pedidos, solo el perfil, como antes", async (t) => {
  if (skip(t)) return;
  assert.deepEqual(mios(await adminRecipients(pool, ["COORDINADOR"])), ["coord"]);
});
