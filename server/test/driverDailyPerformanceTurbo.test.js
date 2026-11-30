// Premio Elite no aplica a Turbo (ver informe "LYNX — Ajustes finales de
// Liquidaciones + Auditoría de Performance", Parte 1): Turbo tiene su
// propio esquema de incentivos, todavía sin implementar. Un envío Turbo
// nunca participa del cálculo diario — no contagia, no gana, no pierde, no
// muestra Estado Premio. Fixture propia, aislada, mismo patrón que
// driverDailyImmutability.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");
const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");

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

async function withDriverFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const username = `turbofixture${stamp}`;
  const dayKey = "2017-11-03"; // viernes aislado, bien en el pasado (siempre closed)
  let userId, driverId;
  try {
    const hash = await bcrypt.hash("x", 4);
    const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [username, `${username}@test.local`, hash]);
    userId = u.rows[0].id;
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [userId, username, motoTariff.rows[0].id]);
    driverId = d.rows[0].id;
    await fn({ driverId, username, dayKey });
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = $1", [driverId]).catch(() => {});
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

async function insertEnvio({ lightdataId, username, dayKey, hora, estado, turbo }) {
  await pool.query(
    `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [lightdataId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} ${hora}`, `TEST-TURBO-${lightdataId}`, "MercadoLibre", estado, turbo, "0"]
  );
}

test("classifyEliteRow (vía computeDayRows) - un envío Turbo entregado a tiempo nunca gana Premio Elite (elite_status = TURBO, elite_bonus = 0)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const envioId = 930000000 + (Date.now() % 50000);
    try {
      await insertEnvio({ lightdataId: envioId, username, dayKey, hora: "15:00:00", estado: "Entregado", turbo: "Si" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const row = rows.find((r) => String(r.lightdata_id) === String(envioId) && String(r.driver_id) === String(driverId));
      assert.ok(row, "el envío Turbo debe aparecer priceado");
      assert.equal(row.is_turbo, true);
      assert.equal(row.elite_status, "TURBO");
      assert.equal(row.elite_eligible, false);
      assert.equal(row.elite_awarded, false);
      assert.equal(row.elite_bonus, 0);
      assert.equal(row.final_price, row.base_price, "sin premio, Total = Base");
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    }
  });
});

test("Turbo nunca contagia el día: un Turbo 'Nadie' después de las 21:00 no le hace perder el Premio a los demás envíos del mismo Driver ese día", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const turboId = 930100000 + (Date.now() % 40000);
    const normalId1 = 930200000 + (Date.now() % 40000);
    const normalId2 = 930300000 + (Date.now() % 40000);
    try {
      // Turbo "Nadie" a las 22:00 — SI no fuera Turbo, esto dispararía
      // NADIE_DESPUES_21 y contagiaría todo el día.
      await insertEnvio({ lightdataId: turboId, username, dayKey, hora: "22:00:00", estado: "Nadie", turbo: "Si" });
      await insertEnvio({ lightdataId: normalId1, username, dayKey, hora: "15:00:00", estado: "Entregado", turbo: "No" });
      await insertEnvio({ lightdataId: normalId2, username, dayKey, hora: "16:00:00", estado: "Entregado", turbo: "No" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      const turboRow = driverRows.find((r) => String(r.lightdata_id) === String(turboId));
      const normal1 = driverRows.find((r) => String(r.lightdata_id) === String(normalId1));
      const normal2 = driverRows.find((r) => String(r.lightdata_id) === String(normalId2));

      assert.equal(turboRow.elite_status, "TURBO");
      assert.equal(normal1.elite_status, "AWARDED", "el Turbo 'Nadie' después de las 21 NO debe contagiar — los normales ganan igual");
      assert.equal(normal2.elite_status, "AWARDED");
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [[turboId, normalId1, normalId2]]);
    }
  });
});

test("Un día con TODOS los envíos Turbo no muestra veredicto de Premio Elite (eliteStatus null, bloque oculto)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const turboId1 = 930400000 + (Date.now() % 30000);
    const turboId2 = 930500000 + (Date.now() % 30000);
    const periodKey = dayKey; // 2017-11-03 es viernes -> mismo criterio que period_key
    try {
      await insertEnvio({ lightdataId: turboId1, username, dayKey, hora: "15:00:00", estado: "Entregado", turbo: "Si" });
      await insertEnvio({ lightdataId: turboId2, username, dayKey, hora: "16:00:00", estado: "Entregado", turbo: "Si" });
      await pool.query(
        `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())`,
        [periodKey, "2017-11-03", "2017-11-09"]
      );

      await dailyPerformance.ensureDaySnapshot(pool, dayKey);
      const detail = await driverService.getDriverDetail(driverId, periodKey);
      const day = detail.days.find((d) => d.dateKey === dayKey);
      assert.ok(day, "el día debe existir en el detalle");
      assert.equal(day.eliteStatus, null, "un día 100% Turbo nunca gana ni pierde — no hay premio en juego");
      assert.equal(day.totals.premios, 0);
    } finally {
      await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [[turboId1, turboId2]]);
      await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]).catch(() => {});
    }
  });
});
