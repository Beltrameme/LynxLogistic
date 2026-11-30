// Tocar un rol (editarlo o eliminarlo) sigue la misma regla que tocar a una
// persona: nadie que lo tenga puede tener más accesos que uno, uno no lo
// tiene, y uno tiene todo lo que el rol da. Los permisos de un rol del
// sistema no cambian. Cierra la auditoría de permisos del 19-nov-2026 (A1:
// con solo usuarios.accesos se vaciaba el rol de alguien que puede más).
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `rl${Date.now().toString(36)}`;
const users = {};
const roles = {};
let server, base, dbOk = true;

async function createUser(name) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'ADMIN', TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]
  );
  users[name] = Number(rows[0].id);
  return users[name];
}
async function ficha(user, all = false) {
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
     VALUES ($1, $2, $2, $2, $2, TRUE, $3)`,
    [users[user], all, all ? "ADMIN_TOTAL" : null]
  );
}
async function role(name, permissions, holders = [], system = false) {
  const { rows } = await pool.query(
    `INSERT INTO public.access_roles (name, is_system) VALUES ($1, $2) RETURNING id`,
    [`${TAG} ${name}`, system]
  );
  const id = Number(rows[0].id);
  for (const p of permissions) await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) VALUES ($1, $2)`, [id, p]);
  for (const h of holders) await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[h], id]);
  roles[name] = id;
  return id;
}
const permsOf = async (id) => (await pool.query(`SELECT permission FROM public.access_role_permissions WHERE role_id = $1 ORDER BY 1`, [id])).rows.map((r) => r.permission);
async function call(method, path, who, body) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await createUser("total"); await ficha("total", true);
  await createUser("dador"); await ficha("dador");
  await createUser("turbo"); await ficha("turbo");
  await role("dar accesos", ["usuarios.accesos", "usuarios.administradores"], ["dador"]);
  await role("turbo", ["turbo.ver"], ["turbo"]);
  await role("de un superior", ["usuarios.administradores"], ["total"]);
  await role("sin uso", ["turbo.ver"]);
  await role("sistema", ["usuarios.administradores"], [], true);
  const app = express();
  app.use(express.json());
  app.use("/v2/access", verifyToken, require("../current/access/access"));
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

test("no se vacía ni se renombra un rol que da permisos que uno no tiene", async (t) => {
  if (skip(t)) return;
  for (const body of [{ permissions: [] }, { name: `${TAG} renombrado` }]) {
    const r = await call("PUT", `/v2/access/roles/${roles.turbo}`, "dador", body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.match(r.json.error, /no tenés/);
  }
  assert.deepEqual(await permsOf(roles.turbo), ["turbo.ver"]);
});

test("no se toca un rol que tiene alguien con más accesos", async (t) => {
  if (skip(t)) return;
  const r = await call("PUT", `/v2/access/roles/${roles["de un superior"]}`, "dador", { permissions: [] });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /más accesos/);
  assert.deepEqual(await permsOf(roles["de un superior"]), ["usuarios.administradores"]);
});

test("nadie edita un rol que tiene él mismo", async (t) => {
  if (skip(t)) return;
  const r = await call("PUT", `/v2/access/roles/${roles["dar accesos"]}`, "dador", { permissions: ["usuarios.accesos"] });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /tuyo/);
});

test("eliminar sigue la misma regla, aunque nadie tenga el rol", async (t) => {
  if (skip(t)) return;
  assert.equal((await call("DELETE", `/v2/access/roles/${roles["sin uso"]}`, "dador")).status, 403);
  assert.equal((await call("DELETE", `/v2/access/roles/${roles["sin uso"]}`, "total")).status, 200);
});

test("quien tiene todo edita el rol de otro", async (t) => {
  if (skip(t)) return;
  const r = await call("PUT", `/v2/access/roles/${roles.turbo}`, "total", { permissions: ["turbo.ver", "turbo.despachar"] });
  assert.equal(r.status, 200);
  assert.deepEqual(await permsOf(roles.turbo), ["turbo.despachar", "turbo.ver"]);
});

test("rol del sistema: se renombra, pero sus permisos no cambian", async (t) => {
  if (skip(t)) return;
  const p = await call("PUT", `/v2/access/roles/${roles.sistema}`, "total", { permissions: [] });
  assert.equal(p.status, 409);
  const n = await call("PUT", `/v2/access/roles/${roles.sistema}`, "total", { name: `${TAG} sistema bis` });
  assert.equal(n.status, 200);
  assert.deepEqual(await permsOf(roles.sistema), ["usuarios.administradores"]);
});

test("el listado dice qué roles no puede tocar cada uno y por qué", async (t) => {
  if (skip(t)) return;
  const r = await call("GET", "/v2/access/roles", "dador");
  assert.equal(r.status, 200);
  const mine = Object.fromEntries(r.json.roles.filter((x) => x.name.startsWith(TAG)).map((x) => [x.name.slice(TAG.length + 1), x.locked]));
  assert.match(mine["dar accesos"], /tuyo/);
  assert.match(mine["turbo"], /no tenés/);
  assert.match(mine["de un superior"], /más accesos/);
  const total = await call("GET", "/v2/access/roles", "total");
  assert.equal(total.json.roles.find((x) => x.id === roles.turbo).locked, null);
});
