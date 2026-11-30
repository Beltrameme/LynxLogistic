// Test de integración HTTP de la paginación/búsqueda/orden opcional de
// GET /v2/stores y de que external_token deje de viajar en listado/detalle
// (ver informe "LYNX — Optimización definitiva de Stores y despliegue").
// Mismo patrón que storeAccountOwnership.test.js: monta solo verifyToken +
// el router de /v2/stores contra la DB local de desarrollo, con fixtures
// propios que se limpian en test.after.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const storeRoutes = require("../current/seller/store");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [], storeIds: [] };
const MARK = `pagtest-${Date.now()}`;

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function crearUsuarioAdmin() {
  const marca = `${MARK}-admin`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  const userId = rows[0].id;
  created.userIds.push(userId);
  // requireAdminPermit("db_access") -- usado por GET/GET-:id de /v2/stores --
  // exige esta fila en admin_data, no solo rol ADMIN (ver authProfiles.test.js).
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, true, false, false, false)`,
    [userId]
  );
  return userId;
}

async function crearStore({ nombre, categoria = null, active = true }) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, categoria, active, external_token)
     VALUES ($1, $2, $3, 'secreto-no-debe-salir') RETURNING id`,
    [nombre, categoria, active]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

function tokenDe(userId, rol) {
  return jwt.sign({ id: userId, username: `test-${userId}`, rol, active: true }, JWT_SECRET);
}

let adminToken;
let aStore, bStore, cStoreInactivo;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const adminUserId = await crearUsuarioAdmin();
  adminToken = tokenDe(adminUserId, "ADMIN");

  // Tres fixtures con un nombre único (MARK) para no mezclarse con datos
  // reales de la DB de desarrollo al buscar/ordenar/paginar.
  aStore = await crearStore({ nombre: `${MARK} Alfa`, categoria: "Ropa", active: true });
  bStore = await crearStore({ nombre: `${MARK} Beta`, categoria: "Ropa", active: true });
  cStoreInactivo = await crearStore({ nombre: `${MARK} Gamma`, categoria: "Comida", active: false });

  const app = express();
  app.use(express.json());
  app.use("/v2/stores", verifyToken, storeRoutes);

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
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  if (created.userIds.length) {
    await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
  }
});

test("GET / sin query params -- comportamiento legacy: array completo, sin external_token", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores`, { headers: authHeaders(adminToken) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.total, undefined, "modo legacy no debe incluir `total`");
  const fixtureRows = body.stores.filter((s) => created.storeIds.includes(s.id));
  assert.equal(fixtureRows.length, 3, "deben estar las 3 Stores fixture (sin paginar)");
  for (const row of body.stores) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, "external_token"), false);
  }
});

test("GET /:id -- detalle tampoco expone external_token", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/stores/${aStore}`, { headers: authHeaders(adminToken) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(Object.prototype.hasOwnProperty.call(body.store, "external_token"), false);
  assert.equal(body.store.nombre_fantasia, `${MARK} Alfa`);
});

test("GET /?q=... -- búsqueda por nombre, activa el modo paginado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(
    `${baseUrl}/v2/stores?q=${encodeURIComponent(MARK)}&page=1&pageSize=10&sort=name&dir=asc`,
    { headers: authHeaders(adminToken) }
  );
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.total, 3);
  assert.equal(body.page, 1);
  assert.equal(body.pageSize, 10);
  assert.deepEqual(
    body.stores.map((s) => s.nombre_fantasia),
    [`${MARK} Alfa`, `${MARK} Beta`, `${MARK} Gamma`]
  );
});

test("GET /?...&dir=desc -- orden descendente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(
    `${baseUrl}/v2/stores?q=${encodeURIComponent(MARK)}&sort=name&dir=desc`,
    { headers: authHeaders(adminToken) }
  );
  const body = await res.json();
  assert.deepEqual(
    body.stores.map((s) => s.nombre_fantasia),
    [`${MARK} Gamma`, `${MARK} Beta`, `${MARK} Alfa`]
  );
});

test("GET /?...&pageSize=1 -- paginación real: página 1 y página 2 traen filas distintas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const r1 = await fetch(
    `${baseUrl}/v2/stores?q=${encodeURIComponent(MARK)}&sort=name&dir=asc&page=1&pageSize=1`,
    { headers: authHeaders(adminToken) }
  );
  const b1 = await r1.json();
  const r2 = await fetch(
    `${baseUrl}/v2/stores?q=${encodeURIComponent(MARK)}&sort=name&dir=asc&page=2&pageSize=1`,
    { headers: authHeaders(adminToken) }
  );
  const b2 = await r2.json();

  assert.equal(b1.total, 3);
  assert.equal(b1.stores.length, 1);
  assert.equal(b2.stores.length, 1);
  assert.notEqual(b1.stores[0].id, b2.stores[0].id);
  assert.equal(b1.stores[0].nombre_fantasia, `${MARK} Alfa`);
  assert.equal(b2.stores[0].nombre_fantasia, `${MARK} Beta`);
});

test("GET /?...&active=false -- filtro de estado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(
    `${baseUrl}/v2/stores?q=${encodeURIComponent(MARK)}&active=false`,
    { headers: authHeaders(adminToken) }
  );
  const body = await res.json();
  assert.equal(body.total, 1);
  assert.equal(body.stores[0].id, cStoreInactivo);
  assert.equal(body.stores[0].active, false);
});
