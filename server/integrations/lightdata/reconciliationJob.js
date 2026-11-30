// Conciliación DIARIA Legacy -> Current (TRANSITORIO). Nico (20-oct):
// «validemos el resultado con una conciliación diaria por identificadores,
// no solamente por cantidad de envíos».
//
// Una vez por día, pasada la hora LIGHTDATA_RECONCILIATION_HOUR (6 por
// defecto, Buenos Aires), concilia el día operativo anterior y guarda el
// resultado en lightdata_reconciliation_runs: totales por categoría y, envío
// por envío, los que no están bien (faltantes y duplicados). Si hay alguno,
// lo deja en el log de errores, que es el único que el servidor guarda.
// LIGHTDATA_RECONCILIATION_JOB=false lo apaga.

const reconciliation = require("./reconciliation");

const LOCK_KEY = "lightdata_reconciliation_daily";
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_HOUR = 6;
const TZ = "America/Argentina/Buenos_Aires";

function hourOf(env = process.env) {
  const n = Number(env.LIGHTDATA_RECONCILIATION_HOUR);
  return Number.isInteger(n) && n >= 0 && n <= 23 && String(env.LIGHTDATA_RECONCILIATION_HOUR ?? "").trim() !== "" ? n : DEFAULT_HOUR;
}

function isEnabled(env = process.env) {
  return String(env.LIGHTDATA_RECONCILIATION_JOB ?? "").trim().toLowerCase() !== "false";
}

// Fecha (YYYY-MM-DD) y hora de Buenos Aires para un instante.
function arParts(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

// Rango [00:00, 24:00) de un día de Buenos Aires (sin horario de verano).
function dayRange(day) {
  const from = new Date(`${day}T00:00:00-03:00`);
  return { from, to: new Date(from.getTime() + 24 * 60 * 60 * 1000) };
}

// El día que toca conciliar a esta hora, o null si todavía no es la hora.
function dueDay(now, hour = DEFAULT_HOUR) {
  const { day, hour: h } = arParts(now);
  if (h < hour) return null;
  return arParts(new Date(dayRange(day).from.getTime() - 12 * 60 * 60 * 1000)).day;
}

function summarize(report) {
  const categories = Object.fromEntries(report.categories.filter((c) => c.count).map((c) => [c.code, c.count]));
  const missingRows = report.rows.filter((r) => r.missing).map((r) => ({
    did: r.did, tienda: r.tienda ?? null, cliente: r.cliente ?? null, origen: r.origen ?? null,
    category: r.category, decision: r.decision ?? null,
  }));
  return { categories, missingRows };
}

// Concilia `day` y lo guarda. Si ya estaba guardado no hace nada (dos
// instancias de la API, o un reinicio, no lo repiten).
async function runDay(db, day) {
  const done = await db.query(`SELECT 1 FROM public.lightdata_reconciliation_runs WHERE day = $1::date`, [day]);
  if (done.rows.length) return { day, ran: false };
  const { from, to } = dayRange(day);
  const report = await reconciliation.reconcile(db, { from, to });
  const { categories, missingRows } = summarize(report);
  const ins = await db.query(
    `INSERT INTO public.lightdata_reconciliation_runs (day, range_from, range_to, total, missing, categories, missing_rows)
     VALUES ($1::date, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
     ON CONFLICT (day) DO NOTHING`,
    [day, from, to, report.total, report.missing, JSON.stringify(categories), JSON.stringify(missingRows)]
  );
  return { day, ran: ins.rowCount > 0, total: report.total, missing: report.missing, categories };
}

async function withAdvisoryLock(pool, key, fn) {
  const lockClient = await pool.connect();
  try {
    const { rows } = await lockClient.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [key]);
    if (!rows[0].locked) return { locked: false };
    try {
      return { locked: true, result: await fn() };
    } finally {
      await lockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    }
  } finally {
    lockClient.release();
  }
}

function startReconciliationJob({ pool, intervalMs = DEFAULT_INTERVAL_MS, log = console, env = process.env } = {}) {
  const hour = hourOf(env);
  let running = false;
  async function run(now = new Date()) {
    if (running) return null;
    const day = dueDay(now, hour);
    if (!day) return null;
    running = true;
    try {
      const { locked, result } = await withAdvisoryLock(pool, LOCK_KEY, () => runDay(pool, day));
      if (locked && result?.ran) {
        const line = `[lightdata→current] conciliación ${day}: ${result.total} envíos, ${result.missing} con problema ${JSON.stringify(result.categories)}`;
        if (result.missing) log.error(line); else log.log(line);
      }
      return result ?? null;
    } catch (err) {
      log.error(`[lightdata→current] la conciliación diaria falló: ${err.message}`);
      return null;
    } finally {
      running = false;
    }
  }
  const first = setTimeout(run, 60_000); // si la API arranca pasada la hora, no espera media hora
  const timer = setInterval(run, intervalMs);
  return { run, stop: () => { clearTimeout(first); clearInterval(timer); } };
}

module.exports = { startReconciliationJob, runDay, dueDay, dayRange, arParts, hourOf, isEnabled, summarize, LOCK_KEY };
