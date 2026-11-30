// Vínculo Driver Lynx <-> LightData contra Postgres real: fixtures propias
// (usuarios/driver_data/envios sintéticos, TEST_ID_MIN), mismo patrón
// dbAvailable que server/test/liquidaciones*.test.js. Cubre matching
// determinístico contra datos reales de la tabla y la seguridad del
// endpoint (un chofer solo ve sus propios envíos; ADMIN puede resolver
// cualquier Driver).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const bcrypt = require("bcryptjs");

require("dotenv").config();
const { pool } = require("../config/database");
const driversRouter = require("../current/driver/drivers");

const TEST_ID_MIN = 881000000;

let dbAvailable = true;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  await pool.end();
});

// Dos choferes de prueba (A y B), cada uno con su propio lightdata_username
// y sus propios envíos en legacy.envios, para probar aislamiento.
async function withTwoDrivers(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const usernameA = `testdrivera${stamp}`;
  const usernameB = `testdriverb${stamp}`;
  const trackingA = `TEST-DL-A-${stamp}`;
  const trackingB = `TEST-DL-B-${stamp}`;
  const envioIdA = TEST_ID_MIN + (stamp % 100000);
  const envioIdB = envioIdA + 1;
  const hash = await bcrypt.hash("test1234", 4);

  let userIdA, userIdB, driverIdA, driverIdB;
  try {
    const uA = await pool.query(
      `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1,$2,$3,$4,$5,'DRIVER') RETURNING id`,
      [`test_driver_a_${stamp}`, "Test", "DriverA", `test_driver_a_${stamp}@example.test`, hash]
    );
    userIdA = uA.rows[0].id;
    const uB = await pool.query(
      `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1,$2,$3,$4,$5,'DRIVER') RETURNING id`,
      [`test_driver_b_${stamp}`, "Test", "DriverB", `test_driver_b_${stamp}@example.test`, hash]
    );
    userIdB = uB.rows[0].id;

    const dA = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`,
      [userIdA, usernameA]
    );
    driverIdA = dA.rows[0].id;
    const dB = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`,
      [userIdB, usernameB]
    );
    driverIdB = dB.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, cadete, origen) VALUES ($1,$2,$3,'MercadoLibre')`,
      [envioIdA, trackingA, usernameA]
    );
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, cadete, origen) VALUES ($1,$2,$3,'MercadoLibre')`,
      [envioIdB, trackingB, usernameB]
    );

    await fn({
      userIdA, userIdB, driverIdA, driverIdB,
      usernameA, usernameB, trackingA, trackingB,
    });
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [[envioIdA, envioIdB]]);
    if (driverIdA) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdA]);
    if (driverIdB) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdB]);
    if (userIdA) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdA]);
    if (userIdB) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdB]);
  }
}

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.headers["x-test-user"];
    if (raw) req.user = JSON.parse(raw);
    next();
  });
  app.use("/v2/drivers", driversRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v2/drivers`;
  const call = (method, path, { user, body } = {}) =>
    fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...(user ? { "x-test-user": JSON.stringify(user) } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try {
    await fn(call);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const ADMIN = { id: 1, username: "admin", rol: "ADMIN" }; // admin de dev real (lynx_dev), user_access=true

// --- Matching contra datos reales ----------------------------------------

test("matching real - username exacto resuelve; distinto caso y con espacios también (TRIM + case-insensitive)", async (t) => {
  await withTwoDrivers(t, async ({ userIdA, usernameA, trackingA }) => {
    const service = require("../legacy/driverLink/driverLink.service");
    const exact = await service.legacyEnviosForUser(pool, userIdA);
    assert.equal(exact.status, "OK");
    assert.deepEqual(exact.envios.map((e) => e.numero_tracking), [trackingA]);

    const upper = await require("../legacy/driverLink/driverLink.repository").fetchLegacyEnviosByCadete(pool, usernameA.toUpperCase());
    assert.deepEqual(upper.map((e) => e.numero_tracking), [trackingA], "distinto caso matchea igual");

    const padded = await require("../legacy/driverLink/driverLink.repository").fetchLegacyEnviosByCadete(pool, `  ${usernameA}  `);
    assert.deepEqual(padded.map((e) => e.numero_tracking), [trackingA], "con espacios alrededor matchea igual");
  });
});

test("matching real - username inexistente resuelve vacío, nunca error", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const repository = require("../legacy/driverLink/driverLink.repository");
  const r = await repository.fetchLegacyEnviosByCadete(pool, `usuario-que-no-existe-${Date.now()}`);
  assert.deepEqual(r, []);
});

test("matching real - username duplicado en driver_data (case-insensitive) viola el índice único, nunca se resuelve automáticamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("test1234", 4);
  const username = `dupetest${stamp}`;
  let userId1, userId2, driverId1, driverId2;
  try {
    const u1 = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`dupe1_${stamp}`, `dupe1_${stamp}@example.test`, hash]);
    userId1 = u1.rows[0].id;
    const u2 = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`dupe2_${stamp}`, `dupe2_${stamp}@example.test`, hash]);
    userId2 = u2.rows[0].id;
    const d1 = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`, [userId1, username]);
    driverId1 = d1.rows[0].id;

    await assert.rejects(
      pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`, [userId2, username.toUpperCase()]),
      /driver_data_lightdata_username_key/
    );
  } finally {
    if (driverId1) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId1]);
    if (driverId2) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId2]);
    if (userId1) await pool.query("DELETE FROM public.users WHERE id = $1", [userId1]);
    if (userId2) await pool.query("DELETE FROM public.users WHERE id = $1", [userId2]);
  }
});

// --- Seguridad -------------------------------------------------------------

test("seguridad - GET /me/legacy-envios: chofer autenticado ve SOLO sus propios envíos, nunca los de otro", async (t) => {
  await withTwoDrivers(t, async ({ userIdA, userIdB, usernameA, usernameB, trackingA, trackingB }) => {
    await withServer(async (call) => {
      const DRIVER_A = { id: userIdA, username: usernameA, rol: "DRIVER" };
      const DRIVER_B = { id: userIdB, username: usernameB, rol: "DRIVER" };

      const rA = await call("GET", "/me/legacy-envios", { user: DRIVER_A });
      assert.equal(rA.status, 200, JSON.stringify(rA.json));
      assert.equal(rA.json.linked, true);
      const trackingsA = rA.json.envios.map((e) => e.numero_tracking);
      assert.ok(trackingsA.includes(trackingA));
      assert.ok(!trackingsA.includes(trackingB), "Driver A jamás recibe los envíos de Driver B");

      const rB = await call("GET", "/me/legacy-envios", { user: DRIVER_B });
      assert.equal(rB.status, 200, JSON.stringify(rB.json));
      const trackingsB = rB.json.envios.map((e) => e.numero_tracking);
      assert.ok(trackingsB.includes(trackingB));
      assert.ok(!trackingsB.includes(trackingA), "Driver B jamás recibe los envíos de Driver A");
    });
  });
});

test("seguridad - GET /me/legacy-envios: nunca acepta un username por query/body como autoridad", async (t) => {
  await withTwoDrivers(t, async ({ userIdA, usernameA, trackingA, trackingB }) => {
    await withServer(async (call) => {
      const DRIVER_A = { id: userIdA, username: usernameA, rol: "DRIVER" };
      // Intenta suplantar a otro chofer vía query string: se ignora por completo.
      const r = await call("GET", "/me/legacy-envios?username=otroChofer", { user: DRIVER_A });
      assert.equal(r.status, 200);
      const trackings = r.json.envios.map((e) => e.numero_tracking);
      assert.ok(trackings.includes(trackingA));
      assert.ok(!trackings.includes(trackingB));
    });
  });
});

test("seguridad - GET /me/legacy-envios: sin token 401, rol distinto de DRIVER 403", async (t) => {
  await withServer(async (call) => {
    assert.equal((await call("GET", "/me/legacy-envios")).status, 401);
    assert.equal((await call("GET", "/me/legacy-envios", { user: ADMIN })).status, 403);
  });
});

test("seguridad - GET /:id/legacy-envios: ADMIN puede resolver cualquier Driver por id", async (t) => {
  await withTwoDrivers(t, async ({ driverIdA, driverIdB, trackingA, trackingB }) => {
    await withServer(async (call) => {
      const rA = await call("GET", `/${driverIdA}/legacy-envios`, { user: ADMIN });
      assert.equal(rA.status, 200, JSON.stringify(rA.json));
      assert.ok(rA.json.envios.map((e) => e.numero_tracking).includes(trackingA));

      const rB = await call("GET", `/${driverIdB}/legacy-envios`, { user: ADMIN });
      assert.equal(rB.status, 200);
      assert.ok(rB.json.envios.map((e) => e.numero_tracking).includes(trackingB));
    });
  });
});

test("seguridad - GET /:id/legacy-envios: un DRIVER no puede usar esta ruta (solo /me/legacy-envios)", async (t) => {
  await withTwoDrivers(t, async ({ userIdA, usernameA, driverIdB }) => {
    await withServer(async (call) => {
      const DRIVER_A = { id: userIdA, username: usernameA, rol: "DRIVER" };
      const r = await call("GET", `/${driverIdB}/legacy-envios`, { user: DRIVER_A });
      assert.equal(r.status, 403, "requireAdminPermit(user_access) no tiene mapeo para DRIVER");
    });
  });
});

test("Driver sin lightdata_username vinculado -> linked:false, envios:[], nunca 404 ni error", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("test1234", 4);
  let userId, driverId;
  try {
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`unlinked_${stamp}`, `unlinked_${stamp}@example.test`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [userId]);
    driverId = d.rows[0].id;

    await withServer(async (call) => {
      const DRIVER = { id: userId, username: `unlinked_${stamp}`, rol: "DRIVER" };
      const r = await call("GET", "/me/legacy-envios", { user: DRIVER });
      assert.equal(r.status, 200);
      assert.equal(r.json.linked, false);
      assert.deepEqual(r.json.envios, []);
    });
  } finally {
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
});

// --- No hay migración/copia a public.deliveries ---------------------------

test("los envíos Legacy vinculados NUNCA se copian a public.deliveries", async (t) => {
  await withTwoDrivers(t, async ({ userIdA, trackingA }) => {
    const before = await pool.query(`SELECT COUNT(*)::int AS c FROM public.deliveries`);
    const service = require("../legacy/driverLink/driverLink.service");
    await service.legacyEnviosForUser(pool, userIdA);
    const after = await pool.query(`SELECT COUNT(*)::int AS c FROM public.deliveries`);
    assert.equal(after.rows[0].c, before.rows[0].c, "resolver los envíos de un Driver no inserta nada en public.deliveries");
    const leaked = await pool.query(`SELECT 1 FROM public.deliveries WHERE tracking = $1`, [trackingA]).catch(() => ({ rows: [] }));
    assert.equal(leaked.rows.length, 0);
  });
});

// --- PUT /:id/lightdata-username (vínculo, exclusivo ADMIN) ---------------

test("PUT /:id/lightdata-username - vincula, exclusivo ADMIN; un username ya usado por otro Driver responde 409", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("test1234", 4);
  const username1 = `linktest1_${stamp}`;
  const username2 = `linktest2_${stamp}`;
  let userId1, userId2, driverId1, driverId2;
  try {
    const u1 = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`lt1_${stamp}`, `lt1_${stamp}@example.test`, hash]);
    userId1 = u1.rows[0].id;
    const u2 = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`lt2_${stamp}`, `lt2_${stamp}@example.test`, hash]);
    userId2 = u2.rows[0].id;
    const d1 = await pool.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [userId1]);
    driverId1 = d1.rows[0].id;
    const d2 = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`, [userId2, username2]);
    driverId2 = d2.rows[0].id;

    await withServer(async (call) => {
      const okDriver = { id: 999, username: "otro", rol: "DRIVER" };
      const denied = await call("PUT", `/${driverId1}/lightdata-username`, { user: okDriver, body: { lightdata_username: username1 } });
      assert.equal(denied.status, 403, "un DRIVER no puede vincularse a sí mismo");

      const ok = await call("PUT", `/${driverId1}/lightdata-username`, { user: ADMIN, body: { lightdata_username: username1 } });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      assert.equal(ok.json.driver.lightdata_username, username1);

      const conflict = await call("PUT", `/${driverId1}/lightdata-username`, { user: ADMIN, body: { lightdata_username: username2.toUpperCase() } });
      assert.equal(conflict.status, 409, "username2 ya está vinculado a driverId2 (case-insensitive)");
    });
  } finally {
    if (driverId1) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId1]);
    if (driverId2) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId2]);
    if (userId1) await pool.query("DELETE FROM public.users WHERE id = $1", [userId1]);
    if (userId2) await pool.query("DELETE FROM public.users WHERE id = $1", [userId2]);
  }
});
