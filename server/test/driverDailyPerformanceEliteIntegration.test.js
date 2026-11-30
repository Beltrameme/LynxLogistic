// Integración día abierto: calculateEliteForDay (eliteDecision.service.js)
// ya reemplazó la decisión Elite legacy dentro de buildDayRowsFromRaw (ver
// informe "LYNX — Fase 1.5.4, paso 4"). Estos tests ejercitan el flujo
// REAL completo (legacy.envios -> computeDayRows -> buildDayRowsFromRaw)
// con datos insertados de verdad, mismo patrón que
// driverDailyPerformanceTurbo.test.js / driverDailyImmutability.test.js —
// sin mockear nada del medio.
//
// computeDayRows no distingue open/closed (eso lo decide isDayClosed en
// otra capa) — siempre calcula en vivo, que es exactamente lo que hace
// falta para probar buildDayRowsFromRaw sin tocar driver_daily_snapshot.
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

async function withDriverFixture(t, fn, { withTariff = true } = {}) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now() + Math.floor(Math.random() * 1000);
  const username = `elitefixture${stamp}`;
  const dayKey = "2017-11-03"; // viernes aislado, bien en el pasado — nunca colisiona con datos reales
  let userId, driverId;
  try {
    const hash = await bcrypt.hash("x", 4);
    let tariffId = null;
    if (withTariff) {
      const motoTariff = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'Moto' AND type = 'DRIVER'`);
      tariffId = motoTariff.rows[0].id;
    }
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

async function insertEnvio({ lightdataId, username, dayKey, hora, estado, origen = "MercadoLibre", turbo = "No" }) {
  await pool.query(
    `INSERT INTO legacy.envios (lightdata_id, cadete, cp, fecha_colecta, fecha_estado, numero_tracking, origen, estado, turbo, total_cobranza)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [lightdataId, username, "1001", `${dayKey} 10:00:00`, `${dayKey} ${hora}`, `TEST-ELITE-${lightdataId}`, origen, estado, turbo, "0"]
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
  // legacy.envios (decisión deliberada, ver "LYNX — Historial Operativo")
  // -- esta limpieza es responsabilidad de este fixture.
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = ANY($1)", [ids]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1)", [ids]);
}

// --- A ---
test("A: 10 DELIVERED <21 -> 10 AWARDED", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const ids = Array.from({ length: 10 }, () => uniqueId(940000000));
    try {
      for (const id of ids) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      assert.equal(driverRows.length, 10);
      for (const r of driverRows) assert.equal(r.elite_status, "AWARDED");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- B ---
test("B: 10 DELIVERED <21 + 1 ABSENT 21-23 -> 10 AWARDED", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(941000000));
    const absent = uniqueId(941100000);
    const ids = [...delivered, absent];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: absent, username, dayKey, hora: "21:30:00", estado: "Nadie" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "AWARDED");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- C ---
test("C: 10 DELIVERED <21 + 2 ABSENT/RESCHEDULED 21-23 -> 10 AWARDED (tolerancia exacta)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(942000000));
    const exc1 = uniqueId(942100000);
    const exc2 = uniqueId(942200000);
    const ids = [...delivered, exc1, exc2];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: exc1, username, dayKey, hora: "21:30:00", estado: "Nadie" });
      await insertEnvio({ lightdataId: exc2, username, dayKey, hora: "22:00:00", estado: "reprogramado por meli" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "AWARDED");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- D ---
test("D: 10 DELIVERED <21 + 3 ABSENT/RESCHEDULED 21-23 -> 10 LOST", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(943000000));
    const exc = [uniqueId(943100000), uniqueId(943200000), uniqueId(943300000)];
    const ids = [...delivered, ...exc];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: exc[0], username, dayKey, hora: "21:30:00", estado: "Nadie" });
      await insertEnvio({ lightdataId: exc[1], username, dayKey, hora: "22:00:00", estado: "reprogramado por meli" });
      await insertEnvio({ lightdataId: exc[2], username, dayKey, hora: "22:30:00", estado: "Nadie" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "LOST");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- E ---
test("E: 10 DELIVERED <21 + 1 DELIVERED >=23 -> 10 LOST (gap R3 confirmado integrado)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(944000000));
    const late = uniqueId(944100000);
    const ids = [...delivered, late];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: late, username, dayKey, hora: "23:15:00", estado: "Entregado" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "LOST", "con el código legacy esto daba AWARDED — es la diferencia ESPERADA (R3)");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- F ---
test("F: 10 DELIVERED <21 + IN_PROGRESS al cierre -> 10 LOST", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(945000000));
    const inProgress = uniqueId(945100000);
    const ids = [...delivered, inProgress];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: inProgress, username, dayKey, hora: "18:00:00", estado: "En camino" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "LOST");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- G ---
test("G: origen excluido (Directo/TN) no incrementa contador ni provoca pérdida global", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 10 }, () => uniqueId(946000000));
    const exc = [uniqueId(946100000), uniqueId(946200000)]; // 2 normales (toleradas)
    const excludedLate = uniqueId(946300000); // post-23, origen excluido -> NO debe descalificar
    const ids = [...delivered, ...exc, excludedLate];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: exc[0], username, dayKey, hora: "21:30:00", estado: "Nadie" });
      await insertEnvio({ lightdataId: exc[1], username, dayKey, hora: "22:00:00", estado: "Nadie" });
      await insertEnvio({ lightdataId: excludedLate, username, dayKey, hora: "23:30:00", estado: "Nadie", origen: "Directo" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "AWARDED", "un descalificador post-23 de origen Directo no debe contagiar");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- G (regresión real, ver comparativa legacy vs nueva sobre 2026-09-23) ---
test("G (regresión real): IN_PROGRESS de origen excluido no descalifica (bug real encontrado en la comparativa)", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 5 }, () => uniqueId(946400000));
    const inProgressExcluded = uniqueId(946500000);
    const ids = [...delivered, inProgressExcluded];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: inProgressExcluded, username, dayKey, hora: "18:00:00", estado: "En camino", origen: "Directo" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "AWARDED", "un IN_PROGRESS de origen Directo no debe contagiar — primera versión de eliteDecision.service.js tenía este bug");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- H ---
test("H: Turbo mezclado con Same Day no modifica la decisión del grupo", async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const delivered = Array.from({ length: 5 }, () => uniqueId(947000000));
    const turboBad = uniqueId(947100000); // sería IN_PROGRESS -> hard disqualifier si no fuera Turbo
    const ids = [...delivered, turboBad];
    try {
      for (const id of delivered) await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
      await insertEnvio({ lightdataId: turboBad, username, dayKey, hora: "18:00:00", estado: "En camino", turbo: "Si" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
      const turboRow = driverRows.find((r) => String(r.lightdata_id) === String(turboBad));
      assert.equal(turboRow.elite_status, "TURBO");
      for (const id of delivered) {
        const r = driverRows.find((row) => String(row.lightdata_id) === String(id));
        assert.equal(r.elite_status, "AWARDED", "un Turbo IN_PROGRESS no debe descalificar a los Same Day del mismo día");
      }
    } finally {
      await cleanupEnvios(ids);
    }
  });
});

// --- I ---
test("I: UNPRICED mantiene el contrato externo sin contaminar EliteDecision (Driver sin tarifa asignada)", async (t) => {
  await withDriverFixture(
    t,
    async ({ driverId, username, dayKey }) => {
      const id = uniqueId(948000000);
      const ids = [id];
      try {
        await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "Entregado" });
        const rows = await dailyPerformance.computeDayRows(dayKey);
        const r = rows.find((row) => String(row.lightdata_id) === String(id) && String(row.driver_id) === String(driverId));
        assert.ok(r, "la fila debe existir (el Driver SÍ se resuelve, solo falta tarifa)");
        assert.equal(r.pricing_status, "NO_TARIFF");
        assert.equal(r.elite_status, "UNPRICED");
        assert.equal(r.elite_reason, null);
        // La elegibilidad/decisión Elite "cruda" sigue siendo true (DELIVERED<21,
        // sin descalificadores) — UNPRICED es una ADAPTACIÓN posterior del
        // contrato legacy, no cambia lo que calculateEliteForDay decidió.
        assert.equal(r.elite_eligible, true);
      } finally {
        await cleanupEnvios(ids);
      }
    },
    { withTariff: false }
  );
});

// --- J ---
test('J: "No entregado" jamás produce AWARDED en el flujo integrado real', async (t) => {
  await withDriverFixture(t, async ({ driverId, username, dayKey }) => {
    const id = uniqueId(949000000);
    const ids = [id];
    try {
      await insertEnvio({ lightdataId: id, username, dayKey, hora: "15:00:00", estado: "No entregado" });
      const rows = await dailyPerformance.computeDayRows(dayKey);
      const r = rows.find((row) => String(row.lightdata_id) === String(id) && String(row.driver_id) === String(driverId));
      assert.ok(r);
      assert.equal(r.operational_status, "UNKNOWN", "ex-bug: antes era DELIVERED");
      assert.notEqual(r.elite_status, "AWARDED");
      assert.equal(r.elite_status, "NOT_ELIGIBLE");
    } finally {
      await cleanupEnvios(ids);
    }
  });
});
