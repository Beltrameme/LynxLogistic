// Ciclo de vida GENÉRICO de liquidación (ver informe "Sprint Final —
// Cierre semanal", Parte 10) contra Postgres real. boundsForNow se inyecta
// en cada test para poder simular "hoy" sin depender del reloj real ni de
// resolvePeriod("current_week") — así se prueba la transición viernes-a-
// viernes de forma determinística.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const svc = require("../legacy/liquidaciones/settlementPeriod.service");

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

// Cada test usa fechas bien en el PASADO (año 2015) — nunca en el futuro:
// getOrOpenCurrentPeriod() auto-cierra cualquier período OPEN con
// ends_on < startsOn inyectado, así que un boundsForNow futuro (se probó
// con 2099) termina cerrando el período REAL de producción como daño
// colateral. 2015 nunca puede "alcanzar hacia adelante" a 2026 real.
function bounds(startsOn, endsOn) {
  return () => ({ startsOn, endsOn });
}
async function cleanup(...periodKeys) {
  await pool.query("DELETE FROM public.settlement_periods WHERE period_key = ANY($1::text[])", [periodKeys]);
}

test("getOrOpenCurrentPeriod - crea el período si no existe, status OPEN", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  try {
    const p = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-01-02", "2015-01-08") });
    assert.equal(p.period_key, "2015-01-02");
    assert.equal(p.starts_on, "2015-01-02");
    assert.equal(p.ends_on, "2015-01-08");
    assert.equal(p.status, "OPEN");
    assert.equal(p.closed_at, null);
  } finally {
    await cleanup("2015-01-02");
  }
});

test("getOrOpenCurrentPeriod - llamarlo de nuevo con las MISMAS fechas devuelve la misma fila (idempotente)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  try {
    const p1 = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-01-09", "2015-01-15") });
    const p2 = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-01-09", "2015-01-15") });
    assert.equal(p1.id, p2.id);
    const { rows } = await pool.query("SELECT COUNT(*) c FROM public.settlement_periods WHERE period_key = $1", ["2015-01-09"]);
    assert.equal(rows[0].c, "1", "no debe duplicar la fila");
  } finally {
    await cleanup("2015-01-09");
  }
});

test("getOrOpenCurrentPeriod - al cruzar al período siguiente, cierra el anterior AUTOMÁTICAMENTE, sin acción manual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  try {
    const week1 = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-02-06", "2015-02-12") });
    assert.equal(week1.status, "OPEN");

    // "Pasó" una semana: ahora es 2015-02-13 (viernes siguiente).
    const week2 = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-02-13", "2015-02-19") });
    assert.equal(week2.status, "OPEN");
    assert.notEqual(week2.id, week1.id);

    const week1Reloaded = await svc.getPeriodByKey(pool, "2015-02-06");
    assert.equal(week1Reloaded.status, "CLOSED", "la semana anterior se cierra sola al abrir la siguiente");
    assert.ok(week1Reloaded.closed_at, "debe quedar timestamp de cierre");
  } finally {
    await cleanup("2015-02-06", "2015-02-13");
  }
});

test("getOrOpenCurrentPeriod - self-healing: si se saltearon varias semanas (server caído), cierra la vieja igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  try {
    const old = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-03-06", "2015-03-12") });
    assert.equal(old.status, "OPEN");
    // Saltea 3 semanas de una — simula que nadie llamó a esto durante un tiempo.
    const current = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-03-27", "2015-04-02") });
    assert.equal(current.status, "OPEN");
    const oldReloaded = await svc.getPeriodByKey(pool, "2015-03-06");
    assert.equal(oldReloaded.status, "CLOSED");
  } finally {
    await cleanup("2015-03-06", "2015-03-27");
  }
});

test("listClosedPeriods - solo trae CLOSED, más reciente primero, nunca la abierta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  try {
    await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-04-10", "2015-04-16") });
    await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-04-17", "2015-04-23") });
    const current = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-04-24", "2015-04-30") });
    assert.equal(current.status, "OPEN");

    const closed = await svc.listClosedPeriods(pool);
    const keys = closed.map((p) => p.period_key);
    assert.ok(keys.includes("2015-04-10"));
    assert.ok(keys.includes("2015-04-17"));
    assert.ok(!keys.includes("2015-04-24"), "el período todavía abierto nunca aparece en el historial");
    const idx10 = keys.indexOf("2015-04-10");
    const idx17 = keys.indexOf("2015-04-17");
    assert.ok(idx17 < idx10, "más reciente primero");
  } finally {
    await cleanup("2015-04-10", "2015-04-17", "2015-04-24");
  }
});

test("resolveRequestedPeriod - sin periodKey, resuelve el actual; con periodKey, busca esa fila exacta (o null)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  try {
    const current = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds("2015-05-01", "2015-05-07") });
    const resolved = await svc.resolveRequestedPeriod(pool, null);
    // resolveRequestedPeriod sin key usa boundsForNow real (hoy de verdad) —
    // solo confirmamos que NO es el período de prueba de 2015.
    assert.notEqual(resolved.period_key, "2015-05-01");

    const byKey = await svc.resolveRequestedPeriod(pool, "2015-05-01");
    assert.equal(byKey.id, current.id);

    const missing = await svc.resolveRequestedPeriod(pool, "1999-01-01");
    assert.equal(missing, null, "un period_key que nunca existió da null (404 para el caller)");
  } finally {
    await cleanup("2015-05-01");
  }
});

test("isDateWritable - con el período REAL de hoy: una fecha de hace un año nunca es escribible", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { writable, currentPeriod } = await svc.isDateWritable(pool, "2025-01-01 10:00:00");
  assert.equal(writable, false);
  assert.ok(currentPeriod.status === "OPEN");
});

test("isDateWritable - una fecha_colecta ilegible (null/no parseable) nunca es escribible", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { writable } = await svc.isDateWritable(pool, null);
  assert.equal(writable, false);
});

test("isDateWritable - una fecha DENTRO del período real de hoy sí es escribible", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const current = await svc.getOrOpenCurrentPeriod(pool);
  const { writable, dateKey } = await svc.isDateWritable(pool, `${current.starts_on} 12:00:00`);
  assert.equal(dateKey, current.starts_on);
  assert.equal(writable, true);
});
