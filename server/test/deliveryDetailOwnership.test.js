// Test de integración HTTP de GET /v2/deliveries/:id (Engineering Baseline,
// LYNX-IDOR-01): antes cualquier SELLER o DRIVER recorría los ids y se llevaba
// destinatario, márgenes de Lynx y el teléfono del chofer. Ahora:
// - SELLER: solo envíos de sus tiendas (sellerOwnsStore por d.store_id);
// - DRIVER: solo los que le tocaron, directo (driver_id) o por un recorrido
//   suyo (driverOwnsDelivery);
// - cada rol ve solo su parte de la plata; el ADMIN ve todo.
// Monta solo verifyToken + el router de /v2/deliveries, mismo patrón que
// deliveryLabelsPrinting.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const deliveryRoutes = require("../current/delivery/delivery");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [], sellerIds: [], driverIds: [], storeIds: [], deliveryIds: [], routeIds: [] };

let seq = 0;
async function crearUsuario(rol) {
  seq += 1;
  const marca = `delivery-idor-test-${Date.now()}-${seq}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, phone) VALUES ($1, $2, 'x', $3, '1155550000') RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  // Un administrador como los de prod (casillas de datos, usuarios y depósito):
  // desde la tanda 4 (19-nov) las rutas compartidas le piden un permiso.
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active) VALUES ($1, TRUE, TRUE, TRUE, FALSE, TRUE)`,
      [rows[0].id]
    );
  }
  return rows[0].id;
}

async function crearSeller(userId) {
  const { rows } = await pool.query(`INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [userId]);
  created.sellerIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDriver(userId) {
  const { rows } = await pool.query(
    `INSERT INTO public.driver_data (user_id, vehiculo, patente) VALUES ($1, 'Moto', 'AA000AA') RETURNING id`,
    [userId]
  );
  created.driverIds.push(rows[0].id);
  return rows[0].id;
}

async function crearStore() {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id`,
    [`Store Delivery IDOR Test ${Date.now()}-${Math.random()}`]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDelivery(storeId, driverId = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (store_id, driver_id, nombre_destinatario) VALUES ($1, $2, 'Destinatario de prueba') RETURNING id`,
    [storeId, driverId]
  );
  const id = Number(rows[0].id);
  created.deliveryIds.push(id);
  await pool.query(
    `INSERT INTO public.delivery_financials
       (delivery_id, costo_envio, total, precio_cliente, precio_chofer, porcentaje_chofer, neto_chofer, ganancia, descuento, ganancia_real)
     VALUES ($1, 1000, 1000, 1000, 700, 70, 700, 300, 0, 300)`,
    [id]
  );
  return id;
}

// Un recorrido del chofer con el envío en una parada de entrega.
async function enRecorrido(driverId, deliveryId) {
  const { rows } = await pool.query(
    `INSERT INTO public.routes (type, status, driver_id, scheduled_date) VALUES ('DELIVERY', 'ASSIGNED', $1, CURRENT_DATE) RETURNING id`,
    [driverId]
  );
  created.routeIds.push(rows[0].id);
  const stop = await pool.query(
    `INSERT INTO public.route_stops (route_id, sequence, type) VALUES ($1, 1, 'DELIVERY') RETURNING id`,
    [rows[0].id]
  );
  await pool.query(
    `INSERT INTO public.route_stop_deliveries (route_stop_id, delivery_id) VALUES ($1, $2)`,
    [stop.rows[0].id, deliveryId]
  );
}

const tokenDe = (userId, rol) => jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);

let tokens = {};
let deliveryDirecto, deliveryRecorrido;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const sellerUser = await crearUsuario("SELLER");
  const sellerId = await crearSeller(sellerUser);
  const otroSellerUser = await crearUsuario("SELLER");
  await crearSeller(otroSellerUser);
  const choferUser = await crearUsuario("DRIVER");
  const choferId = await crearDriver(choferUser);
  const otroChoferUser = await crearUsuario("DRIVER");
  await crearDriver(otroChoferUser);
  const adminUser = await crearUsuario("ADMIN");

  const store = await crearStore();
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [sellerId, store]);
  deliveryDirecto = await crearDelivery(store, choferId);
  deliveryRecorrido = await crearDelivery(store);
  await enRecorrido(choferId, deliveryRecorrido);

  tokens = {
    seller: tokenDe(sellerUser, "SELLER"),
    otroSeller: tokenDe(otroSellerUser, "SELLER"),
    chofer: tokenDe(choferUser, "DRIVER"),
    otroChofer: tokenDe(otroChoferUser, "DRIVER"),
    admin: tokenDe(adminUser, "ADMIN"),
  };

  const app = express();
  app.use(express.json());
  app.use("/v2/deliveries", verifyToken, deliveryRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (!dbAvailable) return;
  await pool.query(`DELETE FROM public.routes WHERE id = ANY($1::bigint[])`, [created.routeIds]);
  await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::bigint[])`, [created.deliveryIds]);
  await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.driver_data WHERE id = ANY($1::int[])`, [created.driverIds]);
  await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

async function get(id, token) {
  const res = await fetch(`${baseUrl}/v2/deliveries/${id}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: await res.json() };
}

test("SELLER: ve el envío de su tienda; otro SELLER recibe 403 sin datos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const propio = await get(deliveryDirecto, tokens.seller);
  assert.equal(propio.status, 200);
  assert.equal(Number(propio.body.delivery.id), deliveryDirecto);

  const ajeno = await get(deliveryDirecto, tokens.otroSeller);
  assert.equal(ajeno.status, 403);
  assert.equal(ajeno.body.delivery, undefined);
});

test("DRIVER: ve lo asignado directo y lo de su recorrido; otro chofer recibe 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const id of [deliveryDirecto, deliveryRecorrido]) {
    const propio = await get(id, tokens.chofer);
    assert.equal(propio.status, 200, `envío ${id}`);
    const ajeno = await get(id, tokens.otroChofer);
    assert.equal(ajeno.status, 403, `envío ${id}`);
    assert.equal(ajeno.body.delivery, undefined);
  }
});

test("un envío inexistente sigue dando 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { status } = await get(2147483000, tokens.seller);
  assert.equal(status, 404);
});

test("cada rol ve su parte de la plata; el ADMIN ve todo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const seller = (await get(deliveryDirecto, tokens.seller)).body.delivery;
  for (const campo of ["costo_envio", "total", "precio_cliente", "descuento"]) assert.ok(campo in seller, `SELLER ve ${campo}`);
  for (const campo of ["ganancia", "ganancia_real", "precio_chofer", "porcentaje_chofer", "neto_chofer"]) {
    assert.equal(campo in seller, false, `SELLER no ve ${campo}`);
  }
  assert.ok(seller.driver, "SELLER ve quién lleva el envío");
  assert.equal("phone" in seller.driver, false, "SELLER no ve el teléfono del chofer");

  const chofer = (await get(deliveryDirecto, tokens.chofer)).body.delivery;
  for (const campo of ["precio_chofer", "porcentaje_chofer", "neto_chofer"]) assert.ok(campo in chofer, `DRIVER ve ${campo}`);
  for (const campo of ["costo_envio", "total", "precio_cliente", "descuento", "ganancia", "ganancia_real"]) {
    assert.equal(campo in chofer, false, `DRIVER no ve ${campo}`);
  }

  const admin = (await get(deliveryDirecto, tokens.admin)).body.delivery;
  for (const campo of ["costo_envio", "precio_cliente", "precio_chofer", "neto_chofer", "ganancia", "ganancia_real"]) {
    assert.ok(campo in admin, `ADMIN ve ${campo}`);
  }
  assert.equal(admin.driver.phone, "1155550000");
});

// Auditoría de permisos 19-nov-2026, RUT-08: quien entra solo por el depósito
// (sin ver envíos) no ve la plata del envío.
test("ADMIN solo con depósito: ve el envío pero no los importes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const marca = `delivery-idor-test-${Date.now()}-deposito`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  created.userIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, warehouse_access, active) VALUES ($1, TRUE, TRUE)`, [rows[0].id]);
  const res = await get(deliveryDirecto, tokenDe(rows[0].id, "ADMIN"));
  assert.equal(res.status, 200);
  for (const campo of ["costo_envio", "total", "precio_cliente", "precio_chofer", "neto_chofer", "ganancia", "ganancia_real", "descuento"]) {
    assert.equal(campo in res.body.delivery, false, `no ve ${campo}`);
  }
});
