// Casillas congeladas (tanda 8, 19-nov-2026): por /v2/admins una casilla se
// puede quitar pero nunca dar, al crear ni al editar, y lo que se guarda sale
// de la ficha actual, no del pedido. Cierra la escalada de la auditoría SEC-01
// (mandar "true" como texto para darse casillas). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");

const TAG = `fc${Date.now().toString(36)}`;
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
async function ficha(user, flags) {
  const { rows } = await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6) RETURNING id`,
    [users[user], flags.db === true, flags.us === true, flags.wh === true, flags.fi === true, flags.profile ?? null]
  );
  return Number(rows[0].id);
}
const leer = async (id) => (await pool.query(`SELECT db_access, user_access, warehouse_access, finance_access, profile FROM public.admin_data WHERE id = $1`, [id])).rows[0];
async function call(method, path, who, body) {
  const token = jwt.sign({ id: users[who], username: `${TAG}-${who}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const base4 = (f) => ({ db_access: f.db_access, user_access: f.user_access, warehouse_access: f.warehouse_access, finance_access: f.finance_access, profile: f.profile ?? null, warehouse_id: null });

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await createUser("total");
  await ficha("total", { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" });
  const app = express();
  app.use(express.json());
  app.use("/v2/admins", verifyToken, require("../current/admin"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("alta: una ficha nueva no puede nacer con casillas, ni mandándolas como texto", async (t) => {
  if (skip(t)) return;
  const nuevo = await createUser("nuevo1");
  for (const body of [{ db_access: true }, { user_access: "true" }, { finance_access: 1 }]) {
    const r = await call("POST", "/v2/admins", "total", { userID: nuevo, profile: null, ...body });
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.json.error, /roles/);
  }
  const ok = await call("POST", "/v2/admins", "total", { userID: nuevo, profile: null, db_access: false, user_access: false });
  assert.equal(ok.status, 201);
  const f = await leer(ok.json.adminID);
  assert.deepEqual([f.db_access, f.user_access, f.warehouse_access, f.finance_access], [false, false, false, false]);
});

test("edición: dar una casilla da 400 aunque llegue como texto; la ficha no cambia", async (t) => {
  if (skip(t)) return;
  await createUser("otro");
  const id = await ficha("otro", { wh: true });
  for (const cambio of [{ db_access: true }, { db_access: "true", user_access: "true" }]) {
    const r = await call("PUT", `/v2/admins/${id}`, "total", { admin: { ...base4(await leer(id)), ...cambio } });
    assert.equal(r.status, 400, JSON.stringify(cambio));
  }
  assert.deepEqual(await leer(id), { db_access: false, user_access: false, warehouse_access: true, finance_access: false, profile: null });
});

test("edición: quitar una casilla sí se puede, y no volver a darla", async (t) => {
  if (skip(t)) return;
  await createUser("baja");
  const id = await ficha("baja", { db: true, us: true, wh: true });
  const r = await call("PUT", `/v2/admins/${id}`, "total", { admin: { ...base4(await leer(id)), user_access: false } });
  assert.equal(r.status, 200);
  assert.equal((await leer(id)).user_access, false);
  assert.equal((await call("PUT", `/v2/admins/${id}`, "total", { admin: { ...base4(await leer(id)), user_access: true } })).status, 400);
});

test("pasar a Picker le quita datos, usuarios y liquidaciones; el depósito se conserva", async (t) => {
  if (skip(t)) return;
  await createUser("pk");
  const id = await ficha("pk", { db: true, us: true, wh: true, fi: true });
  const r = await call("PUT", `/v2/admins/${id}`, "total", { admin: { ...base4(await leer(id)), profile: "PICKER" } });
  assert.equal(r.status, 200);
  assert.deepEqual(await leer(id), { db_access: false, user_access: false, warehouse_access: true, finance_access: false, profile: "PICKER" });
});

test("un id de ficha que no es un número da 400, y uno inexistente 404", async (t) => {
  if (skip(t)) return;
  assert.equal((await call("PUT", "/v2/admins/5abc", "total", { admin: {} })).status, 400);
  assert.equal((await call("PUT", "/v2/admins/999999999", "total", { admin: {} })).status, 404);
});
