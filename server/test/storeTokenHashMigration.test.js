// Fase 7.2 ("LYNX — Master Plan: External API 2.0", Store Tokens).
// Simplificación definitiva (11-nov): autenticación EXCLUSIVAMENTE por
// hash, sin fallback a texto plano, sin backfill oportunista. Contra
// Postgres real.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyStoreToken, verifyToken } = require("../auth/middleware");
const { hashStoreToken } = require("../auth/storeTokenHash");
const externalRoutes = require("../current/seller/external");
const storeRoutes = require("../current/seller/store");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;
const created = { storeIds: [] };

function signStoreToken({ storeId, tarifaId = null, nombreFantasia = "Hash Test" }) {
  return jwt.sign({ type: "store_external", store_id: storeId, nombre_fantasia: nombreFantasia, tarifa_id: tarifaId }, JWT_SECRET);
}
function signAdmin(userId) {
  return jwt.sign({ id: userId, rol: "ADMIN" }, JWT_SECRET, { expiresIn: "5m" });
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  app.use("/v2/store/external", verifyStoreToken, externalRoutes);
  app.use("/v2/store", verifyToken, storeRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.external_api_rate_limit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = ANY($1::int[])`, [created.storeIds]);
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    await pool.end();
  }
});

async function crearStoreSinToken() {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, active) VALUES ($1,'x','1001',true) RETURNING id`,
    [`HashTest ${Date.now()}-${Math.random()}`]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function withAdminDbAccess(fn) {
  const username = `test-hashmig-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

async function authHit(token) {
  return fetch(`${baseUrl}/v2/store/external/services`, { headers: { Authorization: `Bearer ${token}` } });
}

// =========================================================================
// hashStoreToken -- unidad
// =========================================================================

test("hashStoreToken: determinístico, hex de 64 caracteres, igual al cálculo manual", () => {
  const token = "cualquier-token-de-prueba";
  const hash = hashStoreToken(token);
  assert.equal(hash, crypto.createHash("sha256").update(token, "utf8").digest("hex"));
  assert.equal(hash.length, 64);
  assert.equal(hashStoreToken(token), hash);
});

// =========================================================================
// Autenticación -- nuevo, incorrecto, aislamiento, SIN fallback legacy
// =========================================================================

test("auth: token nuevo (solo hash) autentica correctamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreSinToken();
  const token = signStoreToken({ storeId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);

  const res = await authHit(token);
  assert.equal(res.status, 200);
});

// Validación explícita pedida por el brief: "ausencia de fallback legacy".
// Un external_token de texto plano, SIN hash, ya no autentica bajo ninguna
// circunstancia -- ni siquiera si es exactamente el token real de la
// Store. No hay segunda rama que lo intente.
test("auth: token ANTIGUO (solo texto plano, sin hash) es rechazado -- sin fallback, sin excepción", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreSinToken();
  const token = signStoreToken({ storeId });
  // El MISMO valor que se usaría como Bearer, guardado SOLO en la columna
  // legacy -- ya inerte para autenticación.
  await pool.query(`UPDATE public.store_data SET external_token = $2, external_token_hash = NULL WHERE id = $1`, [storeId, token]);

  const res = await authHit(token);
  assert.equal(res.status, 401, "un token legacy sin hash nunca debe autenticar, aunque coincida byte a byte con external_token");
});

test("auth: Store sin ningún hash (external_token_hash NULL) rechaza cualquier token, incluso uno bien firmado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreSinToken(); // sin external_token ni hash
  const token = signStoreToken({ storeId });

  const res = await authHit(token);
  assert.equal(res.status, 401);
});

test("auth: token incorrecto contra una Store con hash es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreSinToken();
  const real = signStoreToken({ storeId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(real)]);

  const otro = signStoreToken({ storeId, nombreFantasia: "Otro" });
  const res = await authHit(otro);
  assert.equal(res.status, 401);
});

test("auth: aislamiento entre Stores, y Store inexistente rechazada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeA = await crearStoreSinToken();
  const storeB = await crearStoreSinToken();
  const tokenA = signStoreToken({ storeId: storeA });
  const tokenB = signStoreToken({ storeId: storeB });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeA, hashStoreToken(tokenA)]);
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeB, hashStoreToken(tokenB)]);

  // decoded.store_id siempre manda en qué fila se compara (nunca en el
  // body/path) -- cada token solo puede autenticar contra SU propia Store.
  assert.equal((await authHit(tokenA)).status, 200);
  assert.equal((await authHit(tokenB)).status, 200);

  const fantasma = signStoreToken({ storeId: 999999999 });
  assert.equal((await authHit(fantasma)).status, 401);
});

test("auth: Store deshabilitada (active=false) rechaza aunque el hash coincida", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreSinToken();
  const token = signStoreToken({ storeId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2, active = false WHERE id = $1`, [storeId, hashStoreToken(token)]);

  const res = await authHit(token);
  assert.equal(res.status, 403);
});

// =========================================================================
// Rotación y revocación -- sin ruta alternativa posible
// =========================================================================

test("rotación: POST /:id/external-token invalida el token anterior de inmediato (vía HTTP real)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const admin = signAdmin(adminId);
    const storeId = await crearStoreSinToken();

    const gen1 = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { method: "POST", headers: { Authorization: `Bearer ${admin}` } });
    const { token: tokenViejo } = await gen1.json();
    assert.equal((await authHit(tokenViejo)).status, 200);

    // El JWT incluye `iat` en segundos -- dos generaciones dentro del
    // mismo segundo producirían el string IDÉNTICO (mismo payload, mismo
    // iat, misma firma). Se espera a que cruce el segundo para que esta
    // prueba sea sobre una rotación real, no una coincidencia de reloj.
    await new Promise((r) => setTimeout(r, 1100));

    const gen2 = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { method: "POST", headers: { Authorization: `Bearer ${admin}` } });
    const { token: tokenNuevo } = await gen2.json();
    assert.notEqual(tokenNuevo, tokenViejo);

    assert.equal((await authHit(tokenViejo)).status, 401, "el token anterior a la rotación debe quedar rechazado de inmediato");
    assert.equal((await authHit(tokenNuevo)).status, 200);

    // Tampoco quedó un resto en texto plano de ninguno de los dos.
    const row = await pool.query(`SELECT external_token FROM public.store_data WHERE id = $1`, [storeId]);
    assert.equal(row.rows[0].external_token, null);
  });
});

test("revocación: DELETE /:id/external-token corta el acceso de inmediato, sin ruta alternativa", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const admin = signAdmin(adminId);
    const storeId = await crearStoreSinToken();
    const token = signStoreToken({ storeId });
    await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);
    assert.equal((await authHit(token)).status, 200);

    await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { method: "DELETE", headers: { Authorization: `Bearer ${admin}` } });

    assert.equal((await authHit(token)).status, 401);
    const row = await pool.query(`SELECT external_token, external_token_hash FROM public.store_data WHERE id = $1`, [storeId]);
    assert.equal(row.rows[0].external_token, null);
    assert.equal(row.rows[0].external_token_hash, null);
  });
});

test("concurrencia: dos autenticaciones simultáneas con el mismo token (ya migrado) no interfieren entre sí", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeId = await crearStoreSinToken();
  const token = signStoreToken({ storeId });
  await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);

  const [a, b] = await Promise.all([authHit(token), authHit(token)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
});

test("concurrencia: revocar justo mientras llega otra request con el token todavía vigente -- ninguna reactiva nada después", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withAdminDbAccess(async (adminId) => {
    const admin = signAdmin(adminId);
    const storeId = await crearStoreSinToken();
    const token = signStoreToken({ storeId });
    await pool.query(`UPDATE public.store_data SET external_token_hash = $2 WHERE id = $1`, [storeId, hashStoreToken(token)]);

    await Promise.all([
      authHit(token),
      fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { method: "DELETE", headers: { Authorization: `Bearer ${admin}` } }),
    ]);

    // Sin importar el orden real en que corrieron: después de esto, el
    // token NUNCA debe volver a autenticar.
    assert.equal((await authHit(token)).status, 401);
  });
});
