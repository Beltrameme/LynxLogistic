// driver_legacy_alias (ver informe "LYNX — Mejoras Frontend — Auditoría
// del ciclo semanal", Parte 1): alias ADICIONALES de un Driver, más allá
// de su lightdata_username principal. Cubre: HTTP real de los 3 endpoints
// nuevos (GET/POST/DELETE), colisión contra el principal de OTRO driver y
// contra otro alias, y — lo más importante — que el motor de pricing real
// (buildDriverPricingContext) efectivamente precia un envío cuyo cadete
// solo matchea por alias, no por el lightdata_username principal.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const CurrentDrivers = require("../current/driver/drivers");
const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");
const { argentinaNowParts } = require("../legacy/performance/performance.periods");

// Driver Daily Performance (ver informe "LYNX — Driver Daily Performance +
// Premios Elite") cierra HOY a las 23:30 Argentina — un fixture con
// fecha_colecta=hoy se vuelve intermitentemente "ya cerrado" solo en los
// últimos minutos del día. Usar "mañana" para evitar esa ventana se rompió
// cuando HOY es el último día de la semana de liquidación (jueves,
// resolvePeriod("current_week")): "mañana" cae en la semana SIGUIENTE, que
// todavía no está abierta (PERIOD_CLOSED) — ver auditoría Fase 1.4. HOY
// siempre pertenece al período correcto por definición; la única ventana de
// riesgo real (correr la suite después de las 23:30 Argentina) es la misma
// que ya acepta el resto de la suite (ver withBothFixture en
// operationalReports.test.js, que usa NOW() con el mismo criterio).
const todayKey = argentinaNowParts().dateKey;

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
  app.use("/v2/drivers", verifyToken, CurrentDrivers);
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
const ADMIN = () => sign({ id: 1, rol: "ADMIN" });

async function call(method, path, token, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

// Dos drivers reales aislados (nunca tocan datos reales): uno "principal"
// (driverA, lightdata_username=X) y uno "secundario" (driverB) al que se
// le va a intentar poner un alias en conflicto con X, para probar la
// colisión cross-table.
async function withTwoDrivers(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("x", 4);
  let userIdA, userIdB, driverIdA, driverIdB;
  try {
    const uA = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [`testaliasA${stamp}`, `testaliasA${stamp}@test.local`, hash]
    );
    userIdA = uA.rows[0].id;
    const uB = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [`testaliasB${stamp}`, `testaliasB${stamp}@test.local`, hash]
    );
    userIdB = uB.rows[0].id;

    const dA = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`,
      [userIdA, `principaltest${stamp}`]
    );
    driverIdA = dA.rows[0].id;
    const dB = await pool.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [userIdB]);
    driverIdB = dB.rows[0].id;

    await fn({ driverIdA, driverIdB, principalA: `principaltest${stamp}`, stamp });
  } finally {
    await pool.query("DELETE FROM public.driver_legacy_alias WHERE driver_id IN ($1,$2)", [driverIdA, driverIdB]).catch(() => {});
    if (driverIdA) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdA]);
    if (driverIdB) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdB]);
    if (userIdA) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdA]);
    if (userIdB) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdB]);
  }
}

test("POST /:id/aliases crea un alias, GET lo lista, DELETE lo elimina", async (t) => {
  await withTwoDrivers(t, async ({ driverIdB }) => {
    const aliasValue = `aliasnuevo${Date.now()}`;
    const created = await call("POST", `/v2/drivers/${driverIdB}/aliases`, ADMIN(), { lightdata_username: aliasValue });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.alias.lightdata_username, aliasValue);
    const aliasId = created.json.alias.id;

    const listed = await call("GET", `/v2/drivers/${driverIdB}/aliases`, ADMIN());
    assert.equal(listed.status, 200);
    assert.equal(listed.json.aliases.length, 1);
    assert.equal(listed.json.aliases[0].lightdata_username, aliasValue);

    const deleted = await call("DELETE", `/v2/drivers/${driverIdB}/aliases/${aliasId}`, ADMIN());
    assert.equal(deleted.status, 200);

    const listedAfter = await call("GET", `/v2/drivers/${driverIdB}/aliases`, ADMIN());
    assert.equal(listedAfter.json.aliases.length, 0, "el alias eliminado no debe seguir apareciendo");
  });
});

test("POST /:id/aliases rechaza (409) si el valor ya es el lightdata_username PRINCIPAL de OTRO driver", async (t) => {
  await withTwoDrivers(t, async ({ driverIdB, principalA }) => {
    const conflict = await call("POST", `/v2/drivers/${driverIdB}/aliases`, ADMIN(), { lightdata_username: principalA });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.match(conflict.json.error, /principal/);
  });
});

test("POST /:id/aliases rechaza (409) si el valor ya es alias de OTRO driver — y es case-insensitive", async (t) => {
  await withTwoDrivers(t, async ({ driverIdA, driverIdB }) => {
    const aliasValue = `aliascompartido${Date.now()}`;
    const first = await call("POST", `/v2/drivers/${driverIdA}/aliases`, ADMIN(), { lightdata_username: aliasValue });
    assert.equal(first.status, 201);

    const conflict = await call("POST", `/v2/drivers/${driverIdB}/aliases`, ADMIN(), { lightdata_username: aliasValue.toUpperCase() });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.match(conflict.json.error, /alias/);
  });
});

test("DELETE /:id/aliases/:aliasId no borra un alias que pertenece a OTRO driver (404)", async (t) => {
  await withTwoDrivers(t, async ({ driverIdA, driverIdB }) => {
    const created = await call("POST", `/v2/drivers/${driverIdA}/aliases`, ADMIN(), { lightdata_username: `soloA${Date.now()}` });
    const aliasId = created.json.alias.id;

    const wrongDelete = await call("DELETE", `/v2/drivers/${driverIdB}/aliases/${aliasId}`, ADMIN());
    assert.equal(wrongDelete.status, 404);

    const stillThere = await call("GET", `/v2/drivers/${driverIdA}/aliases`, ADMIN());
    assert.equal(stillThere.json.aliases.length, 1, "el alias de A no debe haberse borrado por un intento con el driverId de B");
  });
});

// La prueba que realmente importa: un alias no es cosmético, tiene que
// hacer que un envío real se precie. Se inserta un envío real con un
// cadete que SOLO matchea por alias (nunca por el principal), y se prueba
// contra el motor de pricing real (loadDriverPricingContext + el pricing
// pass completo), no un mock.
test("Un envío cuyo cadete matchea SOLO por alias se precia igual que si matcheara el principal", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("x", 4);
  const aliasCadete = `aliaspricing${stamp}`;
  const envioId = 896000000 + (stamp % 100000);
  let userId, driverId, aliasId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    assert.ok(tariffRow.rows.length, "la tarifa Moto debe existir para esta prueba (ya sembrada en rondas anteriores)");

    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [`testpricingdriver${stamp}`, `testpricingdriver${stamp}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`,
      [userId, `principalpricing${stamp}`, tariffRow.rows[0].id]
    );
    driverId = d.rows[0].id;

    const a = await pool.query(
      `INSERT INTO public.driver_legacy_alias (driver_id, lightdata_username) VALUES ($1,$2) RETURNING id`,
      [driverId, aliasCadete]
    );
    aliasId = a.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [envioId, "TEST STORE ALIAS", aliasCadete, "1002", `${todayKey}T10:00:00.000Z`, "TEST-ALIAS-PRICING", "MercadoLibre"]
    );

    // Motor real, sin mocks: getDriverDetail reutiliza exactamente el
    // mismo pricing pass (fetchPricedDeliveriesForRequestedPeriod ->
    // loadDriverPricingContext) que el endpoint real de Choferes.
    const detail = await driverService.getDriverDetail(driverId);
    const envio = detail.deliveries.find((x) => String(x.lightdata_id) === String(envioId));
    assert.ok(envio, "el envío con cadete=alias debe aparecer en el detalle del driver — el pricing pass lo tiene que encontrar");
    assert.equal(envio.pricing_status, "PRICED", `esperaba PRICED, la razon fue: ${envio.pricing_reason}`);
  } finally {
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (aliasId) await pool.query("DELETE FROM public.driver_legacy_alias WHERE id = $1", [aliasId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
});

// setDriverDeliveryOverride (y por extensión, crear/aprobar Reportes
// Operativos de Driver) también deben reconocer un envío por alias, no
// solo por principal — mismo matching, un solo lugar de verdad.
test("setDriverDeliveryOverride acepta un envío cuyo cadete matchea solo por alias", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("x", 4);
  const aliasCadete = `aliasoverride${stamp}`;
  const envioId = 897000000 + (stamp % 100000);
  let userId, driverId, aliasId;
  try {
    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [`testoverridedriver${stamp}`, `testoverridedriver${stamp}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [userId]);
    driverId = d.rows[0].id;
    const a = await pool.query(
      `INSERT INTO public.driver_legacy_alias (driver_id, lightdata_username) VALUES ($1,$2) RETURNING id`,
      [driverId, aliasCadete]
    );
    aliasId = a.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [envioId, "TEST STORE ALIAS OVERRIDE", aliasCadete, "1002", `${todayKey}T10:00:00.000Z`, "TEST-ALIAS-OVERRIDE", "MercadoLibre"]
    );

    const result = await driverService.setDriverDeliveryOverride({
      driverId,
      lightdataId: envioId,
      manualPrice: 1234,
      forceTurbo: false,
      doublePrice: false,
      postalCodeOverride: null,
      observation: null,
      actorId: 1,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
  } finally {
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (aliasId) await pool.query("DELETE FROM public.driver_legacy_alias WHERE id = $1", [aliasId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
});
