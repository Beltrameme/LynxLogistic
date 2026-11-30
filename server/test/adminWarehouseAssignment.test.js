// Asignación de warehouse_id a un admin (POST/PUT /v2/admins) -- exclusivo
// de profile='PICKER', ver informe "LYNX — Multi-Warehouse, Dropoffs,
// Pickers y Estanterías", PR 1. Mismo patrón HTTP real que
// warehouseLabelsPrinting.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const adminRoutes = require("../current/admin");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;
let userAccessToken;
let warehouseId;

const created = { userIds: [], adminDataIds: [], warehouseIds: [], rawUserIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function crearUsuarioSinAdminData(rol = "ADMIN") {
  const stamp = Date.now() + Math.random();
  const username = `test-adminwh-raw-${stamp}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [username, `${username}@test.local`, rol]
  );
  created.rawUserIds.push(rows[0].id);
  return rows[0].id;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const stamp = Date.now() + Math.random();
  const username = `test-adminwh-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,false,true,true,false)`,
    [userId]
  );
  userAccessToken = jwt.sign({ id: userId, username, rol: "ADMIN", active: true }, JWT_SECRET);

  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1,'DROPOFF',true) RETURNING id`, [`test-wh-admin-${stamp}`]);
  warehouseId = w.rows[0].id;
  created.warehouseIds.push(warehouseId);

  const app = express();
  app.use(express.json());
  app.use("/v2/admins", verifyToken, adminRoutes);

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
    if (created.rawUserIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.rawUserIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

test("POST /v2/admins: warehouse_id con profile='PICKER' se persiste", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const targetUserId = await crearUsuarioSinAdminData();

  const res = await fetch(`${baseUrl}/v2/admins`, {
    method: "POST",
    headers: authHeaders(userAccessToken),
    body: JSON.stringify({ userID: targetUserId, db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: "PICKER", warehouse_id: warehouseId }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));

  const row = await pool.query(`SELECT warehouse_id::int AS warehouse_id, profile FROM public.admin_data WHERE id = $1`, [json.adminID]);
  assert.equal(row.rows[0].warehouse_id, warehouseId);
  assert.equal(row.rows[0].profile, "PICKER");
});

// El depósito asignado dejó de ser exclusivo del perfil Picker.
test("POST /v2/admins: warehouse_id con un perfil que no es Picker también se persiste", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const targetUserId = await crearUsuarioSinAdminData();

  const res = await fetch(`${baseUrl}/v2/admins`, {
    method: "POST",
    headers: authHeaders(userAccessToken),
    body: JSON.stringify({ userID: targetUserId, db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, warehouse_id: warehouseId }),
  });
  assert.equal(res.status, 201, await res.text());
  const row = await pool.query(`SELECT warehouse_id::int AS warehouse_id, profile FROM public.admin_data WHERE user_id = $1`, [targetUserId]);
  assert.deepEqual(row.rows[0], { warehouse_id: warehouseId, profile: null });
});

test("POST /v2/admins: warehouse_id inexistente -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const targetUserId = await crearUsuarioSinAdminData();

  const res = await fetch(`${baseUrl}/v2/admins`, {
    method: "POST",
    headers: authHeaders(userAccessToken),
    body: JSON.stringify({ userID: targetUserId, db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: "PICKER", warehouse_id: 999999999 }),
  });
  assert.equal(res.status, 400);
});

test("POST /v2/admins: profile='PICKER' con db_access/user_access/finance_access=true en el payload -> igual se persisten en false", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const targetUserId = await crearUsuarioSinAdminData();

  const res = await fetch(`${baseUrl}/v2/admins`, {
    method: "POST",
    headers: authHeaders(userAccessToken),
    body: JSON.stringify({
      userID: targetUserId, db_access: true, user_access: true, warehouse_access: false, finance_access: true,
      profile: "PICKER", warehouse_id: warehouseId,
    }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));

  const row = await pool.query(`SELECT db_access, user_access, finance_access, warehouse_access FROM public.admin_data WHERE id = $1`, [json.adminID]);
  assert.equal(row.rows[0].db_access, false, "Picker no hereda db_access aunque el payload lo pida");
  assert.equal(row.rows[0].user_access, false, "Picker no hereda user_access aunque el payload lo pida");
  assert.equal(row.rows[0].finance_access, false, "Picker no hereda finance_access aunque el payload lo pida");
  // Casillas congeladas (19-nov): la de depósito tampoco se da al crear; el
  // Picker nuevo opera con un rol de depósito.
  assert.equal(row.rows[0].warehouse_access, false);
});

test("PUT /v2/admins/:id: reasignar warehouse_id de un PICKER ya creado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const targetUserId = await crearUsuarioSinAdminData();
  const create = await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
     VALUES ($1,false,false,true,false,'PICKER',$2) RETURNING id`,
    [targetUserId, warehouseId]
  );
  const adminId = create.rows[0].id;

  const w2 = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ('test-wh-reasignado','CROSSDOCK',true) RETURNING id`);
  const warehouseId2 = w2.rows[0].id;
  created.warehouseIds.push(warehouseId2);

  const res = await fetch(`${baseUrl}/v2/admins/${adminId}`, {
    method: "PUT",
    headers: authHeaders(userAccessToken),
    body: JSON.stringify({ admin: { db_access: false, user_access: false, warehouse_access: true, finance_access: false, profile: "PICKER", warehouse_id: warehouseId2 } }),
  });
  assert.equal(res.status, 200);

  const row = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.admin_data WHERE id = $1`, [adminId]);
  assert.equal(row.rows[0].warehouse_id, warehouseId2);
});
