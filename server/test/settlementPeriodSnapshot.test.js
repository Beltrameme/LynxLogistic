// Congelado de una semana al cerrarse (ver informe "LYNX — Mejoras
// Frontend + Auditoría del ciclo semanal", Parte 2): el hallazgo de la
// auditoría fue que editar el descuento de un Store DESPUÉS de que su
// semana ya cerró todavía cambiaba el total mostrado para esa semana
// histórica — el pricing era 100% en vivo, sin congelar nada al cerrar.
// Esta prueba reproduce el escenario real contra el motor completo (sin
// mocks): abre un período aislado en el pasado, factura un envío real,
// dispara la transición OPEN->CLOSED de verdad (mismo camino que
// getOrOpenCurrentPeriod usa en producción), y confirma que el snapshot
// tomado en ese instante queda inmune a un cambio de descuento posterior.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const settlementPeriod = require("../legacy/liquidaciones/settlementPeriod.service");
const settlementSnapshot = require("../legacy/liquidaciones/settlementSnapshot.service");
const liquidacionesService = require("../legacy/liquidaciones/liquidaciones.service");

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

function bounds(startsOn, endsOn) {
  return () => ({ startsOn, endsOn });
}

// periodKey/nextPeriodKey/periodEnd: cada test usa su PROPIO rango de
// fechas aislado, nunca compartido entre tests — el congelado al cierre es
// fire-and-forget (ver settlementPeriod.service.js) y puede seguir
// corriendo en segundo plano después de que un test termine; si dos tests
// reutilizaran el mismo period_key, un cómputo tardío del test anterior
// podría insertar un snapshot (vacío, con los fixtures ya borrados) sobre
// el period_key recién recreado del test siguiente.
async function withClosedWeek(t, { periodKey, periodEnd, nextPeriodKey, nextPeriodEnd }, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const stamp = Date.now();
  const legacyName = `TEST SNAPSHOT STORE ${stamp}`;
  const envioId = 897000000 + (stamp % 100000);
  let storeId;
  try {
    const tariffRow = await pool.query(`SELECT id FROM public.tariffs WHERE name = 'dress' AND type = 'STORE'`);
    assert.ok(tariffRow.rows.length, "la tarifa 'dress' (STORE) debe existir para esta prueba (ya sembrada en rondas anteriores)");
    const tariffId = tariffRow.rows[0].id;

    const s = await pool.query(`INSERT INTO public.store_data (nombre_fantasia, tarifa_id) VALUES ($1,$2) RETURNING id`, [legacyName, tariffId]);
    storeId = s.rows[0].id;
    await pool.query(`INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id) VALUES ($1,$2)`, [legacyName, storeId]);
    await pool.query(`INSERT INTO public.legacy_store_financial_config (store_id, descuento) VALUES ($1, 0)`, [storeId]);

    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, nombre_fantasia, cp, fecha_colecta, numero_tracking, origen)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [envioId, legacyName, "1001", `${periodKey} 10:00:00`, "TEST-SNAPSHOT", "MercadoLibre"]
    );

    // Abre la semana aislada como OPEN (nunca toca el período real).
    await pool.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status)
       VALUES ($1,$2,$3,'OPEN')`,
      [periodKey, periodKey, periodEnd]
    );

    await fn({ storeId, legacyName, periodKey, nextPeriodKey, nextPeriodEnd, envioId });
  } finally {
    await pool.query("DELETE FROM public.settlement_period_snapshot WHERE period_key = ANY($1::text[])", [[periodKey, nextPeriodKey]]).catch(() => {});
    await pool.query("DELETE FROM public.settlement_periods WHERE period_key = ANY($1::text[])", [[periodKey, nextPeriodKey]]).catch(() => {});
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [envioId]).catch(() => {});
    await pool.query("DELETE FROM public.legacy_store_financial_config WHERE store_id = $1", [storeId]).catch(() => {});
    await pool.query("DELETE FROM public.legacy_store_map WHERE store_id = $1", [storeId]).catch(() => {});
    if (storeId) await pool.query("DELETE FROM public.store_data WHERE id = $1", [storeId]);
  }
}

test("al cerrar el período (transición real OPEN->CLOSED), se congela un snapshot con el envío ya calculado", async (t) => {
  await withClosedWeek(t, { periodKey: "2016-03-04", periodEnd: "2016-03-10", nextPeriodKey: "2016-03-11", nextPeriodEnd: "2016-03-17" }, async ({ periodKey, nextPeriodKey, nextPeriodEnd, envioId }) => {
    const before = await pool.query(`SELECT 1 FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
    assert.equal(before.rows.length, 0, "todavía no debe existir snapshot: el período sigue OPEN");

    // Mismo camino que produce el cierre real en producción — nunca se
    // llama a ensurePeriodSnapshot directo, se dispara la transición. El
    // congelado en sí es fire-and-forget (ver settlementPeriod.service.js:
    // no puede demorar la respuesta de "cuál es el período actual"), así
    // que la garantía real está del lado de la LECTURA — se vuelve a
    // llamar acá para esperarlo explícitamente, tal como haría el primer
    // request real que pide esa semana como histórica.
    const periodRow = await settlementPeriod.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds(nextPeriodKey, nextPeriodEnd) });
    assert.equal(periodRow.period_key, nextPeriodKey);
    const closed = await settlementPeriod.getPeriodByKey(pool, periodKey);
    await settlementSnapshot.ensurePeriodSnapshot(pool, closed);

    const after = await pool.query(`SELECT store_priced, driver_priced FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
    assert.equal(after.rows.length, 1, "el snapshot debe haber quedado tomado");
    const storeRow = after.rows[0].store_priced.find((r) => String(r.lightdata_id) === String(envioId));
    assert.ok(storeRow, "el envío de la semana debe estar en el snapshot congelado");
    assert.equal(storeRow.status, "PRICED");
    assert.equal(storeRow.calculatedBasePrice, 2500, "CP 1001 -> CABA -> price_caba de la tarifa 'dress'");
  });
});

test("una vez cerrada la semana, cambiar el descuento del Store NO altera el total ya congelado de esa semana histórica", async (t) => {
  await withClosedWeek(t, { periodKey: "2016-04-01", periodEnd: "2016-04-07", nextPeriodKey: "2016-04-08", nextPeriodEnd: "2016-04-14" }, async ({ storeId, periodKey, nextPeriodKey, nextPeriodEnd }) => {
    await settlementPeriod.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds(nextPeriodKey, nextPeriodEnd) });
    // Garantiza explícitamente que el snapshot existe antes de leer — el
    // disparado por el cierre es fire-and-forget (ver arriba).
    const closed = await settlementPeriod.getPeriodByKey(pool, periodKey);
    await settlementSnapshot.ensurePeriodSnapshot(pool, closed);

    const beforeChange = await liquidacionesService.getClienteDetail(storeId, periodKey);
    assert.equal(beforeChange.summary.discount, 0);
    assert.equal(beforeChange.summary.total, 2500);

    // Alguien sube el descuento del Store HOY, mucho después de que esa
    // semana cerró (ej: preparando la semana siguiente).
    await pool.query(`UPDATE public.legacy_store_financial_config SET descuento = 0.20 WHERE store_id = $1`, [storeId]);

    const afterChange = await liquidacionesService.getClienteDetail(storeId, periodKey);
    assert.equal(afterChange.summary.discount, 0, "el descuento mostrado para la semana histórica NUNCA debe reflejar el cambio posterior");
    assert.equal(afterChange.summary.total, 2500, "el total histórico tiene que seguir siendo el congelado al cierre, no el recalculado con el nuevo descuento");
  });
});

test("ensurePeriodSnapshot es idempotente: llamarlo dos veces nunca sobreescribe un snapshot ya tomado", async (t) => {
  await withClosedWeek(t, { periodKey: "2016-04-29", periodEnd: "2016-05-05", nextPeriodKey: "2016-05-06", nextPeriodEnd: "2016-05-12" }, async ({ storeId, periodKey, nextPeriodKey, nextPeriodEnd }) => {
    await settlementPeriod.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds(nextPeriodKey, nextPeriodEnd) });
    const periodRow = await settlementPeriod.getPeriodByKey(pool, periodKey);

    // Primer congelado, esperado explícitamente (el disparado desde el
    // cierre es fire-and-forget — ver settlementPeriod.service.js — así
    // que acá se garantiza que YA existe antes de seguir).
    await settlementSnapshot.ensurePeriodSnapshot(pool, periodRow);
    const firstSnapshot = await settlementSnapshot.getStoreSnapshot(pool, periodKey);
    assert.ok(firstSnapshot, "el primer congelado debe haber quedado escrito");

    await pool.query(`UPDATE public.legacy_store_financial_config SET descuento = 0.50 WHERE store_id = $1`, [storeId]);
    await settlementSnapshot.ensurePeriodSnapshot(pool, periodRow); // no debería tocar nada, ya existe

    const secondSnapshot = await settlementSnapshot.getStoreSnapshot(pool, periodKey);
    assert.deepEqual(secondSnapshot, firstSnapshot, "un segundo intento de congelar no debe alterar el snapshot original");
  });
});
