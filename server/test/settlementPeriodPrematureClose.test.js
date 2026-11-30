// Auditoría del ciclo semanal (ver informe "LYNX — Mejoras Frontend —
// Auditoría del ciclo semanal", Parte 2): ¿qué pasa si el período que
// corresponde a "hoy" (según boundsForNow) queda CLOSED por cualquier
// motivo que no sea la transición normal (intervención manual, un bug en
// otro lado, un experimento de prueba)?
//
// Comportamiento verificado y CONFIRMADO como intencional (ver el propio
// comentario en isDateWritable, settlementPeriod.service.js líneas 88-94):
// nunca se reabre solo. getOrOpenCurrentPeriod() usa INSERT ... ON
// CONFLICT DO NOTHING — si el period_key de "hoy" ya existe, sea cual sea
// su status, lo devuelve tal cual. isDateWritable() sigue bloqueando la
// escritura (fail-safe: mejor una semana trabada en solo lectura que
// reabrir sola algo que alguien cerró a propósito). Se prueba con fechas
// bien en el pasado — nunca toca el período real en curso.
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

function bounds(startsOn, endsOn) {
  return () => ({ startsOn, endsOn });
}
async function cleanup(...periodKeys) {
  await pool.query("DELETE FROM public.settlement_periods WHERE period_key = ANY($1::text[])", [periodKeys]);
}

test("Si el período que corresponde a HOY queda CLOSED por otro motivo, getOrOpenCurrentPeriod NO lo reabre solo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const key = "2015-08-07"; // viernes real, bien en el pasado, aislado
  try {
    // Simula "alguien cerró esta semana antes de tiempo" — nunca pasa por
    // getOrOpenCurrentPeriod, es una intervención directa (igual que un
    // UPDATE manual, o el mismo experimento que hice yo en la auditoría).
    await pool.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at)
       VALUES ($1,$2,$3,'CLOSED', NOW())`,
      [key, key, "2015-08-13"]
    );

    // "Hoy" sigue siendo un día DENTRO del rango de esa semana — el
    // sistema real llamaría esto con boundsForNow real cada vez.
    const result = await svc.getOrOpenCurrentPeriod(pool, { boundsForNow: bounds(key, "2015-08-13") });

    assert.equal(result.period_key, key);
    assert.equal(result.status, "CLOSED", "no se reabre solo — se devuelve tal cual quedó");
  } finally {
    await cleanup(key);
  }
});

// isDateWritable() no acepta boundsForNow inyectado (usa el reloj real
// internamente, a propósito — es la función que corre en producción real).
// Por eso no se puede simular limpiamente este mismo escenario a través de
// isDateWritable con una fecha aislada del pasado sin que "inRange" ya dé
// false por otro motivo (la fecha de prueba nunca cae dentro del período
// REAL de hoy). El test de arriba, contra getOrOpenCurrentPeriod
// directamente, es la forma correcta de probar esto — y como
// isDateWritable llama a esa misma función para obtener currentPeriod, la
// garantía se hereda: si getOrOpenCurrentPeriod nunca reabre solo,
// isDateWritable tampoco.

// Recuperación: no hay ningún endpoint/UI para "reabrir" un período
// cerrado por error — la única forma hoy es un UPDATE manual en la base
// (exactamente lo que tuve que hacer yo mismo en la auditoría para
// restaurar el período real después de este experimento). Este test deja
// documentado que ESA es la única vía existente, para que quede
// registrado como hallazgo, no como suposición.
test("Documentado: reabrir un período cerrado por error hoy requiere UPDATE manual — no existe endpoint para eso", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const key = "2015-08-21";
  try {
    await pool.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status, closed_at)
       VALUES ($1,$2,$3,'CLOSED', NOW())`,
      [key, key, "2015-08-27"]
    );
    // La única forma real de "reabrir": UPDATE directo. No hay
    // svc.reopenPeriod() ni ninguna función equivalente exportada.
    assert.equal(typeof svc.reopenPeriod, "undefined", "no existe una función de reapertura — confirmado, no asumido");
    await pool.query(`UPDATE public.settlement_periods SET status='OPEN', closed_at=NULL WHERE period_key=$1`, [key]);
    const reopened = await svc.getPeriodByKey(pool, key);
    assert.equal(reopened.status, "OPEN", "el UPDATE manual sí funciona como recuperación — documentado como el único camino hoy");
  } finally {
    await cleanup(key);
  }
});
