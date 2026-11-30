// Settlement Adjustments (ver informe "LYNX — Ajustes manuales sobre
// semanas cerradas"): capa de correcciones POR ENCIMA de los snapshots
// inmutables, append-only, exclusiva de semanas ya CERRADAS. Fixture propia
// (Driver + envíos + settlement_periods sintéticos, período aislado bien en
// el pasado) — mismo patrón que driverDailyImmutability.test.js /
// settlementPeriodGuard.test.js, nunca se toca dato real.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const LegacyDriverLiquidaciones = require("../legacy/driverLiquidaciones/driverLiquidaciones.routes");
const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");
const adjustmentsRepo = require("../legacy/liquidaciones/settlementAdjustments.repository");
const adjustmentsService = require("../legacy/liquidaciones/settlementAdjustments.service");
const { buildDriverWorkbook } = require("../legacy/driverLiquidaciones/driverLiquidacionesExport");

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

const REAL_ACTOR_ID = 1;

// Semana aislada bien en el pasado (nunca choca con datos reales ni con
// otro test corriendo en paralelo) — viernes a jueves, mismo criterio WYN
// que el resto de Liquidaciones.
async function withClosedDriverFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `adjfixture${stamp}`;
  const periodKey = "2018-03-02"; // viernes aislado
  const startsOn = "2018-03-02";
  const endsOn = "2018-03-08";
  const dayKey = "2018-03-05"; // lunes dentro de esa semana
  const envioBaseId = 910000000 + (stamp % 80000);
  let userId, driverId;
  try {
    const hash = await bcrypt.hash("x", 4);
    const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [username, `${username}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`,
      [userId, username, motoTariff.rows[0].id]
    );
    driverId = d.rows[0].id;

    // 3 envíos entregados ese día, antes de las 21:00 -> Elite elegibles y
    // sin nada que dispare el contagio (día limpio, GANADO).
    for (let i = 0; i < 3; i++) {
      const envioId = envioBaseId + i;
      await pool.query(
        `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [envioId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} 15:00:00`, `TEST-ADJ-${i}`, "MercadoLibre", "Entregado", "No", "0"]
      );
    }

    await pool.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())`,
      [periodKey, startsOn, endsOn]
    );
    await dailyPerformance.ensureDaySnapshot(pool, dayKey);

    await fn({ driverId, userId, username, periodKey, dayKey, envioBaseId });
  } finally {
    await pool.query("DELETE FROM public.settlement_adjustments WHERE entity_id = $1", [driverId]).catch(() => {});
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = $1", [driverId]).catch(() => {});
    for (let i = 0; i < 3; i++) {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioBaseId + i]).catch(() => {});
    }
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]).catch(() => {});
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

/* ---------- repository: "vigente" = fila más reciente, historial completo ---------- */

test("settlementAdjustments.repository - fetchActiveAdjustments trae la fila MÁS RECIENTE, nunca la primera (append-only)", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey }) => {
    await adjustmentsRepo.insertAdjustment({ entityType: "DRIVER", entityId: driverId, periodKey, field: "VEHICULO", scopeDate: null, previousValue: "Moto", newValue: "Auto", reason: "primero", actorId: REAL_ACTOR_ID });
    await new Promise((r) => setTimeout(r, 5));
    await adjustmentsRepo.insertAdjustment({ entityType: "DRIVER", entityId: driverId, periodKey, field: "VEHICULO", scopeDate: null, previousValue: "Auto", newValue: "Utilitario", reason: "segundo, corrige el primero", actorId: REAL_ACTOR_ID });

    const active = await adjustmentsRepo.fetchActiveAdjustments("DRIVER", driverId, periodKey);
    assert.equal(active.length, 1, "un solo 'vigente' por (field, scope_date), nunca las dos filas");
    assert.equal(active[0].new_value, "Utilitario", "el vigente es el ÚLTIMO insertado, no el primero");

    const history = await adjustmentsRepo.fetchAdjustmentHistory("DRIVER", driverId, periodKey);
    assert.equal(history.length, 2, "el historial completo conserva AMBAS filas — append-only, nunca se pisa ni se borra");
    assert.equal(history[0].new_value, "Utilitario", "más reciente primero");
    assert.equal(history[1].new_value, "Auto");
  });
});

test("settlementAdjustments.repository - VEHICULO (scope_date NULL) y ELITE_OVERRIDE (scope_date puntual) del mismo Driver conviven sin pisarse", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey, dayKey }) => {
    await adjustmentsRepo.insertAdjustment({ entityType: "DRIVER", entityId: driverId, periodKey, field: "VEHICULO", scopeDate: null, previousValue: "Moto", newValue: "Auto", reason: "semana completa", actorId: REAL_ACTOR_ID });
    await adjustmentsRepo.insertAdjustment({ entityType: "DRIVER", entityId: driverId, periodKey, field: "ELITE_OVERRIDE", scopeDate: dayKey, previousValue: "AUTOMATICO", newValue: "PERDIDO", reason: "un día puntual", actorId: REAL_ACTOR_ID });

    const active = await adjustmentsRepo.fetchActiveAdjustments("DRIVER", driverId, periodKey);
    assert.equal(active.length, 2);
    assert.ok(active.some((a) => a.field === "VEHICULO" && a.scope_date === null));
    assert.ok(active.some((a) => a.field === "ELITE_OVERRIDE" && a.new_value === "PERDIDO"));
  });
});

/* ---------- service: validaciones ---------- */

test("insertDriverAdjustment - rechaza sobre un período OPEN (los ajustes son exclusivos de semanas ya cerradas)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const result = await adjustmentsService.insertDriverAdjustment({
    driverId: 1, periodKey: null, field: "VEHICULO", newValue: "Auto", reason: "no debería aplicarse", actorId: REAL_ACTOR_ID,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "PERIOD_NOT_CLOSED");
});

test("insertDriverAdjustment - motivo vacío se rechaza (MOTIVO_REQUERIDO), sin escribir nada", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey }) => {
    const result = await adjustmentsService.insertDriverAdjustment({ driverId, periodKey, field: "VEHICULO", newValue: "Auto", reason: "   ", actorId: REAL_ACTOR_ID });
    assert.equal(result.ok, false);
    assert.equal(result.error, "MOTIVO_REQUERIDO");
    const history = await adjustmentsRepo.fetchAdjustmentHistory("DRIVER", driverId, periodKey);
    assert.equal(history.length, 0);
  });
});

test("insertDriverAdjustment - VEHICULO con una tarifa que no existe se rechaza (TARIFA_INVALIDA)", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey }) => {
    const result = await adjustmentsService.insertDriverAdjustment({ driverId, periodKey, field: "VEHICULO", newValue: "Camion Monster", reason: "motivo válido", actorId: REAL_ACTOR_ID });
    assert.equal(result.ok, false);
    assert.equal(result.error, "TARIFA_INVALIDA");
  });
});

test("insertDriverAdjustment - ELITE_OVERRIDE con un valor fuera de AUTOMATICO/GANADO/PERDIDO se rechaza (VALOR_INVALIDO)", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey, dayKey }) => {
    const result = await adjustmentsService.insertDriverAdjustment({ driverId, periodKey, field: "ELITE_OVERRIDE", scopeDate: dayKey, newValue: "TAL_VEZ", reason: "motivo válido", actorId: REAL_ACTOR_ID });
    assert.equal(result.ok, false);
    assert.equal(result.error, "VALOR_INVALIDO");
  });
});

test("insertDriverAdjustment - ELITE_OVERRIDE con una fecha fuera de la semana se rechaza (FECHA_FUERA_DE_RANGO)", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey }) => {
    const result = await adjustmentsService.insertDriverAdjustment({ driverId, periodKey, field: "ELITE_OVERRIDE", scopeDate: "2018-01-01", newValue: "GANADO", reason: "motivo válido", actorId: REAL_ACTOR_ID });
    assert.equal(result.ok, false);
    assert.equal(result.error, "FECHA_FUERA_DE_RANGO");
  });
});

/* ---------- validación real completa: Caso 1/5/7 del informe ---------- */

test("Ajuste de Vehículo: recalcula Base/Premio/Total de TODA la semana, se ve en API/Excel/ZIP, y el snapshot original queda byte a byte intacto", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey }) => {
    const before = await driverService.getDriverDetail(driverId, periodKey);
    assert.equal(before.driver.tariff.name, "Moto");
    assert.equal(before.summary.totalReparto, 4500); // 3 envíos * price_caba Moto (1500)
    assert.equal(before.summary.premioElite, 600); // 3 * premio_elite Moto (200)
    assert.equal(before.adjustments.hasAny, false);

    const rawBefore = await pool.query(`SELECT * FROM public.driver_daily_snapshot WHERE driver_id = $1 ORDER BY lightdata_id`, [driverId]);
    const checksumBefore = JSON.stringify(rawBefore.rows);

    const result = await driverService.setDriverAdjustment({
      driverId, periodKey, field: "VEHICULO", newValue: "Auto", reason: "Caso 1 del informe — el chofer trabajó con Auto esa semana", actorId: REAL_ACTOR_ID,
    });
    assert.equal(result.ok, true);

    const after = await driverService.getDriverDetail(driverId, periodKey);
    assert.equal(after.driver.tariff.name, "Moto", "driver_data.tarifa_id NUNCA se toca — sigue siendo la asignación real y permanente");
    assert.equal(after.summary.totalReparto, 5400, "3 * price_caba Auto (1800) — Base recalculada con la tarifa del ajuste");
    assert.equal(after.summary.premioElite, 900, "3 * premio_elite Auto (300) — el Premio también depende de la tarifa");
    assert.equal(after.summary.totalFinal, 6300);
    assert.equal(after.adjustments.hasAny, true);
    assert.equal(after.adjustments.vehiculo.value, "Auto");

    // Excel individual/ZIP masivo (buildDriverWorkbook es exactamente la
    // misma función que usan ambos endpoints, ver driverLiquidaciones.routes.js).
    const wb = buildDriverWorkbook({ driverName: after.driver.name, period: after.period, summary: after.summary, days: after.days });
    const resumenRows = [];
    wb.getWorksheet("Resumen").eachRow((r) => resumenRows.push(r.values.slice(1)));
    assert.deepEqual(resumenRows.find((r) => r[0] === "TOTAL BASE"), ["TOTAL BASE", 5400]);
    assert.deepEqual(resumenRows.find((r) => r[0] === "TOTAL PREMIOS"), ["TOTAL PREMIOS", 900]);
    assert.deepEqual(resumenRows.find((r) => r[0] === "TOTAL GENERAL"), ["TOTAL GENERAL", 6300]);

    // ZIP masivo / Dashboard: mismo choke point (getDriversSummary).
    const { drivers } = await driverService.getDriversSummary(periodKey);
    const listed = drivers.find((d) => d.driverId === driverId);
    assert.equal(listed.totalFinal, 6300, "Dashboard/ZIP masivo reflejan el ajuste sin tocar esos consumidores");

    // El snapshot original — la fotografía real del cierre — no cambió NI UN CAMPO.
    const rawAfter = await pool.query(`SELECT * FROM public.driver_daily_snapshot WHERE driver_id = $1 ORDER BY lightdata_id`, [driverId]);
    assert.equal(JSON.stringify(rawAfter.rows), checksumBefore, "driver_daily_snapshot debe seguir siendo BYTE A BYTE idéntico — el ajuste vive por encima, nunca reescribe el snapshot");

    // Caso 3: historial completo, con usuario/fecha/motivo/valores.
    const historyResult = await driverService.getDriverAdjustmentHistory(driverId, periodKey);
    assert.equal(historyResult.ok, true);
    assert.equal(historyResult.history.length, 1);
    assert.equal(historyResult.history[0].previousValue, "Moto");
    assert.equal(historyResult.history[0].newValue, "Auto");
    assert.equal(historyResult.history[0].createdBy.id, String(REAL_ACTOR_ID));
  });
});

// Ver informe "LYNX — Ajustes finales de Liquidaciones + Auditoría de
// Performance", hallazgo de performance: recomputeDriverRowsWithTariffOverride
// pasó a aceptar VARIOS Drivers en una sola pasada (antes era una carga de
// contexto/ventana por Driver) — esto prueba que dos Drivers con Vehículo
// distinto en el MISMO período, recalculados en la MISMA pasada batched,
// nunca se cruzan entre sí.
test("Ajuste de Vehículo - dos Drivers con tarifas distintas en el mismo período (misma pasada batched) no se contaminan entre sí", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const periodKey = "2018-05-04";
  const startsOn = "2018-05-04";
  const endsOn = "2018-05-10";
  const dayKey = "2018-05-07";
  const hash = await bcrypt.hash("x", 4);
  const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
  let userIdA, driverIdA, userIdB, driverIdB;
  const envioIdA = 920000000 + (stamp % 40000);
  const envioIdB = 920500000 + (stamp % 40000);
  try {
    const usernameA = `adjbatchA${stamp}`;
    const uA = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [usernameA, `${usernameA}@test.local`, hash]);
    userIdA = uA.rows[0].id;
    const dA = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [userIdA, usernameA, motoTariff.rows[0].id]);
    driverIdA = dA.rows[0].id;

    const usernameB = `adjbatchB${stamp}`;
    const uB = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [usernameB, `${usernameB}@test.local`, hash]);
    userIdB = uB.rows[0].id;
    const dB = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [userIdB, usernameB, motoTariff.rows[0].id]);
    driverIdB = dB.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [envioIdA, usernameA, "1001", `${dayKey} 10:00:00`, `${dayKey} 15:00:00`, "TEST-BATCH-A", "MercadoLibre", "Entregado", "No", "0"]
    );
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [envioIdB, usernameB, "1001", `${dayKey} 10:00:00`, `${dayKey} 15:00:00`, "TEST-BATCH-B", "MercadoLibre", "Entregado", "No", "0"]
    );

    await pool.query(`INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())`, [periodKey, startsOn, endsOn]);
    await dailyPerformance.ensureDaySnapshot(pool, dayKey);

    // A -> Auto, B -> Utilitario: distintos precios/premio, vigentes al mismo tiempo.
    const resultA = await driverService.setDriverAdjustment({ driverId: driverIdA, periodKey, field: "VEHICULO", newValue: "Auto", reason: "batch test A", actorId: REAL_ACTOR_ID });
    assert.equal(resultA.ok, true);
    const resultB = await driverService.setDriverAdjustment({ driverId: driverIdB, periodKey, field: "VEHICULO", newValue: "Utilitario", reason: "batch test B", actorId: REAL_ACTOR_ID });
    assert.equal(resultB.ok, true);

    // Una sola lectura (getDriversSummary) dispara la pasada batched para AMBOS a la vez.
    const { drivers } = await driverService.getDriversSummary(periodKey);
    const rowA = drivers.find((d) => d.driverId === driverIdA);
    const rowB = drivers.find((d) => d.driverId === driverIdB);
    assert.equal(rowA.tariff.name, "Auto", "A debe quedar con SU propia tarifa ajustada, no la de B");
    assert.equal(rowA.totalReparto, 1800, "price_caba Auto");
    assert.equal(rowA.premioElite, 300, "premio_elite Auto");
    assert.equal(rowB.tariff.name, "Utilitario", "B debe quedar con SU propia tarifa ajustada, no la de A");
    assert.equal(rowB.totalReparto, 1900, "price_caba Utilitario");
    assert.equal(rowB.premioElite, 300, "premio_elite Utilitario");
  } finally {
    await pool.query("DELETE FROM public.settlement_adjustments WHERE entity_id = ANY($1)", [[driverIdA, driverIdB].filter(Boolean)]).catch(() => {});
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = ANY($1)", [[driverIdA, driverIdB].filter(Boolean)]).catch(() => {});
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [[envioIdA, envioIdB]]).catch(() => {});
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]).catch(() => {});
    if (driverIdA) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdA]);
    if (userIdA) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdA]);
    if (driverIdB) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdB]);
    if (userIdB) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdB]);
  }
});

test("Ajuste de Premio Elite (forzar PERDIDO): solo afecta el día puntual, deja Base intacta, y no toca otros días", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey, dayKey }) => {
    const before = await driverService.getDriverDetail(driverId, periodKey);
    const dayBefore = before.days.find((d) => d.dateKey === dayKey);
    assert.equal(dayBefore.eliteStatus, "GANADO");
    assert.equal(dayBefore.totals.premios, 600);

    const result = await driverService.setDriverAdjustment({
      driverId, periodKey, field: "ELITE_OVERRIDE", scopeDate: dayKey, newValue: "PERDIDO", reason: "Corrección operativa", actorId: REAL_ACTOR_ID,
    });
    assert.equal(result.ok, true);

    const after = await driverService.getDriverDetail(driverId, periodKey);
    const dayAfter = after.days.find((d) => d.dateKey === dayKey);
    assert.equal(dayAfter.eliteStatus, "PERDIDO");
    assert.equal(dayAfter.totals.base, dayBefore.totals.base, "Base no cambia — solo el Premio Elite");
    assert.equal(dayAfter.totals.premios, 0);
    assert.equal(dayAfter.totals.total, dayAfter.totals.base);
    assert.equal(after.adjustments.eliteByDay[dayKey].direction, "PERDIDO");
  });
});

// Fixture aislada para el bug de la auditoría "LYNX — Auditoría: Premio
// Elite manual no funciona": UN envío NOT_ELIGIBLE (entregado a las
// 22:00, después del corte de las 21:00 — jamás individualmente elegible
// para Premio Elite, ver classifyEliteRow) y UN envío Turbo, mismo Driver,
// mismo día. Ambos quedan PRICED (base_price real), ninguno dispara
// contagio (Turbo nunca contagia; DELIVERED después de las 21:00 sin más
// tampoco). Sirve para probar las DOS mitades del fix: que un ajuste
// manual ahora SÍ afecta a NOT_ELIGIBLE, y que sigue sin afectar a Turbo.
async function withNotEligibleDriverFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `adjnoteligible${stamp}`;
  const periodKey = "2018-04-06"; // viernes aislado, distinto del resto de fixtures
  const startsOn = "2018-04-06";
  const endsOn = "2018-04-12";
  const dayKey = "2018-04-09"; // lunes dentro de esa semana
  const notEligibleId = 920000000 + (stamp % 40000);
  const turboId = 920500000 + (stamp % 40000);
  let userId, driverId;
  try {
    const hash = await bcrypt.hash("x", 4);
    const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [username, `${username}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`,
      [userId, username, motoTariff.rows[0].id]
    );
    driverId = d.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [notEligibleId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} 22:00:00`, `TEST-NOTELIG-${notEligibleId}`, "MercadoLibre", "Entregado", "No", "0"]
    );
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [turboId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} 15:00:00`, `TEST-TURBO-${turboId}`, "MercadoLibre", "Entregado", "Si", "0"]
    );

    await pool.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())`,
      [periodKey, startsOn, endsOn]
    );
    await dailyPerformance.ensureDaySnapshot(pool, dayKey);

    await fn({ driverId, userId, username, periodKey, dayKey, notEligibleId, turboId });
  } finally {
    await pool.query("DELETE FROM public.settlement_adjustments WHERE entity_id = $1", [driverId]).catch(() => {});
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = $1", [driverId]).catch(() => {});
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [[notEligibleId, turboId]]).catch(() => {});
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]).catch(() => {});
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

test("Ajuste de Premio Elite (forzar GANADO) sobre un envío NOT_ELIGIBLE: root cause de la auditoría — antes era un no-op invisible, ahora responde; Turbo sigue sin verse afectado", async (t) => {
  await withNotEligibleDriverFixture(t, async ({ driverId, periodKey, dayKey, notEligibleId, turboId }) => {
    const before = await driverService.getDriverDetail(driverId, periodKey);
    const dayBefore = before.days.find((d) => d.dateKey === dayKey);
    const notEligibleBefore = dayBefore.deliveries.find((d) => String(d.lightdata_id) === String(notEligibleId));
    const turboBefore = dayBefore.deliveries.find((d) => String(d.lightdata_id) === String(turboId));
    assert.equal(notEligibleBefore.elite_eligible, false, "nunca fue elite_eligible (entregado a las 22:00)");
    assert.equal(notEligibleBefore.elite_status, "NOT_ELIGIBLE");
    assert.equal(notEligibleBefore.pricing_status, "PRICED", "sigue siendo un envío priceado normal");
    assert.equal(turboBefore.elite_status, "TURBO");
    assert.equal(dayBefore.totals.premios, 0);

    const result = await driverService.setDriverAdjustment({
      driverId, periodKey, field: "ELITE_OVERRIDE", scopeDate: dayKey, newValue: "GANADO",
      reason: "Auditoría — forzar premio sobre envío NOT_ELIGIBLE", actorId: REAL_ACTOR_ID,
    });
    assert.equal(result.ok, true);

    const dayAfter = result.detail.days.find((d) => d.dateKey === dayKey);
    const notEligibleAfter = dayAfter.deliveries.find((d) => String(d.lightdata_id) === String(notEligibleId));
    const turboAfter = dayAfter.deliveries.find((d) => String(d.lightdata_id) === String(turboId));
    assert.equal(notEligibleAfter.elite_status, "AWARDED", "el fix: un envío NOT_ELIGIBLE ahora SÍ responde al ajuste manual");
    assert.equal(notEligibleAfter.elite_awarded, true);
    assert.ok(notEligibleAfter.elite_bonus > 0, "recibe el bonus de la tarifa, igual que cualquier otro AWARDED");
    assert.equal(turboAfter.elite_status, "TURBO", "Turbo sigue totalmente afuera de Premio Elite, incluso con el fix — un admin tampoco puede forzarlo");
    assert.equal(turboAfter.elite_bonus, 0);
    assert.equal(dayAfter.eliteStatus, "GANADO");
    assert.ok(dayAfter.totals.premios > 0);

    // Confirma con una lectura FRESCA (no el detail que devuelve el PUT) —
    // el mismo camino que usa el Dashboard/detalle real al reabrir.
    const reread = await driverService.getDriverDetail(driverId, periodKey);
    const rereadDay = reread.days.find((d) => d.dateKey === dayKey);
    assert.equal(rereadDay.eliteStatus, "GANADO");
    assert.equal(rereadDay.totals.premios, dayAfter.totals.premios);
  });
});

/* ---------- HTTP end-to-end ---------- */

test("PUT .../choferes/:id/adjustments - end-to-end real vía HTTP: aplica, se ve reflejado, y GET history lo confirma", async (t) => {
  await withClosedDriverFixture(t, async ({ driverId, periodKey }) => {
    const putRes = await call("PUT", `/v1/liquidaciones/choferes/${driverId}/adjustments`, ADMIN(), {
      period: periodKey,
      field: "VEHICULO",
      new_value: "Utilitario",
      reason: "Prueba HTTP end-to-end",
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json.ok, true);
    assert.equal(putRes.json.summary.totalReparto, 3 * 1900);

    const historyRes = await call("GET", `/v1/liquidaciones/choferes/${driverId}/adjustments/history?period=${periodKey}`, ADMIN());
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.json.history.length, 1);
    assert.equal(historyRes.json.history[0].newValue, "Utilitario");
  });
});

test("PUT .../adjustments - sobre una semana todavía abierta responde 409 PERIOD_NOT_CLOSED", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const settlementPeriod = require("../legacy/liquidaciones/settlementPeriod.service");
  const current = await settlementPeriod.getOrOpenCurrentPeriod(pool);
  const res = await call("PUT", `/v1/liquidaciones/choferes/1/adjustments`, ADMIN(), {
    period: current.period_key,
    field: "VEHICULO",
    new_value: "Auto",
    reason: "no debería aplicarse",
  });
  assert.equal(res.status, 409);
  assert.equal(res.json.ok, false);
});

test("PUT .../adjustments - sin finance_access, 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-finance-adj-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    const res = await call("PUT", `/v1/liquidaciones/choferes/1/adjustments`, sign({ id: userId, rol: "ADMIN" }), {
      period: "2018-03-02", field: "VEHICULO", new_value: "Auto", reason: "no debería aplicarse",
    });
    assert.equal(res.status, 403);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
});

/* ---------- Acciones Masivas de Premio Elite (ver informe "LYNX — Agregar
   acciones masivas de Premio Elite") -------------------------------------- */

// 3 Drivers, 2 días dentro del mismo período — alcanza para probar DAY
// (toca solo un día, todos los Drivers de ESE día) y WEEK (toca TODOS los
// días con actividad, para TODOS los Drivers) sin ambigüedad.
async function withBulkFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const periodKey = "2018-07-06"; // viernes aislado
  const startsOn = "2018-07-06";
  const endsOn = "2018-07-12";
  const dayA = "2018-07-09"; // lunes
  const dayB = "2018-07-10"; // martes
  const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
  const hash = await bcrypt.hash("x", 4);
  const driverIds = [];
  const userIds = [];
  const envioIds = [];
  try {
    for (let i = 0; i < 3; i++) {
      const username = `bulkfixture${i}${stamp}`;
      const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [username, `${username}@test.local`, hash]);
      userIds.push(u.rows[0].id);
      const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [u.rows[0].id, username, motoTariff.rows[0].id]);
      driverIds.push(d.rows[0].id);

      // Driver 0 y 1 tienen actividad en dayA; Driver 2 SOLO en dayB — así
      // WEEK toca a los 3, pero DAY=dayA solo toca a 2.
      const days = i < 2 ? [dayA] : [dayB];
      for (const dayKey of days) {
        const envioId = 940000000 + (stamp % 20000) + i * 1000 + (dayKey === dayA ? 0 : 500);
        envioIds.push(envioId);
        await pool.query(
          `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [envioId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} 15:00:00`, `TEST-BULK-${i}`, "MercadoLibre", "Entregado", "No", "0"]
        );
      }
    }

    await pool.query(`INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())`, [periodKey, startsOn, endsOn]);
    await dailyPerformance.ensureDaySnapshot(pool, dayA);
    await dailyPerformance.ensureDaySnapshot(pool, dayB);

    await fn({ driverIds, periodKey, dayA, dayB });
  } finally {
    await pool.query("DELETE FROM public.settlement_adjustments WHERE entity_id = ANY($1)", [driverIds]).catch(() => {});
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = ANY($1)", [driverIds]).catch(() => {});
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [envioIds]).catch(() => {});
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]).catch(() => {});
    for (const driverId of driverIds) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    for (const userId of userIds) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

test("applyBulkDriverEliteOverride - scope DAY: toca SOLO los Drivers con actividad ese día, no los demás", async (t) => {
  await withBulkFixture(t, async ({ driverIds, periodKey, dayA, dayB }) => {
    const result = await adjustmentsService.applyBulkDriverEliteOverride({
      periodKey, scopeDate: dayA, direction: "PERDIDO", reason: "prueba scope DAY", actorId: REAL_ACTOR_ID,
    });
    assert.equal(result.ok, true);
    assert.equal(result.scope, "DAY");
    assert.equal(result.appliedCount, 2, "solo los 2 Drivers con actividad en dayA");
    assert.equal(result.failedCount, 0);

    const detail0 = await driverService.getDriverDetail(driverIds[0], periodKey);
    const dayA0 = detail0.days.find((d) => d.dateKey === dayA);
    assert.equal(dayA0.eliteStatus, "PERDIDO");

    const detail2 = await driverService.getDriverDetail(driverIds[2], periodKey);
    const dayB2 = detail2.days.find((d) => d.dateKey === dayB);
    assert.notEqual(dayB2.eliteStatus, "PERDIDO", "el Driver sin actividad en dayA no debe verse afectado por un bulk de dayA");
  });
});

test("applyBulkDriverEliteOverride - scope WEEK: toca TODOS los días con actividad, de TODOS los Drivers", async (t) => {
  await withBulkFixture(t, async ({ driverIds, periodKey, dayA, dayB }) => {
    const result = await adjustmentsService.applyBulkDriverEliteOverride({
      periodKey, scopeDate: null, direction: "PERDIDO", reason: "prueba scope WEEK", actorId: REAL_ACTOR_ID,
    });
    assert.equal(result.ok, true);
    assert.equal(result.scope, "WEEK");
    assert.equal(result.appliedCount, 3, "2 Drivers x dayA + 1 Driver x dayB = 3 combinaciones");

    const detail2 = await driverService.getDriverDetail(driverIds[2], periodKey);
    const dayB2 = detail2.days.find((d) => d.dateKey === dayB);
    assert.equal(dayB2.eliteStatus, "PERDIDO", "WEEK sí debe tocar a este Driver, a diferencia del test de scope DAY");

    // Auditoría: cada fila queda marcada como acción masiva, con motivo/usuario/fecha.
    const history = await adjustmentsService.getAdjustmentHistory("DRIVER", driverIds[0], periodKey);
    assert.equal(history.length, 1);
    assert.match(history[0].newValue, /PERDIDO/);
    assert.match(history[0].reason, /^\[Acción masiva\] prueba scope WEEK$/);
    assert.equal(history[0].createdBy.id, String(REAL_ACTOR_ID));
  });
});

test("applyBulkDriverEliteOverride - las acciones individuales existentes NO se ven afectadas (compatibilidad)", async (t) => {
  await withBulkFixture(t, async ({ driverIds, periodKey, dayA }) => {
    // Ajuste individual normal, ANTES del bulk.
    const individual = await driverService.setDriverAdjustment({
      driverId: driverIds[0], periodKey, field: "ELITE_OVERRIDE", scopeDate: dayA, newValue: "GANADO", reason: "ajuste individual previo", actorId: REAL_ACTOR_ID,
    });
    assert.equal(individual.ok, true);

    // Bulk PERDIDO sobre el mismo día — al ser append-only, la fila más
    // reciente (la del bulk) es la vigente, exactamente igual que si dos
    // ajustes individuales se hubieran cargado uno después del otro.
    await adjustmentsService.applyBulkDriverEliteOverride({ periodKey, scopeDate: dayA, direction: "PERDIDO", reason: "bulk después del individual", actorId: REAL_ACTOR_ID });

    const detail = await driverService.getDriverDetail(driverIds[0], periodKey);
    const day = detail.days.find((d) => d.dateKey === dayA);
    assert.equal(day.eliteStatus, "PERDIDO", "el bulk, por ser más reciente, manda — mismo criterio append-only de siempre");

    // Y una acción individual DESPUÉS del bulk sigue funcionando igual que siempre.
    const after = await driverService.setDriverAdjustment({
      driverId: driverIds[0], periodKey, field: "ELITE_OVERRIDE", scopeDate: dayA, newValue: "AUTOMATICO", reason: "individual después del bulk", actorId: REAL_ACTOR_ID,
    });
    assert.equal(after.ok, true);
    const detailAfter = await driverService.getDriverDetail(driverIds[0], periodKey);
    const dayAfter = detailAfter.days.find((d) => d.dateKey === dayA);
    assert.equal(dayAfter.eliteStatus, "GANADO", "vuelve al cálculo automático — 2 envíos limpios ese día");
  });
});

test("applyBulkDriverEliteOverride - validaciones: AUTOMATICO rechazado, motivo vacío rechazado, período abierto rechazado", async (t) => {
  await withBulkFixture(t, async ({ periodKey, dayA }) => {
    const autoResult = await adjustmentsService.applyBulkDriverEliteOverride({ periodKey, scopeDate: dayA, direction: "AUTOMATICO", reason: "x", actorId: REAL_ACTOR_ID });
    assert.equal(autoResult.ok, false);
    assert.equal(autoResult.error, "VALOR_INVALIDO");

    const noReason = await adjustmentsService.applyBulkDriverEliteOverride({ periodKey, scopeDate: dayA, direction: "GANADO", reason: "   ", actorId: REAL_ACTOR_ID });
    assert.equal(noReason.ok, false);
    assert.equal(noReason.error, "MOTIVO_REQUERIDO");
  });

  if (!dbAvailable) return;
  const settlementPeriod = require("../legacy/liquidaciones/settlementPeriod.service");
  const current = await settlementPeriod.getOrOpenCurrentPeriod(pool);
  const openResult = await adjustmentsService.applyBulkDriverEliteOverride({ periodKey: current.period_key, scopeDate: null, direction: "GANADO", reason: "no debería aplicarse", actorId: REAL_ACTOR_ID });
  assert.equal(openResult.ok, false);
  assert.equal(openResult.error, "PERIOD_NOT_CLOSED");
});

test("PUT /v1/liquidaciones/choferes/bulk-adjustments - end-to-end real vía HTTP", async (t) => {
  await withBulkFixture(t, async ({ driverIds, periodKey, dayA }) => {
    const res = await call("PUT", `/v1/liquidaciones/choferes/bulk-adjustments`, ADMIN(), {
      period: periodKey, scope: "DAY", scope_date: dayA, direction: "PERDIDO", reason: "Prueba HTTP acciones masivas",
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(res.json.appliedCount, 2);

    const detail = await driverService.getDriverDetail(driverIds[0], periodKey);
    const day = detail.days.find((d) => d.dateKey === dayA);
    assert.equal(day.eliteStatus, "PERDIDO");
  });
});

test("PUT /v1/liquidaciones/choferes/bulk-adjustments - scope inválido responde 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const res = await call("PUT", `/v1/liquidaciones/choferes/bulk-adjustments`, ADMIN(), {
    period: "2018-07-06", scope: "MONTH", direction: "GANADO", reason: "x",
  });
  assert.equal(res.status, 400);
});

test("PUT /v1/liquidaciones/choferes/bulk-adjustments - sin finance_access, 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `test-no-finance-bulk-${stamp}`;
  const user = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`, [username, `${username}@test.local`]);
  const userId = user.rows[0].id;
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, FALSE)`, [userId]);
  try {
    const res = await call("PUT", `/v1/liquidaciones/choferes/bulk-adjustments`, sign({ id: userId, rol: "ADMIN" }), {
      period: "2018-07-06", scope: "WEEK", direction: "GANADO", reason: "no debería aplicarse",
    });
    assert.equal(res.status, 403);
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
});
