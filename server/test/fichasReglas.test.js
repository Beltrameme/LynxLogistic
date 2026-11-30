// Fichas (auditoría de permisos 19-nov-2026): reactivar pide dar accesos
// (NUC-08), y un perfil no puede sumarle a otro permisos que uno no tiene
// (NUC-09). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `fi${Date.now().toString(36)}`;
const ids = {}, fichas = {};
let server, base, dbOk = true;

async function persona(name, ficha, permisos = []) {
  const { rows } = await pool.query(`INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'ADMIN', TRUE) RETURNING id`, [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]);
  ids[name] = Number(rows[0].id);
  const f = await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ids[name], !!ficha.db, !!ficha.us, !!ficha.wh, !!ficha.fi, ficha.active !== false, ficha.profile ?? null]
  );
  fichas[name] = Number(f.rows[0].id);
  if (permisos.length) {
    const r = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
    await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [r.rows[0].id, permisos]);
    await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [ids[name], r.rows[0].id]);
  }
}
async function call(who, method, path, body) {
  const token = jwt.sign({ id: ids[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v2/admins${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const activa = async (name) => (await pool.query(`SELECT active FROM public.admin_data WHERE id = $1`, [fichas[name]])).rows[0].active;

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await persona("editor", {}, ["usuarios.administradores"]);
  await persona("dador", {}, ["usuarios.administradores", "usuarios.accesos"]);
  await persona("baja", { active: false });
  // Administrador total sin la casilla de datos (lo de datos le viene por roles).
  const { computeEffective } = require("../auth/permissions");
  const deDatos = computeEffective({ rol: "ADMIN", admin: { db_access: true, active: true } }, []);
  await persona("totalSinDatos", { us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" }, [...new Set([...deDatos, "usuarios.accesos", "usuarios.administradores"])]);
  await persona("conDatos", { db: true });
  const app = express();
  app.use(express.json());
  app.use("/v2/admins", verifyToken, require("../current/admin"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("reactivar una ficha pide dar accesos; desactivar no", async (t) => {
  if (skip(t)) return;
  assert.equal((await call("editor", "PUT", `/${fichas.baja}/activate`)).status, 403);
  assert.equal(await activa("baja"), false);
  assert.equal((await call("dador", "PUT", `/${fichas.baja}/activate`)).status, 200);
  assert.equal(await activa("baja"), true);
  assert.equal((await call("editor", "PUT", `/${fichas.baja}/activate`)).status, 200, "desactivar sigue con editar internos");
  assert.equal(await activa("baja"), false);
});

test("un perfil no le suma a otro permisos que uno no tiene", async (t) => {
  if (skip(t)) return;
  const r = await call("totalSinDatos", "PUT", `/${fichas.conDatos}`, { admin: { db_access: true, user_access: false, warehouse_access: false, finance_access: false, profile: "ADMIN_TOTAL", warehouse_id: null } });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.match(r.json.error, /avisos\.enviar|liquidaciones\.reiniciar/);
});
