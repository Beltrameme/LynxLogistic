// Reasignación posterior al freeze — Same Day (ver auditoría "LYNX —
// Auditoría integral pre-liquidación" + corrección "Reasignación — regla
// definitiva"): un envío que ya tiene hecho congelado bajo un driver, y
// cuyo cadete actual resuelve a OTRO driver, debe conservar DOS verdades
// simultáneas sin reabrir Snapshot, sin duplicar economía y sin recalcular
// Elite:
//   - Driver histórico (el que lo tenía al cierre): fila EVIDENCIA,
//     same_day=true, is_elite_evidence_only=true, economía null/0, pero
//     con el veredicto/causante Elite real del día.
//   - Driver económico actual: fila ECONÓMICA, same_day=false, elite_*
//     en null/false, cobra la Base real, nunca participa de su propio
//     Elite ni puede volver a perder un día por este envío.
// Contra Postgres real (mismo patrón que driverLegacyAlias.test.js /
// driverPostCloseCorrection.test.js) — fecha sintética lejana para no
// chocar con el gate de ensureDaySnapshot ni con otros tests.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");
const driverService = require("../legacy/driverLiquidaciones/driverLiquidaciones.service");

const DATE_KEY = "2017-08-17";

let dbAvailable = true;
test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

async function makeDriver(stamp, suffix) {
  const hash = await bcrypt.hash("x", 4);
  const u = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
    [`reasgsameday${suffix}${stamp}`, `reasgsameday${suffix}${stamp}@test.local`, hash]
  );
  const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE type='DRIVER' AND premio_elite IS NOT NULL LIMIT 1`);
  if (!tariffRow.rows.length) throw new Error("no hay tarifa DRIVER con premio_elite configurada en local");
  const cadete = `reasgcadete${suffix}${stamp}`;
  const d = await pool.query(
    `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`,
    [u.rows[0].id, cadete, tariffRow.rows[0].id]
  );
  return { userId: u.rows[0].id, driverId: d.rows[0].id, cadete };
}

async function cleanup(ids) {
  await pool.query(`DELETE FROM public.driver_daily_snapshot WHERE fecha=$1 AND lightdata_id = ANY($2)`, [DATE_KEY, ids.lightdataIds]);
  await pool.query(`DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)`, [ids.lightdataIds]);
  await pool.query(`DELETE FROM public.driver_data WHERE id = ANY($1)`, [ids.driverIds]);
  await pool.query(`DELETE FROM public.users WHERE id = ANY($1)`, [ids.userIds]);
}

test("reasignación post-freeze: Driver histórico conserva evidencia, Driver económico cobra sin Elite, sin duplicar economía (Caso B)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const A = await makeDriver(stamp, "a");
  const B = await makeDriver(stamp, "b");
  const idX = 899100001 + (stamp % 50000); // causante, reasignado
  const idY = 899100002 + (stamp % 50000); // se queda con A, DELIVERED<21
  const ids = { lightdataIds: [idX, idY], driverIds: [A.driverId, B.driverId], userIds: [A.userId, B.userId] };

  try {
    // X queda "En camino" (IN_PROGRESS, sin resolución al cierre) — sigue
    // siendo un hardDisqualifier sin cambios (ver "LYNX — Cierre definitivo
    // Elite/Snapshot 06/10": RESCHEDULED/ABSENT ya no escalan por hora, pero
    // IN_PROGRESS no se tocó). Este test prueba mecánica de REASIGNACIÓN,
    // no semántica de descalificación — el punto es que X SIGA siendo
    // causante real para poder probar que A conserva esa evidencia.
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen, fecha_colecta)
       VALUES
       ($1,'TEST REASG STORE','${A.cadete}','1633','2017-08-18T02:06:00.000Z','En camino','TEST-REASG-X','MercadoLibre','${DATE_KEY}T12:00:00.000Z'),
       ($2,'TEST REASG STORE','${A.cadete}','1633','${DATE_KEY}T18:00:00.000Z','Entregado','TEST-REASG-Y','MercadoLibre','${DATE_KEY}T12:00:00.000Z')`,
      [idX, idY]
    );

    await dailyPerformance.ensureDaySnapshot(pool, DATE_KEY);

    // Reasignación: X pasa a B, y Legacy ya lo muestra Entregado (lo
    // entregó B después del freeze) — el Snapshot del jueves no se toca.
    await pool.query(`UPDATE legacy.envios SET cadete = $1, estado = 'Entregado', fecha_estado = $2 WHERE lightdata_id = $3`, [
      B.cadete,
      "2017-08-21T18:00:00.000Z",
      idX,
    ]);

    const days = await dailyPerformance.getRangeRows(pool, DATE_KEY, DATE_KEY);
    const rows = days[0].rows;

    const aRows = rows.filter((r) => String(r.driver_id) === String(A.driverId));
    const bRows = rows.filter((r) => String(r.driver_id) === String(B.driverId));

    // --- Driver A (histórico): debe ver Y + la evidencia de X ---
    assert.equal(aRows.length, 2, "Driver A ve Y (propio) + X (evidencia)");
    const evidenceX = aRows.find((r) => String(r.lightdata_id) === String(idX));
    const rowY = aRows.find((r) => String(r.lightdata_id) === String(idY));
    assert.ok(evidenceX, "la evidencia de X debe existir bajo A");
    assert.equal(evidenceX.is_elite_evidence_only, true);
    assert.equal(evidenceX.same_day, true, "para A, X SÍ pertenece a su ventana Same Day del jueves");
    assert.equal(evidenceX.base_price, null, "evidencia: Base = $0/null");
    assert.equal(evidenceX.final_price, null, "evidencia: Total = $0/null");
    assert.equal(evidenceX.elite_bonus, 0, "evidencia: Elite = $0");
    assert.equal(evidenceX.elite_is_causante, true, "X sigue siendo el causante real del jueves");
    assert.equal(evidenceX.elite_day_status, "PERDIDO", "A conserva el veredicto PERDIDO del jueves");
    assert.equal(evidenceX.estado, "En camino", "evidencia: estado/hora/motivo CONGELADOS, nunca el estado actual");

    assert.equal(rowY.is_elite_evidence_only, false);
    assert.equal(rowY.elite_status, "LOST", "Y fue individualmente exitoso pero el día se perdió por X");
    assert.equal(rowY.elite_is_causante, false, "Y nunca fue el causante");
    assert.equal(rowY.elite_day_status, "PERDIDO");
    assert.ok(Number(rowY.base_price) > 0, "Y SÍ cobra su Base (nunca se tocó por la reasignación de X)");

    // --- Driver B (económico): debe ver solo la fila económica de X ---
    assert.equal(bRows.length, 1, "Driver B ve únicamente la fila económica de X");
    const economicX = bRows[0];
    assert.equal(String(economicX.lightdata_id), String(idX));
    assert.equal(economicX.is_elite_evidence_only, false);
    assert.equal(economicX.same_day, false, "para B, X NO pertenece a su propia ventana Same Day");
    assert.ok(Number(economicX.base_price) > 0, "B cobra la Base real por entregar X");
    assert.equal(economicX.elite_bonus, 0, "B nunca cobra Elite por X");
    assert.equal(economicX.elite_status, null, "B no hereda ningún elite_status individual de X");
    assert.equal(economicX.elite_reason, null, "B no ve el motivo de A — su explicación es Same Day=No, no el motivo ajeno");
    assert.equal(economicX.elite_is_causante, false, "B nunca puede ser penalizado por X");
    assert.equal(economicX.elite_day_status, null, "B no hereda el PERDIDO del jueves de A");
    assert.equal(economicX.elite_day_reason, null);
    assert.equal(economicX.estado, "Entregado", "para B, se muestra el estado actual (sí lo entregó), no el congelado");

    // --- Resúmenes: X cuenta económicamente una sola vez, bajo B ---
    // getDriverDetail/getDriversSummary están atados al período de
    // liquidación ACTUAL (semana WYN en curso) y una fecha sintética de
    // 2017 nunca cae ahí — se usa buildDriverDays directamente (la misma
    // función pura que getDriverDetail usa por debajo) sobre los `days` ya
    // resueltos por getRangeRows arriba, sin pasar por el filtro de período.
    const driverADays = driverService.buildDriverDays(days, A.driverId);
    const dayA = driverADays.find((d) => d.dateKey === DATE_KEY);
    assert.equal(dayA.totals.deliveries, 1, "A: solo Y cuenta como envío económico (X-evidencia excluida)");
    assert.ok(Math.abs(dayA.totals.base - Number(rowY.base_price)) < 0.01, "A: Base del día = solo la de Y");
    assert.equal(dayA.eliteStatus, "PERDIDO", "A conserva el veredicto PERDIDO de su jueves");
    assert.ok(
      dayA.eliteCausantes.some((c) => String(c.lightdata_id) === String(idX)),
      "A conserva a X como causante en el resumen del día"
    );

    const driverBDays = driverService.buildDriverDays(days, B.driverId);
    const dayB = driverBDays.find((d) => d.dateKey === DATE_KEY);
    assert.equal(dayB.totals.deliveries, 1, "B: X cuenta como su único envío económico ese día");
    assert.ok(Math.abs(dayB.totals.base - Number(economicX.base_price)) < 0.01, "B: Base del día = la de X");
    assert.equal(dayB.totals.premios, 0, "B: $0 de premio por X");
    assert.equal(dayB.eliteStatus, null, "B no participa del Elite de ese día por X");

    // --- Incidencias Flex/Otras: X cuenta como incidencia Flex de A, nunca de B ---
    const metricsA = driverService.computeChoferesRankingMetrics([evidenceX, rowY]);
    assert.equal(metricsA.incidentCountFlex, 1, "A: X (IN_PROGRESS, MercadoLibre) cuenta como 1 incidencia Flex");
    assert.equal(metricsA.incidentCountOther, 0);

    const metricsB = driverService.computeChoferesRankingMetrics([economicX]);
    assert.equal(metricsB.incidentCountFlex, 0, "B: X no cuenta como incidencia Flex suya (same_day=false)");
    assert.equal(metricsB.incidentCountOther, 0);
    assert.equal(metricsB.eliteEligibleCount, 0, "B: X no entra al denominador Elite de B");
    assert.equal(metricsB.elitePercentage, null, "B: sin universo Elite propio ese día, nunca 0%");
  } finally {
    await cleanup(ids);
  }
});

test("mismo driver entrega el envío después, sin reasignar: una sola fila, cobra Base, no genera un segundo evento Elite (Caso A)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const A = await makeDriver(stamp, "c");
  const idW = 899150001 + (stamp % 50000);
  const ids = { lightdataIds: [idW], driverIds: [A.driverId], userIds: [A.userId] };

  try {
    // W queda "En camino" (IN_PROGRESS) — sigue siendo hardDisqualifier sin
    // cambios (ver nota en el test anterior); el punto de este test es la
    // inmutabilidad del Snapshot, no la semántica de descalificación.
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cadete, cp, fecha_estado, estado, numero_tracking, origen, fecha_colecta)
       VALUES ($1,'TEST REASG STORE','${A.cadete}','1633','2017-08-18T02:06:00.000Z','En camino','TEST-SAMEDRIVER-W','MercadoLibre','${DATE_KEY}T12:00:00.000Z')`,
      [idW]
    );
    await dailyPerformance.ensureDaySnapshot(pool, DATE_KEY);

    // Legacy se actualiza después (mismo driver, W finalmente "entregado"
    // días más tarde) — nada debe duplicarse ni recalcularse.
    await pool.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = $1 WHERE lightdata_id = $2`, [
      "2017-08-21T18:00:00.000Z",
      idW,
    ]);

    const days = await dailyPerformance.getRangeRows(pool, DATE_KEY, DATE_KEY);
    const rows = days[0].rows.filter((r) => String(r.driver_id) === String(A.driverId));

    assert.equal(rows.length, 1, "nunca se genera una segunda fila si el driver no cambió");
    const row = rows[0];
    assert.equal(row.is_elite_evidence_only, false);
    assert.equal(row.same_day, true);
    assert.ok(Number(row.base_price) > 0, "cobra la Base cuando corresponde");
    assert.equal(row.elite_bonus, 0, "no cobra Elite por W");
    assert.equal(row.elite_day_status, "PERDIDO", "conserva su propia pérdida Elite del jueves — hecho congelado, nunca reinterpretado");
    assert.equal(row.estado, "En camino", "el estado mostrado sigue siendo el congelado, no el actual");
  } finally {
    await cleanup(ids);
  }
});
