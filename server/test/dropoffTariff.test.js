// Catálogo reutilizable de tarifas de recepción Dropoff (ver informe "LYNX
// — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste post-PR6:
// "Catálogo de tarifas"): CRUD + permisos (finance_access en todo el
// catálogo, finance_access puntual sobre el campo dropoff_tariff_id en
// PUT /v2/warehouses/:id, db_access alcanza para el resto de ese mismo
// endpoint), asignación por Warehouse, congelamiento en ARRIVED_WAREHOUSE
// (tarifa asignada / sin asignar / 0.00), CROSSDOCK nunca genera tarifa, y
// el reporte financiero (sin cambios de modelo, pero re-confirmado). HTTP
// real, mismo patrón que el resto de la suite.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const warehouseRoutes = require("../current/warehouse/warehouse");
const warehousesRoutes = require("../current/warehouse/warehouses");
const dropoffTariffRoutes = require("../current/warehouse/dropoffTariff");
const routeRoutes = require("../current/routes/routes");
const shelves = require("../current/warehouse/shelfService");

const JWT_SECRET = process.env.JWT_SECRET;
const TODAY = new Date().toISOString().slice(0, 10);

let dbAvailable = true;
let server;
let baseUrl;

let dropoffA, dropoffB, crossdockC;
let financeToken, dbAccessOnlyToken, dbAndFinanceToken;
let pickerAToken, pickerBToken;
let driverId, driverToken;

const created = { deliveryIds: [], userIds: [], warehouseIds: [], shelfIds: [], routeIds: [], tariffIds: [] };

function authHeaders(token) { return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }; }

// Date.now() + offset chico no alcanza bajo ejecución concurrente entre
// archivos de test (colisión real confirmada contra deliveries_tracking_key,
// validación final PR 5) -- se agrega entropía real, formato solo-dígitos
// (/^\d+$/, como exige /receive).
function uniqueTracking() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}
function uniqueTariffName(label) {
  return `test-dtariff-${label}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
}

async function crearWarehouse(name, type, { active = true } = {}) {
  const geo = type === "DROPOFF" ? { address: `${name} 100, CABA`, latitude: -34.6, longitude: -58.45 } : { address: null, latitude: null, longitude: null };
  const w = await pool.query(
    `INSERT INTO public.warehouses (name, type, active, address, latitude, longitude) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::int AS id`,
    [name, type, active, geo.address, geo.latitude, geo.longitude]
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
  const username = `test-dtariff-picker-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id) VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [user.rows[0].id, warehouseId]
  );
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}
async function crearAdmin({ db_access = false, finance_access = false } = {}) {
  const stamp = Date.now() + Math.random();
  const username = `test-dtariff-admin-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,$2,false,false,$3)`, [user.rows[0].id, db_access, finance_access]);
  return jwt.sign({ id: user.rows[0].id, username, rol: "ADMIN", active: true }, JWT_SECRET);
}
async function crearDriver() {
  const stamp = Date.now() + Math.random();
  const username = `test-dtariff-driver-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','DRIVER') RETURNING id`, [username, `${username}@test.local`]);
  created.userIds.push(user.rows[0].id);
  const dd = await pool.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user.rows[0].id]);
  return { driverId: dd.rows[0].id, token: jwt.sign({ id: user.rows[0].id, username, rol: "DRIVER", active: true }, JWT_SECRET) };
}
async function crearDeliveryEntered(tracking) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen)
     VALUES ('manual', 'Dropoff Tariff Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular') RETURNING id`,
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
// Crea una tarifa de catálogo directo por SQL (más rápido que pasar por
// HTTP cuando el test no está probando el alta en sí) y la deja anotada
// para el cleanup.
async function crearTarifa(name, amount) {
  const r = await pool.query(`INSERT INTO public.dropoff_reception_tariffs (name, amount, updated_by) VALUES ($1,$2,'test') RETURNING id::int AS id`, [name, amount]);
  created.tariffIds.push(r.rows[0].id);
  return r.rows[0].id;
}
async function asignarTarifa(warehouseId, tariffId) {
  await pool.query(`UPDATE public.warehouses SET dropoff_tariff_id = $2 WHERE id = $1`, [warehouseId, tariffId]);
}
// OJO: nunca usar `?? undefined` acá -- colapsaría un reception_fee_amount
// legítimamente NULL (fila SIN valorizar) al mismo "undefined" que "no hay
// fila", exactamente la distinción NULL-vs-ausencia que este PR existe
// para preservar. rows[0]?.reception_fee_amount ya da null/undefined
// correctos por sí solo.
async function feeDe(deliveryId) {
  const { rows } = await pool.query(
    `SELECT reception_fee_amount FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'ARRIVED_WAREHOUSE' ORDER BY at DESC, id DESC LIMIT 1`,
    [deliveryId]
  );
  return rows[0]?.reception_fee_amount;
}
async function armarRutaDesdeDropoff(warehouseId, drvId, drvToken) {
  const createRes = await fetch(`${baseUrl}/v2/routes`, {
    method: "POST", headers: authHeaders(dbAccessOnlyToken),
    body: JSON.stringify({ type: "PICKUP", scheduled_date: TODAY, stops: [{ type: "PICKUP", warehouse_id: warehouseId }] }),
  });
  const createJson = await createRes.json();
  if (createRes.status !== 201) throw new Error(`crear ruta falló: ${JSON.stringify(createJson)}`);
  const routeId = createJson.route.id;
  created.routeIds.push(routeId);
  const stopId = createJson.route.stops[0].id;
  await fetch(`${baseUrl}/v2/routes/${routeId}/driver`, { method: "PUT", headers: authHeaders(dbAccessOnlyToken), body: JSON.stringify({ driver_id: drvId }) });
  // Etapa 1 de colectas: ahora hace falta confirmar antes de poder arrancar.
  await fetch(`${baseUrl}/v2/routes/${routeId}/confirmation`, { method: "PUT", headers: authHeaders(drvToken), body: JSON.stringify({ response: "ACCEPTED" }) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/start`, { method: "PUT", headers: authHeaders(drvToken) });
  await fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/arrive`, { method: "PUT", headers: authHeaders(drvToken) });
  return { routeId, stopId };
}
async function colectar(routeId, stopId, deliveryId, drvToken) {
  return fetch(`${baseUrl}/v2/routes/${routeId}/stops/${stopId}/outcomes`, {
    method: "POST", headers: authHeaders(drvToken), body: JSON.stringify({ delivery_id: deliveryId, outcome: "COLLECTED" }),
  });
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  dropoffA = await crearWarehouse(`test-dtariff-A-${Date.now()}`, "DROPOFF");
  dropoffB = await crearWarehouse(`test-dtariff-B-${Date.now()}`, "DROPOFF");
  crossdockC = await crearWarehouse(`test-dtariff-C-${Date.now()}`, "CROSSDOCK");
  await crearShelfSinClasificar(dropoffA, "DTA");
  await crearShelfSinClasificar(dropoffB, "DTB");
  await crearShelfSinClasificar(crossdockC, "DTC");

  pickerAToken = await crearPicker(dropoffA);
  pickerBToken = await crearPicker(dropoffB);
  financeToken = await crearAdmin({ finance_access: true });
  dbAccessOnlyToken = await crearAdmin({ db_access: true });
  // PUT /v2/warehouses/:id exige db_access A NIVEL DE RUTA (writePermit)
  // antes de que el chequeo puntual de finance_access sobre
  // dropoff_tariff_id corra siquiera -- para probar una asignación que
  // efectivamente se guarda hacen falta las dos capacidades juntas, igual
  // que tendría un Admin real habilitado para Sistema Y Finanzas.
  dbAndFinanceToken = await crearAdmin({ db_access: true, finance_access: true });
  const drv = await crearDriver(); driverId = drv.driverId; driverToken = drv.token;

  const app = express();
  app.use(express.json());
  app.use("/v2/warehouse", verifyToken, warehouseRoutes);
  app.use("/v2/warehouses", verifyToken, warehousesRoutes);
  app.use("/v2/dropoff-tariff", verifyToken, dropoffTariffRoutes);
  app.use("/v2/routes", verifyToken, routeRoutes.createRouter({ pool }));
  await new Promise((resolve) => { server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); }); });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.routeIds.length) {
      await pool.query(`DELETE FROM public.route_stop_pickups WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = ANY($1::int[]))`, [created.routeIds]);
      await pool.query(`DELETE FROM public.route_stop_deliveries WHERE route_stop_id IN (SELECT id FROM public.route_stops WHERE route_id = ANY($1::int[]))`, [created.routeIds]);
      await pool.query(`DELETE FROM public.route_stops WHERE route_id = ANY($1::int[])`, [created.routeIds]);
      await pool.query(`DELETE FROM public.routes WHERE id = ANY($1::int[])`, [created.routeIds]);
    }
    // Desvincular ANTES de borrar: warehouses.dropoff_tariff_id referencia
    // dropoff_reception_tariffs.id, hay que soltar esa FK antes de poder
    // borrar las filas de catálogo de prueba.
    if (created.warehouseIds.length) await pool.query(`UPDATE public.warehouses SET dropoff_tariff_id = NULL WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.delivery_ops_events WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.shelfIds.length) await pool.query(`DELETE FROM public.warehouse_shelves WHERE id = ANY($1::int[])`, [created.shelfIds]);
    if (created.userIds.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    if (created.warehouseIds.length) await pool.query(`DELETE FROM public.warehouses WHERE id = ANY($1::int[])`, [created.warehouseIds]);
    if (created.tariffIds.length) await pool.query(`DELETE FROM public.dropoff_reception_tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    await pool.end();
  }
});

// --- Catálogo: permisos ---

test("GET /v2/dropoff-tariff/catalog: sin finance_access (solo db_access) -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog`, { headers: authHeaders(dbAccessOnlyToken) });
  assert.equal(res.status, 403);
});

test("POST /v2/dropoff-tariff/catalog: sin finance_access -> 403, no se crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const name = uniqueTariffName("nofinance");
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog`, { method: "POST", headers: authHeaders(dbAccessOnlyToken), body: JSON.stringify({ name, amount: 100 }) });
  assert.equal(res.status, 403);
  const row = await pool.query(`SELECT 1 FROM public.dropoff_reception_tariffs WHERE name = $1`, [name]);
  assert.equal(row.rows.length, 0);
});

// --- Catálogo: CRUD ---

test("POST /v2/dropoff-tariff/catalog: finance_access crea una tarifa nombrada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const name = uniqueTariffName("nueva");
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog`, { method: "POST", headers: authHeaders(financeToken), body: JSON.stringify({ name, amount: 123.45 }) });
  const json = await res.json();
  assert.equal(res.status, 201, JSON.stringify(json));
  created.tariffIds.push(json.id);
  const entry = json.catalog.find((c) => c.id === json.id);
  assert.equal(entry.name, name);
  assert.equal(entry.amount, "123.45");
  assert.equal(entry.warehouses_count, 0);
});

test("POST /v2/dropoff-tariff/catalog: nombre duplicado -> 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const name = uniqueTariffName("dup");
  await crearTarifa(name, 50);
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog`, { method: "POST", headers: authHeaders(financeToken), body: JSON.stringify({ name, amount: 60 }) });
  const json = await res.json();
  assert.equal(res.status, 409, JSON.stringify(json));
  assert.match(json.error, /Ya existe/);
});

test("POST /v2/dropoff-tariff/catalog: amount inválido o nombre vacío -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const resAmount = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog`, { method: "POST", headers: authHeaders(financeToken), body: JSON.stringify({ name: uniqueTariffName("badamt"), amount: -5 }) });
  assert.equal(resAmount.status, 400);
  const resName = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog`, { method: "POST", headers: authHeaders(financeToken), body: JSON.stringify({ name: "  ", amount: 10 }) });
  assert.equal(resName.status, 400);
});

test("PUT /v2/dropoff-tariff/catalog/:id: finance_access edita nombre e importe", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearTarifa(uniqueTariffName("editar"), 10);
  const newName = uniqueTariffName("editada");
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog/${id}`, { method: "PUT", headers: authHeaders(financeToken), body: JSON.stringify({ name: newName, amount: 999 }) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  const entry = json.catalog.find((c) => c.id === id);
  assert.equal(entry.name, newName);
  assert.equal(entry.amount, "999.00");
});

test("PUT /v2/dropoff-tariff/catalog/:id: sin finance_access -> 403; id inexistente -> 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearTarifa(uniqueTariffName("perm"), 10);
  const res403 = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog/${id}`, { method: "PUT", headers: authHeaders(dbAccessOnlyToken), body: JSON.stringify({ name: "x", amount: 1 }) });
  assert.equal(res403.status, 403);
  const res404 = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog/999999999`, { method: "PUT", headers: authHeaders(financeToken), body: JSON.stringify({ name: uniqueTariffName("inexistente"), amount: 1 }) });
  assert.equal(res404.status, 404);
});

test("DELETE /v2/dropoff-tariff/catalog/:id: sin uso se borra; con un Warehouse asignado se rechaza y nada se toca", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const libreId = await crearTarifa(uniqueTariffName("libre"), 10);
  const resLibre = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog/${libreId}`, { method: "DELETE", headers: authHeaders(financeToken) });
  assert.equal(resLibre.status, 200, JSON.stringify(await resLibre.json()));
  created.tariffIds = created.tariffIds.filter((x) => x !== libreId);

  const enUsoId = await crearTarifa(uniqueTariffName("enuso"), 10);
  await asignarTarifa(dropoffA, enUsoId);
  const resEnUso = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog/${enUsoId}`, { method: "DELETE", headers: authHeaders(financeToken) });
  const json = await resEnUso.json();
  assert.equal(resEnUso.status, 409, JSON.stringify(json));
  const stillThere = await pool.query(`SELECT 1 FROM public.dropoff_reception_tariffs WHERE id = $1`, [enUsoId]);
  assert.equal(stillThere.rows.length, 1, "no se borró");
  await asignarTarifa(dropoffA, null); // limpiar para no interferir con otros tests
});

// --- Asignación desde PUT /v2/warehouses/:id ---

test("PUT /v2/warehouses/:id con dropoff_tariff_id: finance_access asigna correctamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa(uniqueTariffName("asignable"), 55);
  const res = await fetch(`${baseUrl}/v2/warehouses/${dropoffA}`, { method: "PUT", headers: authHeaders(dbAndFinanceToken), body: JSON.stringify({ dropoff_tariff_id: tariffId }) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse.dropoff_tariff_id, tariffId);
  await asignarTarifa(dropoffA, null);
});

test("PUT /v2/warehouses/:id con dropoff_tariff_id: solo db_access (sin finance_access) -> 403, no se asigna", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa(uniqueTariffName("nofinance2"), 55);
  const res = await fetch(`${baseUrl}/v2/warehouses/${dropoffA}`, { method: "PUT", headers: authHeaders(dbAccessOnlyToken), body: JSON.stringify({ dropoff_tariff_id: tariffId }) });
  const json = await res.json();
  assert.equal(res.status, 403, JSON.stringify(json));
  assert.match(json.error, /liquidaciones\.ajustar/);
  const row = await pool.query(`SELECT dropoff_tariff_id FROM public.warehouses WHERE id = $1`, [dropoffA]);
  assert.equal(row.rows[0].dropoff_tariff_id, null);
});

test("PUT /v2/warehouses/:id SIN dropoff_tariff_id: db_access solo alcanza igual para el resto de los campos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses/${dropoffB}`, { method: "PUT", headers: authHeaders(dbAccessOnlyToken), body: JSON.stringify({ address: "Dirección sin tocar la tarifa" }) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse.address, "Dirección sin tocar la tarifa");
});

test("PUT /v2/warehouses/:id con dropoff_tariff_id sobre un CROSSDOCK -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa(uniqueTariffName("crossdock"), 55);
  const res = await fetch(`${baseUrl}/v2/warehouses/${crossdockC}`, { method: "PUT", headers: authHeaders(dbAndFinanceToken), body: JSON.stringify({ dropoff_tariff_id: tariffId }) });
  const json = await res.json();
  assert.equal(res.status, 400, JSON.stringify(json));
  assert.match(json.error, /DROPOFF/);
});

test("PUT /v2/warehouses/:id con dropoff_tariff_id inexistente -> 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouses/${dropoffA}`, { method: "PUT", headers: authHeaders(dbAndFinanceToken), body: JSON.stringify({ dropoff_tariff_id: 999999999 }) });
  assert.equal(res.status, 404);
});

test("PUT /v2/warehouses/:id con dropoff_tariff_id=null limpia la asignación", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa(uniqueTariffName("paralimpiar"), 55);
  await asignarTarifa(dropoffA, tariffId);
  const res = await fetch(`${baseUrl}/v2/warehouses/${dropoffA}`, { method: "PUT", headers: authHeaders(dbAndFinanceToken), body: JSON.stringify({ dropoff_tariff_id: null }) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse.dropoff_tariff_id, null);
});

// --- Congelamiento en recepción ---

test("Recepción en un Dropoff CON tarifa asignada usa esa tarifa", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa(uniqueTariffName("recepcion"), 180);
  await asignarTarifa(dropoffA, tariffId);
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  const res = await recibirEn(pickerAToken, tracking);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  assert.equal(await feeDe(deliveryId), "180.00");
  await asignarTarifa(dropoffA, null);
});

test("Recepción en un Dropoff SIN ninguna tarifa asignada: la recepción sigue, el evento queda NULL (nunca 0 implícito)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await asignarTarifa(dropoffA, null);
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  const res = await recibirEn(pickerAToken, tracking);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  assert.equal(await feeDe(deliveryId), null);
});

test("0.00 asignado explícitamente es distinto de NULL (sin asignar)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tariffId = await crearTarifa(uniqueTariffName("cero"), 0);
  await asignarTarifa(dropoffA, tariffId);
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  const res = await recibirEn(pickerAToken, tracking);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  const fee = await feeDe(deliveryId);
  assert.equal(fee, "0.00");
  assert.notEqual(fee, null);
  await asignarTarifa(dropoffA, null);
});

test("CROSSDOCK nunca genera tarifa (no puede tener una asignada, y el evento queda sin reception_fee_amount igual)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const crossdockPickerToken = await crearPicker(crossdockC);
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  const res = await recibirEn(crossdockPickerToken, tracking);
  assert.equal(res.status, 200, JSON.stringify(await res.json()));
  assert.equal(await feeDe(deliveryId), null);
});

test("Reingreso real al mismo Dropoff tras colecta: segundo ARRIVED_WAREHOUSE usa la tarifa vigente en ESE momento, no la primera", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const dropoffReentry = await crearWarehouse(`test-dtariff-reentry-${Date.now()}`, "DROPOFF");
  await crearShelfSinClasificar(dropoffReentry, "DTR");
  const pickerReentryToken = await crearPicker(dropoffReentry);
  const tariff1 = await crearTarifa(uniqueTariffName("reentry1"), 111);
  await asignarTarifa(dropoffReentry, tariff1);

  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);
  const recv1 = await recibirEn(pickerReentryToken, tracking);
  assert.equal(recv1.status, 200, JSON.stringify(await recv1.json()));
  assert.equal(await feeDe(deliveryId), "111.00");

  const { routeId, stopId } = await armarRutaDesdeDropoff(dropoffReentry, driverId, driverToken);
  const outcomeRes = await colectar(routeId, stopId, deliveryId, driverToken);
  assert.equal(outcomeRes.status, 200, JSON.stringify(await outcomeRes.json()));

  const tariff2 = await crearTarifa(uniqueTariffName("reentry2"), 222);
  await asignarTarifa(dropoffReentry, tariff2);

  const recv2 = await recibirEn(pickerReentryToken, tracking);
  assert.equal(recv2.status, 200, JSON.stringify(await recv2.json()));

  const eventos = await pool.query(
    `SELECT reception_fee_amount FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'ARRIVED_WAREHOUSE' ORDER BY at, id`,
    [deliveryId]
  );
  assert.equal(eventos.rows.length, 2, "dos recepciones reales, dos eventos");
  assert.equal(eventos.rows[0].reception_fee_amount, "111.00", "el primero nunca se pisa");
  assert.equal(eventos.rows[1].reception_fee_amount, "222.00", "el segundo refleja la tarifa vigente en ESE momento");
});

// Escenario pedido explícitamente antes del commit: una tarifa COMPARTIDA
// por dos Dropoffs, editada en el catálogo (no reasignada) -- confirma que
// el catálogo es realmente reutilizable (un solo UPDATE afecta a los dos),
// que lo ya congelado no se toca, y que la asignación en sí (warehouses.
// dropoff_tariff_id) no cambia en ninguno de los dos por el solo hecho de
// editar el importe.
test("Una tarifa asignada a DOS Dropoffs: editarla en el catálogo cambia el importe futuro en ambos, sin tocar lo histórico ni la asignación", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const whX = await crearWarehouse(`test-dtariff-compartidaX-${Date.now()}`, "DROPOFF");
  const whY = await crearWarehouse(`test-dtariff-compartidaY-${Date.now()}`, "DROPOFF");
  await crearShelfSinClasificar(whX, "DTX");
  await crearShelfSinClasificar(whY, "DTY");
  const pickerX = await crearPicker(whX);
  const pickerY = await crearPicker(whY);

  const tariffId = await crearTarifa(uniqueTariffName("compartida"), 100);
  await asignarTarifa(whX, tariffId);
  await asignarTarifa(whY, tariffId);

  // Recepciones históricas, con la tarifa en 100.
  const trackingXOld = uniqueTracking();
  const deliveryXOld = await crearDeliveryEntered(trackingXOld);
  assert.equal((await recibirEn(pickerX, trackingXOld)).status, 200);
  const trackingYOld = uniqueTracking();
  const deliveryYOld = await crearDeliveryEntered(trackingYOld);
  assert.equal((await recibirEn(pickerY, trackingYOld)).status, 200);
  assert.equal(await feeDe(deliveryXOld), "100.00");
  assert.equal(await feeDe(deliveryYOld), "100.00");

  // Se edita la MISMA fila del catálogo (no se crea una nueva, no se
  // reasigna nada) -- esto es lo que hace reutilizable al catálogo.
  const editRes = await fetch(`${baseUrl}/v2/dropoff-tariff/catalog/${tariffId}`, {
    method: "PUT", headers: authHeaders(financeToken), body: JSON.stringify({ name: uniqueTariffName("compartida-editada"), amount: 250 }),
  });
  assert.equal(editRes.status, 200, JSON.stringify(await editRes.json()));

  // La asignación de cada Warehouse no se tocó.
  const assigned = await pool.query(`SELECT id, dropoff_tariff_id FROM public.warehouses WHERE id = ANY($1::int[]) ORDER BY id`, [[whX, whY]]);
  for (const row of assigned.rows) assert.equal(row.dropoff_tariff_id, tariffId, "la asignación sigue siendo la misma fila, nunca cambió");

  // Recepciones NUEVAS, después de editar: las dos usan el importe nuevo.
  const trackingXNew = uniqueTracking();
  const deliveryXNew = await crearDeliveryEntered(trackingXNew);
  assert.equal((await recibirEn(pickerX, trackingXNew)).status, 200);
  const trackingYNew = uniqueTracking();
  const deliveryYNew = await crearDeliveryEntered(trackingYNew);
  assert.equal((await recibirEn(pickerY, trackingYNew)).status, 200);
  assert.equal(await feeDe(deliveryXNew), "250.00", "Dropoff X usa el importe nuevo");
  assert.equal(await feeDe(deliveryYNew), "250.00", "Dropoff Y usa el importe nuevo");

  // Lo histórico de los dos sigue exactamente como quedó congelado.
  assert.equal(await feeDe(deliveryXOld), "100.00", "la recepción histórica de X no se alteró");
  assert.equal(await feeDe(deliveryYOld), "100.00", "la recepción histórica de Y no se alteró");
});

// --- Reporte (sin cambios de modelo, re-confirmado) ---

test("GET /v2/dropoff-tariff/report: cada ARRIVED_WAREHOUSE se cuenta una sola vez, NULL/0.00 se distinguen, SHELVED no aparece", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const dropoffReport = await crearWarehouse(`test-dtariff-report-${Date.now()}`, "DROPOFF");
  await crearShelfSinClasificar(dropoffReport, "DTREP");
  const pickerReportToken = await crearPicker(dropoffReport);
  const tariffCero = await crearTarifa(uniqueTariffName("report-cero"), 0);

  const trackingValued = uniqueTracking();
  const deliveryValued = await crearDeliveryEntered(trackingValued);
  const tariffValued = await crearTarifa(uniqueTariffName("report-valued"), 50);
  await asignarTarifa(dropoffReport, tariffValued);
  await recibirEn(pickerReportToken, trackingValued);

  await asignarTarifa(dropoffReport, tariffCero);
  const trackingCero = uniqueTracking();
  const deliveryCero = await crearDeliveryEntered(trackingCero);
  await recibirEn(pickerReportToken, trackingCero);

  await asignarTarifa(dropoffReport, null);
  const trackingNull = uniqueTracking();
  const deliveryNull = await crearDeliveryEntered(trackingNull);
  await recibirEn(pickerReportToken, trackingNull);

  const totalEventos = await pool.query(`SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE warehouse_id = $1`, [dropoffReport]);
  assert.equal(totalEventos.rows[0].n, 6, "3 recepciones = ARRIVED_WAREHOUSE + SHELVED cada una");

  const from = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/report?warehouse_id=${dropoffReport}&from=${from}&to=${to}`, { headers: authHeaders(financeToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));

  assert.equal(json.receptions.length, 3, "cada ARRIVED_WAREHOUSE se cuenta una sola vez, SHELVED no aparece");
  const ids = new Set(json.receptions.map((r) => r.event_id));
  assert.equal(ids.size, 3, "sin duplicados");
  assert.equal(json.valued_count, 2);
  assert.equal(json.unvalued_count, 1);
  assert.equal(json.total_amount, 50, "0.00 suma, NULL no");

  const byDelivery = Object.fromEntries(json.receptions.map((r) => [r.delivery_id, r.reception_fee_amount]));
  assert.equal(byDelivery[deliveryValued], "50.00");
  assert.equal(byDelivery[deliveryCero], "0.00");
  assert.equal(byDelivery[deliveryNull], null);
});

test("GET /v2/dropoff-tariff/report: warehouse_id de un CROSSDOCK -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/dropoff-tariff/report?warehouse_id=${crossdockC}&from=2026-01-01&to=2026-01-31`, { headers: authHeaders(financeToken) });
  assert.equal(res.status, 400);
});
