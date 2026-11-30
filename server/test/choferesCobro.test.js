// Datos de cobro del chofer (auditoría de permisos 19-nov-2026, RUT-06):
// CBU, alias, comisión, tarifa y LightData piden su propio permiso o
// corregir importes; administrar choferes solo alcanza para lo personal.
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { legacyGrants, CATALOG } = require("../auth/permissions");

const TAG = `dc${Date.now().toString(36)}`;
const users = {};
let driverId, server, base, dbOk = true;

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
  const res = await fetch(`${base}/v2/drivers${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return res.status;
}
const cbu = async () => (await pool.query(`SELECT cbu, vehiculo, lightdata_username FROM public.driver_data WHERE id = $1`, [driverId])).rows[0];

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  await createUser("altas", ["usuarios.choferes"]);
  await createUser("cobro", ["usuarios.choferes", "usuarios.choferes_cobro"]);
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'DRIVER', TRUE) RETURNING id`,
    [`${TAG}-chofer`, `${TAG}-chofer@example.invalid`]
  );
  const d = await pool.query(`INSERT INTO public.driver_data (user_id, vehiculo, cbu) VALUES ($1, 'Moto', '111') RETURNING id`, [rows[0].id]);
  driverId = Number(d.rows[0].id);
  const app = express();
  app.use(express.json());
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.driver_data WHERE id = $1`, [driverId]);
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG} %`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const skip = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return true; } return false; };

test("hoy sale de la misma casilla que administrar choferes", () => {
  const ctx = { rol: "ADMIN", admin: { user_access: true, active: true } };
  const k = (key) => legacyGrants(CATALOG.find((x) => x.key === key), ctx);
  assert.equal(k("usuarios.choferes_cobro"), k("usuarios.choferes"));
  assert.ok(k("usuarios.choferes_cobro"));
});

test("con solo administrar choferes: lo personal sí, lo de cobro no", async (t) => {
  if (skip(t)) return;
  assert.equal(await call("altas", "PUT", `/${driverId}`, { driver: { vehiculo: "Auto" } }), 200);
  assert.equal(await call("altas", "PUT", `/${driverId}`, { driver: { vehiculo: "Auto", CBU: "999" } }), 403);
  assert.equal(await call("altas", "PUT", `/${driverId}/lightdata-username`, { lightdata_username: `${TAG}ld` }), 403);
  assert.equal(await call("altas", "POST", `/${driverId}/aliases`, { lightdata_username: `${TAG}al` }), 403);
  const row = await cbu();
  assert.equal(row.cbu, "111");
  assert.equal(row.vehiculo, "Auto");
  assert.equal(row.lightdata_username, null);
});

test("con el permiso de cobro, sí", async (t) => {
  if (skip(t)) return;
  assert.equal(await call("cobro", "PUT", `/${driverId}`, { driver: { CBU: "999" } }), 200);
  assert.equal(await call("cobro", "PUT", `/${driverId}/lightdata-username`, { lightdata_username: `${TAG}ld` }), 200);
  const row = await cbu();
  assert.equal(row.cbu, "999");
  assert.equal(row.lightdata_username, `${TAG}ld`);
});
