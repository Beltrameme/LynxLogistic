// Aislamiento de Warehouse en /shelves, /shelf-for y /misplaced (ver
// informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 3,
// ajuste de seguridad "Aislamiento de Warehouse en endpoints de consulta"):
// un Picker nunca puede leer OTRO Warehouse cambiando ?warehouse_id=; un
// ADMIN con db_access sigue pudiendo pedir cualquiera explícito; un DRIVER
// nunca elige por query. Mismo patrón HTTP real que los demás archivos del
// módulo.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");
const shelves = require("../current/warehouse/shelfService");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

let warehouseA, warehouseB;
let pickerAToken;
let dbAccessToken;
let driverWarehouseAccessToken;

const created = { userIds: [], warehouseIds: [], shelfIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function crearWarehouse(name) {
  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1,'DROPOFF',true) RETURNING id`, [name]);
  created.warehouseIds.push(w.rows[0].id);
  return w.rows[0].id;
}

async function crearPicker(warehouseId) {
  const stamp = Date.now() + Math.random();
  const username = `test-isolation-picker-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
     VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [user.rows[0].id, warehouseId]
  );
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearAdminDbAccess() {
  const stamp = Date.now() + Math.random();
  const username = `test-isolation-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,true,false,false,false)`, [user.rows[0].id]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearDriverConWarehouseAccess() {
  const stamp = Date.now() + Math.random();
  const username = `test-isolation-driver-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.driver_data (user_id, warehouse_access) VALUES ($1, true)`, [user.rows[0].id]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "DRIVER", active: true }, JWT_SECRET);
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  warehouseA = await crearWarehouse(`test-isolation-A-${Date.now()}`);
  warehouseB = await crearWarehouse(`test-isolation-B-${Date.now()}`);
  const shelfB = await shelves.createShelf(pool, { warehouse_id: warehouseB, code: "ISOB" });
  created.shelfIds.push(shelfB.id);

  pickerAToken = await crearPicker(warehouseA);
  dbAccessToken = await crearAdminDbAccess();
  driverWarehouseAccessToken = await crearDriverConWarehouseAccess();

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouse", verifyToken, warehouseRoutes);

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
    if (created.shelfIds.length) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [created.shelfIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

// Regla 1: Picker SIEMPRE su propio Warehouse; otro explícito -> 403.
test("GET /shelves?warehouse_id=<otro>: Picker de A pidiendo B -> 403 (acceso cruzado)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseB}`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
});

test("GET /shelf-for/:cp?warehouse_id=<otro>: Picker de A pidiendo B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelf-for/1704?warehouse_id=${warehouseB}`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
});

test("GET /misplaced?warehouse_id=<otro>: Picker de A pidiendo B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/misplaced?warehouse_id=${warehouseB}`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
});

test("GET /shelves?warehouse_id=<el suyo propio>: Picker de A pidiendo A -> 200 (no es cruzado)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseA}`, { headers: authHeaders(pickerAToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse_id, warehouseA);
});

test("GET /shelves sin query: Picker de A recibe A sin necesidad de pedirlo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves`, { headers: authHeaders(pickerAToken) });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.warehouse_id, warehouseA);
});

// Regla 2: ADMIN con db_access (no Picker) sigue pudiendo pedir cualquier Warehouse explícito.
test("GET /shelves?warehouse_id=<cualquiera>: ADMIN con db_access (no Picker) sigue funcionando sin restricción", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const resA = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseA}`, { headers: authHeaders(dbAccessToken) });
  assert.equal(resA.status, 200);
  const resB = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseB}`, { headers: authHeaders(dbAccessToken) });
  const jsonB = await resB.json();
  assert.equal(resB.status, 200, JSON.stringify(jsonB));
  assert.equal(jsonB.warehouse_id, warehouseB);
});

// Regla 3: un DRIVER no ve estanterías de ningún depósito, con o sin la
// casilla vieja (driver_data.warehouse_access ya no da nada).
test("GET /shelves: DRIVER con warehouse_access -> 403, con o sin ?warehouse_id=", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const resDefault = await fetch(`${baseUrl}/v2/warehouse/shelves`, { headers: authHeaders(driverWarehouseAccessToken) });
  assert.equal(resDefault.status, 403);
  const resWithParam = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseB}`, { headers: authHeaders(driverWarehouseAccessToken) });
  assert.equal(resWithParam.status, 403);
});
