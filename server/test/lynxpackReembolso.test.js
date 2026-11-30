// Cancelar y reembolsar una orden de LynxPack (auditoría de permisos
// 19-nov-2026, RUT-05): además de operar LynxPack pide su propio permiso.
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { legacyGrants, CATALOG } = require("../auth/permissions");

const TAG = `lr${Date.now().toString(36)}`;
const users = {};
let server, base, dbOk = true;

async function createUser(name, permissions) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'ADMIN', TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]
  );
  users[name] = Number(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active) VALUES ($1, FALSE, FALSE, FALSE, FALSE, TRUE)`, [users[name]]);
  const r = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [r.rows[0].id, permissions]);
  await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[name], r.rows[0].id]);
}
async function reembolsar(who) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  // Sin motivo: si pasa el permiso, la ruta contesta 400 sin tocar nada.
  const res = await fetch(`${base}/v2/lynxpack/orders/999999999/cancelar-y-reembolsar`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
  return res.status;
}

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await createUser("opera", ["envios.lynxpack"]);
  await createUser("reembolsa", ["envios.lynxpack", "envios.lynxpack_reembolsar"]);
  await createUser("solo", ["envios.lynxpack_reembolsar"]);
  const app = express();
  app.use(express.json());
  app.use("/v2/lynxpack", verifyToken, require("../current/lynxpack"));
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

test("hoy sale de la misma casilla que operar LynxPack", () => {
  const p = CATALOG.find((x) => x.key === "envios.lynxpack_reembolsar");
  const ctx = { rol: "ADMIN", admin: { db_access: true, active: true } };
  assert.equal(legacyGrants(p, ctx), legacyGrants(CATALOG.find((x) => x.key === "envios.lynxpack"), ctx));
});

test("operar LynxPack no alcanza para reembolsar; con los dos, sí; solo reembolsar no abre el módulo", async (t) => {
  if (skip(t)) return;
  assert.equal(await reembolsar("opera"), 403);
  assert.equal(await reembolsar("reembolsa"), 400);
  assert.equal(await reembolsar("solo"), 403);
});
