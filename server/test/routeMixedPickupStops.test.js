// Colectas mixtas Store + Dropoff en un mismo recorrido, destino Crossdock
// seleccionable, geolocalización de Warehouses y pendientes por custodia
// real (ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", PR 6). El circuito de colecta Dropoff en sí (recepción,
// colecta, custodia, doble-colecta, Driver no autorizado) ya está cubierto
// en routeDropoffCollection.test.js -- no se duplica acá, solo lo nuevo de
// PR 6: orden mixto, destino, snapshot geográfico, pendientes por Warehouse.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");
const warehousesRoutes = require("../current/warehouse/warehouses");
const routeRoutes = require("../current/routes/routes");
const shelves = require("../current/warehouse/shelfService");

const JWT_SECRET = process.env.JWT_SECRET;
const TODAY = new Date().toISOString().slice(0, 10);

let dbAvailable = true;
let server;
let baseUrl;

let dropoffA, dropoffB, crossdockDestino, crossdockInactivo, storeId;
let adminDbAccessToken, pickerAToken, pickerBToken;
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

async function crearWarehouse(name, type, { active = true, address = null, latitude = null, longitude = null } = {}) {
  const w = await pool.query(
    `INSERT INTO public.warehouses (name, type, active, address, latitude, longitude) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [name, type, active, address, latitude, longitude]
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
  const username = `test-mixedstops-picker-${stamp}`;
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
  const username = `test-mixedstops-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,true,false,false,false)`, [user.rows[0].id]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}
async function crearDriver() {
  const stamp = Date.now() + Math.random();
  const username = `test-mixedstops-driver-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  const dd = await pool.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user.rows[0].id]);
  return { driverId: dd.rows[0].id, token: jwt.sign({ id: user.rows[0].id, username, rol: "DRIVER", active: true }, JWT_SECRET) };
}
async function crearDeliveryEntered(tracking, storeIdArg = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen, store_id)
     VALUES ('manual', 'Mixed Stops Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular', $2) RETURNING id`,
    [tracking, storeIdArg]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1, 'Pendiente', NOW(), 'resolved')`, [id]);
  return id;
}
async function recibirEn(token, tracking) {
  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(token), body: JSON.stringify({ tracking }) });
  const json = await res.json();
  if (res.status !== 200) throw new Error(`receive falló: ${JSON.stringify(json)}`);
  return json;
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  // dropoffA se usa en este archivo como origen operativo legítimo de
  // colectas (custodia, mixta, pendientes) -- se geolocaliza desde el
  // arranque para no mezclar esos tests con el gate de geolocalización
  // (cierre de PR 6), que tiene su propia sección de tests dedicada más
  // abajo. dropoffB arranca deliberadamente SIN geolocalizar: lo usan tanto
  // el test de snapshot (la geolocaliza a mitad de camino) como el nuevo
  // gate (confirma el rechazo mientras sigue sin coordenadas).
  dropoffA = await crearWarehouse(`test-mixedstops-dropoffA-${Date.now()}`, "DROPOFF", { address: "Dropoff A 100, CABA", latitude: -34.61, longitude: -58.41 });
  dropoffB = await crearWarehouse(`test-mixedstops-dropoffB-${Date.now()}`, "DROPOFF");
  crossdockDestino = await crearWarehouse(`test-mixedstops-crossdock-${Date.now()}`, "CROSSDOCK");
  crossdockInactivo = await crearWarehouse(`test-mixedstops-crossdock-inactivo-${Date.now()}`, "CROSSDOCK", { active: false });
  await crearShelfSinClasificar(dropoffA, "MSA");
  await crearShelfSinClasificar(dropoffB, "MSB");
  await crearShelfSinClasificar(crossdockDestino, "MSC");

  const storeRow = await pool.query(`SELECT id FROM public.store_data LIMIT 1`);
  storeId = storeRow.rows.length ? storeRow.rows[0].id : null;

  pickerAToken = await crearPicker(dropoffA);
  pickerBToken = await crearPicker(dropoffB);
  adminDbAccessToken = await crearAdminDbAccess();
  const d = await crearDriver(); driverId = d.driverId; driverToken = d.token;

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouse", verifyToken, warehouseRoutes);
  app.use("/v2/warehouses", verifyToken, warehousesRoutes);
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

// --- Dirección y coordenadas del Warehouse ---

test("PUT /v2/warehouses/:id: persiste latitude/longitude correctamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses/${dropoffA}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ latitude: -34.5875, longitude: -58.4371 }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse.latitude, -34.5875);
  assert.equal(json.warehouse.longitude, -58.4371);

  const list = await fetch(`${baseUrl}/v2/warehouses`, { headers: authHeaders(adminDbAccessToken) });
  const listJson = await list.json();
  const row = listJson.warehouses.find((w) => w.id === dropoffA);
  assert.equal(row.latitude, -34.5875);
  assert.equal(row.longitude, -58.4371);
});

test("PUT /v2/warehouses/:id: coordenadas fuera de rango se rechazan, latitude sin longitude también", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const fueraDeRango = await fetch(`${baseUrl}/v2/warehouses/${dropoffB}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ latitude: 999, longitude: -58 }),
  });
  assert.equal(fueraDeRango.status, 400);

  const faltaUna = await fetch(`${baseUrl}/v2/warehouses/${dropoffB}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ latitude: -34.6 }),
  });
  assert.equal(faltaUna.status, 400);
});

// --- Un Dropoff puede existir sin geolocalizar, pero no como parada
// operativa de una colecta (ver informe "LYNX — Multi-Warehouse, Dropoffs,
// Pickers y Estanterías", cierre de PR 6) ---

test("Negativo: un Dropoff recién creado, sin dirección ni coordenadas, no puede incorporarse como parada de colecta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const sinGeo = await crearWarehouse(`test-mixedstops-dropoff-singeo-${Date.now()}`, "DROPOFF");
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: sinGeo }] }),
  });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /dirección y coordenadas/);
  // El Warehouse en sí existe y es un Dropoff válido -- lo único rechazado
  // es USARLO como origen operativo todavía sin geolocalizar.
  const whRow = await pool.query(`SELECT active FROM public.warehouses WHERE id = $1`, [sinGeo]);
  assert.equal(whRow.rows[0].active, true, "el Warehouse sigue existiendo y activo, no se tocó");
});

test("Negativo: coordenadas cargadas pero sin dirección también se rechaza (hacen falta las dos)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const soloCoords = await crearWarehouse(`test-mixedstops-dropoff-solocoords-${Date.now()}`, "DROPOFF");
  await fetch(`${baseUrl}/v2/warehouses/${soloCoords}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ latitude: -34.55, longitude: -58.50 }),
  });
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: soloCoords }] }),
  });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /dirección y coordenadas/);
});

test("Positivo: un Dropoff con dirección Y coordenadas completas sí puede incorporarse como parada de colecta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const completo = await crearWarehouse(`test-mixedstops-dropoff-completo-${Date.now()}`, "DROPOFF");
  await fetch(`${baseUrl}/v2/warehouses/${completo}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ address: "Completo 456, CABA", latitude: -34.59, longitude: -58.44 }),
  });
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: completo }] }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  created.routeIds.push(json.route.id);
  assert.equal(json.route.stops[0].warehouse_id, completo);
});

test("Compatibilidad histórica: una parada Dropoff ya creada ANTES de este chequeo no se revalida ni se rompe", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Simula una parada histórica: insertada directo, sin pasar por addStop()
  // (que es donde vive el chequeo nuevo) -- exactamente lo que ya existía
  // en la base antes de este cierre de PR 6. El gate es de ALTA, no de
  // lectura: leer/usar una parada vieja nunca la revalida contra el estado
  // actual del Warehouse.
  const sinGeoHistorico = await crearWarehouse(`test-mixedstops-dropoff-historico-${Date.now()}`, "DROPOFF");
  const routeRow = await pool.query(
    `INSERT INTO public.routes (type, scheduled_date, created_by) VALUES ('PICKUP', $1, 'test') RETURNING id::int AS id`,
    [TODAY]
  );
  const routeId = routeRow.rows[0].id;
  created.routeIds.push(routeId);
  const stopRow = await pool.query(
    `INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1,1,'PICKUP') RETURNING id::int AS id`,
    [routeId]
  );
  await pool.query(
    `INSERT INTO public.route_stop_pickups (route_stop_id, warehouse_id, address_snapshot) VALUES ($1,$2,'dato viejo sin coordenadas')`,
    [stopRow.rows[0].id, sinGeoHistorico]
  );

  const res = await fetch(`${baseUrl}/v2/routes/${routeId}`, { headers: authHeaders(adminDbAccessToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.route.stops[0].warehouse_id, sinGeoHistorico, "la parada histórica se lee tal cual, sin bloquearse");
});

// --- Snapshot geográfico al crear la parada ---

test("Parada Dropoff: el snapshot de dirección y coordenadas se congela al crear, no sigue a futuros cambios del Warehouse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await fetch(`${baseUrl}/v2/warehouses/${dropoffB}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ address: "Dirección original 100", latitude: -34.60, longitude: -58.40 }),
  });

  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, warehouse_id: crossdockDestino, stops: [{ type: "PICKUP", warehouse_id: dropoffB }] }),
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createJson));
  created.routeIds.push(createJson.route.id);
  const stop = createJson.route.stops[0];
  assert.equal(stop.warehouse_id, dropoffB);
  assert.equal(stop.store_address, "Dirección original 100");
  assert.equal(stop.latitude_snapshot, -34.60);
  assert.equal(stop.longitude_snapshot, -58.40);

  // El Warehouse cambia de dirección/coordenadas DESPUÉS -- la parada ya
  // armada no se entera, igual que el corte congelado de una Store.
  await fetch(`${baseUrl}/v2/warehouses/${dropoffB}`, {
    method: "PUT", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ address: "Dirección nueva 200", latitude: -34.70, longitude: -58.50 }),
  });
  const detail = await fetch(`${baseUrl}/v2/routes/${createJson.route.id}`, { headers: authHeaders(adminDbAccessToken) });
  const detailJson = await detail.json();
  const stopDespues = detailJson.route.stops[0];
  assert.equal(stopDespues.store_address, "Dirección original 100", "el snapshot no sigue el cambio posterior");
  assert.equal(stopDespues.latitude_snapshot, -34.60);
  assert.equal(stopDespues.longitude_snapshot, -58.40);
});

// --- Origen rechazado: inactivo / tipo incorrecto ---

test("Negativo: un Warehouse DROPOFF inactivo se rechaza como origen de una parada PICKUP", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const inactivo = await crearWarehouse(`test-mixedstops-dropoff-inactivo-${Date.now()}`, "DROPOFF", { active: false });
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: inactivo }] }),
  });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /inactivo/);
});

// --- Destino Crossdock ---

test("POST /v2/routes: Crossdock activo como destino se persiste en routes.warehouse_id", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, warehouse_id: crossdockDestino, stops: [] }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  created.routeIds.push(json.route.id);
  assert.equal(json.route.warehouse_id, crossdockDestino);
});

test("Negativo: un Dropoff no puede ser destino (routes.warehouse_id debe ser CROSSDOCK)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, warehouse_id: dropoffA, stops: [] }),
  });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /CROSSDOCK/);
});

test("Negativo: un Crossdock inactivo no puede ser destino", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, warehouse_id: crossdockInactivo, stops: [] }),
  });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /CROSSDOCK/);
});

test("Sin regresión: un recorrido DELIVERY sigue aceptando el Crossdock como destino (mismo chequeo, mismo resultado de siempre)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "DELIVERY", scheduled_date: TODAY, warehouse_id: crossdockDestino, stops: [] }),
  });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  created.routeIds.push(json.route.id);
  assert.equal(json.route.warehouse_id, crossdockDestino);
});

// --- Orden mixto Store + Dropoff + Store ---

test("Colecta mixta: Store + Dropoff + Store en el mismo recorrido, en orden, sin motor de rutas nuevo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  if (!storeId) return t.skip("no hay store_data en este entorno");

  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({
      type: "PICKUP", scheduled_date: TODAY, warehouse_id: crossdockDestino,
      stops: [
        { type: "PICKUP", store_id: storeId },
        { type: "PICKUP", warehouse_id: dropoffA },
        { type: "PICKUP", store_id: storeId, window_seq: 2 },
      ],
    }),
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, JSON.stringify(createJson));
  created.routeIds.push(createJson.route.id);

  const stops = createJson.route.stops;
  assert.equal(stops.length, 3);
  assert.deepEqual(stops.map((s) => s.sequence), [1, 2, 3], "mantiene el orden de armado");
  assert.equal(stops[0].store_id, storeId); assert.equal(stops[0].warehouse_id, null);
  assert.equal(stops[1].warehouse_id, dropoffA); assert.equal(stops[1].store_id, null);
  assert.equal(stops[2].store_id, storeId); assert.equal(stops[2].window_snapshot, 2);

  // Asignación a Driver y ejecución: EXACTAMENTE el flujo existente, sin
  // ninguna rama nueva por tener paradas de origen mixto.
  const routeId = createJson.route.id;
  // assignDriver() ya promueve PLANNED -> ASSIGNED como parte de asignar el
  // chofer (routeService.js:379-380) -- un PUT /status ASSIGNED después es
  // redundante y 409ea ("ya está ASSIGNED"), igual que en el resto de la
  // suite (ver armarRutaDesdeDropoff en routeDropoffCollection.test.js).
  const driverRes = await fetch(`${baseUrl}/v2/routes/${routeId}/driver`, { method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ driver_id: driverId }) });
  assert.equal(driverRes.status, 200, JSON.stringify(await driverRes.json()));
  // Etapa 1 de colectas: ahora hace falta confirmar antes de poder arrancar.
  const confirmRes = await fetch(`${baseUrl}/v2/routes/${routeId}/confirmation`, { method: "PUT", headers: authHeaders(driverToken), body: JSON.stringify({ response: "ACCEPTED" }) });
  assert.equal(confirmRes.status, 200, JSON.stringify(await confirmRes.json()));
  const startRes = await fetch(`${baseUrl}/v2/routes/${routeId}/start`, { method: "PUT", headers: authHeaders(driverToken) });
  assert.equal(startRes.status, 200, JSON.stringify(await startRes.json()));
});

// --- Pendientes por custodia real en una parada Dropoff ---

test("GET /:id/stops/:stopId/pending: una parada Dropoff lista solo lo que está bajo custodia real, nunca lo ya colectado ni de otro Warehouse", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  // 1) SHELVED de verdad en dropoffA -- debe aparecer.
  const trackingShelved = uniqueTracking();
  const deliveryShelved = await crearDeliveryEntered(trackingShelved);
  await recibirEn(pickerAToken, trackingShelved);

  // 2) En dropoffA pero ya colectado -- no debe aparecer.
  const trackingColectado = uniqueTracking();
  const deliveryColectado = await crearDeliveryEntered(trackingColectado);
  await recibirEn(pickerAToken, trackingColectado);
  const rutaColecta = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: dropoffA }] }),
  });
  const rutaColectaJson = await rutaColecta.json();
  created.routeIds.push(rutaColectaJson.route.id);
  const stopColecta = rutaColectaJson.route.stops[0].id;
  await fetch(`${baseUrl}/v2/routes/${rutaColectaJson.route.id}/driver`, { method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ driver_id: driverId }) });
  await fetch(`${baseUrl}/v2/routes/${rutaColectaJson.route.id}/status`, { method: "PUT", headers: authHeaders(adminDbAccessToken), body: JSON.stringify({ status: "ASSIGNED" }) });
  // Etapa 1 de colectas: ahora hace falta confirmar antes de poder arrancar.
  await fetch(`${baseUrl}/v2/routes/${rutaColectaJson.route.id}/confirmation`, { method: "PUT", headers: authHeaders(driverToken), body: JSON.stringify({ response: "ACCEPTED" }) });
  await fetch(`${baseUrl}/v2/routes/${rutaColectaJson.route.id}/start`, { method: "PUT", headers: authHeaders(driverToken) });
  await fetch(`${baseUrl}/v2/routes/${rutaColectaJson.route.id}/stops/${stopColecta}/arrive`, { method: "PUT", headers: authHeaders(driverToken) });
  const outcomeRes = await fetch(`${baseUrl}/v2/routes/${rutaColectaJson.route.id}/stops/${stopColecta}/outcomes`, {
    method: "POST", headers: authHeaders(driverToken), body: JSON.stringify({ delivery_id: deliveryColectado, outcome: "COLLECTED" }),
  });
  assert.equal(outcomeRes.status, 200, JSON.stringify(await outcomeRes.json()));

  // 3) SHELVED en dropoffB (otro Warehouse) -- no debe aparecer en la consulta de A.
  const trackingOtroWarehouse = uniqueTracking();
  await crearDeliveryEntered(trackingOtroWarehouse);
  await recibirEn(pickerBToken, trackingOtroWarehouse);

  // Parada de consulta (otra ruta, para no interferir con la ya colectada).
  const rutaConsulta = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(adminDbAccessToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: dropoffA }] }),
  });
  const rutaConsultaJson = await rutaConsulta.json();
  created.routeIds.push(rutaConsultaJson.route.id);
  const stopConsulta = rutaConsultaJson.route.stops[0].id;

  const pendRes = await fetch(`${baseUrl}/v2/routes/${rutaConsultaJson.route.id}/stops/${stopConsulta}/pending`, { headers: authHeaders(adminDbAccessToken) });
  const pendJson = await pendRes.json();
  assert.equal(pendRes.status, 200, JSON.stringify(pendJson));
  assert.equal(pendJson.warehouse_id, dropoffA);
  const ids = pendJson.deliveries.map((d) => d.delivery_id);
  assert.ok(ids.includes(deliveryShelved), "el SHELVED real en dropoffA aparece");
  assert.ok(!ids.includes(deliveryColectado), "lo ya colectado no aparece");
  const otroWhId = (await pool.query(`SELECT id FROM public.deliveries WHERE tracking = $1`, [trackingOtroWarehouse])).rows[0].id;
  assert.ok(!ids.includes(otroWhId), "lo que está en OTRO Warehouse no aparece");
  assert.equal(new Set(ids).size, ids.length, "sin duplicados");
});
