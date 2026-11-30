// Autorización de POST /v2/warehouse/shelves (ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste "POST
// /shelves"): un Picker solo crea en su propio Warehouse; db_access elige
// cualquiera; warehouse_access solo (ADMIN sin db_access ni Picker, o
// DRIVER) no obtiene administración global -- puede crear, pero solo en el
// default, nunca eligiendo. Mismo patrón HTTP real que el resto del módulo.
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

let warehouseA, warehouseB, defaultWarehouseId;
let pickerAToken;
let dbAccessToken;
let warehouseAccessOnlyToken;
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
  const username = `test-shelfcreate-picker-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
     VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [user.rows[0].id, warehouseId]
  );
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearAdmin({ db_access = false, warehouse_access = false } = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-shelfcreate-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,$2,false,$3,false)`, [user.rows[0].id, db_access, warehouse_access]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearDriverConWarehouseAccess() {
  const stamp = Date.now() + Math.random();
  const username = `test-shelfcreate-driver-${stamp}`;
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

  warehouseA = await crearWarehouse(`test-shelfcreate-A-${Date.now()}`);
  warehouseB = await crearWarehouse(`test-shelfcreate-B-${Date.now()}`);
  const defaultRow = await pool.query(`SELECT id::int AS id FROM public.warehouses WHERE active ORDER BY id LIMIT 1`);
  defaultWarehouseId = defaultRow.rows[0].id;

  pickerAToken = await crearPicker(warehouseA);
  dbAccessToken = await crearAdmin({ db_access: true, warehouse_access: false });
  warehouseAccessOnlyToken = await crearAdmin({ db_access: false, warehouse_access: true });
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

async function crear(token, body) {
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves`, { method: "POST", headers: authHeaders(token), body: JSON.stringify(body) });
  const json = await res.json();
  if (json?.shelf?.id) created.shelfIds.push(json.shelf.id);
  return { res, json };
}

test("Picker: crea sin warehouse_id -> cae en SU warehouse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(pickerAToken, { code: "PKA1", name: "Picker sin param" });
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.shelf.warehouse_id, warehouseA);
});

test("Picker: crea con warehouse_id = el SUYO propio -> 201 (no es cruzado)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(pickerAToken, { code: "PKA2", name: "Picker con su propio id", warehouse_id: warehouseA });
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.shelf.warehouse_id, warehouseA);
});

test("Picker: crea con warehouse_id de OTRO Warehouse -> 403, no se crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT count(*)::int AS n FROM public.warehouse_shelves WHERE warehouse_id = $1`, [warehouseB]);
  const { res, json } = await crear(pickerAToken, { code: "PKHACK", name: "Intento cruzado", warehouse_id: warehouseB });
  assert.equal(res.status, 403, JSON.stringify(json));
  const after = await pool.query(`SELECT count(*)::int AS n FROM public.warehouse_shelves WHERE warehouse_id = $1`, [warehouseB]);
  assert.equal(after.rows[0].n, before.rows[0].n, "no se creó ninguna estantería en B");
});

test("ADMIN con db_access (no Picker): crea en CUALQUIER Warehouse explícito", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(dbAccessToken, { code: "DBB1", name: "Sistema en B", warehouse_id: warehouseB });
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.shelf.warehouse_id, warehouseB);
});

test("ADMIN con SOLO warehouse_access (sin db_access, sin perfil Picker): warehouse_id explícito -> 403, no administración global", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(warehouseAccessOnlyToken, { code: "WAHACK", name: "Intento sin db_access", warehouse_id: warehouseB });
  assert.equal(res.status, 403, JSON.stringify(json));
});

// El default es un Warehouse REAL y compartido (hoy, Larrazabal) -- se
// borra la estantería apenas se verifica, en vez de esperar al test.after()
// del archivo: otros archivos de test corren en paralelo y cuentan
// estanterías de ese mismo Warehouse (ver "Compatibilidad: Larrazabal" en
// warehouseReceptionMultiWarehouse.test.js) -- dejarla más tiempo del
// necesario es una carrera real entre archivos, no un bug de producto.
test("ADMIN con SOLO warehouse_access: SIN warehouse_id -> igual puede crear, en el default (compatibilidad)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(warehouseAccessOnlyToken, { code: "WAOK1", name: "Sin elegir, va al default" });
  assert.equal(res.status, 201, JSON.stringify(json));
  assert.equal(json.shelf.warehouse_id, defaultWarehouseId);
  await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = $1`, [json.shelf.id]);
  created.shelfIds = created.shelfIds.filter((sid) => sid !== json.shelf.id);
});

test("DRIVER con warehouse_access: warehouse_id explícito -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(driverWarehouseAccessToken, { code: "DRVHACK", name: "Intento Driver", warehouse_id: warehouseB });
  assert.equal(res.status, 403, JSON.stringify(json));
});

// La casilla de depósito de un chofer se retiró: ya no crea estanterías.
test("DRIVER con warehouse_access: sin warehouse_id -> 403 (la casilla del chofer ya no vale)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await crear(driverWarehouseAccessToken, { code: "DRVOK1", name: "Driver sin elegir" });
  assert.equal(res.status, 403, JSON.stringify(json));
});
