// Quién consulta el Baúl (/v2/baul): solo ADMIN (el picker es un ADMIN con
// warehouse_access). Un DRIVER con warehouse_access (el operario de planta
// que escanea desde el teléfono, ver CAPABILITY_PROFILES en auth/roles.js)
// pasaba requireAdminPermit y veía el Baúl de todos los choferes. Mismo
// patrón HTTP real que warehouseShelfOwnership.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const baulRoutes = require("../current/baul/baul");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

let warehouseId;
let pickerToken;
let driverWarehouseAccessToken;
let someDriverId;

const created = { userIds: [], warehouseIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function crearUsuario(rol) {
  const stamp = Date.now() + Math.random();
  const username = `test-baulaccess-${rol.toLowerCase()}-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x',$3) RETURNING id`, [username, `${username}@test.local`, rol]);
  created.userIds.push(user.rows[0].id);
  return { id: user.rows[0].id, username };
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1,'CROSSDOCK',true) RETURNING id`, [`test-baulaccess-${Date.now()}`]);
  warehouseId = w.rows[0].id;
  created.warehouseIds.push(warehouseId);

  const picker = await crearUsuario("ADMIN");
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
     VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [picker.id, warehouseId]
  );
  pickerToken = jwt.sign({ id: picker.id, username: picker.username, rol: "ADMIN", active: true }, JWT_SECRET);

  const driver = await crearUsuario("DRIVER");
  const dd = await pool.query(`INSERT INTO public.driver_data (user_id, warehouse_access) VALUES ($1, true) RETURNING id`, [driver.id]);
  someDriverId = dd.rows[0].id;
  driverWarehouseAccessToken = jwt.sign({ id: driver.id, username: driver.username, rol: "DRIVER", active: true }, JWT_SECRET);

  const app = express();
  app.use(express.json());
  app.use("/v2/baul", verifyToken, baulRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.userIds.length) {
      await pool.query(`DELETE FROM public.driver_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
      await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
      await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    }
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

test("Baúl: un DRIVER con warehouse_access no consulta el Baúl de nadie (403)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const path of ["/", `/drivers/${someDriverId}`, "/to-return", "/config", "/lookup?qr=123"]) {
    const res = await fetch(`${baseUrl}/v2/baul${path}`, { headers: authHeaders(driverWarehouseAccessToken) });
    assert.equal(res.status, 403, `GET /v2/baul${path} tendría que dar 403 a un DRIVER`);
  }
});

test("Baúl: el picker (ADMIN con warehouse_access) sigue consultando su depósito", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/baul/`, { headers: authHeaders(pickerToken) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
  const det = await fetch(`${baseUrl}/v2/baul/drivers/${someDriverId}`, { headers: authHeaders(pickerToken) });
  assert.equal(det.status, 200);
  // otro depósito por query: el picker tiene uno asignado
  const cross = await fetch(`${baseUrl}/v2/baul/?warehouse_id=${warehouseId + 100000}`, { headers: authHeaders(pickerToken) });
  assert.equal(cross.status, 403);
  // buscar por QR: sin código es 400; otro depósito por query, 403
  assert.equal((await fetch(`${baseUrl}/v2/baul/lookup`, { headers: authHeaders(pickerToken) })).status, 400);
  const crossLookup = await fetch(`${baseUrl}/v2/baul/lookup?delivery_id=1&warehouse_id=${warehouseId + 100000}`, { headers: authHeaders(pickerToken) });
  assert.equal(crossLookup.status, 403);
});
