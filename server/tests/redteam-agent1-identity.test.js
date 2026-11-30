// RED TEAM — Agente 1 (identidad/IDOR/privilegios). Prueba activa real contra
// Postgres local + servidor Node local, con fixtures descartables marcadas
// con MARK. No toca producción ni servicios externos. Ver informe Red Team.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const storeRoutes = require("../current/seller/store");
const deliveryRoutes = require("../current/delivery/delivery");
const tokensRoutes = require("../current/seller/tokens");
const authRoutes = require("../auth/auth");
const adminRoutes = require("../current/admin");
const usersRoutes = require("../current/users");
const locationsRoutes = require("../current/driver/locations");
const bcrypt = require("bcryptjs");

const JWT_SECRET = process.env.JWT_SECRET;
const MARK = `redteam1-${Date.now()}`;

let server, baseUrl;
const created = { userIds: [], sellerIds: [], storeIds: [], driverIds: [], deliveryIds: [] };

function authHeaders(token) { return { Authorization: `Bearer ${token}` }; }
function tokenFor(userId, rol) {
  return jwt.sign({ id: userId, username: `${MARK}-${rol}-${userId}`, rol, active: true, ver: 0 }, JWT_SECRET);
}

async function crearUsuario(rol) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, token_version) VALUES ($1,$2,'x',$3,0) RETURNING id`,
    [`${MARK}-${rol}-${Date.now()}-${Math.random().toString(36).slice(2,6)}`, `${MARK}-${rol}-${Math.random()}@test.local`, rol]
  );
  created.userIds.push(rows[0].id);
  return rows[0].id;
}

test.before(async () => {
  // Seller A (atacante) y su propia tienda (A)
  const userSellerA = await crearUsuario("SELLER");
  const sellerA = (await pool.query(
    `INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [userSellerA]
  )).rows[0].id;
  created.sellerIds.push(sellerA);
  const storeA = (await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, external_token) VALUES ($1, true, 'secreto-A') RETURNING id`,
    [`${MARK} Tienda Propia A`]
  )).rows[0].id;
  created.storeIds.push(storeA);
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1,$2)`, [sellerA, storeA]);

  // Store B: NO le pertenece a Seller A -- es de otro seller (víctima)
  const userSellerB = await crearUsuario("SELLER");
  const sellerB = (await pool.query(
    `INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [userSellerB]
  )).rows[0].id;
  created.sellerIds.push(sellerB);
  const storeB = (await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, external_token) VALUES ($1, true, 'secreto-B-victima') RETURNING id`,
    [`${MARK} Tienda Victima B`]
  )).rows[0].id;
  created.storeIds.push(storeB);
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1,$2)`, [sellerB, storeB]);

  // Delivery real colgado de Store B, con datos comerciales sensibles
  const deliveryB = (await pool.query(
    `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, costo, tracking)
     VALUES ($1, $2, $3, 12345.67, $4) RETURNING id`,
    [storeB, `${MARK} Destinatario Secreto`, `${MARK} Calle Falsa 123`, Math.floor(Math.random()*1e8)]
  )).rows[0].id;
  created.deliveryIds.push(deliveryB);
  await pool.query(`INSERT INTO public.delivery_financials (delivery_id, costo_envio, precio_cliente, precio_chofer, ganancia)
                     VALUES ($1, 1000, 2000, 800, 1200)`, [deliveryB]);

  // Driver A (atacante) y Driver B (víctima), sin relación entre sí
  const userDriverA = await crearUsuario("DRIVER");
  const driverA = (await pool.query(
    `INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [userDriverA]
  )).rows[0].id;
  created.driverIds.push(driverA);

  const userDriverB = await crearUsuario("DRIVER");
  const driverB = (await pool.query(
    `INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [userDriverB]
  )).rows[0].id;
  created.driverIds.push(driverB);

  // Delivery asignado a Driver B (para probar cross-driver desde Driver A)
  const deliveryDriverB = (await pool.query(
    `INSERT INTO public.deliveries (store_id, driver_id, nombre_destinatario, costo, tracking)
     VALUES ($1, $2, $3, 999.99, $4) RETURNING id`,
    [storeB, driverB, `${MARK} Paquete de Driver B`, Math.floor(Math.random()*1e8)]
  )).rows[0].id;
  created.deliveryIds.push(deliveryDriverB);

  global.__rt1 = { userSellerA, sellerA, storeA, userSellerB, sellerB, storeB, deliveryB, userDriverA, driverA, userDriverB, driverB, deliveryDriverB };

  const app = express();
  app.use(express.json());
  app.use("/v2/stores", verifyToken, storeRoutes);
  app.use("/v2/deliveries", verifyToken, deliveryRoutes);
  app.use("/v2/tokens", verifyToken, tokensRoutes);
  app.use("/v2/auth", authRoutes);
  app.use("/v2/admins", verifyToken, adminRoutes);
  app.use("/v2/users", verifyToken, usersRoutes);
  app.use("/v2/driver-locations", verifyToken, locationsRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  const d = global.__rt1 || {};
  await pool.query(`DELETE FROM public.delivery_financials WHERE delivery_id = ANY($1::int[])`, [created.deliveryIds]);
  await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
  await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  await pool.query(`DELETE FROM public.driver_data WHERE id = ANY($1::int[])`, [created.driverIds]);
  await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
});

test("RT1-IDOR-A — SELLER A puede leer el detalle de Store B (no es suya)", async () => {
  const d = global.__rt1;
  const token = tokenFor(d.userSellerA, "SELLER");
  const res = await fetch(`${baseUrl}/v2/stores/${d.storeB}`, { headers: authHeaders(token) });
  const body = await res.json();
  console.log("RT1-IDOR-A status:", res.status, "nombre_fantasia visible:", body.store?.nombre_fantasia);
  assert.equal(res.status, 200, "se esperaba 403/404 si hubiera ownership check -- da 200: SIN control de propiedad");
  assert.equal(body.store?.id, d.storeB);
});

test("RT1-IDOR-B — SELLER A puede leer TODOS los deliveries de Store B, con datos comerciales ajenos", async () => {
  const d = global.__rt1;
  const token = tokenFor(d.userSellerA, "SELLER");
  const res = await fetch(`${baseUrl}/v2/stores/${d.storeB}/deliveries`, { headers: authHeaders(token) });
  const body = await res.json();
  const match = body.deliveries?.find((x) => x.id === d.deliveryB);
  console.log("RT1-IDOR-B status:", res.status, "destinatario filtrado de otra tienda visible:", match?.nombre_destinatario, "costo:", match?.costo);
  assert.equal(res.status, 200, "sin ownership check: 200 en vez de 403");
  assert.ok(match, "el delivery de la tienda ajena aparece en la respuesta");
  assert.equal(match.nombre_destinatario, `${MARK} Destinatario Secreto`);
});

test("RT1-IDOR-C — SELLER A puede leer el detalle completo (con financials) de un Delivery de Store B por /v2/deliveries/:id", async () => {
  const d = global.__rt1;
  const token = tokenFor(d.userSellerA, "SELLER");
  const res = await fetch(`${baseUrl}/v2/deliveries/${d.deliveryB}`, { headers: authHeaders(token) });
  const body = await res.json();
  console.log("RT1-IDOR-C status:", res.status, "precio_cliente visible:", body.delivery?.precio_cliente, "ganancia visible:", body.delivery?.ganancia);
  assert.equal(res.status, 200);
  assert.equal(body.delivery?.id, d.deliveryB);
  assert.ok(body.delivery?.precio_cliente !== undefined, "datos financieros de una tienda ajena expuestos a un SELLER sin relacion");
});

test("RT1-IDOR-D — DRIVER A puede leer el detalle de un Delivery asignado a DRIVER B, con el teléfono/patente de B", async () => {
  const d = global.__rt1;
  const token = tokenFor(d.userDriverA, "DRIVER");
  const res = await fetch(`${baseUrl}/v2/deliveries/${d.deliveryDriverB}`, { headers: authHeaders(token) });
  const body = await res.json();
  console.log("RT1-IDOR-D status:", res.status, "driver_id en respuesta:", body.delivery?.driver?.id, "esperado (ajeno):", d.driverB);
  assert.equal(res.status, 200);
  assert.equal(Number(body.delivery?.driver?.id), d.driverB, "DRIVER A ve datos del Delivery de DRIVER B sin ninguna relacion");
});

test("RT1-S10 — ADMIN con db_access puede leer el token ML de una cuenta ajena vía /v2/tokens", async (t) => {
  // mercado_token depende de account_data -- si la tabla no existe en esta base, se marca Pendiente.
  let hasTable = true;
  try {
    await pool.query(`SELECT 1 FROM public.mercado_token LIMIT 1`);
  } catch { hasTable = false; }
  if (!hasTable) return t.skip("public.mercado_token no disponible en este Postgres local");

  const adminUserId = await crearUsuario("ADMIN");
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, true, false, false, false)`,
    [adminUserId]
  );
  created.userIds.push(adminUserId);

  const account = (await pool.query(
    `INSERT INTO public.account_data (ml_user_id, provider, display_name) VALUES (999999, 'mercadolibre', $1) RETURNING id`,
    [`${MARK} Cuenta ML Victima`]
  ).catch((e) => { console.log("insert account_data fallo:", e.message); return null; }));
  if (!account) return t.skip("No se pudo crear account_data fixture (esquema distinto)");
  const accountId = account.rows[0].id;
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [global.__rt1.storeB, accountId]);

  const tokenRow = await pool.query(
    `INSERT INTO public.mercado_token (account_id, user_id, access_token, refresh_token, expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [accountId, global.__rt1.userSellerB, "APP_USR-FAKE-ACCESS-TOKEN-NOT-REAL", "TG-FAKE-REFRESH-TOKEN-NOT-REAL", Date.now() + 3600_000]
  ).catch((e) => { console.log("insert mercado_token fallo:", e.message); return null; });
  if (!tokenRow) return t.skip("No se pudo insertar fixture en mercado_token (columnas distintas)");

  const adminToken = tokenFor(adminUserId, "ADMIN");
  const res = await fetch(`${baseUrl}/v2/tokens`, { headers: authHeaders(adminToken) });
  const body = await res.json();
  const found = Array.isArray(body.tokens) ? body.tokens.find((r) => r.id === tokenRow.rows[0].id) : null;
  console.log("RT1-S10 status:", res.status, "total tokens devueltos:", body.tokens?.length, "encontrado el de la cuenta ajena:", !!found, "access_token visible (primeros 12 char):", found?.access_token?.slice(0,12));
  // cleanup inline porque no está en `created`
  await pool.query(`DELETE FROM public.mercado_token WHERE id = $1`, [tokenRow.rows[0].id]);
  await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = $1`, [accountId]);
  await pool.query(`DELETE FROM public.account_data WHERE id = $1`, [accountId]);
  assert.equal(res.status, 200);
  assert.ok(found, "el token de una cuenta ML que NO pertenece a este admin aparece igual en la lista completa");
  assert.equal(found.access_token, "APP_USR-FAKE-ACCESS-TOKEN-NOT-REAL");
});

test("RT1-S8 — enumeración de usuario en /v2/auth/login (mensaje de error distinto)", async () => {
  const resNoExiste = await fetch(`${baseUrl}/v2/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: `${MARK}-no-existe-nunca`, password: "cualquiera" }),
  });
  const bodyNoExiste = await resNoExiste.json();

  const userId = await crearUsuario("SELLER");
  const hash = await bcrypt.hash("ClaveReal#2026", 10);
  const username = `${MARK}-s8-real`;
  await pool.query(`UPDATE public.users SET username=$2, password=$3 WHERE id=$1`, [userId, username, hash]);

  const resExisteMal = await fetch(`${baseUrl}/v2/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "claveIncorrecta" }),
  });
  const bodyExisteMal = await resExisteMal.json();

  console.log("RT1-S8 usuario inexistente:", resNoExiste.status, bodyNoExiste.error, "| usuario real, clave mala:", resExisteMal.status, bodyExisteMal.error);
  assert.equal(resNoExiste.status, 401);
  assert.equal(resExisteMal.status, 401);
  assert.notEqual(bodyNoExiste.error, bodyExisteMal.error, "los mensajes deberían ser iguales para no permitir enumerar usernames validos");
});

test("RT1-S13 — un SELLER no puede autoescalarse a ADMIN vía PUT /v2/users/:id ni crearse una fila en /v2/admins", async () => {
  const d = global.__rt1;
  const token = tokenFor(d.userSellerA, "SELLER");

  const resUserPut = await fetch(`${baseUrl}/v2/users/${d.userSellerA}`, {
    method: "PUT", headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify({ user: { rol: "ADMIN" } }),
  });
  console.log("RT1-S13 PUT /v2/users/:id (self, rol=ADMIN) status:", resUserPut.status);

  const resAdminPost = await fetch(`${baseUrl}/v2/admins`, {
    method: "POST", headers: { "Content-Type": "application/json", ...authHeaders(token) },
    body: JSON.stringify({ userID: d.userSellerA, db_access: true, user_access: true }),
  });
  console.log("RT1-S13 POST /v2/admins (self, db_access=true) status:", resAdminPost.status);

  assert.equal(resUserPut.status, 403, "requireAdminPermit debería bloquear a un SELLER sin user_access");
  assert.equal(resAdminPost.status, 403, "requireAdminPermit debería bloquear a un SELLER sin user_access");

  // Confirmación: el rol en la base sigue siendo SELLER, no ADMIN.
  const check = await pool.query(`SELECT rol FROM public.users WHERE id=$1`, [d.userSellerA]);
  assert.equal(check.rows[0].rol, "SELLER");
});

test("RT1-S7/W12 — un token firmado antes de cambiar la contraseña queda revocado por token_version", async () => {
  const userId = await crearUsuario("SELLER");
  const oldToken = tokenFor(userId, "SELLER"); // ver=0, como el usuario recién creado

  const resBefore = await fetch(`${baseUrl}/v2/auth/renew`, { method: "POST", headers: authHeaders(oldToken) });
  console.log("RT1-S7 antes de cambiar password, token ver=0 contra /v2/auth/renew -- status:", resBefore.status);

  // Cambiar password dispara el trigger users_bump_token_version (ver server/sql).
  const newHash = await bcrypt.hash("OtraClave#2026", 10);
  await pool.query(`UPDATE public.users SET password=$2 WHERE id=$1`, [userId, newHash]);
  const row = await pool.query(`SELECT token_version FROM public.users WHERE id=$1`, [userId]);
  console.log("RT1-S7 token_version tras cambiar password:", row.rows[0].token_version);

  const resAfter = await fetch(`${baseUrl}/v2/auth/renew`, { method: "POST", headers: authHeaders(oldToken) });
  const bodyAfter = await resAfter.json();
  console.log("RT1-S7 mismo token viejo (ver=0) después de cambiar password -- status:", resAfter.status, bodyAfter.error);

  assert.ok(row.rows[0].token_version > 0, "el trigger debería haber incrementado token_version");
  assert.equal(resAfter.status, 401, "el token viejo debería quedar revocado");
  assert.equal(bodyAfter.error, "Sesión revocada");
});

test("RT1-S7-LIVE — en esta rama (1e552e1), un PICKER sin db_access ve la posición de TODOS los choferes vía /v2/driver-locations/last", async () => {
  const d = global.__rt1;
  // PICKER: ADMIN con profile='PICKER', warehouse_access=true, db_access=false (nunca lo necesita para su trabajo real).
  const pickerUserId = await crearUsuario("ADMIN");
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile)
     VALUES ($1, false, false, true, false, 'PICKER')`,
    [pickerUserId]
  );
  created.userIds.push(pickerUserId);

  // Posición real de Driver B (la "víctima"), sin relación alguna con el Picker.
  await pool.query(
    `INSERT INTO public.driver_positions (driver_id, latitude, longitude, recorded_at, received_at)
     VALUES ($1, -34.6, -58.4, NOW(), NOW())
     ON CONFLICT (driver_id, recorded_at) DO NOTHING`,
    [d.driverB]
  ).catch((e) => console.log("insert driver_positions fallo (se reporta igual, no bloquea el resto):", e.message));

  const pickerToken = tokenFor(pickerUserId, "ADMIN");
  const res = await fetch(`${baseUrl}/v2/driver-locations/last`, { headers: authHeaders(pickerToken) });
  const body = await res.json();
  const seesDriverB = Array.isArray(body.drivers) && body.drivers.some((p) => Number(p.driver_id ?? p.id) === d.driverB);
  console.log("RT1-S7-LIVE status:", res.status, "cantidad de choferes visibles:", body.drivers?.length, "incluye a Driver B (ajeno):", seesDriverB);

  assert.equal(res.status, 200, "en 1e552e1, allowRoles('ADMIN') deja pasar a un PICKER sin db_access (confirmado en código: a0d3fb3 lo cierra con requireAdminPermit('db_access'))");
});
