// El poller de Lightdata: corre en el mismo proceso que la API, sin cron
// externo — mismo patrón que server/current/routes/templateJob.js (rondas
// fijas) y server/utils/poller.js (Mercado Libre).
//
// MODELO SIMPLIFICADO (ver "LYNX — Validación integral pre-deploy",
// 2026-10-07): cada tick (cada 5') hace UNA sola request a Lightdata con
// ventana móvil [hoy-14, hoy] (hotPathWindow) → runSync()/
// upsertPollerBatch() de siempre → el trigger de legacy.envios_estado_
// historial se encarga de History automáticamente, sin ningún llamado
// separado. Reemplaza el diseño anterior (loop día-por-día sobre
// datesToSync(), ver git history) — ese loop llegaba a hacer hasta 7
// requests seguidas en el mismo tick, lo que confirmado contra datos
// reales de legacy.lightdata_sync_runs era la causa de los HTTP 429
// (ráfaga contra el límite de 10/min de Lightdata, compartido con
// producción vía el mismo LIGHTDATA_API_TOKEN) — nunca el volumen total
// del día. [hoy-14, hoy] en una sola request cubre de sobra tanto la
// semana operativa (máximo 7 días) como el caso que motivó ampliar
// datesToSync (reasignaciones tardías post-cierre, ver auditoría "LYNX —
// Problema 1") y la mayor parte de lo que cubría lightdata-historico
// (que ya NO se agenda automáticamente desde index.js — la función sigue
// disponible acá para reconciliación manual/futura). Snapshot jamás se
// toca por este job, solo legacy.envios — pedir días de más NUNCA reabre
// un driver_daily_snapshot ya congelado.
//
// Costo medido (ver auditoría, reconstrucción real de 7 días vs
// LightData, y la corrida real de lightdata-historico con 13 días:
// ~9.5s, 22.516 filas, sin 429): una ventana de 14 días en una sola
// request es perfectamente asumible a intervalo de 5 minutos — el cuello
// de botella real sería el volumen de UPDATE en Postgres, no la llamada
// a LightData, y ya corre así hoy mismo para la ventana histórica.
//
// datesToSync/windowFor NO se eliminan: siguen siendo la base de
// reconstructCurrentWeek.js (reconstrucción manual puntual, deliberada-
// mente día-por-día por motivos propios, ver ese archivo) y quedan
// disponibles para diagnóstico/tests, pero el hot path automático ya no
// los usa para su loop.
//
// Timezone: SIEMPRE America/Argentina/Buenos_Aires vía `timeZone` explícito
// en Intl.DateTimeFormat, nunca el TZ del proceso/host — a diferencia de
// templateJob.js, que si depende de eso. Ver auditoría previa a esta
// implementación.
const service = require("./lightdataPollerService");

const TZ = "America/Argentina/Buenos_Aires";
const DEFAULT_INTERVAL_MS = 300_000;
const DEFAULT_RECONCILE_UNTIL_HOUR = 3;

// Clave fija del advisory lock (hashtext la convierte a un bigint estable).
// Un solo poller, un solo lock: no hace falta parametrizarla.
const LOCK_KEY = "lightdata_poller";

// Precedencia de flags (ver "LYNX — Correcciones finales antes de cerrar
// FASE B", sección 4): LIGHTDATA_POLLER_ENABLED es el MASTER de todo el
// sistema LightData — en "false", apaga poller normal Y reconciliación
// histórica, sin importar LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED.
// Ese segundo flag es independiente pero subordinado: solo importa cuando
// el master está encendido. Ambos flags son "activo por defecto" — hace
// falta "false" explícito para apagarlos, nunca al revés (mismo criterio
// que ya usaba LIGHTDATA_POLLER_ENABLED antes de este cambio, para no
// romper ningún entorno que ya funciona hoy sin la variable nueva fijada).
// Funciones puras (nunca leen process.env directo adentro) para poder
// testear las 4 combinaciones sin tocar variables de entorno globales ni
// arrancar el servidor real — index.js las llama pasándole process.env.
function isPollerEnabled(env) {
  return env.LIGHTDATA_POLLER_ENABLED !== "false";
}
function isHistoricalReconciliationEnabled(env) {
  return isPollerEnabled(env) && env.LIGHTDATA_HISTORICAL_RECONCILIATION_ENABLED !== "false";
}

// ---------------------------------------------------------------------------
// Job de reconciliación HISTÓRICA (ver auditoría "LYNX — Problema 1,
// reasignaciones post-cierre"): datesToSync (arriba) soluciona el borde
// viernes->jueves, pero sigue sin mirar NUNCA MÁS un día una vez que sale de
// la semana operativa actual. La auditoría confirmó, contra datos reales de
// producción, que la mayoría de los "+600 reprogramado" stale en
// legacy.envios son exactamente esto: un jueves que dejó de reconciliarse
// apenas pasó su ventana, mientras LightData seguía actualizando su estado
// real una semana (o más) después.
//
// Este job NO reemplaza ni modifica datesToSync/startLightdataJob — ese
// hot path (cada 5') queda BYTE A BYTE igual. Es un segundo pase,
// independiente, mucho menos frecuente, que mira una ventana más amplia
// hacia atrás: [hoy-14, hoy-2]. El límite inferior (hoy-2) excluye a
// propósito "hoy" y "ayer" -- esos dos ya los cubre el hot path en cada
// tick de 5', así que no tiene sentido pedirlos de nuevo acá (aunque
// tampoco sería incorrecto: el upsert es idempotente). El límite superior
// (hoy-14, dos semanas operativas) cubre con margen de sobra el caso límite
// de la auditoría -- un jueves descalificado que LightData resuelve el
// lunes siguiente son solo 4 días -- y la ventana real de los envíos
// "reprogramado" que seguían cambiando de estado semanas después.
//
// Clave de diseño (ver instrucciones de la tarea): UNA sola llamada HTTP
// para toda la ventana de 13 días, nunca un loop día-por-día como
// datesToSync. Confirmado empíricamente contra la API real de Lightdata
// (ventana 2026-09-20..2026-10-02, 13 días): una sola request, ~9.5s,
// 22.516 filas recibidas, sin HTTP 429 ni error. Pedir día-por-día acá
// hubiera agregado ~13 requests extra por corrida; con un solo request
// agrega solo 1 -- a un intervalo de horas (no de minutos, como el hot
// path), esto es un costo totalmente despreciable contra el volumen diario
// del poller normal (~1150 req/día).
const DEFAULT_HISTORICAL_INTERVAL_MS = 2 * 60 * 60 * 1000; // cada 2hs: 12 requests/día extra.
const HISTORICAL_MIN_DAYS_BACK = 2; // excluye "hoy" y "ayer" (ya cubiertos cada 5' por el hot path).
const HISTORICAL_MAX_DAYS_BACK = 14; // ~2 semanas operativas atrás.

// Clave de advisory lock DISTINTA a la del poller normal: son dos jobs
// independientes (frecuencias distintas, ventanas distintas) y no deben
// bloquearse entre sí -- si compartieran lock, una corrida histórica de
// ~9.5s podría hacer que el poller normal se saltee un tick de 5'.
const HISTORICAL_LOCK_KEY = "lightdata_historical_reconciliation";

function todayInTZ(now = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const g = (t) => p.find((x) => x.type === t).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

function hourInTZ(now = new Date()) {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).formatToParts(now);
  return Number(p.find((x) => x.type === "hour").value);
}

// Mismo truco que templateJob.js: mediodía UTC evita que un +-1 día caiga
// del lado equivocado de un cambio de huso/DST.
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function windowFor(dateStr) {
  return { fechaDesde: `${dateStr} 00:00:00`, fechaHasta: `${dateStr} 23:59:59` };
}

// Ventana ANCHA del job de reconciliación histórica: [hoy-14, hoy-2] (ver
// comentario junto a HISTORICAL_MIN_DAYS_BACK/HISTORICAL_MAX_DAYS_BACK más
// arriba), como un único fechaDesde/fechaHasta -- a diferencia de
// datesToSync, que devuelve una fecha por día para que el caller pida una
// request por día. Acá el caller (startHistoricalReconciliationJob) hace
// UNA sola llamada con todo el rango.
function historicalWindow(now = new Date()) {
  const today = todayInTZ(now);
  const fromDate = addDays(today, -HISTORICAL_MAX_DAYS_BACK);
  const toDate = addDays(today, -HISTORICAL_MIN_DAYS_BACK);
  return {
    fromDate,
    toDate,
    fechaDesde: `${fromDate} 00:00:00`,
    fechaHasta: `${toDate} 23:59:59`,
  };
}

// Día de la semana (0=domingo..6=sábado) de un dateKey puro "YYYY-MM-DD",
// vía mediodía UTC — mismo truco que addDays, sin depender del TZ del
// proceso/host.
function dowOf(dateStr) {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

// Viernes de la semana operativa a la que pertenece dateStr (semana WYN:
// viernes->jueves) — misma definición 1:1 que
// performance.periods.js/currentWeekRange, reimplementada acá a propósito
// (no importada) para no acoplar el poller a un helper no-exportado de
// otro dominio y para poder inyectar `now` en los tests, cosa que
// resolvePeriod("current_week") no permite (usa el reloj real adentro).
function fridayOfWeek(dateStr) {
  const daysSinceFriday = (dowOf(dateStr) - 5 + 7) % 7;
  return addDays(dateStr, -daysSinceFriday);
}

// Qué fechas sincronizar en este tick (ver auditoría "LYNX — Problema 1"):
// TODA la semana operativa actual (viernes..hoy, nunca más allá de hoy) en
// cada tick — esto es lo que hace que una reasignación tardía (ej. un
// envío del viernes que LightData actualiza el lunes) vuelva a entrar
// automáticamente, sin reconstrucción manual. "reconcileUntilHour" ahora
// gobierna el borde viernes->jueves: antes de esa hora (por defecto 3am
// AR) se agrega también el jueves de la semana YA CERRADA que recién
// terminó, para no abandonar de golpe un pendiente del último día de la
// semana anterior apenas cruza la medianoche del viernes.
function datesToSync(now = new Date(), reconcileUntilHour = DEFAULT_RECONCILE_UNTIL_HOUR) {
  const today = todayInTZ(now);
  const hour = hourInTZ(now);
  const dates = new Set();

  let cursor = fridayOfWeek(today);
  while (cursor <= today) {
    dates.add(cursor);
    cursor = addDays(cursor, 1);
  }

  if (hour < reconcileUntilHour) {
    dates.add(addDays(today, -1));
  }

  return [...dates].sort();
}

// Ventana del hot path SIMPLIFICADA (ver "LYNX — Validación integral
// pre-deploy", 2026-10-07): reemplaza el loop día-por-día de
// datesToSync() dentro de startLightdataJob. UNA sola llamada por tick,
// rango móvil [hoy-14, hoy] — cubre de sobra tanto la semana operativa
// actual (nunca más de 7 días) como el caso que motivó datesToSync
// (reasignaciones tardías tras el cierre de una semana) y buena parte de
// lo que cubría lightdata-historico (hoy-14), sin el segundo scheduler.
// `daysBack=14` no es arbitrario: coincide con HISTORICAL_MAX_DAYS_BACK,
// el mismo alcance que ya se usaba (y que ya se probó empíricamente sin
// 429 en una sola request de 13 días, ver historicalWindow más abajo).
// datesToSync/windowFor NO se tocan ni se eliminan: siguen siendo la
// base de reconstructCurrentWeek.js (reconstrucción manual, nunca
// automática) y quedan disponibles para diagnóstico/tests.
const DEFAULT_HOT_PATH_DAYS_BACK = HISTORICAL_MAX_DAYS_BACK;

function hotPathWindow(now = new Date(), daysBack = DEFAULT_HOT_PATH_DAYS_BACK) {
  const today = todayInTZ(now);
  const fromDate = addDays(today, -daysBack);
  return {
    fromDate,
    toDate: today,
    fechaDesde: `${fromDate} 00:00:00`,
    fechaHasta: `${today} 23:59:59`,
  };
}

// Advisory lock de Postgres: protege contra dos INSTANCIAS del backend
// corriendo el mismo tick a la vez (el flag `running` en memoria de más
// abajo solo protege dentro de UN proceso). No agrega infraestructura
// nueva — es una sola llamada SQL sobre la misma DB que ya se usa para
// todo lo demás. pg_try_advisory_lock nunca bloquea: si otra instancia ya
// tiene el lock, devuelve false al instante y este tick se saltea entero
// (se reintenta en el próximo, 5 minutos después).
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

function startLightdataJob({
  pool,
  intervalMs = DEFAULT_INTERVAL_MS,
  daysBack = DEFAULT_HOT_PATH_DAYS_BACK,
  log = console,
  // Solo para tests: evita el run() automático al construir el job, así se
  // puede invocar run(now) explícitamente con una fecha controlada sin que
  // la corrida de arranque (con la fecha real) tome el guard `running` primero.
  runOnStart = true,
} = {}) {
  let running = false;

  // UNA sola llamada por tick (ver "LYNX — Validación integral pre-
  // deploy", 2026-10-07): antes acá había un loop día-por-día sobre
  // datesToSync() -- hasta 7 requests HTTP seguidas a Lightdata en el
  // mismo tick, la causa confirmada (con datos reales de
  // legacy.lightdata_sync_runs) de los HTTP 429 observados: la ráfaga
  // alcanzaba el límite de 10 req/min de Lightdata (compartido con
  // producción, mismo LIGHTDATA_API_TOKEN), no el volumen total del día.
  // Ahora: hotPathWindow(now) arma [hoy-14, hoy] y se pide en una sola
  // request -- mismo runSync()/upsertPollerBatch de siempre (sin
  // cambios), mismo trigger de History (sin cambios), solo cambia CUÁNTAS
  // requests hace este job por tick: de hasta 7 a exactamente 1.
  async function run(now = new Date()) {
    if (running) return null;
    running = true;
    try {
      const { locked, result } = await withAdvisoryLock(pool, LOCK_KEY, async () => {
        const { fromDate, toDate, fechaDesde, fechaHasta } = hotPathWindow(now, daysBack);
        try {
          const r = await service.runSync(pool, { fechaDesde, fechaHasta });
          log.log(
            `[lightdata] ${fromDate}..${toDate}: recibidos=${r.received} insertados=${r.inserted} actualizados=${r.updated} sin_cambios=${r.unchanged} salteados=${r.skipped} (${r.durationMs}ms)`
          );
          return { fromDate, toDate, ...r };
        } catch (err) {
          // retryAfterSeconds (si Lightdata lo mandó en un 429, ver
          // lightdataClient.js) queda en err.message -- visible en
          // legacy.lightdata_sync_runs.error vía finishSyncRunFailure
          // (dentro de runSync). Deliberadamente SIN retry acá: el
          // próximo tick normal (5') ya reintenta esta misma ventana.
          log.error(`[lightdata] ${fromDate}..${toDate}: sync falló — ${err.message}`);
          return { fromDate, toDate, error: err.message };
        }
      });

      if (!locked) {
        log.log("[lightdata] tick salteado: otra instancia ya está sincronizando (advisory lock)");
        return null;
      }
      return result;
    } catch (err) {
      // No debería llegar acá (runSync ya atrapa sus propios errores), pero
      // un tick nunca puede tumbar el proceso pase lo que pase.
      log.error("[lightdata] error inesperado en el job:", err);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => run(), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  if (runOnStart) run();

  return { stop: () => clearInterval(timer), run, hotPathWindow, datesToSync, todayInTZ, hourInTZ };
}

// Segundo job, independiente del de arriba (ver comentario junto a
// HISTORICAL_MIN_DAYS_BACK): mismo patrón exacto (guard `running` en
// memoria + advisory lock de Postgres + timer.unref() + un solo log por
// corrida), pero con su propio intervalo (mucho más lento) y su propia
// clave de lock, sincronizando la ventana ancha [hoy-14, hoy-2] en UNA
// sola llamada a runSync en vez de una fecha por día.
function startHistoricalReconciliationJob({
  pool,
  intervalMs = DEFAULT_HISTORICAL_INTERVAL_MS,
  log = console,
  // Solo para tests: mismo motivo que en startLightdataJob.
  runOnStart = true,
} = {}) {
  let running = false;

  async function run(now = new Date()) {
    if (running) return null;
    running = true;
    try {
      const { locked, result } = await withAdvisoryLock(pool, HISTORICAL_LOCK_KEY, async () => {
        const { fromDate, toDate, fechaDesde, fechaHasta } = historicalWindow(now);
        try {
          // source explícito (ver "LYNX — Historial Operativo", punto 2.2):
          // nunca autoritativo para un cierre Same Day ya pasado — ver
          // enviosEstadoHistorial.repository.js.
          const r = await service.runSync(pool, { fechaDesde, fechaHasta, source: "historical_reconciliation" });
          log.log(
            `[lightdata-historico] ${fromDate}..${toDate}: recibidos=${r.received} insertados=${r.inserted} actualizados=${r.updated} sin_cambios=${r.unchanged} salteados=${r.skipped} (${r.durationMs}ms)`
          );
          return { fromDate, toDate, ...r };
        } catch (err) {
          log.error(`[lightdata-historico] ${fromDate}..${toDate}: sync falló — ${err.message}`);
          return { fromDate, toDate, error: err.message };
        }
      });

      if (!locked) {
        log.log("[lightdata-historico] tick salteado: otra instancia ya está sincronizando (advisory lock)");
        return null;
      }
      return result;
    } catch (err) {
      // Mismo resguardo que startLightdataJob: un tick nunca tumba el proceso.
      log.error("[lightdata-historico] error inesperado en el job:", err);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => run(), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  if (runOnStart) run();

  return { stop: () => clearInterval(timer), run, historicalWindow };
}

module.exports = {
  startLightdataJob,
  datesToSync,
  todayInTZ,
  hourInTZ,
  addDays,
  dowOf,
  fridayOfWeek,
  windowFor,
  withAdvisoryLock,
  LOCK_KEY,
  TZ,
  startHistoricalReconciliationJob,
  historicalWindow,
  HISTORICAL_LOCK_KEY,
  DEFAULT_HISTORICAL_INTERVAL_MS,
  isPollerEnabled,
  isHistoricalReconciliationEnabled,
  HISTORICAL_MIN_DAYS_BACK,
  HISTORICAL_MAX_DAYS_BACK,
  hotPathWindow,
  DEFAULT_HOT_PATH_DAYS_BACK,
};
