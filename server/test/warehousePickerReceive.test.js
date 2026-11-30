// Recepción física y reubicación en estantería (POST /v2/warehouse/receive,
// PUT /v2/warehouse/deliveries/:id/shelf) exigen perfil Picker con Warehouse
// asignado -- ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", PR 1. Mismo patrón HTTP real que warehouseLabelsPrinting.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");
const shelves = require("../current/warehouse/shelfService");
const ops = require("../current/delivery/opsService");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

let warehouseA, warehouseB;
let shelfA1, shelfA2, shelfB1;
let pickerToken, pickerNoWarehouseToken, pickerInactiveWarehouseToken, pickerBToken;
let coordinadorToken, driverToken;

const created = { deliveryIds: [], userIds: [], warehouseIds: [], shelfIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

// Date.now() + offset chico no alcanza bajo ejecución concurrente entre
// archivos de test (colisión real confirmada contra deliveries_tracking_key,
// validación final PR 5) -- se agrega entropía real, formato solo-dígitos
// (/^\d+$/, como exige /receive).
function uniqueTracking() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}

async function crearAdmin({ profile = null, warehouse_access = false, warehouse_id = null } = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-picker-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
     VALUES ($1,false,false,$2,false,$3,$4)`,
    [userId, warehouse_access, profile, warehouse_id]
  );
  return jwt.sign({ id: userId, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearWarehouse({ active = true, type = "DROPOFF" } = {}) {
  const stamp = Date.now() + Math.random();
  const { rows } = await pool.query(
    `INSERT INTO public.warehouses (name, type, active) VALUES ($1, $2, $3) RETURNING id`,
    [`test-wh-${stamp}`, type, active]
  );
  created.warehouseIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDeliveryEntered({ tracking }) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen)
     VALUES ('manual', 'Picker Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular') RETURNING id`,
    [tracking]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  // geo_status='resolved' a propósito: evita que receive() salga a reconsultar
  // a Mercado Libre (default real de la columna es 'pending').
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1, 'Pendiente', NOW(), 'resolved')`,
    [id]
  );
  return id;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  warehouseA = await crearWarehouse({ active: true });
  warehouseB = await crearWarehouse({ active: true });
  const inactiveWarehouse = await crearWarehouse({ active: false });

  shelfA1 = (await shelves.createShelf(pool, { warehouse_id: warehouseA, code: "A1" })).id;
  shelfA2 = (await shelves.createShelf(pool, { warehouse_id: warehouseA, code: "A2" })).id;
  shelfB1 = (await shelves.createShelf(pool, { warehouse_id: warehouseB, code: "B1" })).id;
  created.shelfIds.push(shelfA1, shelfA2, shelfB1);
  // El sorteo por CP cae en "Sin clasificar" cuando no hay CP mapeado (caso
  // de este fixture) -- cada warehouse necesita una estantería así.
  await pool.query(`UPDATE public.warehouse_shelves SET unclassified = true WHERE id = ANY($1::int[])`, [[shelfA1, shelfB1]]);

  pickerToken = await crearAdmin({ profile: "PICKER", warehouse_access: true, warehouse_id: warehouseA });
  pickerBToken = await crearAdmin({ profile: "PICKER", warehouse_access: true, warehouse_id: warehouseB });
  pickerNoWarehouseToken = await crearAdmin({ profile: "PICKER", warehouse_access: true, warehouse_id: null });
  pickerInactiveWarehouseToken = await crearAdmin({ profile: "PICKER", warehouse_access: true, warehouse_id: inactiveWarehouse });
  // Mismo escenario que ya pasaba la validación ANTERIOR (warehouse_access
  // solo): un Coordinador con la capacidad booleana, sin ser Picker.
  coordinadorToken = await crearAdmin({ profile: "COORDINADOR", warehouse_access: true, warehouse_id: null });
  driverToken = jwt.sign({ id: 999999, username: "driver-test", rol: "DRIVER", active: true }, JWT_SECRET);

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
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.shelfIds.length) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [created.shelfIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

test("POST /v2/warehouse/receive: Picker con Warehouse activo recibe en SU Warehouse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const id = await crearDeliveryEntered({ tracking });

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));

  const shelf = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.warehouse_shelves WHERE id = $1`, [json.shelf.id]);
  assert.equal(shelf.rows[0].warehouse_id, warehouseA, "el bulto quedó estanteado en el Warehouse del Picker, no en un default");
});

test("POST /v2/warehouse/receive: DRIVER nunca puede recepcionar, aunque conozca la URL", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered({ tracking });

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(driverToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  assert.equal(res.status, 403);
});

test("POST /v2/warehouse/receive: ADMIN con warehouse_access=true pero sin perfil PICKER -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered({ tracking });

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(coordinadorToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  assert.equal(res.status, 403);
});

test("POST /v2/warehouse/receive: Picker sin Warehouse asignado -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered({ tracking });

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(pickerNoWarehouseToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  assert.equal(res.status, 400);
});

test("POST /v2/warehouse/receive: Picker con Warehouse inactivo -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered({ tracking });

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(pickerInactiveWarehouseToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  assert.equal(res.status, 400);
});

test("PUT /v2/warehouse/deliveries/:id/shelf: Picker mueve dentro de SU Warehouse -> 200", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered({ tracking: uniqueTracking() });
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'SHELVED', shelf_id = $2 WHERE delivery_id = $1`, [id, shelfA1]);

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/shelf`, {
    method: "PUT",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ shelf_id: shelfA2 }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.shelf.id, shelfA2);
});

test("PUT /v2/warehouse/deliveries/:id/shelf: Picker NO puede mover a una estantería de OTRO Warehouse -> 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDeliveryEntered({ tracking: uniqueTracking() });
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'SHELVED', shelf_id = $2 WHERE delivery_id = $1`, [id, shelfA1]);

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/shelf`, {
    method: "PUT",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ shelf_id: shelfB1 }),
  });
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
});

// --- Custodia real en moveToShelf (ver auditoría previa a PR 6, PR 5.1):
// hasta esta corrección solo se validaba la estantería DESTINO, nunca que
// el bulto estuviera bajo custodia del Warehouse del Picker que lo mueve.

test("PUT /v2/warehouse/deliveries/:id/shelf: Picker NO puede reubicar un bulto bajo custodia de OTRO Warehouse -> 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const id = await crearDeliveryEntered({ tracking });
  // Recibido y estanteado de verdad en B (custodia real ahí), nunca colectado.
  const recvRes = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(pickerBToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  assert.equal(recvRes.status, 200, JSON.stringify(await recvRes.json()));
  assert.equal(await ops.currentCustodyWarehouseId(pool, id), warehouseB);

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/shelf`, {
    method: "PUT",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ shelf_id: shelfA2 }),
  });
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /custodia de otro Warehouse/);

  // No se movió: la custodia real sigue siendo B, nunca "teletransportado" a A.
  assert.equal(await ops.currentCustodyWarehouseId(pool, id), warehouseB);
});

test("PUT /v2/warehouse/deliveries/:id/shelf: custodia nula SIN el caso legacy reconocido (ARRIVED_WAREHOUSE sin historial) -> 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const id = await crearDeliveryEntered({ tracking });
  // Nunca pasó por receive(): ARRIVED_WAREHOUSE a mano, sin ningún evento en
  // delivery_ops_events -- currentCustodyWarehouseId() no tiene de dónde
  // derivar un Warehouse real. No es el caso legacy reconocido (ese es
  // SHELVED sin estantería, no ARRIVED_WAREHOUSE sin historial).
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE', shelf_id = NULL WHERE delivery_id = $1`, [id]);
  assert.equal(await ops.currentCustodyWarehouseId(pool, id), null);

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/shelf`, {
    method: "PUT",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ shelf_id: shelfA1 }),
  });
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /no tiene custodia registrada/);
});

test("PUT /v2/warehouse/deliveries/:id/shelf: caso legacy reconocido (SHELVED sin estantería viva) SÍ se puede reubicar -- repara el dato viejo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const id = await crearDeliveryEntered({ tracking });
  const recvRes = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ tracking }),
  });
  assert.equal(recvRes.status, 200, JSON.stringify(await recvRes.json()));
  // Simula el dato viejo real ya documentado en receive(): SHELVED pero sin
  // shelf_id vivo (se perdió la referencia a la estantería).
  await pool.query(`UPDATE public.delivery_status SET shelf_id = NULL WHERE delivery_id = $1`, [id]);
  assert.equal(await ops.currentCustodyWarehouseId(pool, id), null, "custodia nula por el dato viejo, no por falta de recepción");

  const res = await fetch(`${baseUrl}/v2/warehouse/deliveries/${id}/shelf`, {
    method: "PUT",
    headers: { ...authHeaders(pickerToken), "Content-Type": "application/json" },
    body: JSON.stringify({ shelf_id: shelfA2 }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.shelf.id, shelfA2);
});

test("seguridad: sin token es rechazado en /receive", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tracking: "123" }),
  });
  assert.equal(res.status, 401);
});
