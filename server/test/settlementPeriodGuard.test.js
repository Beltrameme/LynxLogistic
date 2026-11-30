// Guard de ciclo de vida de la liquidación (ver informe "Sprint Final —
// Cierre semanal", Parte 4): un envío de una semana ya CERRADA nunca acepta
// un override nuevo — ni directo (Store/Driver) ni vía Reporte Operativo
// (crear o aprobar). Contra Postgres real: se inserta a mano un período
// CLOSED con fechas reales bien en el pasado (nunca choca con la semana en
// curso) y un envío real con fecha_colecta en esa ventana.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const storeService = require("../legacy/liquidaciones/liquidaciones.service");
const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");
const reportsService = require("../legacy/operationalReports/operationalReports.service");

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

// Período CLOSED de prueba: una semana bien vieja (nunca choca con "hoy"
// real ni con otros tests). period_key es único por corrida.
async function withClosedPeriodEnvio(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const startsOn = "2020-01-03"; // viernes real, arbitrario, bien en el pasado
  const endsOn = "2020-01-09";
  const periodKey = startsOn; // node:test corre los tests de este archivo en serie; cada test limpia en su propio finally
  const legacyName = `TEST CLOSED STORE ${stamp}`;
  const envioId = 895000000 + (stamp % 100000);
  let storeId, userId, driverId;
  try {
    await pool.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at) VALUES ($1,$2,$3,'CLOSED', NOW())`,
      [periodKey, startsOn, endsOn]
    );
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'ST' AND type = 'STORE'`);
    const store = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1, $2) RETURNING id`, [legacyName, tariffRow.rows[0].id]);
    storeId = store.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1, $2)`, [legacyName, storeId]);

    const driverUsername = `testclosed${stamp}`;
    const hash = await bcrypt.hash("x", 4);
    const u = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [`u_${driverUsername}`, `${driverUsername}@test.local`, hash]);
    userId = u.rows[0].id;
    const driverTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const d = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id) VALUES ($1,$2,$3) RETURNING id`, [userId, driverUsername, driverTariff.rows[0].id]);
    driverId = d.rows[0].id;

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_colecta, numero_tracking, origen) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [envioId, legacyName, driverUsername, "1002", `${startsOn}T12:00:00.000Z`, "TEST-CLOSED-PERIOD", "MercadoLibre"]
    );

    await fn({ storeId, driverId, envioId, periodKey });
  } finally {
    await pool.query("DELETE FROM public.notification_log WHERE (data->>'lightdataId')::bigint = $1", [envioId]);
    await pool.query("DELETE FROM public.operational_reports WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM public.delivery_operational_correction WHERE lightdata_id = $1", [envioId]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]);
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = $1", [periodKey]);
  }
}

test("setDeliveryOverride (Store) - PERIOD_CLOSED sobre un envío de una semana cerrada, nunca escribe nada", async (t) => {
  await withClosedPeriodEnvio(t, async ({ storeId, envioId }) => {
    const result = await storeService.setDeliveryOverride({ storeId, lightdataId: envioId, manualPrice: 9999, forceTurbo: true, doublePrice: false, postalCodeOverride: null, cobranzaOverride: null, observation: null, actorId: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.error, "PERIOD_CLOSED");
    const row = await pool.query("SELECT 1 FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    assert.equal(row.rows.length, 0, "nunca se escribe un override sobre un envío de semana cerrada");
  });
});

test("setDriverDeliveryOverride - PERIOD_CLOSED, mismo criterio que Store", async (t) => {
  await withClosedPeriodEnvio(t, async ({ driverId, envioId }) => {
    const result = await driverService.setDriverDeliveryOverride({ driverId, lightdataId: envioId, manualPrice: 8888, forceTurbo: false, doublePrice: false, postalCodeOverride: null, observation: null, actorId: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.error, "PERIOD_CLOSED");
  });
});

test("createReport - nunca se puede crear un Reporte Operativo sobre un envío de una semana cerrada", async (t) => {
  await withClosedPeriodEnvio(t, async ({ storeId, envioId }) => {
    const result = await reportsService.createReport({ lightdataId: envioId, storeId, driverId: null, manualPrice: null, forceTurbo: true, doublePrice: false, reportType: "TURBO", observation: null, requestedBy: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.error, "PERIOD_CLOSED");
  });
});

// "Se cerró ENTRE la creación y la aprobación": se simula insertando el
// reporte YA PENDIENTE directamente por repositorio (createReport() real
// exige la semana abierta — bypasearlo acá no es un atajo, es justamente
// lo que hace falta para armar el escenario) sobre el MISMO fixture
// aislado de período CLOSED que las pruebas de arriba — cero mutación de
// la fila real de settlement_periods, cero monkey-patch de un módulo
// compartido: ninguna de las dos formas es segura corriendo en paralelo
// con el resto de la suite (ambas fallaron en la práctica al escribirlas).
const reportsRepository = require("../legacy/operationalReports/operationalReports.repository");

test("approveReport - un reporte PENDIENTE sobre un envío de una semana ya cerrada nunca se puede aprobar (nunca se aplica a medias)", async (t) => {
  await withClosedPeriodEnvio(t, async ({ storeId, envioId }) => {
    const created = await reportsRepository.createReport({ lightdataId: envioId, storeId, driverId: null, manualPrice: 1234, forceTurbo: false, doublePrice: false, reportType: "PRECIO_MANUAL", observation: null, requestedBy: 1 });
    assert.equal(created.ok, true, JSON.stringify(created));

    // Lo aprueba otra persona que quien lo creó (auditoría 19-nov, RUT-07).
    const approved = await reportsService.approveReport({ reportId: created.report.id, actorId: 2, overrides: undefined });
    assert.equal(approved.ok, false);
    assert.equal(approved.error, "PERIOD_CLOSED");

    const reportRow = await pool.query("SELECT status FROM public.operational_reports WHERE id = $1", [created.report.id]);
    assert.equal(reportRow.rows[0].status, "PENDIENTE", "el reporte NUNCA se marca aprobado si el override no se pudo aplicar");
    const overrideRow = await pool.query("SELECT 1 FROM public.legacy_delivery_financial_overrides WHERE lightdata_id = $1", [envioId]);
    assert.equal(overrideRow.rows.length, 0, "y el override real nunca se escribió");
  });
});

test("rejectReport - rechazar SIGUE funcionando aunque la semana ya haya cerrado (no toca overrides, no hay nada que proteger)", async (t) => {
  await withClosedPeriodEnvio(t, async ({ storeId, envioId }) => {
    const created = await reportsRepository.createReport({ lightdataId: envioId, storeId, driverId: null, manualPrice: null, forceTurbo: true, doublePrice: false, reportType: "TURBO", observation: null, requestedBy: 1 });
    assert.equal(created.ok, true);

    const rejected = await reportsService.rejectReport({ reportId: created.report.id, actorId: 1, rejectionReason: "Semana cerrada" });
    assert.equal(rejected.ok, true, "rechazar nunca escribe un override, así que no hace falta bloquearlo — no está protegido por el guard de período");
    assert.equal(rejected.report.status, "RECHAZADO");
  });
});
