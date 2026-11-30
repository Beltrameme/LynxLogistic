// Invariantes de custodia física para la colecta desde Dropoffs (ver informe
// "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajustes
// "Custodia física actual", "Protección central de transiciones" y
// "Recepción posterior"). El circuito completo, el doble-colecta y la
// compatibilidad con Store ya están cubiertos en routeDropoffCollection.test.js
// y warehouseReceptionMultiWarehouse.test.js -- no se duplican acá.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");
const routeRoutes = require("../current/routes/routes");
const ops = require("../current/delivery/opsService");
const shelves = require("../current/warehouse/shelfService");

const JWT_SECRET = process.env.JWT_SECRET;
const TODAY = new Date().toISOString().slice(0, 10);

let dbAvailable = true;
let server;
let baseUrl;

let dropoffA, crossdockB;
let adminDbAccessToken;
let pickerAToken, pickerBToken;
let driverId, driverToken;

const created = { deliveryIds: [], userIds: [], warehouseIds: [], shelfIds: [], routeIds: [] };

function authHeaders(token) { return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }; }

// Date.now() + offset chico no alcanza bajo ejecución concurrente entre
// archivos de test (colisión real confirmada contra deliveries_tracking_key,
// validación final PR 5) -- se agrega entropía real, formato solo-dígitos
// (/^\d+$/, como exige /receive).
function uniqueTracking() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}

// Los Dropoff de este archivo son origen legítimo de colectas (custodia,
// no geolocalización) -- se geolocalizan siempre para no pisar el gate
// agregado en el cierre de PR 6 (ver routeMixedPickupStops.test.js).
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
  const shelf = await shelves.createShelf(pool, { warehouse_id: warehouseId, code });
  created.shelfIds.push(shelf.id);
  await pool.query(`UPDATE public.warehouse_shelves SET unclassified = true WHERE id = $1`, [shelf.id]);
  return shelf.id;
}
async function crearPicker(warehouseId) {
  const stamp = Date.now() + Math.random();
  const username = `test-custody-picker-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id) VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [user.rows[0].id, warehouseId]
  );
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}
async function crearAdminDbAccess() {
  const stamp = Date.now() + Math.random();
  const username = `test-custody-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,true,false,false,false)`, [user.rows[0].id]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}
async function crearDriver() {
  const stamp = Date.now() + Math.random();
  const username = `test-custody-driver-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  const dd = await pool.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user.rows[0].id]);
  return { driverId: dd.rows[0].id, token: jwt.sign({ id: user.rows[0].id, username, rol: "DRIVER", active: true }, JWT_SECRET) };
}
async function crearDeliveryEntered(tracking) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen)
     VALUES ('manual', 'Custody Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular') RETURNING id`,
    [tracking]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1, 'Pendiente', NOW(), 'resolved')`, [id]);
  return id;
}
async function recibirEn(token, tracking) {
  return fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(token), body: JSON.stringify({ tracking }) });
}
async function armarRutaDesdeDropoff(warehouseId, drvId, drvToken) {
  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: warehouseId }] }),
  });
  const createJson = await createRes.json();
  if (createRes.status !== 201) throw new Error(`crear ruta falló: ${JSON.stringify(createJson)}`);
  const routeId = createJson.route.id;
  created.routeIds.push(routeId);
  const stopId = createJson.route.stops[0].id;
  await fetch(`${baseUrl}/v2/routes/${routeId}/driver`, { method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ driver_id: drvId }) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/status`, { method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ status: "ASSIGNED" }) });
  // Etapa 1 de colectas: ahora hace falta confirmar antes de poder arrancar.
  await fetch(`${baseUrl}/v2/routes/${routeId}/confirmation`, { method: "PUT", headers: authHeaders(drvToken), body: JSON.stringify({ response: "ACCEPTED" }) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/start`, { method: "PUT", headers: authHeaders(drvToken) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/arrive`, { method: "PUT", headers: authHeaders(drvToken) });
  return { routeId, stopId };
}
async function colectar(routeId, stopId, deliveryId, token) {
  return fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/outcomes`, {
    method: "POST", headers: authHeaders(token), body: JSON.stringify({ delivery_id: deliveryId, outcome: "COLLECTED" }),
  });
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  dropoffA = await crearWarehouse(`test-custody-A-${Date.now()}`, "DROPOFF");
  crossdockB = await crearWarehouse(`test-custody-B-${Date.now()}`, "CROSSDOCK");
  await crearShelfSinClasificar(dropoffA, "CUA");
  await crearShelfSinClasificar(crossdockB, "CUB");

  pickerAToken = await crearPicker(dropoffA);
  pickerBToken = await crearPicker(crossdockB);
  adminDbAccessToken = await crearAdminDbAccess();
  const d = await crearDriver(); driverId = d.driverId; driverToken = d.token;

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouse", verifyToken, warehouseRoutes);
  app.use("/v2/routes", verifyToken, routeRoutes.createRouter({ pool }));
  await new Promise((resolve) => { server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); }); });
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

test("Después de COLLECTED, la custodia ACTUAL del Dropoff es ninguna (null), aunque el historial lo siga mostrando", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking);

  assert.equal(await ops.currentCustodyWarehouseId(pool, deliveryId), dropoffA, "antes de colectar, la custodia actual es el Dropoff");

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffA, driverId, driverToken);
  const res = await colectar(routeId, stopId, deliveryId, driverToken);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));

  assert.equal(await ops.currentCustodyWarehouseId(pool, deliveryId), null, "después de COLLECTED, nadie tiene la custodia física");
});

test("El último Warehouse histórico sigue siendo el Dropoff hasta la siguiente recepción real", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking);

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffA, driverId, driverToken);
  await colectar(routeId, stopId, deliveryId, driverToken);

  // Ya colectado: la custodia actual es null, pero el histórico sigue
  // apuntando al Dropoff -- son dos preguntas distintas (ver informe).
  assert.equal(await ops.currentCustodyWarehouseId(pool, deliveryId), null);
  assert.equal(await ops.lastReceivedWarehouseId(pool, deliveryId), dropoffA, "el último Warehouse que lo recibió sigue siendo el Dropoff");

  // Recién cuando lo reciben en el Crossdock, el histórico pasa a ser ese.
  await recibirEn(pickerBToken, tracking);
  assert.equal(await ops.lastReceivedWarehouseId(pool, deliveryId), crossdockB);
  assert.equal(await ops.currentCustodyWarehouseId(pool, deliveryId), crossdockB);
});

test("Transición directa a COLLECTED sin contexto de Dropoff (sin routeStopId) se rechaza, aun llamando a opsService.transition() directamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking); // queda SHELVED en el Dropoff

  await assert.rejects(
    () => ops.transition(pool, deliveryId, ops.OPS.COLLECTED, { source: "admin", actor: "alguien" }),
    (err) => err.name === "OpsTransitionError" && err.statusCode === 409 && /parada de colecta válida/.test(err.message)
  );

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "SHELVED", "no se movió: el guard central lo frenó antes de escribir nada");
});

test("Transición a COLLECTED con un routeStopId que NO es una colecta Dropoff (es una parada Store) se rechaza igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeRow = await pool.query(`SELECT id FROM public.store_data LIMIT 1`);
  if (!storeRow.rows.length) return t.skip("no hay store_data en este entorno");

  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking); // SHELVED en el Dropoff

  // Una parada de Store real, sin ninguna relación con este Delivery.
  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", store_id: storeRow.rows[0].id }] }),
  });
  const createJson = await createRes.json();
  created.routeIds.push(createJson.route.id);
  const storeStopId = createJson.route.stops[0].id;

  await assert.rejects(
    () => ops.transition(pool, deliveryId, ops.OPS.COLLECTED, { source: "admin", actor: "alguien", routeStopId: storeStopId }),
    (err) => err.name === "OpsTransitionError" && /no es una colecta con origen Dropoff/.test(err.message)
  );
});

test("Recepción en el Crossdock SIN colecta previa desde el Dropoff se rechaza (el Delivery sigue SHELVED en el Dropoff)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking); // SHELVED en el Dropoff, NUNCA colectado

  const res = await recibirEn(pickerBToken, tracking);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /custodia de otro Warehouse/);

  const deliveryId = (await pool.query(`SELECT id FROM public.deliveries WHERE tracking = $1`, [tracking])).rows[0].id;
  const dstat = await pool.query(`SELECT ops_status, shelf_id FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "SHELVED", "sigue en el Dropoff, la recepción en el Crossdock no se aceptó");
  const shelfRow = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.warehouse_shelves WHERE id = $1`, [dstat.rows[0].shelf_id]);
  assert.equal(shelfRow.rows[0].warehouse_id, dropoffA);
});

test("Recepción en el Crossdock mientras el Delivery está ARRIVED_WAREHOUSE (todavía sin estantear) en el Dropoff también se rechaza", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking); // ARRIVED_WAREHOUSE + SHELVED en el Dropoff
  // Simula la ventana angosta "llegó pero todavía no se estanteó" en el Dropoff.
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE', shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);

  const res = await recibirEn(pickerBToken, tracking);
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /custodia de otro Warehouse/);
});

// --- Compatibilidad explícita con el flujo de un solo depósito ---

// --- Preservación del Warehouse real al revertir ARRIVED_WAREHOUSE (ver
// auditoría previa a PR 6, PR 5.1): detachDelivery() y la cancelación de
// un recorrido insertaban el evento de vuelta SIN warehouse_id, perdiendo
// la custodia real mientras el bulto sigue sin estantear.

test("detachDelivery preserva el warehouse_id real al volver a ARRIVED_WAREHOUSE (no lo deja en null)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking); // ARRIVED_WAREHOUSE + SHELVED en dropoffA
  // Ventana angosta: llegó pero todavía no se estanteó.
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE', shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);

  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "DELIVERY", scheduled_date: TODAY, stops: [{ type: "DELIVERY", delivery_ids: [deliveryId] }] }),
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createJson));
  const routeId = createJson.route.id;
  created.routeIds.push(routeId);
  const stopId = createJson.route.stops[0].id;

  const dstatAttached = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstatAttached.rows[0].ops_status, "ASSIGNED_TO_ROUTE", "se adjuntó a la parada DELIVERY");

  const detachRes = await fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/deliveries/${deliveryId}`, {
    method: "DELETE", headers: authHeaders(adminDbAccessToken),
  });
  assert.equal(detachRes.status, 200, JSON.stringify(await detachRes.json()));

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "ARRIVED_WAREHOUSE", "volvió al estado anterior a la asignación");

  const lastEvent = await pool.query(
    `SELECT warehouse_id::int AS warehouse_id FROM public.delivery_ops_events
      WHERE delivery_id = $1 AND to_status = 'ARRIVED_WAREHOUSE' ORDER BY at DESC, id DESC LIMIT 1`,
    [deliveryId]
  );
  assert.equal(lastEvent.rows[0].warehouse_id, dropoffA, "el evento de 'quitado del recorrido' preserva el Warehouse real, nunca null");
  assert.equal(await ops.currentCustodyWarehouseId(pool, deliveryId), dropoffA, "la custodia actual sigue siendo el Dropoff -- no se corrompió");
});

test("Cancelar un recorrido preserva el warehouse_id real al devolver los envíos a ARRIVED_WAREHOUSE", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  await recibirEn(pickerAToken, tracking);
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE', shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);

  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "DELIVERY", scheduled_date: TODAY, stops: [{ type: "DELIVERY", delivery_ids: [deliveryId] }] }),
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createJson));
  const routeId = createJson.route.id;
  created.routeIds.push(routeId);

  const cancelRes = await fetch(`${baseUrl}/v2/routes/${routeId}/status`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ status: "CANCELLED" }),
  });
  assert.equal(cancelRes.status, 200, JSON.stringify(await cancelRes.json()));

  const dstat = await pool.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
  assert.equal(dstat.rows[0].ops_status, "ARRIVED_WAREHOUSE");

  const lastEvent = await pool.query(
    `SELECT warehouse_id::int AS warehouse_id FROM public.delivery_ops_events
      WHERE delivery_id = $1 AND to_status = 'ARRIVED_WAREHOUSE' ORDER BY at DESC, id DESC LIMIT 1`,
    [deliveryId]
  );
  assert.equal(lastEvent.rows[0].warehouse_id, dropoffA, "la cancelación preserva el Warehouse real, nunca null");
  assert.equal(await ops.currentCustodyWarehouseId(pool, deliveryId), dropoffA);
});

test("Compatibilidad: recepción normal de un único Warehouse (mismo Picker, mismo Warehouse) sigue sin bloquearse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  await crearDeliveryEntered(tracking);
  const res1 = await recibirEn(pickerAToken, tracking);
  assert.equal(res1.status, 200);
  // reescaneo en el MISMO Warehouse: sigue siendo already_here, no un 409.
  const res2 = await recibirEn(pickerAToken, tracking);
  const json2 = await res2.json();
  assert.equal(res2.status, 200, JSON.stringify(json2));
  assert.equal(json2.ops.already_here, true);
});
