// Aislamiento de estantería por :id entre Warehouses (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste "aislamiento
// completo de estanterías entre Warehouses"): lectura, modificación,
// eliminación, asignación de zonas y consulta de Deliveries sobre una
// estantería de OTRO Warehouse. Mismo patrón HTTP real que el resto del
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
let shelfA, shelfB;
let pickerAToken;
let dbAccessToken;
let driverWarehouseAccessToken;

const created = { userIds: [], warehouseIds: [], shelfIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function crearWarehouse(name) {
  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1,'DROPOFF',true) RETURNING id`, [name]);
  created.warehouseIds.push(w.rows[0].id);
  return w.rows[0].id;
}

async function crearPicker(warehouseId) {
  const stamp = Date.now() + Math.random();
  const username = `test-shelfown-picker-${stamp}`;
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
  const username = `test-shelfown-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,true,false,false,false)`, [user.rows[0].id]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearDriverConWarehouseAccess() {
  const stamp = Date.now() + Math.random();
  const username = `test-shelfown-driver-${stamp}`;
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

  warehouseA = await crearWarehouse(`test-shelfown-A-${Date.now()}`);
  warehouseB = await crearWarehouse(`test-shelfown-B-${Date.now()}`);
  shelfA = (await shelves.createShelf(pool, { warehouse_id: warehouseA, code: "OWNA" })).id;
  shelfB = (await shelves.createShelf(pool, { warehouse_id: warehouseB, code: "OWNB" })).id;
  created.shelfIds.push(shelfA, shelfB);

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

// --- Lectura ---

test("GET /shelves/:id/postal-codes: Picker de A leyendo una estantería de B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}/postal-codes`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
});

test("GET /shelves/:id/label: Picker de A leyendo la etiqueta de una estantería de B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}/label`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
});

// --- Consulta de Deliveries ---

test("GET /shelves/:id/deliveries: Picker de A consultando contenido de una estantería de B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}/deliveries`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
});

// --- Modificación ---

test("PUT /shelves/:id: Picker de A editando una estantería de B -> 403, sin cambios", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}`, {
    method: "PUT", headers: authHeaders(pickerAToken), body: JSON.stringify({ name: "Hackeado" }),
  });
  assert.equal(res.status, 403);
  const row = await pool.query(`SELECT name FROM public.warehouse_shelves WHERE id = $1`, [shelfB]);
  assert.notEqual(row.rows[0].name, "Hackeado");
});

test("PUT /shelves/:id/postal-codes: Picker de A reemplazando el mapa de una estantería de B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}/postal-codes`, {
    method: "PUT", headers: authHeaders(pickerAToken), body: JSON.stringify({ codes: "1704" }),
  });
  assert.equal(res.status, 403);
});

// --- Asignación de zonas ---

test("PUT /shelves/:id/zones: Picker de A vinculando zonas a una estantería de B -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}/zones`, {
    method: "PUT", headers: authHeaders(pickerAToken), body: JSON.stringify({ zone_ids: [] }),
  });
  assert.equal(res.status, 403);
});

// --- Eliminación ---

test("DELETE /shelves/:id: Picker de A borrando una estantería de B -> 403, no se borra", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}`, { method: "DELETE", headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 403);
  const row = await pool.query(`SELECT 1 FROM public.warehouse_shelves WHERE id = $1`, [shelfB]);
  assert.equal(row.rows.length, 1, "la estantería de B sigue existiendo");
});

// --- Sanity: su propia estantería sigue funcionando ---

test("GET /shelves/:id/postal-codes: Picker de A leyendo SU PROPIA estantería -> 200 (no es cruzado)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfA}/postal-codes`, { headers: authHeaders(pickerAToken) });
  assert.equal(res.status, 200);
});

test("PUT /shelves/:id: Picker de A editando SU PROPIA estantería -> 200", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfA}`, {
    method: "PUT", headers: authHeaders(pickerAToken), body: JSON.stringify({ name: "Editada por su dueño" }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.shelf.name, "Editada por su dueño");
});

// --- ADMIN con db_access (no Picker): sin restricción, cualquier Warehouse ---

test("PUT /shelves/:id: ADMIN con db_access (sin perfil Picker) puede editar una estantería de CUALQUIER Warehouse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const resA = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfA}`, {
    method: "PUT", headers: authHeaders(dbAccessToken), body: JSON.stringify({ name: "Editada por Sistema (A)" }),
  });
  assert.equal(resA.status, 200);
  const resB = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfB}`, {
    method: "PUT", headers: authHeaders(dbAccessToken), body: JSON.stringify({ name: "Editada por Sistema (B)" }),
  });
  assert.equal(resB.status, 200);
});

// --- DRIVER: nunca acceso cruzado a estanterías ajenas por :id ---

test("GET /shelves/:id/deliveries: DRIVER con warehouse_access no puede leer una estantería de un Warehouse que no es el default", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves/${shelfA}/deliveries`, { headers: authHeaders(driverWarehouseAccessToken) });
  assert.equal(res.status, 403, "warehouseA no es el default global, un DRIVER no debería poder leerlo por id");
});
