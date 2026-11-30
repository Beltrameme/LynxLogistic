// Una sola ficha de administrador por persona, y el alta controla lo mismo
// que la edición aunque la ficha venga vacía (auditoría de permisos 19-nov-
// 2026, NUC-01 y NUC-05: con solo usuarios.administradores se le creaba a un
// superior una segunda ficha vacía, o uno se creaba la propia con «05»).
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { isSelf } = require("../auth/userScope");

const TAG = `fu${Date.now().toString(36)}`;
const users = {};
let server, base, dbOk = true;

async function createUser(name, rol = "ADMIN") {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  users[name] = Number(rows[0].id);
  return users[name];
}
const ficha = (user, all = false) => pool.query(
  `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
   VALUES ($1, $2, $2, $2, $2, TRUE, $3)`, [users[user], all, all ? "ADMIN_TOTAL" : null]);
const fichas = async (user) => Number((await pool.query(`SELECT count(*) FROM public.admin_data WHERE user_id = $1`, [users[user]])).rows[0].count);
async function call(who, body) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v2/admins`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await createUser("total"); await ficha("total", true);
  // Solo puede editar usuarios internos: ni dar accesos ni nada más.
  await createUser("dador"); await ficha("dador");
  const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} usuarios`]);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) VALUES ($1, 'usuarios.administradores')`, [rows[0].id]);
  await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users.dador, rows[0].id]);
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

test("isSelf compara como número", () => {
  assert.equal(isSelf({ user: { id: 5 } }, "05"), true);
  assert.equal(isSelf({ user: { id: 5 } }, " 5"), true);
  assert.equal(isSelf({ user: { id: 5 } }, 6), false);
  assert.equal(isSelf({ user: { id: 5 } }, null), false);
  assert.equal(isSelf({}, undefined), false);
});

test("no se le crea una segunda ficha a nadie, ni con el número disfrazado", async (t) => {
  if (skip(t)) return;
  for (const userID of [users.total, String(users.total), `0${users.total}`]) {
    const r = await call("dador", { userID, profile: null });
    assert.equal(r.status, 409, String(userID));
  }
  assert.equal(await fichas("total"), 1);
  const propia = await call("dador", { userID: `0${users.dador}`, profile: "PICKER", warehouse_id: null });
  assert.equal(propia.status, 409);
  assert.equal(await fichas("dador"), 1);
});

test("la base tampoco deja dos fichas para la misma persona", async (t) => {
  if (skip(t)) return;
  await assert.rejects(
    pool.query(`INSERT INTO public.admin_data (user_id) VALUES ($1)`, [users.total]),
    (e) => e.code === "23505"
  );
});

test("alta: número inválido, usuario inexistente o que no es interno", async (t) => {
  if (skip(t)) return;
  await createUser("chofer", "DRIVER");
  assert.equal((await call("dador", { userID: "abc" })).status, 400);
  assert.equal((await call("dador", { userID: true })).status, 400);
  assert.equal((await call("dador", { userID: 999999999 })).status, 404);
  assert.equal((await call("dador", { userID: users.chofer })).status, 400);
});

test("alta de ficha para un interno nuevo: sigue funcionando", async (t) => {
  if (skip(t)) return;
  await createUser("nuevo");
  const r = await call("dador", { userID: users.nuevo, profile: null });
  assert.equal(r.status, 201);
  assert.equal(await fichas("nuevo"), 1);
});
