// ABM de Warehouses (GET/POST/PUT /v2/warehouses, GET /v2/warehouses/:id/
// pickers) -- ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", PR 2. Mismo patrón HTTP real que warehousePickerReceive.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehousesRoutes = require("../current/warehouse/warehouses");
const shelves = require("../current/warehouse/shelfService");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;
let dbAccessToken, userAccessOnlyToken, noCapabilityToken;

const created = { userIds: [], warehouseIds: [], shelfIds: [], deliveryIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function crearAdmin({ db_access = false, user_access = false } = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-whadmin-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,$2,$3,false,false)`,
    [userId, db_access, user_access]
  );
  return jwt.sign({ id: userId, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  dbAccessToken = await crearAdmin({ db_access: true });
  userAccessOnlyToken = await crearAdmin({ user_access: true });
  noCapabilityToken = await crearAdmin({});

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouses", verifyToken, warehousesRoutes);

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
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.shelfIds.length) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [created.shelfIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

test("POST /v2/warehouses: db_access crea un Warehouse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST",
    headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Dropoff Araoz", type: "dropoff", address: "Araoz 123" }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.warehouse.type, "DROPOFF", "normaliza el type a mayúsculas");
  assert.equal(json.warehouse.shelves_count, 0);
  created.warehouseIds.push(json.warehouse.id);
});

test("POST /v2/warehouses: type inválido -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST",
    headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Inválido", type: "ALMACEN" }),
  });
  assert.equal(res.status, 400);
});

test("POST /v2/warehouses: sin db_access -> 403 (user_access solo no alcanza para escribir)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST",
    headers: authHeaders(userAccessOnlyToken),
    body: JSON.stringify({ name: "Test Sin Permiso", type: "CROSSDOCK" }),
  });
  assert.equal(res.status, 403);
});

test("GET /v2/warehouses: db_access Y user_access pueden listar (OR)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res1 = await fetch(`${baseUrl}/v2/warehouses`, { headers: authHeaders(dbAccessToken) });
  assert.equal(res1.status, 200);
  const res2 = await fetch(`${baseUrl}/v2/warehouses`, { headers: authHeaders(userAccessOnlyToken) });
  assert.equal(res2.status, 200);
  const res3 = await fetch(`${baseUrl}/v2/warehouses`, { headers: authHeaders(noCapabilityToken) });
  assert.equal(res3.status, 403);
});

test("PUT /v2/warehouses/:id: editar nombre y tipo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const create = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Editable", type: "CROSSDOCK" }),
  });
  const { warehouse } = await create.json();
  created.warehouseIds.push(warehouse.id);

  const res = await fetch(`${baseUrl}/v2/warehouses/${warehouse.id}`, {
    method: "PUT", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Editado", type: "DROPOFF" }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse.name, "Test Editado");
  assert.equal(json.warehouse.type, "DROPOFF");
});

test("PUT /v2/warehouses/:id: no se puede desactivar con paquetes todavía en sus estanterías", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const create = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Con Paquetes", type: "DROPOFF" }),
  });
  const { warehouse } = await create.json();
  created.warehouseIds.push(warehouse.id);

  const shelf = await shelves.createShelf(pool, { warehouse_id: warehouse.id, code: "WPK" });
  created.shelfIds.push(shelf.id);

  const d = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, localidad, origen) VALUES ('manual','Test','Calle 1','CABA','particular') RETURNING id`
  );
  const deliveryId = d.rows[0].id;
  created.deliveryIds.push(deliveryId);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, ops_status, shelf_id) VALUES ($1,'Pendiente',NOW(),'SHELVED',$2)`,
    [deliveryId, shelf.id]
  );

  const res = await fetch(`${baseUrl}/v2/warehouses/${warehouse.id}`, {
    method: "PUT", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ active: false }),
  });
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.ok(json.blockers.some((b) => b.includes("estanterías")));
});

test("PUT /v2/warehouses/:id: se puede desactivar sin operación pendiente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const create = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Desactivable", type: "DROPOFF" }),
  });
  const { warehouse } = await create.json();
  created.warehouseIds.push(warehouse.id);

  const res = await fetch(`${baseUrl}/v2/warehouses/${warehouse.id}`, {
    method: "PUT", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ active: false }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse.active, false);
});

test("GET /v2/warehouses/:id/pickers: lista admins con profile='PICKER' asignados", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const create = await fetch(`${baseUrl}/v2/warehouses`, {
    method: "POST", headers: authHeaders(dbAccessToken),
    body: JSON.stringify({ name: "Test Con Picker", type: "DROPOFF" }),
  });
  const { warehouse } = await create.json();
  created.warehouseIds.push(warehouse.id);

  const stamp = Date.now() + Math.random();
  const username = `test-picker-list-${stamp}`;
  const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(u.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id) VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [u.rows[0].id, warehouse.id]
  );

  const res = await fetch(`${baseUrl}/v2/warehouses/${warehouse.id}/pickers`, { headers: authHeaders(dbAccessToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.pickers.length, 1);
  assert.equal(json.pickers[0].username, username);
});

test("seguridad: sin token es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses`);
  assert.equal(res.status, 401);
});
