// /v2/auth/capabilities informa el depósito asignado (auditoría de permisos
// 19-nov-2026, APP-04). Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");

const TAG = `da${Date.now().toString(36)}`;
const ids = {};
let server, base, dbOk = true, warehouseId;

async function admin(name, warehouse) {
  const { rows } = await pool.query(`INSERT INTO public.users (username, email, password, rol, active) VALUES ($1, $2, 'x', 'ADMIN', TRUE) RETURNING id`, [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`]);
  ids[name] = Number(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, warehouse_access, active, profile, warehouse_id) VALUES ($1, TRUE, TRUE, 'PICKER', $2)`, [ids[name], warehouse]);
}
async function caps(name) {
  const token = jwt.sign({ id: ids[name], username: `${TAG}-${name}`, rol: "ADMIN" }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}/v2/auth/capabilities`, { headers: { authorization: `Bearer ${token}` } });
  return res.json();
}

test.before(async () => {
  try { await pool.query("SELECT 1 FROM public.access_roles LIMIT 1"); } catch { dbOk = false; return; }
  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1, 'CROSSDOCK', TRUE) RETURNING id`, [`${TAG} Planta`]);
  warehouseId = Number(w.rows[0].id);
  await admin("con", warehouseId);
  await admin("sin", null);
  const app = express();
  app.use(express.json());
  app.use("/v2/auth", require("../auth/auth"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
    await pool.query(`DELETE FROM public.warehouses WHERE id = $1`, [warehouseId]);
  }
  await pool.end();
});

test("con depósito asignado lo informa; sin depósito, null", async (t) => {
  if (!dbOk) return t.skip("sin base de datos disponible");
  assert.deepEqual((await caps("con")).assigned_warehouse, { id: warehouseId, name: `${TAG} Planta`, active: true });
  assert.equal((await caps("sin")).assigned_warehouse, null);
});
