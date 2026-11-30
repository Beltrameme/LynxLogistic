// Colecta desde Dropoffs (ver informe "LYNX — Multi-Warehouse, Dropoffs,
// Pickers y Estanterías", PR 4): circuito completo ENTERED → ARRIVED_WAREHOUSE
// (DROPOFF) → COLLECTED → ARRIVED_WAREHOUSE (CROSSDOCK) → SHELVED, con
// trazabilidad conservada, y los negativos pedidos (colecta desde un
// Crossdock, Warehouse incorrecto, Driver no autorizado, sin custodia
// válida, doble colecta). HTTP real contra warehouse.js + routes.js, mismo
// patrón que el resto de la suite.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");
const routeRoutes = require("../current/routes/routes");

const JWT_SECRET = process.env.JWT_SECRET;
// Una ruta solo se inicia el día de scheduled_date (ver routeTransitionError
// en routeService.js) -- siempre "hoy", nunca una fecha fija.
const TODAY = new Date().toISOString().slice(0, 10);

let dbAvailable = true;
let server;
let baseUrl;

let dropoffA, dropoffC, crossdockB;
let adminDbAccessToken;
let pickerAToken, pickerBToken;
let driverId, driverToken;
let otherDriverId, otherDriverToken;

const created = { deliveryIds: [], userIds: [], warehouseIds: [], shelfIds: [], routeIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}
function jsonHeaders(token) { return authHeaders(token); }

// Date.now() + offset chico no alcanza bajo ejecución concurrente entre
// archivos de test (colisión real confirmada contra deliveries_tracking_key,
// validación final PR 5) -- se agrega entropía real, formato solo-dígitos
// (/^\d+$/, como exige /receive).
function uniqueTracking() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}

// Los Dropoff de este archivo son origen legítimo de colectas de principio
// a fin (no es lo que testea acá) -- se geolocalizan siempre para no pisar
// el gate de geolocalización agregado en el cierre de PR 6 (ver
// routeMixedPickupStops.test.js, que sí lo prueba a propósito).
async function crearWarehouse(name, type) {
  const geo = type === "DROPOFF" ? { address: `${name} 100, CABA`, latitude: -34.6, longitude: -58.45 } : { address: null, latitude: null, longitude: null };
  const w = await pool.query(
    `INSERT INTO public.warehouses (name, type, active, address, latitude, longitude) VALUES ($1,$2,true,$3,$4,$5) RETURNING id`,
    [name, type, geo.address, geo.latitude, geo.longitude]
  );
  created.warehouseIds.push(w.rows[0].id);
  return w.rows[0].id;
}

async function crearShelfSinClasificar(warehouseId, code) {
  const shelves = require("../current/warehouse/shelfService");
  const shelf = await shelves.createShelf(pool, { warehouse_id: warehouseId, code });
  created.shelfIds.push(shelf.id);
  await pool.query(`UPDATE public.warehouse_shelves SET unclassified = true WHERE id = $1`, [shelf.id]);
  return shelf.id;
}

async function crearPicker(warehouseId) {
  const stamp = Date.now() + Math.random();
  const username = `test-dropoff-picker-${stamp}`;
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
  const username = `test-dropoff-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,true,false,false,false)`, [user.rows[0].id]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}

async function crearDriver() {
  const stamp = Date.now() + Math.random();
  const username = `test-dropoff-driver-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  const dd = await pool.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user.rows[0].id]);
  const token = jwt.sign({ id: user.rows[0].id, username, rol: "DRIVER", active: true }, JWT_SECRET);
  return { driverId: dd.rows[0].id, token };
}

async function crearDeliveryEntered(tracking, storeId = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen, store_id)
     VALUES ('manual', 'Dropoff Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular', $2) RETURNING id`,
    [tracking, storeId]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1, 'Pendiente', NOW(), 'resolved')`,
    [id]
  );
  return id;
}

async function recibirEn(token, tracking) {
  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: jsonHeaders(token), body: JSON.stringify({ tracking }) });
  const json = await res.json();
  if (res.status !== 200) throw new Error(`receive falló: ${JSON.stringify(json)}`);
  return json;
}

async function eventosDe(deliveryId) {
  const { rows } = await pool.query(
    `SELECT to_status, warehouse_id::int AS warehouse_id, actor, route_id::int AS route_id, route_stop_id::int AS route_stop_id, at
       FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY at, id`,
    [deliveryId]
  );
  return rows;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  dropoffA = await crearWarehouse(`test-dropoff-A-${Date.now()}`, "DROPOFF");
  dropoffC = await crearWarehouse(`test-dropoff-C-${Date.now()}`, "DROPOFF");
  crossdockB = await crearWarehouse(`test-crossdock-B-${Date.now()}`, "CROSSDOCK");
  await crearShelfSinClasificar(dropoffA, "DPA");
  await crearShelfSinClasificar(dropoffC, "DPC");
  await crearShelfSinClasificar(crossdockB, "CDB");

  pickerAToken = await crearPicker(dropoffA);
  pickerBToken = await crearPicker(crossdockB);
  adminDbAccessToken = await crearAdminDbAccess();
  const d1 = await crearDriver(); driverId = d1.driverId; driverToken = d1.token;
  const d2 = await crearDriver(); otherDriverId = d2.driverId; otherDriverToken = d2.token;

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouse", verifyToken, warehouseRoutes);
  app.use("/v2/routes", verifyToken, routeRoutes.createRouter({ pool }));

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
    if (created.routeIds.length) {
      await pool.query(`DELETE FROM public.route_stop_deliveries WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = ANY($1::int[]))`, [created.routeIds]);
      await pool.query(`DELETE FROM public.routes WHERE id = ANY($1::int[])`, [created.routeIds]);
    }
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.shelfIds.length) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [created.shelfIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    await pool.end();
  }
});

// Arma una ruta PICKUP con una sola parada de origen Dropoff, asigna el
// chofer dado y la deja IN_PROGRESS, lista para marcar llegada y resultado.
async function armarRutaDesdeDropoff(warehouseId, drvId, drvToken) {
  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: jsonHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: warehouseId }] }),
  });
  const createJson = await createRes.json();
  if (createRes.status !== 201) throw new Error(`crear ruta falló: ${JSON.stringify(createJson)}`);
  const routeId = createJson.route.id;
  created.routeIds.push(routeId);
  const stopId = createJson.route.stops[0].id;

  await fetch(`${baseUrl}/v2/routes/${routeId}/driver`, { method: "PUT", headers: jsonHeaders(adminDbAccessToken), body: JSON.stringify({ driver_id: drvId }) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/status`, { method: "PUT", headers: jsonHeaders(adminDbAccessToken), body: JSON.stringify({ status: "ASSIGNED" }) });
  // Etapa 1 de colectas: ahora hace falta confirmar antes de poder arrancar.
  const confirmRes = await fetch(`${baseUrl}/v2/routes/${routeId}/confirmation`, { method: "PUT", headers: jsonHeaders(drvToken), body: JSON.stringify({ response: "ACCEPTED" }) });
  if (confirmRes.status !== 200) throw new Error(`confirmar ruta falló: ${JSON.stringify(await confirmRes.json())}`);
  const startRes = await fetch(`${baseUrl}/v2/routes/${routeId}/start`, { method: "PUT", headers: jsonHeaders(drvToken) });
  if (startRes.status !== 200) throw new Error(`iniciar ruta falló: ${JSON.stringify(await startRes.json())}`);
  const arriveRes = await fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/arrive`, { method: "PUT", headers: jsonHeaders(drvToken) });
  if (arriveRes.status !== 200) throw new Error(`marcar llegada falló: ${JSON.stringify(await arriveRes.json())}`);

  return { routeId, stopId };
}

async function registrarOutcome(routeId, stopId, deliveryId, outcome, token) {
  return fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/outcomes`, {
    method: "POST", headers: jsonHeaders(token), body: JSON.stringify({ delivery_id: deliveryId, outcome }),
  });
}

// --- Circuito completo ---

test("Circuito completo: ENTERED → ARRIVED_WAREHOUSE(DROPOFF) → COLLECTED → ARRIVED_WAREHOUSE(CROSSDOCK) → SHELVED", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  // 1) recepción en el Dropoff
  const recv1 = await recibirEn(pickerAToken, tracking);
  assert.deepEqual(recv1.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);

  let dstat = await pool.query(`SELECT ops_status, shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "SHELVED");
  assert.ok(dstat.rows[0].shelf_id, "quedó estanteado en el Dropoff");

  // 2) colecta del Driver desde el Dropoff
  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffA, driverId, driverToken);
  const outcomeRes = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", driverToken);
  const outcomeJson = await outcomeRes.json();
  assert.equal(outcomeRes.status, 200, JSON.stringify(outcomeJson));

  dstat = await pool.query(`SELECT ops_status, shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "COLLECTED");
  assert.equal(dstat.rows[0].shelf_id, null, "punto 7: se liberó la ubicación física del Dropoff");

  // 3) recepción posterior en el Crossdock -- sin que el Driver haya elegido destino
  const recv2 = await recibirEn(pickerBToken, tracking);
  assert.deepEqual(recv2.ops.transitions, ["ARRIVED_WAREHOUSE", "SHELVED"]);

  dstat = await pool.query(`SELECT ops_status, shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "SHELVED");

  // 4) trazabilidad completa, sin eventos pisados
  const eventos = await eventosDe(deliveryId);
  const porEstado = eventos.map((e) => e.to_status);
  assert.deepEqual(porEstado, ["ARRIVED_WAREHOUSE", "SHELVED", "COLLECTED", "ARRIVED_WAREHOUSE", "SHELVED"]);
  assert.equal(eventos[0].warehouse_id, dropoffA, "primer ARRIVED_WAREHOUSE: el Dropoff");
  assert.equal(eventos[1].warehouse_id, dropoffA);
  assert.equal(eventos[2].to_status, "COLLECTED");
  assert.equal(eventos[2].actor, (jwt.decode(driverToken)).username);
  assert.equal(eventos[2].route_id, routeId);
  assert.equal(eventos[2].route_stop_id, stopId);
  assert.ok(eventos[2].at, "timestamp presente");
  assert.equal(eventos[3].warehouse_id, crossdockB, "segundo ARRIVED_WAREHOUSE: el Crossdock, no el Dropoff");
  assert.equal(eventos[4].warehouse_id, crossdockB);
});

// --- Negativo: colecta desde un Crossdock (no DROPOFF) como origen ---

test("Negativo: una parada PICKUP con origen un Warehouse CROSSDOCK se rechaza al crearla", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: jsonHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: crossdockB }] }),
  });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /DROPOFF/);
});

// --- Negativo: Warehouse incorrecto (custodia en A, parada apunta a C) ---

test("Negativo: Delivery bajo custodia del Dropoff A, parada de colecta apunta al Dropoff C -> 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking);
  const deliveryId = (await pool.query(`SELECT id FROM public.deliveries WHERE tracking = $1`, [tracking])).rows[0].id;

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffC, driverId, driverToken);
  const res = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", driverToken);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /custodia/);

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "SHELVED", "sigue en el Dropoff A, no se movió");
});

// --- Negativo: Driver no autorizado ---

test("Negativo: un Driver NO asignado a la ruta no puede registrar la colecta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking);
  const deliveryId = (await pool.query(`SELECT id FROM public.deliveries WHERE tracking = $1`, [tracking])).rows[0].id;

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffA, driverId, driverToken);
  const res = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", otherDriverToken);
  assert.equal(res.status, 403);

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "SHELVED", "no se tocó");
});

// --- Negativo: paquete sin custodia válida (nunca recibido en ningún Warehouse) ---

test("Negativo: un Delivery ENTERED (nunca recepcionado) no se puede colectar desde un Dropoff", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffA, driverId, driverToken);
  const res = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", driverToken);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "ENTERED");
});

// --- Negativo: doble colecta ---

test("Negativo: doble colecta del mismo Delivery en la misma parada -> la segunda se rechaza", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking);
  const deliveryId = (await pool.query(`SELECT id FROM public.deliveries WHERE tracking = $1`, [tracking])).rows[0].id;

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffA, driverId, driverToken);
  const first = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", driverToken);
  assert.equal(first.status, 200);

  const countAfterFirst = (await eventosDe(deliveryId)).length;
  const second = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", driverToken);
  assert.notEqual(second.status, 200, "la segunda colecta no puede volver a procesarse");

  const countAfterSecond = (await eventosDe(deliveryId)).length;
  assert.equal(countAfterSecond, countAfterFirst, "no se generó un segundo evento COLLECTED");
});

// --- Positivo: Store-origin sigue intacto ---

test("Compatibilidad: una colecta de Store sigue funcionando exactamente igual que antes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeRow = await pool.query(`SELECT id FROM public.store_data LIMIT 1`);
  if (!storeRow.rows.length) return t.skip("no hay ninguna store_data en este entorno");
  const storeId = storeRow.rows[0].id;

  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking, storeId);

  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: jsonHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", store_id: storeId }] }),
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createJson));
  const routeId = createJson.route.id;
  created.routeIds.push(routeId);
  const stopId = createJson.route.stops[0].id;
  assert.equal(createJson.route.stops[0].store_id, storeId);
  assert.equal(createJson.route.stops[0].warehouse_id, null, "una parada Store queda con warehouse_id en null, simétrico a store_id en una parada Dropoff");

  await fetch(`${baseUrl}/v2/routes/${routeId}/driver`, { method: "PUT", headers: jsonHeaders(adminDbAccessToken), body: JSON.stringify({ driver_id: driverId }) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/status`, { method: "PUT", headers: jsonHeaders(adminDbAccessToken), body: JSON.stringify({ status: "ASSIGNED" }) });
  // Etapa 1 de colectas: ahora hace falta confirmar antes de poder arrancar.
  await fetch(`${baseUrl}/v2/routes/${routeId}/confirmation`, { method: "PUT", headers: jsonHeaders(driverToken), body: JSON.stringify({ response: "ACCEPTED" }) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/start`, { method: "PUT", headers: jsonHeaders(driverToken) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/arrive`, { method: "PUT", headers: jsonHeaders(driverToken) });

  const res = await registrarOutcome(routeId, stopId, deliveryId, "COLLECTED", driverToken);
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "COLLECTED");
});
