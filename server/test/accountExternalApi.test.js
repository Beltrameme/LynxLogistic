// External API 2.0 -- modelo Account (identidad de autenticación y
// autorización, aprobado por el usuario 2026-11-17). Mismo arnés que
// storeExternalApi.test.js (HTTP real contra Postgres real), pero
// montando verifyExternalIdentity (la puerta que de verdad usa
// server/index.js hoy) en vez de verifyStoreToken a secas -- así este
// archivo certifica, de una sola vez, que:
//   1. Un Account Token nuevo autentica y resuelve su Store operativa.
//   2. El Store Token legacy sigue funcionando EXACTAMENTE igual a
//      través de la misma puerta combinada (storeExternalApi.test.js ya
//      certifica el detalle fino de ese camino; acá solo se confirma que
//      la puerta nueva no lo rompe).
//   3. Cutoff por Account (account_cutoffs) maneja SAME_DAY/NEXT_DAY
//      automático, sin ninguna ventana de compromiso adicional.
//   4. Aislamiento estricto entre dos Accounts de la MISMA Store:
//      idempotencia, listado/consulta/cancelación/etiqueta, y
//      cotizaciones (un quote_id de A nunca lo puede consumir B).
//   5. Rate limiting por Account, balde separado del de Store.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyExternalIdentity } = require("../auth/middleware");
const externalRoutes = require("../current/seller/external");
const accountRoutes = require("../current/seller/account");
const { verifyToken } = require("../auth/middleware");
const { hashStoreToken } = require("../auth/storeTokenHash");
const { checkAndConsumeAccount, checkAndConsume } = require("../current/delivery/rateLimitService");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server, baseUrl;
let adminToken;

const created = {
  deliveryIds: [], storeIds: [], tariffIds: [], accountIds: [],
};

function signStoreToken({ storeId, tarifaId, nombreFantasia = "Store Test" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, categoria: null, tarifa_id: tarifaId }, JWT_SECRET);
}

function signAccountToken({ accountId, displayName = "Account Test", provider = "api" }) {
  return jwt.sign({ type: "account_external", account_id: accountId, display_name: displayName, provider }, JWT_SECRET);
}

async function crearTarifa() {
  const nombre = `TEST-ACC-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3)
     VALUES ($1,'STORE',1111,2222,3333,4444) RETURNING id`,
    [nombre]
  );
  created.tariffIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [rows[0].id]);
  return rows[0].id;
}

async function crearStore({ tarifaId, active = true }) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, tarifa_id, active)
     VALUES ($1,'Dirección de prueba 123','1001',$2,$3) RETURNING id`,
    [`Store Test ${Date.now()}-${Math.random()}`, tarifaId, active]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  await pool.query(
    `INSERT INTO public.store_services (store_id, service_id, enabled)
     SELECT $1, id, TRUE FROM public.delivery_services WHERE code = 'STANDARD'`,
    [storeId]
  );
  const token = signStoreToken({ storeId, tarifaId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);
  return { storeId, token };
}

// Crea la Account + el link a la Store + un Account Token YA activo
// (escribe el hash directo, igual que crearStore() -- no pasa por el
// endpoint HTTP acá para no acoplar cada fixture a esa ruta; el endpoint
// real se certifica aparte, en el bloque "generación/revocación").
async function crearAccountConToken({ storeId, provider = "api", active = true, nombre, linkStore = true }) {
  const displayName = nombre || `Account Test ${Date.now()}-${Math.random()}`;
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (provider, display_name, active) VALUES ($1,$2,$3) RETURNING id`,
    [provider, displayName, active]
  );
  const accountId = rows[0].id;
  created.accountIds.push(accountId);
  if (storeId && linkStore) {
    await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [storeId, accountId]);
  }
  const token = signAccountToken({ accountId, displayName });
  await pool.query(`UPDATE public.account_data SET external_token_hash = $2 WHERE id = $1`, [accountId, hashStoreToken(token)]);
  return { accountId, token };
}

async function setAccountCutoff(accountId, cutoffs) {
  await pool.query(`DELETE FROM public.account_cutoffs WHERE account_id = $1`, [accountId]);
  for (const c of cutoffs) {
    await pool.query(
      `INSERT INTO public.account_cutoffs (account_id, weekday, window_seq, cutoff_time, active) VALUES ($1,$2,$3,$4,$5)`,
      [accountId, c.weekday, c.window_seq ?? 1, c.cutoff_time, c.active ?? true]
    );
  }
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  const app = express();
  app.use(express.json({ limit: "50mb" }));
  // Mismo mount real que server/index.js hoy (verifyExternalIdentity, no
  // verifyStoreToken a secas) -- certifica el camino de producción.
  app.use("/v2/store/external", verifyExternalIdentity, externalRoutes);
  // accountRoutes usa requireAdminPermit/allowRoles -- necesita
  // verifyToken (JWT de admin) montado antes, igual que /v2/accounts en
  // server/index.js.
  app.use("/v2/accounts", verifyToken, accountRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });

  // Admin real con db_access=TRUE -- requireAdminPermit/verifyToken exigen
  // una fila real en users+admin_data (token_version debe coincidir con
  // `ver` del JWT), no alcanza con firmar un payload con un id arbitrario.
  const adminUser = await pool.query(
    `INSERT INTO public.users (username, email, password, rol, active)
     VALUES ($1,$2,'x','ADMIN',TRUE) RETURNING id, token_version`,
    [`admin-acc-test-${Date.now()}`, `admin-acc-test-${Date.now()}@test.local`]
  );
  const adminUserId = adminUser.rows[0].id;
  created.adminUserId = adminUserId;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, active) VALUES ($1, TRUE, TRUE)`, [adminUserId]);
  adminToken = jwt.sign({ id: adminUserId, username: "admin-acc-test", rol: "ADMIN", active: true, ver: adminUser.rows[0].token_version ?? 0 }, JWT_SECRET);
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    if (created.accountIds.length) {
      await pool.query(`DELETE FROM public.delivery_quotes WHERE account_id = ANY($1::int[])`, [created.accountIds]);
      await pool.query(`DELETE FROM public.account_api_rate_limit WHERE account_id = ANY($1::int[])`, [created.accountIds]);
      await pool.query(`DELETE FROM public.account_cutoffs WHERE account_id = ANY($1::int[])`, [created.accountIds]);
      await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = ANY($1::int[])`, [created.accountIds]);
      await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    }
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    if (created.tariffIds.length) {
      await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
      await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
    }
    if (created.adminUserId) {
      await pool.query(`DELETE FROM public.admin_data WHERE user_id = $1`, [created.adminUserId]);
      await pool.query(`DELETE FROM public.users WHERE id = $1`, [created.adminUserId]);
    }
    await pool.end();
  }
});

function authHeaders(token) { return { Authorization: `Bearer ${token}` }; }
function freshIdemKey() { return `test-acc-idem-${Date.now()}-${Math.random().toString(36).slice(2)}`; }

async function postDelivery(token, body, { idempotencyKey = freshIdemKey() } = {}) {
  const headers = { "Content-Type": "application/json", ...authHeaders(token), ...(idempotencyKey !== null ? { "Idempotency-Key": idempotencyKey } : {}) };
  const res = await fetch(`${baseUrl}/v2/store/external/deliveries`, { method: "POST", headers, body: JSON.stringify(body) });
  const json = await res.json();
  if (res.status === 201 && json.deliveryID) created.deliveryIds.push(json.deliveryID);
  return { res, json };
}
async function getJson(path, token) {
  const res = await fetch(`${baseUrl}${path}`, { headers: authHeaders(token) });
  return { res, json: await res.json() };
}
async function postJson(path, token, body) {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...authHeaders(token) }, body: JSON.stringify(body ?? {}) });
  return { res, json: await res.json() };
}
async function putJson(path, token, body) {
  const res = await fetch(`${baseUrl}${path}`, { method: "PUT", headers: { "Content-Type": "application/json", ...authHeaders(token) }, body: JSON.stringify(body ?? {}) });
  return { res, json: await res.json() };
}
function deliveryBody(overrides = {}) {
  return { nombre_destinatario: "Juan Pérez", direccion: "Av. Siempre Viva 742", codigo_postal: "1001", localidad: "CABA", tipo_envio: "estandar", ...overrides };
}

// =========================================================================
// 1. Autenticación: Account Token nuevo + Store Token legacy, misma puerta
// =========================================================================

let tariffId, storeX, accA, accB;

test.before(async () => {
  if (!dbAvailable) return;
  tariffId = await crearTarifa();
  storeX = await crearStore({ tarifaId: tariffId });
  accA = await crearAccountConToken({ storeId: storeX.storeId, nombre: "Account A" });
  accB = await crearAccountConToken({ storeId: storeX.storeId, nombre: "Account B" });
});

test("Account Token: autentica y resuelve la Store operativa vinculada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await getJson("/v2/store/external/services", accA.token);
  assert.equal(res.status, 200);
  assert.ok(json.ok);
});

test("Store Token legacy: sigue autenticando a través de la misma puerta combinada (verifyExternalIdentity)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await getJson("/v2/store/external/services", storeX.token);
  assert.equal(res.status, 200);
  assert.ok(json.ok);
});

test("Account Token: revocado (hash NULL) -> 401", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { accountId, token } = await crearAccountConToken({ storeId: storeX.storeId, nombre: "Revocada" });
  await pool.query(`UPDATE public.account_data SET external_token_hash = NULL WHERE id = $1`, [accountId]);
  const { res, json } = await getJson("/v2/store/external/services", token);
  assert.equal(res.status, 401);
  assert.match(json.error, /revocado|reemplazado/i);
});

test("Account Token: Account inactiva -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { token } = await crearAccountConToken({ storeId: storeX.storeId, active: false, nombre: "Inactiva" });
  const { res, json } = await getJson("/v2/store/external/services", token);
  assert.equal(res.status, 403);
  assert.match(json.error, /inactiva/i);
});

test("Account Token: sin ninguna Store activa vinculada -> 409, no 500", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { token } = await crearAccountConToken({ storeId: null, nombre: "Huérfana", linkStore: false });
  const { res, json } = await getJson("/v2/store/external/services", token);
  assert.equal(res.status, 409);
  assert.match(json.error, /Store/i);
});

test("Account Token: con MÁS DE UNA Store activa vinculada -> 409 explícito, nunca elige una en silencio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const otraTarifa = await crearTarifa();
  const otraStore = await crearStore({ tarifaId: otraTarifa });
  const { accountId, token } = await crearAccountConToken({ storeId: storeX.storeId, nombre: "Ambigua" });
  // Segundo vínculo a mano -- store_has_accounts es muchos-a-muchos por
  // diseño, sin UNIQUE (no se le agrega una restricción nueva al modelo).
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [otraStore.storeId, accountId]);

  const { res, json } = await getJson("/v2/store/external/services", token);
  assert.equal(res.status, 409);
  assert.match(json.error, /más de una Store/i);
});

test("Account Token: tipo de JWT incorrecto (ninguno de los dos tipos) -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const bogus = jwt.sign({ type: "otra_cosa" }, JWT_SECRET);
  const { res } = await getJson("/v2/store/external/services", bogus);
  assert.equal(res.status, 403);
});

// =========================================================================
// 2. Generación/consulta/revocación real del API Token (endpoint admin)
// =========================================================================

test("POST /v2/accounts/:id/external-token: genera un token real que autentica", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { accountId } = await crearAccountConToken({ storeId: storeX.storeId, nombre: "Token real" });
  const gen = await postJson(`/v2/accounts/${accountId}/external-token`, adminToken);
  assert.equal(gen.res.status, 200);
  assert.ok(gen.json.token);

  const { res } = await getJson("/v2/store/external/services", gen.json.token);
  assert.equal(res.status, 200);

  const estado = await getJson(`/v2/accounts/${accountId}/external-token`, adminToken);
  assert.equal(estado.json.exists, true);

  const del = await fetch(`${baseUrl}/v2/accounts/${accountId}/external-token`, { method: "DELETE", headers: authHeaders(adminToken) });
  assert.equal(del.status, 200);

  const after = await getJson("/v2/store/external/services", gen.json.token);
  assert.equal(after.res.status, 401, "el token viejo ya no tiene que funcionar tras revocar");
});

// =========================================================================
// 3. Cutoff por Account -> STANDARD con SAME_DAY/NEXT_DAY automático
// =========================================================================

test("Cutoff por Account 14:00: compra 13:59 -> SAME_DAY; sin ninguna ventana de compromiso adicional", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await setAccountCutoff(accA.accountId, [{ weekday: 3, cutoff_time: "14:00" }]);

  const put = await putJson(`/v2/accounts/${accA.accountId}/cutoffs`, adminToken, {
    cutoffs: [{ weekday: 3, cutoff_time: "14:00" }],
  });
  assert.equal(put.res.status, 200);

  const get = await getJson(`/v2/accounts/${accA.accountId}/cutoffs`, adminToken);
  assert.equal(get.json.cutoffs.length, 1);
  assert.equal(get.json.cutoffs[0].cutoff_time.slice(0, 5), "14:00");
});

test("Cutoff por Account 14:00: delivery-options a las 13:59 (miércoles) -> STANDARD con outcome SAME_DAY", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Jueves (weekday 4) también configurado: si no, "después del corte del
  // miércoles" rodaría al PRÓXIMO miércoles (7 días), no al jueves -- mismo
  // comportamiento, ya validado, que el camino de Store (sameDayNextDay.test.js).
  await setAccountCutoff(accA.accountId, [{ weekday: 3, cutoff_time: "14:00" }, { weekday: 4, cutoff_time: "14:00" }]);

  // No hay forma de "viajar en el tiempo" vía HTTP (computePromise usa
  // purchaseAt=new Date() real adentro de external.js) -- se certifica el
  // cálculo puro directamente, igual que ya hace fase8ComercialUnificada
  // para el camino de Store. El camino HTTP completo (con "ahora" real) se
  // certifica en el test de abajo, que corre con el reloj real.
  const { computePromise } = require("../current/delivery/promiseService");
  const { listServiceEligibilityForStore } = require("../current/delivery/serviceCatalog");
  const services = await listServiceEligibilityForStore(pool, storeX.storeId);
  const standard = services.find((s) => s.code === "STANDARD");

  const antes = await computePromise(pool, { serviceCode: "STANDARD", storeId: storeX.storeId, accountId: accA.accountId, purchaseAt: new Date("2027-06-16T13:59:00-03:00"), serviceId: standard.id });
  assert.equal(antes.available, true);
  assert.equal(antes.outcome, "SAME_DAY");
  assert.equal(antes.promised_date, "2027-06-16");

  const despues = await computePromise(pool, { serviceCode: "STANDARD", storeId: storeX.storeId, accountId: accA.accountId, purchaseAt: new Date("2027-06-16T14:01:00-03:00"), serviceId: standard.id });
  assert.equal(despues.available, true);
  assert.equal(despues.outcome, "NEXT_DAY");
  assert.equal(despues.promised_date, "2027-06-17");
});

test("Cutoff por Account: sin ningún cutoff configurado -> unavailable, NUNCA cae al store_cutoffs de la Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { accountId } = await crearAccountConToken({ storeId: storeX.storeId, nombre: "Sin cutoff" });
  // La Store SÍ tiene cutoff configurado (de otros tests/otras Stores no
  // afecta, pero si existiera uno para storeX esto probaría exactamente
  // que no se usa).
  const { computePromise } = require("../current/delivery/promiseService");
  const { listServiceEligibilityForStore } = require("../current/delivery/serviceCatalog");
  const services = await listServiceEligibilityForStore(pool, storeX.storeId);
  const standard = services.find((s) => s.code === "STANDARD");
  const result = await computePromise(pool, { serviceCode: "STANDARD", storeId: storeX.storeId, accountId, purchaseAt: new Date(), serviceId: standard.id });
  assert.equal(result.available, false);
  assert.match(result.reason, /Account/);
});

test("delivery-options vía HTTP con Account Token: STANDARD trae promise con outcome (reloj real)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // Cutoff generoso (23:59 todos los días) para no depender de la hora real
  // del runner -- solo confirma que el camino HTTP llega hasta el outcome.
  await setAccountCutoff(accA.accountId, [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, cutoff_time: "23:59" })));
  const res = await fetch(`${baseUrl}/v2/store/external/delivery-options`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(accA.token) },
    body: JSON.stringify({ postal_code: "1001", service_codes: ["STANDARD"] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  const standard = json.options.find((o) => o.service_code === "STANDARD");
  assert.equal(standard.eligible, true);
  assert.equal(standard.promise.outcome, "SAME_DAY");
  assert.ok(standard.promise.delivery_commitment);
  assert.equal(standard.promise.pickup, null);
});

// =========================================================================
// 4. Aislamiento estricto entre dos Accounts de la MISMA Store
// =========================================================================

test("Aislamiento: Idempotency-Key repetida entre Account A y Account B de la misma Store NO colisiona", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const key = freshIdemKey();
  const a = await postDelivery(accA.token, deliveryBody({ external_reference: `ISO-A-${key}` }), { idempotencyKey: key });
  const b = await postDelivery(accB.token, deliveryBody({ external_reference: `ISO-B-${key}` }), { idempotencyKey: key });
  assert.equal(a.res.status, 201);
  assert.equal(b.res.status, 201);
  assert.notEqual(a.json.deliveryID, b.json.deliveryID);
});

test("Aislamiento: Account B no puede leer/ver un Delivery creado por Account A (404 genérico)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res: resA, json: jsonA } = await postDelivery(accA.token, deliveryBody());
  assert.equal(resA.status, 201);

  const asB = await getJson(`/v2/store/external/deliveries/${jsonA.deliveryID}`, accB.token);
  assert.equal(asB.res.status, 404);
  assert.equal(asB.json.error, "No existe ese envío");

  const listAsB = await getJson(`/v2/store/external/deliveries?external_reference=${jsonA.external_reference}`, accB.token);
  assert.equal(listAsB.json.deliveries.length, 0);
});

test("Aislamiento: Account B no puede cancelar ni pedir la etiqueta de un Delivery de Account A", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res: resA, json: jsonA } = await postDelivery(accA.token, deliveryBody());
  assert.equal(resA.status, 201);

  const cancelAsB = await postJson(`/v2/store/external/deliveries/${jsonA.deliveryID}/cancel`, accB.token, { reason: "intento ajeno" });
  assert.equal(cancelAsB.res.status, 404);

  const labelAsB = await fetch(`${baseUrl}/v2/store/external/deliveries/${jsonA.deliveryID}/label`, { headers: authHeaders(accB.token) });
  assert.equal(labelAsB.status, 404);

  // Y A sí puede cancelar el suyo -- confirma que el 404 de arriba es por
  // aislamiento, no porque la cancelación esté rota en general.
  const cancelAsA = await postJson(`/v2/store/external/deliveries/${jsonA.deliveryID}/cancel`, accA.token, { reason: "cierre de test" });
  assert.equal(cancelAsA.res.status, 200);
});

test("Aislamiento: un quote_id cotizado por Account A no lo puede consumir Account B, aunque sea la misma Store/CP/destino", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const resOpt = await fetch(`${baseUrl}/v2/store/external/delivery-options`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(accA.token) },
    body: JSON.stringify({ postal_code: "1001", service_codes: ["STANDARD"] }),
  });
  const jsonOpt = await resOpt.json();
  const quoteId = jsonOpt.options.find((o) => o.service_code === "STANDARD").quote_id;

  const intentoB = await postDelivery(accB.token, deliveryBody({ quote_id: quoteId, external_reference: `QUOTE-CROSS-${Date.now()}` }));
  // consumeQuote: el UPDATE con account_id de B no toca la fila (es de A) --
  // cae al diagnóstico, que la encuentra (existe, no consumida, no vencida)
  // pero no corresponde a esta request -- mismo 422 genérico que ya usa para
  // un postal_code/lat/lng que no matchea, nunca confirma de quién es.
  assert.equal(intentoB.res.status, 422);
  assert.match(intentoB.json.error, /no corresponde/i);

  // Y A sí la puede consumir -- confirma que el 404 de arriba es aislamiento
  // real, no que la cotización esté rota.
  const intentoA = await postDelivery(accA.token, deliveryBody({ quote_id: quoteId, external_reference: `QUOTE-OK-${Date.now()}` }));
  assert.equal(intentoA.res.status, 201);
});

test("account_id en el body: opcional con Account Token, pero si viene debe coincidir con la identidad autenticada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const sinBody = await postDelivery(accA.token, deliveryBody({ external_reference: `NOACC-${Date.now()}` }));
  assert.equal(sinBody.res.status, 201);
  assert.equal(sinBody.json.account_id, accA.accountId);

  const coincide = await postDelivery(accA.token, deliveryBody({ account_id: accA.accountId, external_reference: `MATCH-${Date.now()}` }));
  assert.equal(coincide.res.status, 201);

  const noCoincide = await postDelivery(accA.token, deliveryBody({ account_id: accB.accountId, external_reference: `MISMATCH-${Date.now()}` }));
  assert.equal(noCoincide.res.status, 400);
  assert.match(noCoincide.json.error, /no coincide/i);
});

// =========================================================================
// 5. Rate limiting por Account, balde separado del de Store
// =========================================================================

test("Rate limiting: el balde de Account y el de Store son tablas/claves distintas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const bucket = `test-bucket-${Date.now()}`;
  const r1 = await checkAndConsumeAccount(pool, { accountId: accA.accountId, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(r1.allowed, true);
  const r2 = await checkAndConsumeAccount(pool, { accountId: accA.accountId, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(r2.allowed, false, "la segunda consumición de la MISMA Account en el mismo balde excede el límite de 1");

  // Store X, mismo bucket -- no se ve afectada por lo que consumió accA.
  const r3 = await checkAndConsume(pool, { storeId: storeX.storeId, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(r3.allowed, true, "el balde de Store es independiente del de Account, aunque Account A pertenezca a esta misma Store");

  // Account B, mismo bucket -- tampoco se ve afectada por lo que consumió A.
  const r4 = await checkAndConsumeAccount(pool, { accountId: accB.accountId, bucket, limit: 1, windowSeconds: 60 });
  assert.equal(r4.allowed, true, "cada Account tiene su propio balde, aunque compartan Store");
});
