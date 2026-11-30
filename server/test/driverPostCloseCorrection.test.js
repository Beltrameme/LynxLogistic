// Edición post-cierre operativo (ver auditoría "LYNX — Aura Flex / Elite
// individual vs pérdida global", secciones 6-8): CP/Dirección/Zona/Precio
// manual/×2 Doble deben poder corregirse después de las 23:30 del día de
// colecta — el Snapshot solo congela el hecho operativo, nunca estos
// campos. Turbo es la única excepción (sí es parte del hecho congelado,
// participa de Elite) y sigue bloqueado, pero solo si realmente cambia.
//
// Contra Postgres real (mismo patrón que operationalReports.test.js —
// withBothFixture), con Store Y Driver montados para probar la fuente
// compartida (delivery_operational_correction).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const LegacyLiquidaciones = require("../legacy/liquidaciones/liquidaciones.routes");
const LegacyDriverLiquidaciones = require("../legacy/driverLiquidaciones/driverLiquidaciones.routes");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");
const { resolvePeriod } = require("../legacy/performance/performance.periods");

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
  app.use("/v1/liquidaciones", verifyToken, LegacyLiquidaciones);
  app.use("/v1/liquidaciones", verifyToken, LegacyDriverLiquidaciones);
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

// Un día de la semana operativa ACTUAL (así PERIOD_CLOSED nunca interfiere)
// que ya pasó su cierre operativo (23:30) — si "hoy" es el primer día de la
// semana (viernes), no hay ningún día anterior disponible todavía y el test
// se saltea (no inventa un período inexistente).
function closedDayWithinCurrentPeriod() {
  const { from } = resolvePeriod("current_week");
  return dailyPerformance.isDayClosed(from) ? from : null;
}

async function withBothFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const dayKey = closedDayWithinCurrentPeriod();
  if (!dayKey) return t.skip("hoy es el primer día de la semana operativa — ningún día anterior disponible para probar cierre operativo");

  const stamp = Date.now();
  const legacyName = `TEST POSTCLOSE ${stamp}`;
  const username = `testpostclose${stamp}`;
  const envioId = 910000000 + (stamp % 90000);
  let storeId, userId, driverId;
  try {
    const storeTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const driverTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, storeTariff.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${username}`, `${username}@test.local`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`, [userId, username, driverTariff.rows[0].id]);
    driverId = d.rows[0].id;
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [envioId, legacyName, username, "1633", `${dayKey} 10:00:00`, `${dayKey} 15:00:00`, "TEST-POSTCLOSE", "MercadoLibre", "Entregado"]
    );
    // Congela el día — ensureDaySnapshot se saltea entero si YA existe
    // cualquier fila para esa fecha (de cualquier driver, es el gate real
    // de producción) — como estamos probando sobre la semana operativa
    // REAL actual, es casi seguro que otros drivers reales ya la tengan
    // congelada. Se inserta directamente la fila del fixture, con el MISMO
    // resultado que computeDayRows ya calcula (ningún recálculo propio).
    const computed = await dailyPerformance.computeDayRows(dayKey);
    const myRow = computed.find((r) => String(r.driver_id) === String(driverId) && String(r.lightdata_id) === String(envioId));
    if (!myRow) throw new Error("computeDayRows no devolvió la fila del fixture — revisar el fixture");
    await pool.query(
      `INSERT INTO public.driver_daily_snapshot
         (driver_id, fecha, lightdata_id, numero_tracking, store_name, destinatario, direccion, original_direccion,
          has_direccion_override, has_tier_override, cp, tier,
          tariff_id, tariff_name, pricing_status, original_cp, has_postal_code_override, is_turbo, turbo_source,
          turbo_price, is_double, calculated_base_price, manual_price, has_override, override_observation, lightdata_username,
          base_price, elite_eligible, elite_awarded, elite_bonus,
          final_price, elite_status, elite_reason, operational_status, estado, estado_ml, origen, fecha_estado_raw, fecha_colecta_raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39)
       ON CONFLICT (driver_id, fecha, lightdata_id) DO NOTHING`,
      [
        myRow.driver_id, dayKey, myRow.lightdata_id, myRow.numero_tracking, myRow.store_name, myRow.destinatario, myRow.direccion, myRow.original_direccion,
        myRow.has_direccion_override, myRow.has_tier_override, myRow.cp, myRow.tier,
        myRow.tariff_id, myRow.tariff_name, myRow.pricing_status, myRow.original_cp, myRow.has_postal_code_override, myRow.is_turbo, myRow.turbo_source,
        myRow.turbo_price, myRow.is_double, myRow.calculated_base_price, myRow.manual_price, myRow.has_override, myRow.override_observation, myRow.lightdata_username,
        myRow.base_price, myRow.elite_eligible, myRow.elite_awarded, myRow.elite_bonus,
        myRow.final_price, myRow.elite_status, myRow.elite_reason, myRow.operational_status, myRow.estado, myRow.estado_ml, myRow.origen, myRow.fecha_estado_raw, myRow.fecha_colecta_raw,
      ]
    );
    await fn({ storeId, driverId, envioId, dayKey });
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

test("CP incorrecto corregido desde Choferes en un día YA CERRADO: PASS, Clientes lo ve, pricing recalcula, Snapshot y Elite intactos", async (t) => {
  await withBothFixture(t, async ({ storeId, driverId, envioId, dayKey }) => {
    const snapshotBefore = await pool.query(
      `SELECT lightdata_id, driver_id, fecha, operational_status, fecha_estado_raw, origen, is_turbo FROM public.driver_daily_snapshot WHERE lightdata_id = $1`,
      [envioId]
    );
    assert.equal(snapshotBefore.rows.length, 1, "precondición: el día debe haber quedado congelado");

    const eliteBefore = await call("GET", `/v1/liquidaciones/choferes/${driverId}`, ADMIN());
    const dayBefore = eliteBefore.json.days.find((d) => d.dateKey === dayKey);
    const envioBefore = dayBefore.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(envioBefore.cp, "1633", "CP original (LightData) antes de corregir");

    // Corrige el CP desde Choferes — el día ya cerró operativamente.
    const res = await call("PUT", `/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, ADMIN(), {
      postal_code_override: "1718",
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);

    // Choferes ya refleja la corrección en la misma respuesta.
    const dayAfter = res.json.days.find((d) => d.dateKey === dayKey);
    const envioAfterDriver = dayAfter.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(envioAfterDriver.cp, "1718", "Choferes debe reflejar el CP corregido de inmediato");
    assert.equal(envioAfterDriver.has_postal_code_override, true);

    // Clientes ve EXACTAMENTE la misma corrección (misma tabla compartida).
    const storeDetail = await call("GET", `/v1/liquidaciones/clientes/${storeId}`, ADMIN());
    assert.equal(storeDetail.status, 200);
    const envioAfterStore = storeDetail.json.deliveries.find((d) => String(d.lightdata_id) === String(envioId));
    assert.equal(envioAfterStore.cp, "1718", "Clientes debe ver el mismo CP corregido desde Choferes");

    // El Snapshot congelado no cambió ni un campo.
    const snapshotAfter = await pool.query(
      `SELECT lightdata_id, driver_id, fecha, operational_status, fecha_estado_raw, origen, is_turbo FROM public.driver_daily_snapshot WHERE lightdata_id = $1`,
      [envioId]
    );
    assert.deepEqual(snapshotAfter.rows[0], snapshotBefore.rows[0], "el Snapshot no debe tocarse por una corrección de CP");

    // Elite no cambió (CP nunca participa de la decisión).
    assert.equal(dayAfter.eliteStatus, dayBefore.eliteStatus);
    assert.equal(dayAfter.eliteReason, dayBefore.eliteReason);
    assert.equal(envioAfterDriver.elite_status, envioBefore.elite_status);
    assert.equal(envioAfterDriver.elite_reason, envioBefore.elite_reason);
  });
});

test("Dirección/Zona/Precio manual/×2 Doble también se pueden corregir en un día ya cerrado (mismo criterio que CP)", async (t) => {
  await withBothFixture(t, async ({ driverId, envioId }) => {
    const res = await call("PUT", `/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, ADMIN(), {
      direccion_override: "Av. Corrientes 1234",
      tier_override: "CABA",
      manual_price: 3333,
      double_price: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  });
});

test("Turbo en un día YA CERRADO: cambiarlo de verdad sigue bloqueado (DAY_CLOSED), sin alterar el Snapshot", async (t) => {
  await withBothFixture(t, async ({ driverId, envioId }) => {
    const snapshotBefore = await pool.query(`SELECT is_turbo FROM public.driver_daily_snapshot WHERE lightdata_id = $1`, [envioId]);
    assert.equal(snapshotBefore.rows[0].is_turbo, false, "precondición: congelado como no-Turbo");

    const res = await call("PUT", `/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, ADMIN(), {
      force_turbo: true, // cambia de false (vigente) a true -> debe bloquearse
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /ya cerró/);

    // No se escribió nada — ni el override operativo ni el Snapshot.
    const correction = await pool.query(`SELECT force_turbo FROM public.delivery_operational_correction WHERE lightdata_id = $1`, [envioId]);
    assert.equal(correction.rows.length, 0, "ningún force_turbo=true debe haber quedado escrito");
    const snapshotAfter = await pool.query(`SELECT is_turbo FROM public.driver_daily_snapshot WHERE lightdata_id = $1`, [envioId]);
    assert.equal(snapshotAfter.rows[0].is_turbo, false, "el Snapshot no debe alterarse silenciosamente");
  });
});

test("Turbo en un día YA CERRADO: reenviar el MISMO valor vigente (sin cambio real) no se bloquea", async (t) => {
  await withBothFixture(t, async ({ driverId, envioId }) => {
    // force_turbo=false es el valor vigente (sin corrección previa) — la UI
    // reenvía esto junto con un campo que sí cambia (CP), no debería
    // interpretarse como "está cambiando Turbo".
    const res = await call("PUT", `/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, ADMIN(), {
      force_turbo: false,
      postal_code_override: "2000",
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
  });
});
