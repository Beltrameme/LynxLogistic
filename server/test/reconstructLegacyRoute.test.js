// POST /v1/utils/reconstruct-legacy (ver auditoría Fase 1.7 — "Reconstrucción
// Legacy", herramienta ADMIN TEMPORAL): HTTP real contra el router real,
// mismo patrón que operationalReports.test.js. Mockea
// lightdataPollerService.runSync (mismo mecanismo que ya usa
// reconstructCurrentWeek.test.js) — NUNCA pega contra Lightdata real. El
// advisory lock SÍ se ejercita real (misma DB de test, pg_try_advisory_lock),
// porque es justamente la garantía de concurrencia que hay que probar.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { withRoleUser } = require("./helpers/roleUser");
const { verifyToken } = require("../auth/middleware");
const LegacyUtils = require("../legacy/utils");
const service = require("../legacy/lightdata/lightdataPollerService");
const { LOCK_KEY } = require("../legacy/lightdata/lightdataJob");

let dbAvailable = true;
let server;
let base;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const app = express();
  app.use(express.json());
  app.use("/v1/utils", verifyToken, LegacyUtils);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (!dbAvailable) return;
  if (server) server.close();
  await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

async function call(path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function makeAdmin({ dbAccess }) {
  const stamp = Date.now() + Math.random();
  const username = `test-reconstruct-${stamp}`;
  const hash = await bcrypt.hash("x", 4);
  const u = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'ADMIN') RETURNING id`,
    [username, `${username}@test.local`, hash]
  );
  const userId = u.rows[0].id;
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1,$2,false,false,false)`,
    [userId, dbAccess]
  );
  return userId;
}

async function cleanupAdmin(userId) {
  if (!userId) return;
  await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
}

// Mockea runSync (mismo mecanismo que reconstructCurrentWeek.test.js) —
// evita CUALQUIER llamada real a Lightdata, incluso en un test HTTP
// end-to-end.
function mockRunSync(impl) {
  const original = service.runSync;
  service.runSync = impl;
  return () => {
    service.runSync = original;
  };
}

test("POST /reconstruct-legacy - ADMIN con db_access -> 200, reconstruye el rango", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  const restore = mockRunSync(async (pool_, { fechaDesde, fechaHasta }) => ({
    received: 5, inserted: 2, updated: 3, unchanged: 0, skipped: 0, durationMs: 10,
  }));
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-19" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(res.json.days.length, 2, "2 días en el rango (18 y 19)");
    assert.equal(res.json.totals.received, 10, "5+5 de los dos días");
    assert.equal(res.json.totals.inserted, 4);
    assert.equal(res.json.totals.updated, 6);
    assert.equal(res.json.totals.failedDays, 0);
  } finally {
    restore();
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - usuario sin db_access -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: false });
  const restore = mockRunSync(async () => ({ received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 }));
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-19" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 403);
  } finally {
    restore();
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - sin token -> 401", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-19" }, null);
  assert.equal(res.status, 401);
});

test("POST /reconstruct-legacy - DRIVER (rol) -> 403, nunca puede acceder aunque tenga un token válido", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  await withRoleUser("DRIVER", async (id) => {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-19" }, sign({ id, rol: "DRIVER" }));
    assert.equal(res.status, 403);
  });
});

test("POST /reconstruct-legacy - 'from' faltante -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { to: "2026-09-19" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 400);
    assert.match(res.json.error, /from/);
  } finally {
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - 'to' faltante -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 400);
    assert.match(res.json.error, /to/);
  } finally {
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - fecha inválida (formato y calendario) -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  try {
    const r1 = await call("/v1/utils/reconstruct-legacy", { from: "18-09-2026", to: "2026-09-19" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(r1.status, 400, "formato DD-MM-YYYY no es válido");
    const r2 = await call("/v1/utils/reconstruct-legacy", { from: "2026-02-30", to: "2026-03-01" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(r2.status, 400, "30 de febrero no existe en el calendario");
  } finally {
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - from > to -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-20", to: "2026-09-18" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 400);
    assert.match(res.json.error, /posterior/);
  } finally {
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - rango mayor a 31 días -> 400, protección contra un click accidental", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-01-01", to: "2026-12-31" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 400);
    assert.match(res.json.error, /31/);
  } finally {
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - rango de exactamente 31 días -> 200 (el límite es inclusive)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  const restore = mockRunSync(async () => ({ received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 }));
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-01-01", to: "2026-01-31" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.days.length, 31);
  } finally {
    restore();
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - llama a reconstructWeek()/runSync con exactamente el rango pedido, un día a la vez", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  const calls = [];
  const restore = mockRunSync(async (pool_, { fechaDesde, fechaHasta }) => {
    calls.push({ fechaDesde, fechaHasta });
    return { received: 1, inserted: 1, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 };
  });
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-20" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(calls.length, 3, "3 días (18, 19, 20), nunca un pedido de rango ancho");
    assert.deepEqual(calls.map((c) => c.fechaDesde), ["2026-09-18 00:00:00", "2026-09-19 00:00:00", "2026-09-20 00:00:00"]);
    assert.deepEqual(calls.map((c) => c.fechaHasta), ["2026-09-18 23:59:59", "2026-09-19 23:59:59", "2026-09-20 23:59:59"]);
  } finally {
    restore();
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - usa el MISMO advisory lock del poller: si ya está tomado, responde 409 en vez de correr igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  let ranWhileLocked = false;
  const restore = mockRunSync(async () => {
    ranWhileLocked = true;
    return { received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 };
  });
  // Toma el lock desde una conexión separada, simulando al poller en vivo
  // corriendo en ese instante.
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [LOCK_KEY]);
    assert.equal(rows[0].locked, true, "precondición del test: el lock se pudo tomar");

    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-19" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
    assert.equal(ranWhileLocked, false, "reconstructWeek/runSync NUNCA debe ejecutarse si el lock ya está tomado");
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
    lockClient.release();
    restore();
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - sin el lock tomado, una corrida normal funciona (confirma que el unlock del test anterior es real)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  const restore = mockRunSync(async () => ({ received: 1, inserted: 1, updated: 0, unchanged: 0, skipped: 0, durationMs: 1 }));
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-18" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200, JSON.stringify(res.json));
  } finally {
    restore();
    await cleanupAdmin(userId);
  }
});

test("POST /reconstruct-legacy - un día que falla contra Lightdata NUNCA se reporta como éxito", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const userId = await makeAdmin({ dbAccess: true });
  let n = 0;
  const restore = mockRunSync(async () => {
    n += 1;
    if (n === 2) throw new Error("Error consultando Lightdata (simulado)");
    return { received: 2, inserted: 1, updated: 1, unchanged: 0, skipped: 0, durationMs: 1 };
  });
  try {
    const res = await call("/v1/utils/reconstruct-legacy", { from: "2026-09-18", to: "2026-09-20" }, sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 207, "Multi-Status: no todo falló, pero no todo fue éxito tampoco");
    assert.equal(res.json.ok, false, "ok nunca puede ser true si un día falló");
    assert.equal(res.json.totals.failedDays, 1);
    assert.ok(res.json.days[1].error, "el día que falló queda marcado con su error, nunca con métricas inventadas");
    assert.ok(!res.json.days[0].error && !res.json.days[2].error, "los otros dos días sí se procesaron");
  } finally {
    restore();
    await cleanupAdmin(userId);
  }
});
