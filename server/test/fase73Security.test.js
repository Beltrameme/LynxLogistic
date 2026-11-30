// Fase 7.3 ("LYNX — Master Plan: External API 2.0", Certificación final).
// Dos frentes de seguridad pedidos explícitamente en la sección 7 del
// brief que NO tenían un test dedicado todavía:
//   A) Un Store Token nunca debe poder operar una ruta administrativa
//      (verifyToken), y un JWT de usuario/ADMIN nunca debe poder operar
//      una ruta de la External API (verifyStoreToken) -- aislamiento por
//      TIPO de token, no solo por path.
//   B) Rate limiting: límite real, aislamiento entre Stores, y el header
//      Retry-After -- antes certificado solo por lectura de código
//      (rateLimitService.js), nunca con un test HTTP real.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken, verifyStoreToken } = require("../auth/middleware");
const { hashStoreToken } = require("../auth/storeTokenHash");
const { checkAndConsume } = require("../current/delivery/rateLimitService");
const externalRoutes = require("../current/seller/external");
const storeAdminRoutes = require("../current/seller/store");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;
const created = { storeIds: [] };

function signStoreToken({ storeId, nombreFantasia = "Sec Test" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, tarifa_id: null }, JWT_SECRET);
}
function signAdmin(userId) {
  return jwt.sign({ id: userId, rol: "ADMIN" }, JWT_SECRET, { expiresIn: "5m" });
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  // Mismo mount real que server/index.js: cada router detrás de SU PROPIO
  // middleware de auth (verifyStoreToken para external, verifyToken para
  // el admin de Stores) -- si alguna vez se compartiera por error, estos
  // tests lo detectan.
  app.use("/v2/store/external", verifyStoreToken, externalRoutes);
  app.use("/v2/stores", verifyToken, storeAdminRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    await pool.end();
  }
});

async function crearStoreConToken() {
  // El "token" que viaja como Bearer ES el JWT firmado (store_external) --
  // el hash tiene que calcularse sobre ESE mismo string, nunca sobre un
  // valor separado (ver auth/middleware.js: hashea literalmente `token`,
  // el string crudo del header).
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, active)
     VALUES ($1,'x','1001',true) RETURNING id`,
    [`SecTest ${Date.now()}-${Math.random()}`]
  );
  const storeId = rows[0].id;
  created.storeIds.push(storeId);
  const token = signStoreToken({ storeId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);
  return { storeId, token };
}

async function withAdminDbAccess(fn) {
  const username = `test-fase73sec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, true)`, [rows[0].id]);
  try { return await fn(rows[0].id); } finally {
    await pool.query(`DELETE FROM public.admin_data WHERE user_id = $1`, [rows[0].id]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [rows[0].id]);
  }
}

// =========================================================================
// A) Aislamiento por TIPO de token (no solo por path)
// =========================================================================

test("seguridad: un Store Token NUNCA puede operar una ruta administrativa (verifyToken lo rechaza antes de llegar a ningún permiso)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const { storeId, token } = await crearStoreConToken();

    // Ruta real, protegida por verifyToken + requireAdminPermit("db_access")
    // -- un Store Token nunca debería ni llegar a esa segunda puerta: la
    // primera (verifyToken) ya lo rechaza por decoded.type !== undefined.
    const res = await fetch(`${baseUrl}/v2/stores/${storeId}/external-token`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 401, "verifyToken debe rechazar un JWT con type:'store_external' antes de evaluar permisos de admin");
    const json = await res.json();
    assert.equal(json.ok, false);

    // Control: el MISMO endpoint, con un admin real, sí funciona -- para
    // confirmar que el 401 de arriba es por el tipo de token, no porque la
    // ruta esté rota.
    const admin = signAdmin(adminId);
    const controlRes = await fetch(`${baseUrl}/v2/stores/${storeId}/external-token`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    assert.equal(controlRes.status, 200);
  });
});

test("seguridad: un JWT de usuario/ADMIN NUNCA puede operar la External API (verifyStoreToken lo rechaza por decoded.type)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const admin = signAdmin(adminId);
    const res = await fetch(`${baseUrl}/v2/store/external/services`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    assert.equal(res.status, 403);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.match(json.error, /store_external/);
  });
});

test("seguridad: un token sin ningún campo reconocible (ni type, ni id) es rechazado por ambas puertas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const vacio = jwt.sign({ foo: "bar" }, JWT_SECRET);

  const r1 = await fetch(`${baseUrl}/v2/store/external/services`, { headers: { Authorization: `Bearer ${vacio}` } });
  assert.equal(r1.status, 403);

  const r2 = await fetch(`${baseUrl}/v2/stores/1/external-token`, { headers: { Authorization: `Bearer ${vacio}` } });
  assert.equal(r2.status, 401);
});

// =========================================================================
// B) Rate limiting -- límite real, aislamiento, Retry-After
// =========================================================================

test("rate limiting: checkAndConsume respeta el límite exacto y devuelve retryAfterSeconds al excederlo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId } = await crearStoreConToken();

  for (let i = 1; i <= 3; i++) {
    const r = await checkAndConsume(pool, { storeId, bucket: "cert_unit", limit: 3, windowSeconds: 60 });
    assert.equal(r.allowed, true, `request ${i}/3 debe permitirse`);
    assert.equal(r.count, i);
  }
  const excedida = await checkAndConsume(pool, { storeId, bucket: "cert_unit", limit: 3, windowSeconds: 60 });
  assert.equal(excedida.allowed, false);
  assert.equal(excedida.count, 4);
  assert.ok(excedida.retryAfterSeconds >= 1 && excedida.retryAfterSeconds <= 60);

  await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = $1 AND bucket = 'cert_unit'`, [storeId]);
});

test("rate limiting HTTP real: agotar el bucket 'cancel' (límite 60/60s) devuelve 429 con Retry-After, y NO afecta a otra Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { storeId: storeAId, token: tokenA } = await crearStoreConToken();
  const { token: tokenB } = await crearStoreConToken();

  // Mismo endpoint real (POST cancel), sobre un delivery inexistente -- 404
  // rápido, pero pasa por el middleware de rate limiting ANTES de resolver
  // el 404 (rateLimitMiddleware está montado antes del handler).
  const limiteCancel = 60;
  let last;
  for (let i = 1; i <= limiteCancel; i++) {
    last = await fetch(`${baseUrl}/v2/store/external/deliveries/999999999/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
      body: "{}",
    });
  }
  assert.equal(last.status, 404, "las primeras 60 requests dentro del límite deben llegar al handler real (404, delivery inexistente)");

  const excedida = await fetch(`${baseUrl}/v2/store/external/deliveries/999999999/cancel`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(excedida.status, 429, "la request 61 de Store A en la misma ventana debe ser limitada");
  assert.ok(excedida.headers.get("retry-after"), "debe informar Retry-After");
  const excedidaJson = await excedida.json();
  assert.equal(excedidaJson.ok, false);

  // Aislamiento: Store B, bucket 'cancel' nunca tocado, sigue permitida.
  const storeB = await fetch(`${baseUrl}/v2/store/external/deliveries/999999999/cancel`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(storeB.status, 404, "Store B no debe verse afectada por el límite agotado de Store A");
});
