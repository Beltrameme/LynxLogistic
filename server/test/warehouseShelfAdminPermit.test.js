// ABM de estanterías (warehouse_access O db_access) vs recepción (exclusiva
// de Picker, sin aflojar) -- ver informe "LYNX — Multi-Warehouse, Dropoffs,
// Pickers y Estanterías", PR 2, ajuste 1. Mismo patrón HTTP real que
// warehousePickerReceive.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;
let warehouseId;

let dbAccessOnlyToken, warehouseAccessOnlyToken, neitherToken, driverWarehouseAccessToken;

const created = { userIds: [], warehouseIds: [], shelfIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function crearAdmin({ db_access = false, warehouse_access = false } = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-shelfperm-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,$2,false,$3,false)`,
    [userId, db_access, warehouse_access]
  );
  return jwt.sign({ id: userId, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearDriverConWarehouseAccess() {
  const stamp = Date.now() + Math.random();
  const username = `test-shelfperm-driver-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'DRIVER') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.driver_data (user_id, warehouse_access) VALUES ($1, true)`,
    [userId]
  );
  return jwt.sign({ id: userId, username, rol: "DRIVER", active: true }, JWT_SECRET);
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1,'CROSSDOCK',true) RETURNING id`, [`test-shelfperm-wh-${Date.now()}`]);
  warehouseId = w.rows[0].id;
  created.warehouseIds.push(warehouseId);

  dbAccessOnlyToken = await crearAdmin({ db_access: true, warehouse_access: false });
  warehouseAccessOnlyToken = await crearAdmin({ db_access: false, warehouse_access: true });
  neitherToken = await crearAdmin({ db_access: false, warehouse_access: false });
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

test("POST /v2/warehouse/shelves: ADMIN con SOLO db_access (sin warehouse_access) puede crear una estantería", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves`, {
    method: "POST",
    headers: authHeaders(dbAccessOnlyToken),
    body: JSON.stringify({ warehouse_id: warehouseId, code: "DBX1", name: "Test DB Access" }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  created.shelfIds.push(json.shelf.id);
});

test("PUT /v2/warehouse/shelves/:id: ADMIN con SOLO db_access puede editar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const create = await fetch(`${baseUrl}/v2/warehouse/shelves`, {
    method: "POST", headers: authHeaders(dbAccessOnlyToken),
    body: JSON.stringify({ warehouse_id: warehouseId, code: "DBX2", name: "Original" }),
  });
  const { shelf } = await create.json();
  created.shelfIds.push(shelf.id);

  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelf.id}`, {
    method: "PUT", headers: authHeaders(dbAccessOnlyToken),
    body: JSON.stringify({ name: "Editado por db_access" }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.shelf.name, "Editado por db_access");
});

test("GET /v2/warehouse/shelves: ADMIN con SOLO warehouse_access sigue funcionando (compatibilidad, sin cambios)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseId}`, { headers: authHeaders(warehouseAccessOnlyToken) });
  assert.equal(res.status, 200);
});

test("GET /v2/warehouse/shelves: DRIVER con warehouse_access -> 403 (la casilla del chofer se retiró)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves?warehouse_id=${warehouseId}`, { headers: authHeaders(driverWarehouseAccessToken) });
  assert.equal(res.status, 403);
});

test("POST /v2/warehouse/shelves: ADMIN sin db_access NI warehouse_access -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves`, {
    method: "POST", headers: authHeaders(neitherToken),
    body: JSON.stringify({ warehouse_id: warehouseId, code: "NOPE", name: "No debería crearse" }),
  });
  assert.equal(res.status, 403);
});

test("POST /v2/warehouse/receive: db_access NO alcanza para recepcionar (no se afloja el permiso de Picker)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST", headers: authHeaders(dbAccessOnlyToken),
    body: JSON.stringify({ tracking: "123456789" }),
  });
  assert.equal(res.status, 403, "un ADMIN con db_access pero sin perfil Picker sigue sin poder recepcionar");
});

test("GET /v2/warehouse/misplaced: db_access NO alcanza (fuera del alcance del ajuste, sigue exclusivo de warehouse_access)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/misplaced`, { headers: authHeaders(dbAccessOnlyToken) });
  assert.equal(res.status, 403);
});
