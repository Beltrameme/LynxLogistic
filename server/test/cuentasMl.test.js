// Cuentas con Mercado Libre vinculado (auditoría de permisos 19-nov-2026,
// RUT-04): moverlas entre tiendas, borrarlas o cambiarles el usuario de ML o
// el tipo pide permiso de credenciales; las cuentas sin ML siguen con el de
// tiendas. Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `cm${Date.now().toString(36)}`;
const users = {};
const ids = {};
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
async function call(who, method, path, body) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return res.status;
}
const tiendasDe = async (accountId) =>
  (await pool.query(`SELECT store_id::int AS s FROM public.store_has_accounts WHERE account_id = $1 ORDER BY 1`, [accountId])).rows.map((r) => r.s);

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await createUser("tiendas", ["tiendas.gestionar"]);
  await createUser("creds", ["tiendas.gestionar", "tiendas.credenciales"]);
  for (const k of ["a", "b"]) {
    const { rows } = await pool.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id`, [`${TAG} tienda ${k}`]);
    ids[k] = Number(rows[0].id);
  }
  for (const k of ["ml", "suelta"]) {
    const { rows } = await pool.query(`INSERT INTO public.account_data (ml_user_id, provider, display_name) VALUES ($1, $2, $3) RETURNING id`,
      [k === "ml" ? 990000000 + Math.floor(Math.random() * 9999999) : null, k === "ml" ? "mercadolibre" : "manual", `${TAG} ${k}`]);
    ids[k] = Number(rows[0].id);
    await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [ids.a, ids[k]]);
  }
  await pool.query(`INSERT INTO public.mercado_token (account_id, user_id, access_token) VALUES ($1, $2, 'x')`, [ids.ml, 880000000 + Math.floor(Math.random() * 9999999)]);
  const app = express();
  app.use(express.json());
  app.use("/v2/accounts", verifyToken, require("../current/seller/account"));
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.account_data WHERE display_name LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [[ids.a, ids.b]]);
    await pool.query(`DELETE FROM public.store_data WHERE nombre_fantasia LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("sin credenciales no se mueve, separa, edita lo de ML ni borra una cuenta con ML", async (t) => {
  if (skip(t)) return;
  assert.equal(await call("tiendas", "POST", `/v2/accounts/${ids.ml}/store`, { storeID: ids.b }), 403);
  assert.equal(await call("tiendas", "POST", `/v2/stores/${ids.b}/account`, { accountID: ids.ml }), 403);
  assert.equal(await call("tiendas", "DELETE", `/v2/accounts/${ids.ml}/store`, { storeID: ids.a }), 403);
  assert.equal(await call("tiendas", "DELETE", `/v2/stores/${ids.a}/account`, { accountID: ids.ml }), 403);
  assert.equal(await call("tiendas", "PUT", `/v2/accounts/${ids.ml}`, { account: { MLUserID: 1, provider: "mercadolibre", display_name: "x", auto_entry: true } }), 403);
  assert.equal(await call("tiendas", "DELETE", `/v2/accounts/${ids.ml}`), 403);
  assert.deepEqual(await tiendasDe(ids.ml), [ids.a]);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM public.mercado_token WHERE account_id = $1`, [ids.ml])).rows[0].n, 1);
});

test("sin credenciales se le cambia el nombre a una cuenta con ML, y las cuentas sin ML siguen como siempre", async (t) => {
  if (skip(t)) return;
  const ml = (await pool.query(`SELECT ml_user_id, provider FROM public.account_data WHERE id = $1`, [ids.ml])).rows[0];
  assert.equal(await call("tiendas", "PUT", `/v2/accounts/${ids.ml}`, { account: { MLUserID: ml.ml_user_id, provider: ml.provider, display_name: `${TAG} ml nuevo`, auto_entry: false } }), 200);
  assert.equal(await call("tiendas", "POST", `/v2/accounts/${ids.suelta}/store`, { storeID: ids.b }), 201);
  assert.equal(await call("tiendas", "DELETE", `/v2/stores/${ids.a}/account`, { accountID: ids.suelta }), 200);
  assert.deepEqual(await tiendasDe(ids.suelta), [ids.b]);
});

test("con credenciales, la cuenta con ML se mueve", async (t) => {
  if (skip(t)) return;
  assert.equal(await call("creds", "POST", `/v2/stores/${ids.b}/account`, { accountID: ids.ml }), 201);
  assert.equal(await call("creds", "DELETE", `/v2/accounts/${ids.ml}/store`, { storeID: ids.a }), 200);
  assert.deepEqual(await tiendasDe(ids.ml), [ids.b]);
});
