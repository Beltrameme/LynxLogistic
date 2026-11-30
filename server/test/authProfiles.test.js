// requireAdminPermit multi-permit (OR) y requireProfile — HTTP real contra
// un Express mínimo, mismo patrón que driverLiquidacionesOverrideRoute.test.js.
// Se saltea entero sin DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { withRoleUser } = require("./helpers/roleUser");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit, requireProfile, requirePickerWarehouse, PROFILES } = require("../auth/roles");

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
  app.use(verifyToken);
  // Ruta de prueba: requiere user_access O finance_access (mismo patrón que
  // PUT /v2/drivers/:id/tariff).
  app.get("/either", requireAdminPermit("user_access", "finance_access"), (_req, res) => res.json({ ok: true }));
  // Ruta de prueba: solo finance_access (comportamiento single-permit sin cambios).
  app.get("/only-finance", requireAdminPermit("finance_access"), (_req, res) => res.json({ ok: true }));
  // Ruta de prueba: por perfil.
  app.get("/reports-area", requireProfile(PROFILES.COORDINADOR, PROFILES.LIQUIDACIONES, PROFILES.ADMIN_TOTAL), (_req, res) => res.json({ ok: true }));
  // Ruta de prueba: recepción de Picker (ver informe "LYNX — Multi-Warehouse,
  // Dropoffs, Pickers y Estanterías").
  app.get("/picker-area", requirePickerWarehouse(), (req, res) => res.json({ ok: true, warehouse_id: req.pickerWarehouseId }));
  // Ruta de prueba: OR entre una capacidad compartida ADMIN/DRIVER
  // (warehouse_access) y una exclusiva de ADMIN (db_access) -- mismo
  // patrón que GET /v2/warehouse/shelves en el PR 2, ajuste 1.
  app.get("/mixed-role-either", requireAdminPermit("warehouse_access", "db_access"), (_req, res) => res.json({ ok: true }));

  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

async function withAdmin(t, { db_access = false, user_access = false, warehouse_access = false, finance_access = false, profile = null, warehouse_id = null } = {}, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now() + Math.random();
  const username = `test-authprofiles-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [userId, db_access, user_access, warehouse_access, finance_access, profile, warehouse_id]
  );
  try {
    await fn(userId);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

const call = (path, token) => fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

// --- requireAdminPermit multi-permit (OR) ----------------------------------

test("requireAdminPermit(a, b) - pasa con SOLO user_access", async (t) => {
  await withAdmin(t, { user_access: true }, async (userId) => {
    const res = await call("/either", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200);
  });
});

test("requireAdminPermit(a, b) - pasa con SOLO finance_access", async (t) => {
  await withAdmin(t, { finance_access: true }, async (userId) => {
    const res = await call("/either", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200);
  });
});

test("requireAdminPermit(a, b) - 403 sin ninguno de los dos", async (t) => {
  await withAdmin(t, {}, async (userId) => {
    const res = await call("/either", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 403);
  });
});

test("requireAdminPermit(single) - comportamiento sin cambios: exige exactamente esa capacidad", async (t) => {
  await withAdmin(t, { user_access: true, finance_access: false }, async (userId) => {
    const res = await call("/only-finance", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 403, "user_access no alcanza para una ruta que solo pide finance_access");
  });
});

// --- requireProfile ---------------------------------------------------------

test("requireProfile - COORDINADOR pasa", async (t) => {
  await withAdmin(t, { profile: "COORDINADOR" }, async (userId) => {
    const res = await call("/reports-area", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200);
  });
});

test("requireProfile - LIQUIDACIONES pasa", async (t) => {
  await withAdmin(t, { profile: "LIQUIDACIONES", finance_access: true }, async (userId) => {
    const res = await call("/reports-area", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200);
  });
});

test("requireProfile - PICKER (warehouse_access=true) NUNCA pasa, aunque tenga otras capacidades", async (t) => {
  await withAdmin(t, { profile: "PICKER", warehouse_access: true }, async (userId) => {
    const res = await call("/reports-area", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 403);
  });
});

test("requireProfile - admin sin perfil asignado (profile NULL) -> 403, aunque tenga finance_access", async (t) => {
  await withAdmin(t, { profile: null, finance_access: true }, async (userId) => {
    const res = await call("/reports-area", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 403, "el perfil por sí solo define el acceso — finance_access no sustituye al perfil acá");
  });
});

test("requireProfile - DRIVER nunca pasa (rol distinto de ADMIN)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  await withRoleUser("DRIVER", async (id) => {
    const res = await call("/reports-area", sign({ id, rol: "DRIVER" }));
    assert.equal(res.status, 403);
  });
});

test("requireProfile - sin token -> 401", async () => {
  const res = await call("/reports-area", null);
  assert.equal(res.status, 401);
});

// --- requirePickerWarehouse --------------------------------------------
// Ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y Estanterías":
// Picker es EXCLUSIVAMENTE admin_data.profile='PICKER' con warehouse_id a
// un Warehouse activo -- ni warehouse_access solo, ni rol ADMIN solo,
// alcanzan.

async function withDriver(t, { warehouse_access = false } = {}, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now() + Math.random();
  const username = `test-authprofiles-driver-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'DRIVER') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.driver_data (user_id, warehouse_access) VALUES ($1, $2)`, [userId, warehouse_access]);
  try {
    await fn(userId);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

// Regresión del bug real encontrado al implementar el ajuste 1 del PR 2:
// requireAdminPermit("warehouse_access","db_access") para un DRIVER tiraba
// 500 "no existe la columna db_access" porque el OR armaba la query con
// TODOS los permits pedidos sin filtrar por los que de verdad existen en
// la tabla resuelta (driver_data no tiene db_access). Nunca se había
// disparado antes porque los únicos multi-permit previos (arriba, /either)
// combinaban capacidades exclusivas de ADMIN.
test("requireAdminPermit(warehouse_access, db_access) - DRIVER con warehouse_access=true -> 403, no 500 (la casilla del chofer se retiró)", async (t) => {
  await withDriver(t, { warehouse_access: true }, async (userId) => {
    const res = await call("/mixed-role-either", sign({ id: userId, rol: "DRIVER" }));
    assert.equal(res.status, 403, await res.text());
  });
});

test("requireAdminPermit(warehouse_access, db_access) - DRIVER sin warehouse_access -> 403, no 500", async (t) => {
  await withDriver(t, { warehouse_access: false }, async (userId) => {
    const res = await call("/mixed-role-either", sign({ id: userId, rol: "DRIVER" }));
    assert.equal(res.status, 403);
  });
});

test("requireAdminPermit(warehouse_access, db_access) - ADMIN con SOLO db_access pasa", async (t) => {
  await withAdmin(t, { db_access: true, warehouse_access: false }, async (userId) => {
    const res = await call("/mixed-role-either", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200);
  });
});

test("requireAdminPermit(warehouse_access, db_access) - ADMIN con SOLO warehouse_access pasa (compatibilidad sin cambios)", async (t) => {
  await withAdmin(t, { db_access: false, warehouse_access: true }, async (userId) => {
    const res = await call("/mixed-role-either", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 200);
  });
});

async function withWarehouse(t, { active = true } = {}, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now() + Math.random();
  const w = await pool.query(
    `INSERT INTO public.warehouses (name, type, active) VALUES ($1, 'DROPOFF', $2) RETURNING id`,
    [`test-wh-${stamp}`, active]
  );
  const warehouseId = w.rows[0].id;
  try {
    await fn(warehouseId);
  } finally {
    await pool.query(`DELETE FROM public.warehouses WHERE id = $1`, [warehouseId]);
  }
}

test("requirePickerWarehouse - PICKER con Warehouse activo pasa y expone pickerWarehouseId", async (t) => {
  await withWarehouse(t, { active: true }, async (warehouseId) => {
    await withAdmin(t, { profile: "PICKER", warehouse_access: true, warehouse_id: warehouseId }, async (userId) => {
      const res = await call("/picker-area", sign({ id: userId, rol: "ADMIN" }));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.warehouse_id, warehouseId);
    });
  });
});

test("requirePickerWarehouse - ADMIN con warehouse_access=true pero profile distinto de PICKER -> 403", async (t) => {
  await withWarehouse(t, { active: true }, async (warehouseId) => {
    // Mismo escenario que pasaría hoy requireAdminPermit("warehouse_access"):
    // un Coordinador con la capacidad booleana, sin ser Picker ni tener
    // Warehouse real -- acá debe quedar afuera.
    await withAdmin(t, { profile: "COORDINADOR", warehouse_access: true }, async (userId) => {
      const res = await call("/picker-area", sign({ id: userId, rol: "ADMIN" }));
      assert.equal(res.status, 403);
    });
  });
});

test("requirePickerWarehouse - PICKER sin warehouse_id asignado -> 400", async (t) => {
  await withAdmin(t, { profile: "PICKER", warehouse_access: true, warehouse_id: null }, async (userId) => {
    const res = await call("/picker-area", sign({ id: userId, rol: "ADMIN" }));
    assert.equal(res.status, 400);
  });
});

test("requirePickerWarehouse - PICKER con Warehouse inactivo -> 400", async (t) => {
  await withWarehouse(t, { active: false }, async (warehouseId) => {
    await withAdmin(t, { profile: "PICKER", warehouse_access: true, warehouse_id: warehouseId }, async (userId) => {
      const res = await call("/picker-area", sign({ id: userId, rol: "ADMIN" }));
      assert.equal(res.status, 400);
    });
  });
});

test("requirePickerWarehouse - DRIVER nunca pasa, aunque exista un warehouse_id (Picker no es una cuenta DRIVER)", async (t) => {
  // Usuario DRIVER real: con un id inventado verifyToken corta antes con 401.
  await withRoleUser("DRIVER", async (id) => {
    const res = await call("/picker-area", sign({ id, rol: "DRIVER" }));
    assert.equal(res.status, 403);
  });
});

test("requirePickerWarehouse - sin token -> 401", async () => {
  const res = await call("/picker-area", null);
  assert.equal(res.status, 401);
});
