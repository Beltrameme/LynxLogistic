// Driver Daily Performance — inmutabilidad total del snapshot diario (ver
// informe "LYNX — Driver Daily Performance + Premios Elite", ajuste
// "Inmutabilidad del Snapshot"): una vez que un día ya cruzó su cierre
// operativo (DAILY_CLOSE_HOUR:DAILY_CLOSE_MINUTE Argentina), NADA lo
// vuelve a tocar — ni un override. Se rechaza con DAY_CLOSED ANTES de
// escribir nada en legacy_delivery_financial_overrides, para no dejar un
// override huérfano que ningún cálculo real vaya a aplicar jamás.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const LegacyDriverLiquidaciones = require("../legacy/driverLiquidaciones/driverLiquidaciones.routes");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");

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

test("DAILY_CLOSE_HOUR/MINUTE están centralizados en driverDailyPerformance.service.js (23:30)", () => {
  assert.equal(dailyPerformance.DAILY_CLOSE_HOUR, 23);
  assert.equal(dailyPerformance.DAILY_CLOSE_MINUTE, 30);
});

test("isDayClosed: un día bien en el pasado siempre está cerrado", () => {
  assert.equal(dailyPerformance.isDayClosed("2015-01-01"), true);
});

test("isDayClosed: un día en el futuro nunca está cerrado", () => {
  assert.equal(dailyPerformance.isDayClosed("2099-01-01"), false);
});

test("un override sobre un envío de un día YA CERRADO se rechaza (DAY_CLOSED), sin escribir nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const hash = await bcrypt.hash("x", 4);
  const username = `immutdriver${stamp}`;
  const envioId = 900000000 + (stamp % 90000);
  const periodKey = "2019-06-07"; // viernes aislado, bien en el pasado
  let userId, driverId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [username, `${username}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`,
      [userId, username, tariffRow.rows[0].id]
    );
    driverId = d.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [envioId, username, "1001", `${periodKey} 10:00:00`, `${periodKey} 15:00:00`, "TEST-IMMUT", "MercadoLibre", "Entregado", "No", "0"]
    );

    // Congela el día real (fuera del período semanal real — solo importa el
    // día para Driver Daily Performance, no el settlement_periods).
    await dailyPerformance.ensureDaySnapshot(pool, periodKey);
    const before = await pool.query(
      `SELECT base_price, elite_bonus, final_price, elite_status, elite_reason FROM public.driver_daily_snapshot WHERE driver_id=$1 AND fecha=$2 AND lightdata_id=$3`,
      [driverId, periodKey, envioId]
    );
    assert.equal(before.rows.length, 1, "el día debe haber quedado congelado");

    const res = await call("PUT", `/v1/liquidaciones/choferes/${driverId}/envios/${envioId}/override`, ADMIN(), {
      manual_price: 999999,
      force_turbo: false,
      double_price: true,
    });
    assert.equal(res.status, 409);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /ya cerró/);

    // Nunca se escribió nada en la tabla de overrides.
    const overrideCheck = await pool.query(`SELECT 1 FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1`, [envioId]);
    assert.equal(overrideCheck.rows.length, 0, "el intento rechazado no debe dejar ningún override huérfano");

    // La fila congelada sigue exactamente igual.
    const after = await pool.query(
      `SELECT base_price, elite_bonus, final_price, elite_status, elite_reason FROM public.driver_daily_snapshot WHERE driver_id=$1 AND fecha=$2 AND lightdata_id=$3`,
      [driverId, periodKey, envioId]
    );
    assert.deepEqual(after.rows[0], before.rows[0], "el snapshot congelado no debe haber cambiado ni un campo");
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = $1", [driverId]).catch(() => {});
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]).catch(() => {});
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]).catch(() => {});
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]).catch(() => {});
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
});
