// Congelado PROACTIVO de Driver Daily Performance (ver informe "LYNX —
// Auditoría definitiva del cálculo de Premios Elite"): antes, un día se
// congelaba recién la PRIMERA VEZ que alguien abría esa semana en
// Liquidaciones > Choferes (ensureRangeSnapshots llamado desde
// fetchDaysForRequestedPeriod) — a veces días después de que ese día
// cerró. legacy.envios NO tiene historial: cada sync de Lightdata
// sobreescribe estado/fecha_estado con el valor más reciente. Si el
// congelado corre tarde, ya no puede ver que un envío estuvo "Nadie" o
// "reprogramado" a las 21:xx al cierre real — ve directamente el estado
// FINAL (a veces días después), y lo reclasifica como "entregado al día
// siguiente" aunque la foto real al cierre haya sido otra (auditado con
// evidencia real: tracking 48073572926, Braian Montoya 22/09 — "Nadie"
// 18:46 en el archivo bajado ESE día, "Entregado" 23/09 en legacy.envios
// para cuando el freeze perezoso finalmente corrió).
//
// Este job corre en el mismo proceso que la API, mismo patrón que
// lightdataJob.js/templateJob.js: sin cron externo, advisory lock propio
// (evita que dos instancias del backend congelen el mismo día a la vez),
// tick cada pocos minutos. ensureRangeSnapshots ya es idempotente (no
// vuelve a tocar un día ya congelado) y ya no recalcula nada de un día
// cerrado — este job solo dispara esa misma función más seguido, para que
// el primer freeze de cada día ocurra minutos después de las 23:30
// Argentina, no días después.
//
// El polling en sí se mantiene por robustez ante reinicios (ver
// server/README.md, "¿Por qué polling...?") — pero mientras el día de hoy
// no cierre, por definición no puede haber nada nuevo para congelar. Por
// eso `confirmedFrozenThrough` recuerda en memoria, dentro de este mismo
// proceso, la última confirmación real ("nada pendiente hasta tal
// fecha") y los ticks siguientes salen de inmediato sin tocar la DB
// (ni el advisory lock) hasta que haga falta una nueva confirmación: al
// cruzar las 23:30 de hoy, o al reiniciar el proceso (la marca es solo en
// memoria, se pierde sola). Esto no cambia CUÁNDO se congela un día
// (sigue siendo a los pocos minutos de las 23:30) ni la tolerancia a
// fallos (un error nunca actualiza la marca, así que sigue reintentando
// cada tick) — solo evita las ~280 consultas/día que hoy se hacían sin
// necesidad mientras no había nada para congelar.
const dailyPerformance = require("./driverDailyPerformance.service");
const { argentinaNowParts, addDaysToKey } = require("../performance/performance.periods");

const DEFAULT_INTERVAL_MS = 300_000; // 5 min, mismo orden que lightdataJob.js
// Ventana generosa hacia atrás (auto-sanadora): si el proceso estuvo caído
// o un tick falló, el próximo tick igual congela lo que haya quedado
// pendiente — ensureRangeSnapshots es barato cuando no hay nada nuevo que
// congelar (corta apenas ve que missingDays está vacío).
const LOOKBACK_DAYS = 3;

const LOCK_KEY = "driver_daily_freeze";

async function withAdvisoryLock(pool, key, fn) {
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [key]);
    if (!rows[0].locked) return { locked: false };
    try {
      const result = await fn();
      return { locked: true, result };
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    }
  } finally {
    lockClient.release();
  }
}

function startDriverDailyFreezeJob({ pool, intervalMs = DEFAULT_INTERVAL_MS, lookbackDays = LOOKBACK_DAYS, log = console, runOnStart = true } = {}) {
  let running = false;

  // Última fecha CONFIRMADA sin nada pendiente por congelar (en memoria,
  // se resetea sola al reiniciar el proceso). Mientras el día de hoy no
  // cierre, por definición no puede aparecer nada nuevo para congelar —
  // los días pasados no vuelven a abrirse — así que una vez confirmado
  // "ayer" no hace falta volver a tocar la DB hasta que hoy cierre a las
  // 23:30. Solo se actualiza con una confirmación real ({ ok: true } de
  // ensureRangeSnapshots); un error la deja intacta, así que un tick
  // fallido sigue reintentando cada intervalo, exactamente como antes.
  let confirmedFrozenThrough = null;

  async function run(now = new Date()) {
    if (running) return null;
    running = true;
    try {
      const today = argentinaNowParts(now).dateKey;
      const todayClosed = dailyPerformance.isDayClosed(today);
      const relevantThrough = todayClosed ? today : addDaysToKey(today, -1);

      // Atajo en memoria, sin tocar la DB (ni siquiera el advisory lock):
      // ya sabemos que no hay nada pendiente hasta la fecha relevante.
      if (confirmedFrozenThrough !== null && confirmedFrozenThrough >= relevantThrough) {
        return { fromKey: null, toKey: today, skipped: true };
      }

      const { locked, result } = await withAdvisoryLock(pool, LOCK_KEY, async () => {
        const fromKey = addDaysToKey(today, -lookbackDays);
        const outcome = await dailyPerformance.ensureRangeSnapshots(pool, fromKey, today);
        if (outcome?.ok) confirmedFrozenThrough = relevantThrough;
        return { fromKey, toKey: today };
      });
      if (!locked) {
        log.log("[driver-daily-freeze] tick salteado: otra instancia ya está congelando (advisory lock)");
        return null;
      }
      return result;
    } catch (err) {
      // ensureRangeSnapshots ya atrapa sus propios errores y nunca lanza —
      // este catch es solo por las dudas, un tick nunca puede tumbar el proceso.
      log.error("[driver-daily-freeze] error inesperado en el job:", err);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => run(), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  if (runOnStart) run();

  return { stop: () => clearInterval(timer), run };
}

module.exports = { startDriverDailyFreezeJob, LOCK_KEY };
