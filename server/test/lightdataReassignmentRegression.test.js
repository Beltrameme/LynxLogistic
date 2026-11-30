// Regresión end-to-end del "Problema 1" (ver auditoría "LYNX — Fase 1,
// reasignaciones post-cierre / Diego Leguizamón"): un envío colectado un
// viernes queda inicialmente bajo un cadete de depósito, el Snapshot del
// día se congela, y DESPUÉS (ej. el lunes) LightData actualiza
// cadete+estado. Prueba, contra una DB Postgres real (mismo patrón que
// lightdataPollerService.test.js — se saltea entera si no hay DB
// disponible) con lightdataClient mockeado (nunca sale a internet), que:
//   1) driver_daily_snapshot del viernes queda BYTE-A-BYTE intacto;
//   2) la decisión Elite del viernes no cambia (no se "recalifica" por el
//      estado del lunes);
//   3) la propiedad económica (driver_id de la fila de salida, base_price)
//      SÍ se actualiza al driver nuevo;
//   4) sin inventar Premio Elite para ese envío puntual;
//   5) el upsert es idempotente ante una segunda sincronización idéntica.
//
// No reimplementa nada: usa directamente service.runSync (el mismo upsert
// del poller real) y dailyPerformance.getRangeRows/ensureDaySnapshot (el
// mismo motor que usa getDriverDetail en producción).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const lightdataClient = require("../legacy/lightdata/lightdataClient");
const pollerService = require("../legacy/lightdata/lightdataPollerService");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");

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

// Viernes único y bien en el pasado (isDayClosed siempre true, nunca choca
// con "hoy real" como el bug de flakiness ya diagnosticado en esta misma
// auditoría) — pero DISTINTO en cada corrida para no pisar un snapshot que
// haya quedado de una corrida anterior (ensureDaySnapshot se saltea entero
// si YA existe cualquier fila para esa fecha, de cualquier driver).
function uniqueFarPastFriday() {
  const base = Date.UTC(2010, 0, 1, 12); // 2010-01-01 12:00 UTC (viernes)
  const offsetDays = Date.now() % 3650; // dispersa en ~10 años
  const d = new Date(base + offsetDays * 86400000);
  const dow = d.getUTCDay();
  const diff = (5 - dow + 7) % 7; // próximo viernes (o el mismo si ya lo es)
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

function addDaysKey(dateKey, n) {
  const d = new Date(`${dateKey}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function withMockClient(data, fn) {
  const original = lightdataClient.fetchEnviosColectados;
  lightdataClient.fetchEnviosColectados = async () => {
    if (data instanceof Error) throw data;
    return data;
  };
  return Promise.resolve(fn()).finally(() => {
    lightdataClient.fetchEnviosColectados = original;
  });
}

function rawItem(idEnvio, overrides = {}) {
  return {
    idEmpresa: 1,
    idEnvio,
    shipment_id: `SH-${idEnvio}`,
    id_venta: `V-${idEnvio}`,
    origen: "MercadoLibre",
    metodo_envio: "flex",
    estado: "En camino",
    fecha_estado: "2026-01-01 10:00:00",
    cliente: "Tienda Test",
    destinatario: "Cliente Test",
    chofer_asignado: "nadie",
    fecha_colectado: "2026-01-01 09:00:00",
    fecha_envio: "2026-01-01 08:00:00",
    fecha_venta: "2026-01-01 08:00:00",
    telefono: "1122334455",
    email: "cliente@mail.com",
    direccion_entrega: { cp: "1001", ciudad: "CABA", calle: "Test", localidad: "Test", numero: "100", latitud: "-34.6", longitud: "-58.4" },
    comentarios: "",
    zona_costo: "Zona 1",
    costo_envio: "1500",
    bultos: "1",
    estado_ml: "shipped",
    subestado_ml: null,
    ...overrides,
  };
}

test("Regresión viernes→lunes: Snapshot intacto, Elite intacto, ownership económico actualizado, sin inventar Elite, idempotente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const stamp = Date.now();
  const FRIDAY = uniqueFarPastFriday();
  const MONDAY = addDaysKey(FRIDAY, 3);
  const depositoUser = `testdeposito${stamp}`;
  const diegoUser = `testdiego${stamp}`;
  const X = 870000000 + (stamp % 90000); // envío bajo prueba
  const A1 = X + 1, A2 = X + 2, A3 = X + 3; // relleno, entregados antes de las 21, para que el día del depósito pueda GANAR Elite

  let depositoUserId, depositoDriverId, diegoUserId, diegoDriverId;
  const allEnvioIds = [X, A1, A2, A3];
  const syncRunIds = [];

  try {
    const tariffRow = await pool.query(`SELECT id, premio_elite FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    assert.ok(tariffRow.rows.length, "fixture del repo: debe existir tarifa Moto/DRIVER");
    const tariffId = tariffRow.rows[0].id;

    const hash = await bcrypt.hash("x", 4);
    const uDep = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [depositoUser, `${depositoUser}@test.local`, hash]);
    depositoUserId = uDep.rows[0].id;
    const dDep = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [depositoUserId, depositoUser, tariffId]);
    depositoDriverId = dDep.rows[0].id;

    const uDiego = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [diegoUser, `${diegoUser}@test.local`, hash]);
    diegoUserId = uDiego.rows[0].id;
    const dDiego = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [diegoUserId, diegoUser, tariffId]);
    diegoDriverId = dDiego.rows[0].id;

    // --- Viernes: 3 entregas normales (elegibles, 14/15/16hs) + X
    // reprogramado a las 20:00 (antes de la ventana 21-23, no descalifica
    // el día) -- todo bajo el cadete de depósito, igual que el caso real.
    const insertEnvio = (id, estado, hora) =>
      pool.query(
        `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, depositoUser, "1001", `${FRIDAY} 10:00:00`, `${FRIDAY} ${hora}:00:00`, `TEST-REG-${id}`, "MercadoLibre", estado, "No", "0"]
      );
    await insertEnvio(A1, "Entregado", "14");
    await insertEnvio(A2, "Entregado", "15");
    await insertEnvio(A3, "Entregado", "16");
    await insertEnvio(X, "Reprogramado", "20");

    // --- Congela el Snapshot del viernes (motor real, mismo que usa el
    // cron de cierre diario).
    await dailyPerformance.ensureDaySnapshot(pool, FRIDAY);

    const frozenBefore = await pool.query(
      `SELECT driver_id, base_price, elite_bonus, final_price, elite_status, elite_reason FROM public.driver_daily_snapshot WHERE fecha=$1 AND lightdata_id=$2`,
      [FRIDAY, X]
    );
    assert.equal(frozenBefore.rows.length, 1, "el viernes debe haber quedado congelado para X");
    assert.equal(String(frozenBefore.rows[0].driver_id), String(depositoDriverId), "el hecho congelado debe quedar bajo el depósito (quien lo tenía al cierre)");

    const rangeBefore = await dailyPerformance.getRangeRows(pool, FRIDAY, FRIDAY);
    const xBefore = rangeBefore[0].rows.find((r) => String(r.lightdata_id) === String(X));
    assert.ok(xBefore, "X debe aparecer en la lectura del viernes (antes del lunes)");
    assert.equal(String(xBefore.driver_id), String(depositoDriverId), "antes del lunes, la fila de salida de X también está bajo el depósito");

    // --- "El lunes": LightData devuelve X con cadete=Diego, Entregado.
    // fecha_colectado se mantiene igual (mismo Same Day) -- solo cambian
    // cadete/estado/fecha_estado, exactamente como describe la auditoría.
    const mondayItem = rawItem(X, {
      chofer_asignado: diegoUser,
      estado: "Entregado",
      fecha_colectado: `${FRIDAY} 10:00:00`,
      fecha_estado: `${MONDAY} 14:00:00`,
    });

    const syncResult = await withMockClient([mondayItem], () =>
      pollerService.runSync(pool, { fechaDesde: `${MONDAY} 00:00:00`, fechaHasta: `${MONDAY} 23:59:59` })
    );
    syncRunIds.push(syncResult.runId);
    assert.equal(syncResult.updated, 1, "el upsert debe detectar y aplicar el cambio de cadete/estado");

    const envioAfter = await pool.query(`SELECT cadete, estado FROM legacy.envios WHERE lightdata_id = $1`, [X]);
    assert.equal(envioAfter.rows[0].cadete, diegoUser, "legacy.envios.cadete pasa a Diego");
    assert.equal(envioAfter.rows[0].estado, "Entregado");

    // --- 1) Snapshot intacto: byte a byte igual que antes del lunes.
    const frozenAfter = await pool.query(
      `SELECT driver_id, base_price, elite_bonus, final_price, elite_status, elite_reason FROM public.driver_daily_snapshot WHERE fecha=$1 AND lightdata_id=$2`,
      [FRIDAY, X]
    );
    assert.deepEqual(frozenAfter.rows[0], frozenBefore.rows[0], "el Snapshot del viernes no debe cambiar ni un campo tras la actualización del lunes");

    // --- 2) Elite original intacto + 3) ownership económico actualizado +
    // 4) sin inventar Elite para X.
    //
    // Desde "LYNX — Reasignación Same Day / responsable operativo vs dueño
    // económico" (corrección aprobada posterior a este test original): una
    // reasignación post-freeze ya NO reescribe una sola fila de salida —
    // emite DOS filas simultáneas para X, nunca una. Se buscan explícitamente
    // por rol en vez de por un `.find()` ambiguo que podía devolver cualquiera
    // de las dos.
    const rangeAfter = await dailyPerformance.getRangeRows(pool, FRIDAY, FRIDAY);
    const xRowsAfter = rangeAfter[0].rows.filter((r) => String(r.lightdata_id) === String(X));
    assert.equal(xRowsAfter.length, 2, "X debe producir exactamente DOS filas tras la reasignación: evidencia (depósito) + económica (Diego)");
    const xEvidence = xRowsAfter.find((r) => r.is_elite_evidence_only === true);
    const xEconomic = xRowsAfter.find((r) => r.is_elite_evidence_only === false);
    assert.ok(xEvidence, "debe existir la fila de evidencia histórica");
    assert.ok(xEconomic, "debe existir la fila económica");

    // Evidencia (depósito): conserva la decisión Elite original byte a byte.
    assert.equal(String(xEvidence.driver_id), String(depositoDriverId), "la evidencia queda bajo el depósito — responsable operativo histórico del Same Day");
    assert.equal(xEvidence.same_day, true, "para el depósito, X SÍ pertenece a su propia ventana Same Day del viernes");
    assert.equal(xEvidence.elite_status, xBefore.elite_status, "la decisión Elite de X no cambia por el estado del lunes");
    assert.equal(xEvidence.elite_reason, xBefore.elite_reason, "el motivo Elite tampoco cambia");
    assert.equal(xEvidence.base_price, null, "la evidencia nunca es un envío pagable para el depósito");
    assert.equal(xEvidence.elite_bonus, 0, "sin inventar Premio Elite para este envío puntual");

    // Económica (Diego): cobra la Base real, nunca hereda Elite del depósito.
    assert.equal(String(xEconomic.driver_id), String(diegoDriverId), "la fila ECONÓMICA ahora pertenece a Diego");
    assert.equal(xEconomic.same_day, false, "para Diego, X NO pertenece a su propia ventana Same Day — ya se jugó el viernes, bajo otro driver");
    assert.equal(xEconomic.elite_status, null, "Diego no hereda ningún elite_status individual de X");
    assert.equal(xEconomic.elite_bonus, 0, "sin inventar Premio Elite para este envío puntual");
    assert.equal(xEconomic.final_price, xEconomic.base_price, "total = base, sin premio agregado");

    // --- El depósito CONSERVA a X como evidencia (ya no como pago); Diego
    // cobra la Base real.
    const rangeDeposito = await dailyPerformance.getRangeRows(pool, FRIDAY, FRIDAY, depositoDriverId);
    const xUnderDeposito = rangeDeposito[0].rows.find((r) => String(r.lightdata_id) === String(X));
    assert.ok(xUnderDeposito, "el depósito debe seguir viendo a X — es la evidencia de por qué ganó/perdió Elite ese viernes");
    assert.equal(xUnderDeposito.is_elite_evidence_only, true);

    const rangeDiego = await dailyPerformance.getRangeRows(pool, FRIDAY, FRIDAY, diegoDriverId);
    const xUnderDiego = rangeDiego[0].rows.find((r) => String(r.lightdata_id) === String(X));
    assert.ok(xUnderDiego, "Diego debe tener a X en su liquidación");
    assert.equal(xUnderDiego.base_price, xEconomic.base_price, "misma base calculada, consistente entre ambas lecturas");

    // --- 5) Idempotencia: re-sincronizar con el MISMO dato no debe cambiar nada.
    const syncResult2 = await withMockClient([mondayItem], () =>
      pollerService.runSync(pool, { fechaDesde: `${MONDAY} 00:00:00`, fechaHasta: `${MONDAY} 23:59:59` })
    );
    syncRunIds.push(syncResult2.runId);
    assert.equal(syncResult2.updated, 0, "una segunda sincronización idéntica no debe reportar updates");
    assert.equal(syncResult2.unchanged, 1, "debe reportarse como 'sin cambios'");

    const frozenAfter2 = await pool.query(
      `SELECT driver_id, base_price, elite_bonus, final_price, elite_status, elite_reason FROM public.driver_daily_snapshot WHERE fecha=$1 AND lightdata_id=$2`,
      [FRIDAY, X]
    );
    assert.deepEqual(frozenAfter2.rows[0], frozenBefore.rows[0], "el Snapshot sigue intacto después de la segunda sincronización");

    const rangeAfter2 = await dailyPerformance.getRangeRows(pool, FRIDAY, FRIDAY, diegoDriverId);
    assert.ok(rangeAfter2[0].rows.some((r) => String(r.lightdata_id) === String(X)), "Diego sigue teniendo a X tras la segunda sincronización");
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE fecha = $1", [FRIDAY]).catch(() => {});
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [allEnvioIds]).catch(() => {});
    if (syncRunIds.length) {
      await pool.query("DELETE FROM legacy.lightdata_sync_runs WHERE id = ANY($1::int[])", [syncRunIds]).catch(() => {});
    }
    if (depositoDriverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [depositoDriverId]).catch(() => {});
    if (diegoDriverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [diegoDriverId]).catch(() => {});
    if (depositoUserId) await pool.query("DELETE FROM public.users WHERE id = $1", [depositoUserId]).catch(() => {});
    if (diegoUserId) await pool.query("DELETE FROM public.users WHERE id = $1", [diegoUserId]).catch(() => {});
  }
});
