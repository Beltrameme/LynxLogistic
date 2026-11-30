// Fase 1.2 ("LYNX — Master Plan: External API 2.0", Service Catalog +
// Promise Engine): calendario operativo. Contra Postgres real, sin mock --
// mismo arnés que el resto de server/test (sin gate TEST_PG_HOST).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const { isOperatingDay, nextOperatingDay, addLocalDays, toDateString } = require("../current/delivery/calendarService");

let dbAvailable = true;
test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});
test.after(async () => { if (dbAvailable) await pool.end(); });

async function withException(dateString, { isOperating = false, scopeType = "global", scopeId = null, reason = "test" } = {}, fn) {
  await pool.query(
    `INSERT INTO public.operating_calendar_exceptions (exception_date, scope_type, scope_id, is_operating, reason)
     VALUES ($1,$2,$3,$4,$5)`,
    [dateString, scopeType, scopeId, isOperating, reason]
  );
  try {
    await fn();
  } finally {
    await pool.query(
      `DELETE FROM public.operating_calendar_exceptions WHERE exception_date = $1 AND scope_type = $2 AND scope_id IS NOT DISTINCT FROM $3`,
      [dateString, scopeType, scopeId]
    );
  }
}

test("isOperatingDay: sin ninguna excepción cargada, cualquier fecha es operativa (fail open)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal(await isOperatingDay(pool, "2027-03-15"), true);
});

test("isOperatingDay: un feriado de mitad de semana marcado como global es is_operating=false", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withException("2027-05-25", { isOperating: false, reason: "feriado de prueba" }, async () => {
    assert.equal(await isOperatingDay(pool, "2027-05-25"), false);
  });
});

test("isOperatingDay: con scope no-global sin fila propia, cae al global", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withException("2027-06-20", { isOperating: false, scopeType: "global", scopeId: null }, async () => {
    const result = await isOperatingDay(pool, "2027-06-20", { scopeType: "warehouse", scopeId: 999999 });
    assert.equal(result, false, "sin excepción propia del warehouse, debe heredar la global");
  });
});

test("isOperatingDay: una excepción de scope específico pisa a la global para ese mismo scope", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  await withException("2027-07-10", { isOperating: false, scopeType: "global", scopeId: null }, async () => {
    await withException("2027-07-10", { isOperating: true, scopeType: "warehouse", scopeId: 123456 }, async () => {
      const scoped = await isOperatingDay(pool, "2027-07-10", { scopeType: "warehouse", scopeId: 123456 });
      assert.equal(scoped, true, "el depósito 123456 tiene su propia excepción positiva, distinta de la global");
      const global = await isOperatingDay(pool, "2027-07-10");
      assert.equal(global, false, "otro consumidor que sigue pidiendo el global no se ve afectado");
    });
  });
});

test("nextOperatingDay: viernes feriado con sábado no operativo salta directo al lunes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // 2027-05-21 es viernes (confirmado: 2027-05-25 es martes -- feriado de
  // prueba de arriba -- así que el 21 cae viernes).
  const friday = new Date("2027-05-21T15:00:00-03:00");
  await withException("2027-05-21", { isOperating: false }, async () => {
    const result = await nextOperatingDay(pool, friday, { weekdayFilter: (wd) => wd !== 0 && wd !== 6 }); // sin findes
    assert.equal(result.dateString, "2027-05-24", "lunes siguiente: sábado/domingo excluidos por weekdayFilter, viernes es feriado");
  });
});

test("nextOperatingDay: si la compra cae justo en un feriado (Año Nuevo), avanza al día siguiente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const newYearsDay = new Date("2027-01-01T10:00:00-03:00");
  await withException("2027-01-01", { isOperating: false, reason: "Año Nuevo" }, async () => {
    const result = await nextOperatingDay(pool, newYearsDay);
    assert.equal(result.dateString, "2027-01-02");
  });
});

test("addLocalDays/toDateString: aritmética de calendario cruza meses y años correctamente", (t) => {
  const endOfYear = { year: 2026, month: 12, day: 30 };
  assert.equal(toDateString(addLocalDays(endOfYear, 1)), "2026-12-31");
  assert.equal(toDateString(addLocalDays(endOfYear, 2)), "2027-01-01");
  const endOfMonth = { year: 2027, month: 2, day: 27 };
  assert.equal(toDateString(addLocalDays(endOfMonth, 1)), "2027-02-28"); // 2027 no es bisiesto
  assert.equal(toDateString(addLocalDays(endOfMonth, 2)), "2027-03-01");
});
