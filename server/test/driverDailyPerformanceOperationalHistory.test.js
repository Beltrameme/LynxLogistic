// Integración real: Historial Operativo -> OperationalCloseResolver ->
// OperationalFact -> computeDayRows/calculateEliteForDay (ver "LYNX —
// Historial Operativo"). Mismo patrón que
// driverDailyPerformanceEliteIntegration.test.js — inserta en legacy.envios
// de verdad, deja que el trigger real genere el historial, y verifica el
// resultado final de computeDayRows. calculateEliteForDay NO se modifica
// ni se mockea en ningún lado — se prueba tal cual, con el hecho que le
// llega desde el historial.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const bcrypt = require("bcryptjs");
const { pool } = require("../config/database");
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

async function withDriverFixture(t, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now() + Math.floor(Math.random() * 1000);
  const username = `histfixture${stamp}`;
  const dayKey = "2017-11-10"; // viernes aislado, bien en el pasado — nunca colisiona con datos reales
  let userId, driverId;
  try {
    const hash = await bcrypt.hash("x", 4);
    const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
    const tariffId = motoTariff.rows[0].id;
    const u = await pool.query(
      `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,$3,'DRIVER') RETURNING id`,
      [username, `${username}@test.local`, hash]
    );
    userId = u.rows[0].id;
    const d = await pool.query(
      `INSERT INTO public.driver_data (user_id, lightdata_username, tarifa_id, vehiculo) VALUES ($1,$2,$3,'MOTO') RETURNING id`,
      [userId, username, tariffId]
    );
    driverId = d.rows[0].id;
    await fn({ driverId, username, dayKey });
  } finally {
    await pool.query("DELETE FROM public.driver_daily_snapshot WHERE driver_id = $1", [driverId]).catch(() => {});
    if (driverId) await pool.query("DELETE FROM public.driver_data WHERE id = $1", [driverId]);
    if (userId) await pool.query("DELETE FROM public.users WHERE id = $1", [userId]);
  }
}

let uniqueIdCounter = 0;
function uniqueId(base) {
  uniqueIdCounter += 1;
  return base + uniqueIdCounter + (Date.now() % 10000);
}

async function insertEnvio({ lightdataId, username, dayKey, estado, estadoMl = null, horaEstado, origen = "MercadoLibre" }) {
  await pool.query(
    `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, estado, estado_ml, numero_tracking, origen, turbo, total_cobranza)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'No','0')`,
    [lightdataId, username, "1001", `${dayKey} 09:00:00`, `${dayKey} ${horaEstado}`, estado, estadoMl, `TEST-HIST-INT-${lightdataId}`, origen]
  );
}

async function updateEnvioEstado({ lightdataId, dayKey, estado, estadoMl = null, horaEstado }) {
  await pool.query(`UPDATE legacy.envios SET estado = $1, estado_ml = $2, fecha_estado = $3 WHERE lightdata_id = $4`, [
    estado,
    estadoMl,
    `${dayKey} ${horaEstado}`,
    lightdataId,
  ]);
}

async function cleanupEnvios(ids) {
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
}

function findRow(rows, lightdataId) {
  return rows.find((r) => String(r.lightdata_id) === String(lightdataId));
}

// --- Caso obligatorio: Brian Gonzalez (tracking 48148691997 real) ---
test("caso Brian: Nadie 16:50 -> reprogramado por meli 23:09 => OperationalClose=ABSENT/16:50, NO causa pérdida global", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const disputedId = uniqueId(970000000);
    const cleanId = uniqueId(970100000); // otra entrega del mismo driver/día, limpia — prueba que NO pierde el día por esto
    const ids = [disputedId, cleanId];
    try {
      await insertEnvio({ lightdataId: disputedId, username, dayKey, estado: "Nadie", horaEstado: "16:50:00" });
      await updateEnvioEstado({ lightdataId: disputedId, dayKey, estado: "reprogramado por meli", horaEstado: "23:09:00" });
      await insertEnvio({ lightdataId: cleanId, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "15:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const disputedRow = findRow(rows, disputedId);
      const cleanRow = findRow(rows, cleanId);

      assert.ok(disputedRow, "la fila disputada debe existir");
      assert.equal(disputedRow.operational_status, "ABSENT", "el hecho resuelto debe ser ABSENT (Nadie), nunca RESCHEDULED");
      assert.equal(disputedRow.estado, "Nadie", "lo que se muestra también debe ser el hecho resuelto, no 'reprogramado por meli'");
      assert.equal(disputedRow.elite_is_causante, false, "no debe ser causante de nada");
      assert.notEqual(disputedRow.elite_day_status, "PERDIDO", "el día de este driver NO debe quedar PERDIDO por este envío");

      assert.ok(cleanRow, "la entrega limpia del mismo driver/día debe existir");
      assert.equal(cleanRow.elite_status, "AWARDED", "la entrega limpia debe GANAR Elite — la prueba real de que no hay pérdida global");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

test("Reprogramado real 20:30 -> reprogramado por meli 23:09 => OperationalClose=RESCHEDULED/20:30 (pre-21, no disqualifica)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const id = uniqueId(970200000);
    const ids = [id];
    try {
      await insertEnvio({ lightdataId: id, username, dayKey, estado: "Reprogramado", horaEstado: "20:30:00" });
      await updateEnvioEstado({ lightdataId: id, dayKey, estado: "reprogramado por meli", horaEstado: "23:09:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const row = findRow(rows, id);
      assert.equal(row.operational_status, "RESCHEDULED");
      assert.equal(row.estado, "Reprogramado");
      assert.equal(row.elite_is_causante, false, "Reprogramado antes de las 21:00 nunca es causante");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

test("Nadie 10:00 -> Entregado 17:00 => OperationalClose=DELIVERED/17:00 (el último hecho real, no el primero)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const id = uniqueId(970300000);
    const ids = [id];
    try {
      await insertEnvio({ lightdataId: id, username, dayKey, estado: "Nadie", horaEstado: "10:00:00" });
      await updateEnvioEstado({ lightdataId: id, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "17:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const row = findRow(rows, id);
      assert.equal(row.operational_status, "DELIVERED");
      assert.equal(row.estado, "Entregado");
      assert.equal(row.elite_status, "AWARDED", "Entregado antes de 21:00, sin otros incidentes -> gana Elite");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// Caso "sin cierre previo" (punto 2.5 de la aprobación): En camino ->
// reprogramado por meli, sin Nadie/Reprogramado/Entregado real antes.
test("En camino -> reprogramado por meli SIN cierre previo => OperationalClose=IN_PROGRESS (conservador, no inventa Nadie/Reprogramado/Entregado)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const id = uniqueId(970400000);
    const ids = [id];
    try {
      await insertEnvio({ lightdataId: id, username, dayKey, estado: "En camino", estadoMl: "shipped", horaEstado: "18:00:00" });
      await updateEnvioEstado({ lightdataId: id, dayKey, estado: "reprogramado por meli", horaEstado: "23:09:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const row = findRow(rows, id);
      assert.equal(row.operational_status, "IN_PROGRESS", "sin un hecho real alternativo, se conserva 'En camino' — nunca se inventa otro estado");
      assert.equal(row.estado, "En camino");
      // Documentado explícitamente (ver pedido): el Snapshot que esto
      // produce sigue disqualificando por SIN_RESOLUCION_23HS — igual que
      // hoy, sin ningún cambio de regla en calculateEliteForDay.
      assert.equal(row.elite_is_causante, true, "IN_PROGRESS al cierre sigue siendo causante — comportamiento SIN cambios respecto de hoy");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

test("sin historial (comportamiento no tocado): un envío sin ninguna transición extra sigue leyendo legacy.envios en vivo, igual que siempre", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const id = uniqueId(970500000);
    const ids = [id];
    try {
      // Una sola escritura (INSERT) -> el trigger SÍ genera 1 fila de
      // historial (es el primer hecho conocido), pero resolveOperationalClose
      // sobre una sola fila siempre devuelve esa misma fila — el resultado
      // final debe ser idéntico al de antes de este mecanismo.
      await insertEnvio({ lightdataId: id, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "14:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const row = findRow(rows, id);
      assert.equal(row.operational_status, "DELIVERED");
      assert.equal(row.elite_status, "AWARDED");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// Caso real 48159577056, secuencia COMPLETA (ver "LYNX — Auditoría
// forense 05/10" + "LYNX — Cierre definitivo Elite/Snapshot 06/10"): la
// prueba crítica de que el resolver con cutoff funciona end-to-end contra
// la DB real (trigger real, no solo la función pura ya probada en
// operationalCloseResolver.test.js). La causa debe ser "En camino a las
// 23:00" (IN_PROGRESS), NUNCA "Nadie post21/post23" (ABSENT) — el Nadie
// ocurre DESPUÉS del cutoff y nunca debe pisar lo que ya se sabía a las
// 23:00.
test("caso real 48159577056: En camino 17:08 -> reprogramado por meli 23:08 -> Nadie 23:20 => causa = En camino a las 23:00 (NO Nadie post23)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const disputedId = uniqueId(970600000);
    const cleanId = uniqueId(970700000);
    const ids = [disputedId, cleanId];
    try {
      await insertEnvio({ lightdataId: disputedId, username, dayKey, estado: "En camino", estadoMl: "shipped", horaEstado: "17:08:00" });
      await updateEnvioEstado({ lightdataId: disputedId, dayKey, estado: "reprogramado por meli", estadoMl: "shipped", horaEstado: "23:08:00" });
      await updateEnvioEstado({ lightdataId: disputedId, dayKey, estado: "Nadie", estadoMl: null, horaEstado: "23:20:00" });
      await insertEnvio({ lightdataId: cleanId, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "15:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const disputedRow = findRow(rows, disputedId);
      const cleanRow = findRow(rows, cleanId);

      assert.equal(disputedRow.operational_status, "IN_PROGRESS", "el hecho resuelto debe ser IN_PROGRESS (En camino al cutoff), nunca ABSENT (Nadie, que ocurrió después)");
      assert.equal(disputedRow.estado, "En camino", "lo que se muestra también debe ser 'En camino', no 'Nadie' ni 'reprogramado por meli'");
      assert.equal(disputedRow.elite_is_causante, true, "SÍ es causante — pero por 'sin resolución a las 23:00', nunca por 'Nadie después de las 23:00'");
      assert.equal(disputedRow.elite_reason, "En camino (sin resolución) al cierre de la jornada");

      assert.equal(cleanRow.elite_status, "LOST", "el día se pierde igual (hay un causante real), pero la entrega limpia conserva su propio motivo");
      assert.equal(cleanRow.elite_reason, "Entregado antes de las 21:00");
      assert.equal(cleanRow.elite_is_causante, false);
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// Flex (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto 3-4):
// un envío no-Flex (Shopify/Woo/Directo/TN) nunca participa de Elite — ni
// gana, ni es causante, ni cuenta para nadie. Prueba end-to-end contra la
// DB real: confirma los casos reales encontrados (2582 Shopify, 28596 Woo)
// ya NO contaminan a otros envíos del mismo driver/día.
test("Flex: un envío Shopify 'En camino' (sin resolución) NUNCA es causante — y el resto del driver gana su día normalmente", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const shopifyId = uniqueId(970800000);
    const cleanId = uniqueId(970900000);
    const ids = [shopifyId, cleanId];
    try {
      await insertEnvio({ lightdataId: shopifyId, username, dayKey, estado: "En camino", horaEstado: "20:00:00", origen: "Shopify" });
      await insertEnvio({ lightdataId: cleanId, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "15:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const shopifyRow = findRow(rows, shopifyId);
      const cleanRow = findRow(rows, cleanId);

      assert.equal(shopifyRow.elite_status, "NON_FLEX", "un envío no-Flex nunca debe mostrar NOT_ELIGIBLE/LOST — tiene su propio estado NON_FLEX");
      assert.equal(shopifyRow.elite_is_causante, false, "no-Flex nunca puede ser causante");
      assert.equal(shopifyRow.elite_eligible, false);
      assert.equal(shopifyRow.elite_awarded, false);

      assert.equal(cleanRow.elite_status, "AWARDED", "el envío Flex limpio debe GANAR — el Shopify 'En camino' no debe contagiar nada");
      assert.equal(cleanRow.elite_is_causante, false);
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

test("Flex: un envío WooCommerce (origen 'Woo') tampoco participa de Elite — mismo criterio que Shopify", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const wooId = uniqueId(971000000);
    const cleanId = uniqueId(971100000);
    const ids = [wooId, cleanId];
    try {
      await insertEnvio({ lightdataId: wooId, username, dayKey, estado: "En camino", horaEstado: "20:00:00", origen: "Woo" });
      await insertEnvio({ lightdataId: cleanId, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "15:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      const wooRow = findRow(rows, wooId);
      const cleanRow = findRow(rows, cleanId);

      assert.equal(wooRow.elite_status, "NON_FLEX");
      assert.equal(wooRow.elite_is_causante, false);
      assert.equal(cleanRow.elite_status, "AWARDED", "el Woo 'En camino' no debe contagiar al envío Flex limpio");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

test("Flex: Directo/TN (ya excluidos antes por blacklist) siguen sin participar, ahora vía isFlexDelivery", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const directoId = uniqueId(971200000);
    const tnId = uniqueId(971300000);
    const cleanId = uniqueId(971400000);
    const ids = [directoId, tnId, cleanId];
    try {
      await insertEnvio({ lightdataId: directoId, username, dayKey, estado: "En camino", horaEstado: "20:00:00", origen: "Directo" });
      await insertEnvio({ lightdataId: tnId, username, dayKey, estado: "Nadie", horaEstado: "23:30:00", origen: "TN" });
      await insertEnvio({ lightdataId: cleanId, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "15:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      assert.equal(findRow(rows, directoId).elite_status, "NON_FLEX");
      assert.equal(findRow(rows, tnId).elite_status, "NON_FLEX");
      assert.equal(findRow(rows, cleanId).elite_status, "AWARDED");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// Post-23 (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto 2):
// 4 Nadie/Reprogramado con horas MEZCLADAS (incluida una >=23) deben
// descalificar por CANTIDAD, nunca por la hora de uno solo — y cada fila
// individual sigue mostrando elite_is_causante=false.
test("Post-23: 4 Nadie/Reprogramado (uno de ellos a las 23:30) descalifican por CANTIDAD, ninguno es individualmente causante", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const ids = [
      uniqueId(971500000),
      uniqueId(971500001),
      uniqueId(971500002),
      uniqueId(971500003),
    ];
    const cleanId = uniqueId(971600000);
    const allIds = [...ids, cleanId];
    try {
      await insertEnvio({ lightdataId: ids[0], username, dayKey, estado: "Nadie", horaEstado: "21:10:00" });
      await insertEnvio({ lightdataId: ids[1], username, dayKey, estado: "Reprogramado", horaEstado: "21:40:00" });
      await insertEnvio({ lightdataId: ids[2], username, dayKey, estado: "Nadie", horaEstado: "22:30:00" });
      await insertEnvio({ lightdataId: ids[3], username, dayKey, estado: "Nadie", horaEstado: "23:30:00" });
      await insertEnvio({ lightdataId: cleanId, username, dayKey, estado: "Entregado", estadoMl: "delivered", horaEstado: "15:00:00" });

      const rows = await dailyPerformance.computeDayRows(dayKey);
      for (const id of ids) {
        const r = findRow(rows, id);
        assert.equal(r.elite_is_causante, false, `${id} nunca debe ser individualmente causante`);
        assert.equal(r.elite_is_late_exception, true);
      }
      assert.equal(findRow(rows, cleanId).elite_status, "LOST", "el día se pierde por cantidad (4 > 2)");
      assert.equal(findRow(rows, cleanId).elite_day_reason.startsWith("Más de"), true);
    } finally {
      await cleanupEnvios(allIds);
    }
  });
});
