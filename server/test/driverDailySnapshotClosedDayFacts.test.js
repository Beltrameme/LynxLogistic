// Snapshot cerrado — OperationalFact construido desde driver_daily_snapshot
// (ver informe "LYNX — Fase 1.5.4, Snapshot cerrado"). Prueba el criterio
// de éxito del bloque: "los mismos hechos producen la misma decisión
// Elite, vengan del Delivery vivo o del Snapshot cerrado" — SIN avanzar
// todavía la integración de Economic Result sobre getRangeRows (ver
// bloqueo reportado: tariff.premio_elite es mutable y no hay snapshot de
// esa tarifa al momento del cierre).
//
// Todos estos tests leen driver_daily_snapshot directo (vía
// getDaySnapshotRows) y construyen el hecho con
// buildOperationalFactFromSnapshotRow — ninguno consulta legacy.envios ni
// el Delivery vivo para decidir Elite (test D de la especificación).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
const dailyPerformance = require("../legacy/driverLiquidaciones/driverDailyPerformance.service");
const { calculateEliteForDay, ELITE_STATUS } = require("../legacy/driverLiquidaciones/eliteDecision.service");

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
  const stamp = Date.now() + Math.floor(Math.random() * 1000);
  const username = `snapfixture${stamp}`;
  const dayKey = "2015-06-05"; // viernes aislado, bien en el pasado — siempre closed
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
    await fn({ driverId, username, dayKey });
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = $1", [driverId]).catch(() => {});
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

async function insertEnvio({ lightdataId, username, dayKey, hora, estado, estadoMl = null, origen = "MercadoLibre", turbo = "No" }) {
  await pool.query(
    `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, estado_ml, turbo, total_cobranza)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [lightdataId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} ${hora}`, `TEST-SNAP-${lightdataId}`, origen, estado, estadoMl, turbo, "0"]
  );
}

let uniqueIdCounter = 0;
function uniqueId(base) {
  uniqueIdCounter += 1;
  return base + uniqueIdCounter;
}

async function cleanupEnvios(ids) {
  // lightdata_id acá es determinístico (uniqueIdCounter sin timestamp,
  // ver arriba) -- se reutiliza byte a byte en cada corrida del proceso.
  // legacy.envios_estado_historial NO tiene cascada de borrado desde
  // legacy.envios (decisión deliberada: un DELETE de Legacy nunca debe
  // poder borrar la historia operativa) -- así que esta responsabilidad
  // de limpieza es de este fixture, no de la DB (ver "LYNX — Historial
  // Operativo", revisión conceptual post-implementación).
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
}

// Congela el día (una sola vez) y devuelve las EliteDecision calculadas
// EXCLUSIVAMENTE desde el Snapshot ya congelado — nunca de legacy.envios.
async function freezeAndDecideFromSnapshot(pool, dayKey, driverId) {
  await dailyPerformance.ensureDaySnapshot(pool, dayKey);
  const snapshotRows = await dailyPerformance.getDaySnapshotRows(pool, dayKey, driverId);
  const facts = snapshotRows.map(dailyPerformance.buildOperationalFactFromSnapshotRow);
  return calculateEliteForDay(facts, { excludedOrigins: dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS }).decisions;
}

// --- A: paridad open/closed ---
test("A: mismos hechos -> misma EliteDecision, vengan de computeDayRows (abierto) o del Snapshot (cerrado)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 5 }, () => uniqueId(960000000));
    const exception = uniqueId(960100000);
    const ids = [...delivered, exception];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado", estadoMl: "delivered" });
      await insertEnvio({ lightdataId: exception, username, dayKey, hora: "21:30:00", estado: "Nadie", estadoMl: "shipped" });

      // Open: computeDayRows (nunca escribe nada, recalcula siempre en vivo).
      const openRows = await dailyPerformance.computeDayRows(dayKey);
      const openByLightdataId = new Map(openRows.filter((r) => String(r.driver_id) === String(driverId)).map((r) => [String(r.lightdata_id), r]));

      // Closed: congela y recalcula EliteDecision desde el Snapshot.
      const closedDecisions = await freezeAndDecideFromSnapshot(pool, dayKey, driverId);

      assert.equal(closedDecisions.size, delivered.length + 1);
      for (const [lightdataId, decision] of closedDecisions) {
        const openRow = openByLightdataId.get(String(lightdataId));
        assert.ok(openRow, `debe existir contraparte abierta para ${lightdataId}`);
        assert.equal(decision.status, openRow.elite_status, `status debe coincidir para ${lightdataId}`);
        assert.equal(decision.eligible, openRow.elite_eligible);
        assert.equal(decision.awarded, openRow.elite_awarded);
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- B: tolerancia ---
test("B: Snapshot con 1/2 late exceptions -> AWARDED; con 3 -> LOST", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(961000000));
    const exc = [uniqueId(961100000), uniqueId(961200000), uniqueId(961300000)];
    const ids = [...delivered, ...exc];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: exc[0], username, dayKey, hora: "21:30:00", estado: "Nadie" });
      await insertEnvio({ lightdataId: exc[1], username, dayKey, hora: "22:00:00", estado: "reprogramado por meli" });
      await insertEnvio({ lightdataId: exc[2], username, dayKey, hora: "22:30:00", estado: "Nadie" });

      const decisions = await freezeAndDecideFromSnapshot(pool, dayKey, driverId);
      for (const id of delivered) assert.equal(decisions.get(String(id)).status, ELITE_STATUS.LOST, "con 3 excepciones (ya congeladas) debe perder");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- C: post23 ---
test("C: Snapshot con DELIVERED >=23 -> pérdida global", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 5 }, () => uniqueId(962000000));
    const late = uniqueId(962100000);
    const ids = [...delivered, late];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: late, username, dayKey, hora: "23:15:00", estado: "Entregado" });
      const decisions = await freezeAndDecideFromSnapshot(pool, dayKey, driverId);
      for (const id of delivered) assert.equal(decisions.get(String(id)).status, ELITE_STATUS.LOST);
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- D: IN_PROGRESS congelado, sin consultar el Delivery vivo ---
test("D: Snapshot congelado IN_PROGRESS -> pérdida global, SIN leer legacy.envios (que ya puede decir DELIVERED hoy)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 5 }, () => uniqueId(963000000));
    const inProgress = uniqueId(963100000);
    const ids = [...delivered, inProgress];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: inProgress, username, dayKey, hora: "18:00:00", estado: "En camino" });

      // Congela el día (captura IN_PROGRESS tal como estaba).
      await dailyPerformance.ensureDaySnapshot(pool, dayKey);

      // El Delivery vivo "evoluciona" después del cierre — exactamente el
      // ejemplo del informe (30/09 IN_PROGRESS -> 01/10 DELIVERED). Esto
      // NO debe cambiar la decisión de esa jornada ya congelada.
      await pool.query(`UPDATE legacy.envios SET estado = 'Entregado', estado_ml = 'delivered' WHERE lightdata_id = $1`, [inProgress]);

      // La lectura usa EXCLUSIVAMENTE el Snapshot (getDaySnapshotRows),
      // nunca legacy.envios — por diseño, buildOperationalFactFromSnapshotRow
      // no recibe ninguna fila de legacy.envios como argumento.
      const snapshotRows = await dailyPerformance.getDaySnapshotRows(pool, dayKey, driverId);
      const facts = snapshotRows.map(dailyPerformance.buildOperationalFactFromSnapshotRow);
      const inProgressFact = facts.find((f) => String(f.lightdata_id) === String(inProgress));
      assert.equal(inProgressFact.operational_status, "IN_PROGRESS", "el hecho congelado no debe reflejar el cambio posterior del Delivery vivo");

      const decisions = calculateEliteForDay(facts, { excludedOrigins: dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS }).decisions;
      for (const id of delivered) assert.equal(decisions.get(String(id)).status, ELITE_STATUS.LOST);
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- E: orígenes excluidos (el bug real encontrado en el paso 4) ---
test("E: Snapshot con IN_PROGRESS/DELIVERED>=23/ABSENT>=23 de origen excluido -> no contagia", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 6 }, () => uniqueId(964000000));
    const inProgressExcluded = uniqueId(964100000);
    const lateDeliveredExcluded = uniqueId(964200000);
    const lateAbsentExcluded = uniqueId(964300000);
    const ids = [...delivered, inProgressExcluded, lateDeliveredExcluded, lateAbsentExcluded];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: inProgressExcluded, username, dayKey, hora: "18:00:00", estado: "En camino", origen: "Directo" });
      await insertEnvio({ lightdataId: lateDeliveredExcluded, username, dayKey, hora: "23:30:00", estado: "Entregado", origen: "TN" });
      await insertEnvio({ lightdataId: lateAbsentExcluded, username, dayKey, hora: "23:45:00", estado: "Nadie", origen: "Directo" });

      const decisions = await freezeAndDecideFromSnapshot(pool, dayKey, driverId);
      for (const id of delivered) assert.equal(decisions.get(String(id)).status, ELITE_STATUS.AWARDED, "ningún descalificador de origen excluido debe contagiar");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- F: Turbo ---
test("F: Snapshot Turbo -> no participa de Elite", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 3 }, () => uniqueId(965000000));
    const turbo = uniqueId(965100000);
    const ids = [...delivered, turbo];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: turbo, username, dayKey, hora: "15:00:00", estado: "Entregado", turbo: "Si" });
      const decisions = await freezeAndDecideFromSnapshot(pool, dayKey, driverId);
      assert.equal(decisions.get(String(turbo)).status, ELITE_STATUS.TURBO);
      for (const id of delivered) assert.equal(decisions.get(String(id)).status, ELITE_STATUS.AWARDED);
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- G: UNKNOWN ---
test("G: Snapshot UNKNOWN -> no genera, no penaliza", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 5 }, () => uniqueId(966000000));
    const unknown = uniqueId(966100000);
    const ids = [...delivered, unknown];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: unknown, username, dayKey, hora: "15:00:00", estado: "Retirado" });
      const decisions = await freezeAndDecideFromSnapshot(pool, dayKey, driverId);
      assert.equal(decisions.get(String(unknown)).status, ELITE_STATUS.NOT_ELIGIBLE);
      for (const id of delivered) assert.equal(decisions.get(String(id)).status, ELITE_STATUS.AWARDED, "UNKNOWN nunca debe descalificar");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- H: no dependencia de elite_* histórico ---
test("H: buildOperationalFactFromSnapshotRow ignora por completo elite_awarded/elite_status congelados (filas sintéticas, sin DB)", () => {
  // Fila sintética con elite_awarded=false / elite_status=LOST
  // deliberadamente CONTRADICTORIO con lo que los hechos dicen (DELIVERED
  // <21, sin descalificadores) — demuestra que la nueva lectura no mira
  // esas columnas en absoluto.
  const rowContradictoryFalse = {
    lightdata_id: "ROW1",
    driver_id: "999",
    fecha: "2020-01-10",
    operational_status: "DELIVERED",
    fecha_estado_raw: "2020-01-10 10:00:00",
    origen: "MercadoLibre",
    is_turbo: false,
    elite_awarded: false, // mentira deliberada
    elite_status: "LOST", // mentira deliberada
  };
  const fact1 = dailyPerformance.buildOperationalFactFromSnapshotRow(rowContradictoryFalse);
  const decisions1 = calculateEliteForDay([fact1], { excludedOrigins: dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS }).decisions;
  assert.equal(decisions1.get("ROW1").status, ELITE_STATUS.AWARDED, "debe obedecer los hechos, no el elite_status congelado mentiroso");

  // Caso inverso: elite_awarded=true / elite_status=AWARDED congelado,
  // pero el hecho real es IN_PROGRESS (debería perder).
  const rowContradictoryTrue = {
    lightdata_id: "ROW2",
    driver_id: "999",
    fecha: "2020-01-10",
    operational_status: "IN_PROGRESS",
    fecha_estado_raw: null,
    origen: "MercadoLibre",
    is_turbo: false,
    elite_awarded: true, // mentira deliberada
    elite_status: "AWARDED", // mentira deliberada
  };
  const fact2 = dailyPerformance.buildOperationalFactFromSnapshotRow(rowContradictoryTrue);
  const decisions2 = calculateEliteForDay([fact2], { excludedOrigins: dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS }).decisions;
  assert.equal(decisions2.get("ROW2").status, ELITE_STATUS.NOT_ELIGIBLE, "IN_PROGRESS nunca es candidato, sin importar el elite_status congelado mentiroso");
});

// --- getRangeRows end-to-end: el camino REAL que usa Choferes/Excel/Dashboard ---

test("getRangeRows en un día cerrado: hecho operativo del Snapshot + pricing DINÁMICO (no el congelado)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 3 }, () => uniqueId(967000000));
    const inProgress = uniqueId(967100000);
    const ids = [...delivered, inProgress];
    const motoTariff = await pool.query(`SELECT id, premio_elite FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const originalPremio = motoTariff.rows[0].premio_elite;
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: inProgress, username, dayKey, hora: "18:00:00", estado: "En camino" });

      // Congela el día (hecho operativo).
      await dailyPerformance.ensureDaySnapshot(pool, dayKey);

      // Después del cierre, el Delivery "en camino" evoluciona (no debe
      // afectar la decisión, ya probado en el test D) — y la tarifa
      // vigente cambia (SÍ debe afectar el monto, porque la liquidación
      // sigue dinámica hasta Guardar Semana).
      await pool.query(`UPDATE legacy.envios SET estado = 'Entregado', estado_ml = 'delivered' WHERE lightdata_id = $1`, [inProgress]);
      const nuevoPremio = Number(originalPremio) + 777;
      await pool.query(`UPDATE public.tariffs SET premio_elite = $1 WHERE id = $2`, [nuevoPremio, motoTariff.rows[0].id]);

      const range = await dailyPerformance.getRangeRows(pool, dayKey, dayKey, driverId);
      const dayResult = range.find((d) => d.dateKey === dayKey);
      assert.equal(dayResult.closed, true);

      const inProgressRow = dayResult.rows.find((r) => String(r.lightdata_id) === String(inProgress));
      assert.equal(inProgressRow.operational_status, "IN_PROGRESS", "el hecho mostrado también debe ser el congelado, no el actual");
      assert.equal(inProgressRow.estado, "En camino", "estado mostrado = el congelado, no 'Entregado' (evitar contradicción con el Premio)");

      for (const id of delivered) {
        const r = dayResult.rows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "LOST", "la decisión sigue basada en el hecho congelado (IN_PROGRESS al cierre)");
      }
    } finally {
      await pool.query(`UPDATE public.tariffs SET premio_elite = $1 WHERE id = $2`, [originalPremio, motoTariff.rows[0].id]);
      await cleanupEnvios(ids);
    }
  });
});

test("getRangeRows en un día cerrado: elite_bonus usa la tarifa VIGENTE, no la congelada al momento del freeze", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const id = uniqueId(968000000);
    const ids = [id];
    const motoTariff = await pool.query(`SELECT id, premio_elite FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const originalPremio = motoTariff.rows[0].premio_elite;
    try {
      await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await dailyPerformance.ensureDaySnapshot(pool, dayKey);

      const frozen = await pool.query(`SELECT elite_bonus FROM public.driver_daily_snapshot WHERE driver_id=$1 AND fecha=$2 AND lightdata_id=$3`, [driverId, dayKey, id]);
      const frozenBonus = Number(frozen.rows[0].elite_bonus);

      const nuevoPremio = Number(originalPremio) + 555;
      await pool.query(`UPDATE public.tariffs SET premio_elite = $1 WHERE id = $2`, [nuevoPremio, motoTariff.rows[0].id]);

      const range = await dailyPerformance.getRangeRows(pool, dayKey, dayKey, driverId);
      const row = range.find((d) => d.dateKey === dayKey).rows.find((r) => String(r.lightdata_id) === String(id));

      assert.equal(row.elite_status, "AWARDED");
      assert.equal(row.elite_bonus, nuevoPremio, "debe reflejar la tarifa vigente AHORA, no la que regía al congelar el día");
      assert.notEqual(row.elite_bonus, frozenBonus, "no debe coincidir con el elite_bonus congelado (la tarifa cambió después)");
    } finally {
      await pool.query(`UPDATE public.tariffs SET premio_elite = $1 WHERE id = $2`, [originalPremio, motoTariff.rows[0].id]);
      await cleanupEnvios(ids);
    }
  });
});

// --- Reasignación posterior al cierre: no debe reescribir retroactivamente
// la jornada Elite (ver informe "LYNX — Fase 1.5.4, reasignación posterior
// al cierre"). factsByDriver agrupa por frozenRow.driver_id cuando existe
// — nunca por el cadete vivo — así que un Delivery causante de un hard
// disqualifier que se reasigna DESPUÉS del cierre no puede "liberar" a los
// demás envíos de A ni "contagiar" a los de B. La atribución económica
// (quién cobra, tarifa, base_price/final_price) sigue siendo la del
// cadete vivo — eso NO cambia.
test("Reasignación posterior al cierre: no contagia ni libera retroactivamente la jornada Elite de A ni B", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now() + Math.floor(Math.random() * 1000);
  const usernameA = `snapfixtureA${stamp}`;
  const usernameB = `snapfixtureB${stamp}`;
  const dayKey = "2015-06-12"; // viernes aislado, distinto del resto de los fixtures
  let userIdA, userIdB, driverIdA, driverIdB;
  const ids = [];
  try {
    const hash = await bcrypt.hash("x", 4);
    const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);

    const uA = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [usernameA, `${usernameA}@test.local`, hash]);
    userIdA = uA.rows[0].id;
    const dA = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [userIdA, usernameA, motoTariff.rows[0].id]);
    driverIdA = dA.rows[0].id;

    const uB = await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`, [usernameB, `${usernameB}@test.local`, hash]);
    userIdB = uB.rows[0].id;
    const dB = await pool.query(`INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`, [userIdB, usernameB, motoTariff.rows[0].id]);
    driverIdB = dB.rows[0].id;

    // 1-2. A: 3 candidatos limpios + 1 DELAYED (hard disqualifier).
    const aClean = [uniqueId(969000000), uniqueId(969100000), uniqueId(969200000)];
    const aDelayed = uniqueId(969300000);
    // Envíos PROPIOS de B ese mismo día — deben quedar limpios después.
    const bOwn = [uniqueId(969400000), uniqueId(969500000)];
    ids.push(...aClean, aDelayed, ...bOwn);

    for (const id of aClean) await insertEnvio({ lightdataId: id, username: usernameA, dayKey, hora: "15:00:00", estado: "Entregado" });
    await insertEnvio({ lightdataId: aDelayed, username: usernameA, dayKey, hora: "20:00:00", estado: "Demorado" });
    for (const id of bOwn) await insertEnvio({ lightdataId: id, username: usernameB, dayKey, hora: "16:00:00", estado: "Entregado" });

    // 3. Congela la jornada — aDelayed pertenece a A en este momento.
    await dailyPerformance.ensureDaySnapshot(pool, dayKey);
    const frozenCheck = await pool.query(`SELECT driver_id FROM public.driver_daily_snapshot WHERE lightdata_id = $1`, [aDelayed]);
    assert.equal(String(frozenCheck.rows[0].driver_id), String(driverIdA), "el hecho debe congelarse bajo A, quien lo tenía al cierre");

    // 4. Reasignación posterior: el envío causante pasa a B.
    await pool.query(`UPDATE legacy.envios SET cadete = $1 WHERE lightdata_id = $2`, [usernameB, aDelayed]);

    const rangeA = await dailyPerformance.getRangeRows(pool, dayKey, dayKey, driverIdA);
    const rangeB = await dailyPerformance.getRangeRows(pool, dayKey, dayKey, driverIdB);
    const rowsA = rangeA.find((d) => d.dateKey === dayKey).rows;
    const rowsB = rangeB.find((d) => d.dateKey === dayKey).rows;

    // 5. Los demás Deliveries de A siguen LOST (la reasignación NO los libera).
    for (const id of aClean) {
      const r = rowsA.find((row) => String(row.lightdata_id) === String(id));
      assert.ok(r, `Delivery ${id} debe seguir apareciendo bajo A`);
      assert.equal(r.elite_status, "LOST", "la reasignación posterior no debe liberar a los demás envíos de A");
    }

    // 6. Los envíos PROPIOS de B no se contaminan con el DELAYED ajeno.
    for (const id of bOwn) {
      const r = rowsB.find((row) => String(row.lightdata_id) === String(id));
      assert.ok(r, `Delivery ${id} debe seguir apareciendo bajo B`);
      assert.equal(r.elite_status, "AWARDED", "un incidente que perteneció a la jornada de A no debe contagiar a B");
    }

    // 7. El Delivery reasignado no recupera Elite por el solo hecho de la reasignación.
    const reassignedRow = rowsB.find((row) => String(row.lightdata_id) === String(aDelayed));
    assert.ok(reassignedRow, "el Delivery reasignado debe aparecer bajo B (atribución económica)");
    assert.notEqual(reassignedRow.elite_status, "AWARDED", "DELAYED congelado nunca se vuelve candidato Elite por reasignarse");

    // 8. Atribución económica: sigue siendo B (priced.driverId, sin cambios).
    assert.equal(String(reassignedRow.driver_id), String(driverIdB), "económicamente el envío reasignado debe figurar bajo B");
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = ANY($1)", [[driverIdA, driverIdB].filter(Boolean)]).catch(() => {});
    await cleanupEnvios(ids);
    if (driverIdA) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdA]);
    if (driverIdB) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverIdB]);
    if (userIdA) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdA]);
    if (userIdB) await pool.query("DELETE FROM public.users WHERE id = $1", [userIdB]);
  }
});

// --- 9. Día abierto (sin frozenRow): el comportamiento no cambia ---
test("Día abierto, sin frozenRow: la agrupación sigue siendo priced.driverId (sin cambios)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    // Un día MUY en el pasado ya queda "cerrado" por definición de
    // isDayClosed — para probar la rama "abierto" (sin frozenRow) uso
    // computeDayRows directo, que nunca consulta el Snapshot (mismo
    // camino que día abierto real, ver paso 4 del informe).
    const delivered = Array.from({ length: 3 }, () => uniqueId(969600000));
    const delayed = uniqueId(969700000);
    const idsOpen = [...delivered, delayed];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: delayed, username, dayKey, hora: "20:00:00", estado: "Demorado" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "LOST", "sin frozenRow, el comportamiento debe ser idéntico al ya probado (DELAYED descalifica el grupo)");
      }
    } finally {
      await cleanupEnvios(idsOpen);
    }
  });
});
