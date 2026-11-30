// Recepción Multi-Warehouse: cada recepción queda en el Warehouse del
// Picker autenticado, con warehouse_id persistido en delivery_ops_events,
// historial inmutable ante reasignación, idempotencia de reescaneo, y
// compatibilidad con Larrazabal (ver informe "LYNX — Multi-Warehouse,
// Dropoffs, Pickers y Estanterías", PR 3). Puntos 2/3/4/6 (Picker sin
// Warehouse, Warehouse inactivo, Driver, estantería de otro Warehouse) ya
// están cubiertos en warehousePickerReceive.test.js (PR 1) -- no se
// duplican acá. Mismo patrón HTTP real.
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

let warehouseA, warehouseB, shelfA, shelfB;
let pickerAToken, pickerAUserId, pickerBToken;

const created = { deliveryIds: [], userIds: [], warehouseIds: [], shelfIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

// Date.now() + offset chico no alcanza bajo ejecución concurrente entre
// archivos de test (colisión real confirmada contra deliveries_tracking_key,
// validación final PR 5) -- se agrega entropía real, formato solo-dígitos
// (/^\d+$/, como exige /receive).
function uniqueTracking() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}

async function crearWarehouseConSinClasificar(name) {
  const w = await pool.query(`INSERT INTO public.warehouses (name, type, active) VALUES ($1,'DROPOFF',true) RETURNING id`, [name]);
  const warehouseId = w.rows[0].id;
  created.warehouseIds.push(warehouseId);
  const shelf = await shelves.createShelf(pool, { warehouse_id: warehouseId, code: name.slice(0, 8).toUpperCase().replace(/[^A-Z0-9-]/g, "") || "SC" });
  created.shelfIds.push(shelf.id);
  await pool.query(`UPDATE public.warehouse_shelves SET unclassified = true WHERE id = $1`, [shelf.id]);
  return { warehouseId, shelfId: shelf.id };
}

async function crearPicker(warehouseId) {
  const stamp = Date.now() + Math.random();
  const username = `test-mw-picker-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id)
     VALUES ($1,false,false,true,false,'PICKER',$2)`,
    [userId, warehouseId]
  );
  const token = jwt.sign({ id: userId, username, rol: "ADMIN", active: true }, JWT_SECRET);
  return { userId, token };
}

async function crearDeliveryEntered(tracking) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen)
     VALUES ('manual', 'Multi Warehouse Test', 'Calle Test 1', NULL, 'CABA', $1, 'particular') RETURNING id`,
    [tracking]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex, geo_status) VALUES ($1, 'Pendiente', NOW(), 'resolved')`,
    [id]
  );
  return id;
}

async function eventosDe(deliveryId) {
  const { rows } = await pool.query(
    `SELECT id::int AS id, to_status, warehouse_id::int AS warehouse_id, actor, at FROM public.delivery_ops_events WHERE delivery_id = $1 ORDER BY at, id`,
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

  const wa = await crearWarehouseConSinClasificar(`test-mw-A-${Date.now()}`);
  warehouseA = wa.warehouseId; shelfA = wa.shelfId;
  const wb = await crearWarehouseConSinClasificar(`test-mw-B-${Date.now()}`);
  warehouseB = wb.warehouseId; shelfB = wb.shelfId;

  const pa = await crearPicker(warehouseA);
  pickerAToken = pa.token; pickerAUserId = pa.userId;
  const pb = await crearPicker(warehouseB);
  pickerBToken = pb.token;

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

// 1 · Recepción en dos Warehouses activos distintos.
test("Dos Warehouses activos: cada Picker recepciona en el SUYO, nunca cruzado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const trackingA = uniqueTracking();
  const trackingB = uniqueTracking();
  await crearDeliveryEntered(trackingA);
  await crearDeliveryEntered(trackingB);

  const resA = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking: trackingA }) });
  const jsonA = await resA.json();
  assert.equal(resA.status, 200, JSON.stringify(jsonA));

  const resB = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerBToken), body: JSON.stringify({ tracking: trackingB }) });
  const jsonB = await resB.json();
  assert.equal(resB.status, 200, JSON.stringify(jsonB));

  const shelfRowA = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.warehouse_shelves WHERE id = $1`, [jsonA.shelf.id]);
  const shelfRowB = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.warehouse_shelves WHERE id = $1`, [jsonB.shelf.id]);
  assert.equal(shelfRowA.rows[0].warehouse_id, warehouseA);
  assert.equal(shelfRowB.rows[0].warehouse_id, warehouseB);
  assert.notEqual(warehouseA, warehouseB);
});

// 8 · Persistencia correcta de warehouse_id en los eventos (ARRIVED_WAREHOUSE y SHELVED).
test("delivery_ops_events: ambos eventos de la recepción (ARRIVED_WAREHOUSE y SHELVED) quedan con el warehouse_id correcto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking }) });
  assert.equal(res.status, 200);

  const eventos = await eventosDe(deliveryId);
  const arrived = eventos.find((e) => e.to_status === "ARRIVED_WAREHOUSE");
  const shelved = eventos.find((e) => e.to_status === "SHELVED");
  assert.ok(arrived, "debe existir el evento ARRIVED_WAREHOUSE");
  assert.ok(shelved, "debe existir el evento SHELVED");
  assert.equal(arrived.warehouse_id, warehouseA);
  assert.equal(shelved.warehouse_id, warehouseA);
  assert.ok(arrived.actor, "el actor existente se conserva, sin pisarlo por agregar warehouse_id");
  // Ajuste de seguridad PR 3: ARRIVED_WAREHOUSE y SHELVED siguen siendo DOS
  // eventos distintos (filas distintas), aunque ambos registren el mismo
  // warehouse_id -- agregar la columna no los fusionó en uno solo.
  assert.notEqual(arrived.id, shelved.id, "son dos filas distintas, no una fusionada");
  assert.notEqual(arrived.to_status, shelved.to_status);
});

test("ARRIVED_WAREHOUSE y SHELVED generados por un escaneo nunca se mezclan en un solo evento", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking }) });

  const eventos = await eventosDe(deliveryId);
  const porEstado = eventos.map((e) => e.to_status);
  assert.deepEqual(porEstado, ["ARRIVED_WAREHOUSE", "SHELVED"], "dos eventos en orden, cada uno con su propio to_status");
});

// No tocar eventos históricos con warehouse_id=NULL (anteriores a esta migración).
test("Un evento histórico con warehouse_id=NULL no se modifica al registrar una recepción nueva sobre el mismo Delivery", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  // Simula un evento histórico, anterior a la migración de warehouse_id.
  const historico = await pool.query(
    `INSERT INTO public.delivery_ops_events (delivery_id, from_status, to_status, source, actor, notes, warehouse_id)
     VALUES ($1,'ENTERED','ARRIVED_WAREHOUSE','scanner','picker-viejo','evento histórico simulado',NULL)
     RETURNING id::int AS id, warehouse_id, at`,
    [deliveryId]
  );
  const historicoId = historico.rows[0].id;
  const historicoAt = historico.rows[0].at;

  // Deja el Delivery en un estado desde el que un receive() real pueda avanzar.
  await pool.query(`UPDATE public.delivery_status SET ops_status = 'ARRIVED_WAREHOUSE' WHERE delivery_id = $1`, [deliveryId]);
  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking }) });
  assert.equal(res.status, 200);

  const historicoDespues = await pool.query(
    `SELECT warehouse_id, at FROM public.delivery_ops_events WHERE id = $1`,
    [historicoId]
  );
  assert.equal(historicoDespues.rows[0].warehouse_id, null, "el evento histórico sigue en NULL, nunca se completó retroactivamente");
  assert.deepEqual(historicoDespues.rows[0].at, historicoAt, "ni siquiera el timestamp se tocó");
});

// 5 · Reescaneo duplicado: no genera una segunda recepción ni duplica eventos.
test("Reescaneo del mismo paquete en el mismo Warehouse: already_here=true, sin eventos nuevos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  const first = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking }) });
  assert.equal(first.status, 200);
  const countAfterFirst = (await eventosDe(deliveryId)).length;
  assert.equal(countAfterFirst, 2, "ARRIVED_WAREHOUSE + SHELVED, una sola vez cada uno");

  const second = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking }) });
  const secondJson = await second.json();
  assert.equal(second.status, 200);
  assert.equal(secondJson.ops.already_here, true);

  const countAfterSecond = (await eventosDe(deliveryId)).length;
  assert.equal(countAfterSecond, countAfterFirst, "el reescaneo no agrega eventos nuevos");
});

// 7 · Reasignación de Picker: el historial de recepciones anteriores no cambia.
test("Reasignar al Picker a otro Warehouse NO altera el warehouse_id de eventos ya registrados", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(pickerAToken), body: JSON.stringify({ tracking }) });
  assert.equal(res.status, 200);
  const before = await eventosDe(deliveryId);
  const arrivedBefore = before.find((e) => e.to_status === "ARRIVED_WAREHOUSE");
  assert.equal(arrivedBefore.warehouse_id, warehouseA);

  // Reasignación administrativa del Picker a otro Warehouse.
  await pool.query(`UPDATE public.admin_data SET warehouse_id = $2 WHERE user_id = $1`, [pickerAUserId, warehouseB]);

  const after = await eventosDe(deliveryId);
  const arrivedAfter = after.find((e) => e.to_status === "ARRIVED_WAREHOUSE");
  assert.equal(arrivedAfter.warehouse_id, warehouseA, "el evento histórico sigue apuntando al Warehouse donde ocurrió, no al actual del Picker");
  assert.equal(after.length, before.length, "la reasignación no generó ni borró eventos");
});

// 9 · Compatibilidad con Larrazabal (warehouse real id=1): recepción real,
// end-to-end, sin tocar su estructura de estanterías existente.
test("Compatibilidad: Larrazabal (Warehouse real id=1) sigue recepcionando normalmente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const larrazabal = await pool.query(`SELECT id, type, active FROM public.warehouses WHERE id = 1`);
  if (!larrazabal.rows.length) return t.skip("no existe el Warehouse id=1 en este entorno");
  assert.equal(larrazabal.rows[0].type, "CROSSDOCK");
  assert.equal(larrazabal.rows[0].active, true);

  const shelvesBefore = await pool.query(`SELECT count(*)::int AS n FROM public.warehouse_shelves WHERE warehouse_id = 1`);

  const picker = await crearPicker(1);
  const tracking = uniqueTracking();
  const deliveryId = await crearDeliveryEntered(tracking);

  const res = await fetch(`${baseUrl}/v2/warehouse/receive`, { method: "POST", headers: authHeaders(picker.token), body: JSON.stringify({ tracking }) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));

  const shelfRow = await pool.query(`SELECT warehouse_id::int AS warehouse_id FROM public.warehouse_shelves WHERE id = $1`, [json.shelf.id]);
  assert.equal(shelfRow.rows[0].warehouse_id, 1);

  const eventos = await eventosDe(deliveryId);
  assert.equal(eventos.find((e) => e.to_status === "ARRIVED_WAREHOUSE").warehouse_id, 1);

  const shelvesAfter = await pool.query(`SELECT count(*)::int AS n FROM public.warehouse_shelves WHERE warehouse_id = 1`);
  assert.equal(shelvesAfter.rows[0].n, shelvesBefore.rows[0].n, "la estructura de estanterías de Larrazabal no se alteró");
});

// 6 (punto de /shelves, no cubierto en PR 1) · un Picker SIN ?warehouse_id=
// explícito recibe SUS propias estanterías, nunca el default global.
test("GET /v2/warehouse/shelves sin ?warehouse_id=: un Picker recibe las estanterías de SU Warehouse, no el default", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/warehouse/shelves`, { headers: authHeaders(pickerBToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.warehouse_id, warehouseB, "sin query param, el Picker B recibe el Warehouse B (el suyo), no el default global (Larrazabal)");
});
