// Roles y asignación a usuarios (/v2/access): alta, edición y baja de roles,
// validaciones, asignación, y que un rol suma permisos sin tocar lo heredado.
// Necesita base: se saltea si no hay DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const Access = require("../current/access/access");

const TAG = `acc${Date.now().toString(36)}`;
let server, base, dbOk = true;
const ids = {};

async function createUser(name, rol, adminData) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Access', $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  const id = Number(rows[0].id);
  if (adminData) {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
       VALUES ($1, $4, $2, FALSE, FALSE, $3)`,
      [id, adminData.user_access === true, adminData.active !== false, adminData.db_access === true]
    );
  }
  return id;
}

const tokenFor = (id, rol) => jwt.sign({ id, username: `${TAG}-${id}`, rol }, process.env.JWT_SECRET, { expiresIn: "5m" });

async function call(method, path, userKey, body) {
  const rol = userKey === "seller" ? "SELLER" : "ADMIN";
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokenFor(ids[userKey], rol)}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test.before(async () => {
  try {
    await pool.query("SELECT 1 FROM public.access_roles LIMIT 1");
  } catch {
    dbOk = false;
    return;
  }
  // Con db_access además: solo se puede armar un rol con permisos que uno tiene.
  ids.manager = await createUser("manager", "ADMIN", { user_access: true, db_access: true });
  ids.plain = await createUser("plain", "ADMIN", { user_access: false });
  ids.seller = await createUser("seller", "SELLER");
  const app = express();
  app.use(express.json());
  app.use("/v2/access", verifyToken, Access);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG}%`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const needsDb = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return false; } return true; };

test("solo entra quien tiene usuarios.accesos", async (t) => {
  if (!needsDb(t)) return;
  assert.equal((await call("GET", "/v2/access/roles", "manager")).status, 200);
  assert.equal((await call("GET", "/v2/access/roles", "plain")).status, 403);
  assert.equal((await call("GET", "/v2/access/roles", "seller")).status, 403);
  assert.equal((await call("POST", "/v2/access/roles", "plain", { name: `${TAG} x`, permissions: [] })).status, 403);
  const anon = await fetch(`${base}/v2/access/roles`);
  assert.equal(anon.status, 401);
});

test("catálogo: lista los permisos sin exponer la regla heredada", async (t) => {
  if (!needsDb(t)) return;
  const { status, body } = await call("GET", "/v2/access/catalog", "manager");
  assert.equal(status, 200);
  assert.ok(body.permissions.length > 20);
  assert.deepEqual(Object.keys(body.permissions[0]).sort(), ["description", "key", "module"]);
});

test("crear, editar y listar un rol", async (t) => {
  if (!needsDb(t)) return;
  const created = await call("POST", "/v2/access/roles", "manager", {
    name: `  ${TAG} Turbo  `, description: "Ve Turbo", permissions: ["turbo.ver", "turbo.ver", "turbo.despachar"],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.role.name, `${TAG} Turbo`);
  assert.deepEqual(created.body.role.permissions, ["turbo.despachar", "turbo.ver"]);
  assert.equal(created.body.role.users_count, 0);
  ids.role = created.body.role.id;

  const edited = await call("PUT", `/v2/access/roles/${ids.role}`, "manager", { permissions: ["turbo.ver"] });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.role.permissions, ["turbo.ver"]);
  assert.equal(edited.body.role.name, `${TAG} Turbo`, "editar permisos no toca el nombre");

  const list = await call("GET", "/v2/access/roles", "manager");
  assert.ok(list.body.roles.some((r) => r.id === ids.role));
});

test("validaciones: nombre, duplicado, permiso inexistente, rol inexistente", async (t) => {
  if (!needsDb(t)) return;
  assert.equal((await call("POST", "/v2/access/roles", "manager", { name: "   ", permissions: [] })).status, 400);
  assert.equal((await call("POST", "/v2/access/roles", "manager", { name: "x".repeat(81), permissions: [] })).status, 400);
  assert.equal((await call("POST", "/v2/access/roles", "manager", { name: `${TAG} TURBO`, permissions: [] })).status, 409, "el nombre no distingue mayúsculas");
  const bad = await call("POST", "/v2/access/roles", "manager", { name: `${TAG} malo`, permissions: ["turbo.ver", "no.existe"] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /no\.existe/);
  const list = await call("GET", "/v2/access/roles", "manager");
  assert.ok(!list.body.roles.some((r) => r.name === `${TAG} malo`), "un alta inválida no deja el rol a medias");
  assert.equal((await call("PUT", "/v2/access/roles/999999999", "manager", { name: "x" })).status, 404);
  assert.equal((await call("PUT", `/v2/access/roles/${ids.role}`, "manager", { permissions: "turbo.ver" })).status, 400);
});

test("asignar un rol suma sus permisos a lo heredado y quitarlo los saca", async (t) => {
  if (!needsDb(t)) return;
  const before = await call("GET", `/v2/access/users/${ids.plain}/roles`, "manager");
  assert.deepEqual(before.body.role_ids, []);
  assert.ok(!before.body.effective.includes("turbo.ver"));
  assert.deepEqual(before.body.effective, before.body.inherited);

  const put = await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", { role_ids: [ids.role, ids.role] });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.role_ids, [ids.role]);

  const after = await call("GET", `/v2/access/users/${ids.plain}/roles`, "manager");
  assert.ok(after.body.effective.includes("turbo.ver"));
  assert.ok(!after.body.inherited.includes("turbo.ver"));
  assert.deepEqual(after.body.inherited, before.body.inherited, "lo heredado no cambia");

  const users = await call("GET", `/v2/access/roles/${ids.role}/users`, "manager");
  assert.deepEqual(users.body.users.map((u) => u.user_id), [ids.plain]);
  const { rows } = await pool.query(`SELECT assigned_by FROM public.access_user_roles WHERE user_id = $1`, [ids.plain]);
  assert.equal(Number(rows[0].assigned_by), ids.manager);

  const blocked = await call("DELETE", `/v2/access/roles/${ids.role}`, "manager");
  assert.equal(blocked.status, 409, "no se elimina un rol con gente asignada");

  const cleared = await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", { role_ids: [] });
  assert.equal(cleared.status, 200);
  const end = await call("GET", `/v2/access/users/${ids.plain}/roles`, "manager");
  assert.ok(!end.body.effective.includes("turbo.ver"));
});

test("asignación: rol inexistente, usuario inexistente y usuarios que no son internos", async (t) => {
  if (!needsDb(t)) return;
  assert.equal((await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", { role_ids: [999999999] })).status, 400);
  assert.equal((await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", { role_ids: ["x"] })).status, 400);
  assert.equal((await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", {})).status, 400);
  assert.equal((await call("PUT", "/v2/access/users/999999999/roles", "manager", { role_ids: [] })).status, 404);
  assert.equal((await call("PUT", `/v2/access/users/${ids.seller}/roles`, "manager", { role_ids: [ids.role] })).status, 400);
  const { rows } = await pool.query(`SELECT 1 FROM public.access_user_roles WHERE user_id = ANY($1::bigint[])`, [[ids.plain, ids.seller]]);
  assert.equal(rows.length, 0, "un pedido rechazado no deja asignaciones");
});

test("un rol con usuarios.accesos abre estas rutas a quien no tenía la casilla", async (t) => {
  if (!needsDb(t)) return;
  const role = await call("POST", "/v2/access/roles", "manager", { name: `${TAG} Gestor`, permissions: ["usuarios.accesos"] });
  await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", { role_ids: [role.body.role.id] });
  assert.equal((await call("GET", "/v2/access/roles", "plain")).status, 200);
  await call("PUT", `/v2/access/users/${ids.plain}/roles`, "manager", { role_ids: [] });
  assert.equal((await call("GET", "/v2/access/roles", "plain")).status, 403);
});

test("eliminar un rol sin usuarios", async (t) => {
  if (!needsDb(t)) return;
  assert.equal((await call("DELETE", `/v2/access/roles/${ids.role}`, "manager")).status, 200);
  assert.equal((await call("DELETE", `/v2/access/roles/${ids.role}`, "manager")).status, 404);
});
