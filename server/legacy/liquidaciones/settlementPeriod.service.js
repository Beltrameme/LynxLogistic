// Ciclo de vida GENÉRICO de una liquidación: abierta -> cerrada -> histórica
// (ver informe "Sprint Final — Cierre semanal de Liquidaciones", Parte 10).
// Nada acá sabe de Store, Driver, viernes ni jueves — la única pieza
// específica de Wyn es `defaultBoundsForNow`, que reutiliza
// performance.periods.js/resolvePeriod("current_week") tal cual (esa
// función YA es la definición 1:1 de "semana WYN", usada hace tiempo por
// DriverDeliveries/HomeDriver/Liquidaciones — nunca se duplica acá). Otra
// operación logística con otro ciclo (mensual, quincenal, lo que sea) usa
// este mismo servicio pasando su propio `boundsForNow`.
//
// Reglas:
//   - Un solo período OPEN a la vez, identificado por period_key = su
//     fecha de inicio ("YYYY-MM-DD").
//   - getOrOpenCurrentPeriod() es la ÚNICA puerta de entrada: se llama en
//     cada lectura/escritura que necesite "el período actual". Si el
//     calendario ya cruzó al siguiente período, lo crea y cierra
//     automáticamente cualquier OPEN anterior vencido, en la misma
//     transacción — la transición nunca depende de una acción manual ni de
//     un job corriendo en el momento exacto (self-healing ante cualquier
//     gap de tiempo en que el server estuvo abajo).
//   - Un envío es editable si y solo si su fecha_colecta cae dentro del
//     período actualmente OPEN — todo lo anterior es, por definición,
//     CLOSED (ver isDateWritable).
const { pool: defaultPool } = require("../../config/database");
const { resolvePeriod, parseFechaEstado } = require("../performance/performance.periods");
// Único acoplamiento a algo no-genérico de este archivo, y a propósito (ver
// informe "LYNX — Auditoría del ciclo semanal", Parte 2): al cerrar un
// período hay que congelar su cálculo YA HECHO antes de que cualquier
// cambio de tarifa/descuento/CP posterior lo altere — y eso tiene que pasar
// SIEMPRE, sin importar cuál de los tantos callers (Store, Driver, Caja,
// isDateWritable) fue el que disparó la transición. Centralizarlo acá es
// más simple y más seguro que pedirle a cada caller que se acuerde de
// pasar el hook — el día que haya un segundo consumidor real de este
// servicio, esto se vuelve un parámetro inyectable.
const settlementSnapshot = require("./settlementSnapshot.service");

function defaultBoundsForNow() {
  const { from, to } = resolvePeriod("current_week");
  return { startsOn: from, endsOn: to };
}

const PERIOD_FIELDS = `id, period_key, starts_on::text AS starts_on, ends_on::text AS ends_on, status, closed_at, created_at`;

// Idempotente y concurrency-safe: dos requests simultáneos al cruzar la
// medianoche del viernes pueden correr esto a la vez sin duplicar la fila
// (period_key es UNIQUE; ON CONFLICT DO NOTHING deja que el que llegó
// primero gane, el otro simplemente relee).
async function getOrOpenCurrentPeriod(pool = defaultPool, { boundsForNow = defaultBoundsForNow } = {}) {
  const { startsOn, endsOn } = boundsForNow();
  const client = await pool.connect();
  let closedPeriods = [];
  try {
    await client.query("BEGIN");
    const closedResult = await client.query(
      `UPDATE public.settlement_periods SET status = 'CLOSED', closed_at = NOW()
        WHERE status = 'OPEN' AND ends_on < $1::date
        RETURNING period_key, starts_on::text AS starts_on, ends_on::text AS ends_on`,
      [startsOn]
    );
    closedPeriods = closedResult.rows;
    await client.query(
      `INSERT INTO public.settlement_periods (period_key, starts_on, ends_on, status)
       VALUES ($1, $2, $3, 'OPEN')
       ON CONFLICT (period_key) DO NOTHING`,
      [startsOn, startsOn, endsOn]
    );
    const { rows } = await client.query(
      `SELECT ${PERIOD_FIELDS} FROM public.settlement_periods WHERE period_key = $1`,
      [startsOn]
    );
    await client.query("COMMIT");
    // Fuera de la transacción Y sin esperar (fire-and-forget) a propósito:
    // recorre potencialmente miles de envíos (dos pasadas de pricing
    // completas contra store_data/tariffs/drivers enteros) — ni puede
    // mantener la transacción de arriba abierta todo ese tiempo, ni puede
    // demorarle la respuesta a quien solo quería saber cuál es el período
    // actual. Si alguien pide esa semana como histórica antes de que esto
    // termine, el propio read path (fetchPricedEnviosForRequestedPeriod)
    // vuelve a llamar a ensurePeriodSnapshot, esta vez esperándolo — mismo
    // patrón self-healing que el resto de este servicio. Nunca rechaza
    // (ensurePeriodSnapshot atrapa todo adentro), el .catch es solo red de
    // seguridad.
    for (const closed of closedPeriods) {
      settlementSnapshot.ensurePeriodSnapshot(pool, closed).catch(() => {});
    }
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function getPeriodByKey(pool, periodKey) {
  const { rows } = await pool.query(`SELECT ${PERIOD_FIELDS} FROM public.settlement_periods WHERE period_key = $1`, [periodKey]);
  return rows[0] || null;
}

// Historial (ver informe, Parte 3): SOLO cerradas, más reciente primero.
async function listClosedPeriods(pool) {
  const { rows } = await pool.query(`SELECT ${PERIOD_FIELDS} FROM public.settlement_periods WHERE status = 'CLOSED' ORDER BY starts_on DESC`);
  return rows;
}

// Resuelve "el período que corresponde a este request": si viene periodKey
// explícito (?period=... — abrir una semana histórica), se busca esa fila
// tal cual (null si no existe, 404 responsabilidad del caller). Si no
// viene, es siempre el actual (se abre solo si hace falta).
async function resolveRequestedPeriod(pool, periodKey) {
  if (!periodKey) return getOrOpenCurrentPeriod(pool);
  return getPeriodByKey(pool, periodKey);
}

// ¿Se puede escribir (override, reporte) sobre un envío con esta
// fecha_colecta? Solo si cae dentro del período HOY abierto Y ese período
// todavía está OPEN — las dos condiciones, nunca solo el rango de fechas.
// En operación normal son equivalentes (getOrOpenCurrentPeriod garantiza
// que el período de "hoy" está OPEN), pero nunca hay que asumirlo: si por
// lo que sea el período de hoy quedó CLOSED (intervención manual, un bug
// en otro lado), esto tiene que seguir bloqueando la escritura.
async function isDateWritable(pool, fechaColectaRaw) {
  const current = await getOrOpenCurrentPeriod(pool);
  const parsed = parseFechaEstado(fechaColectaRaw);
  const dateKey = parsed?.dateKey ?? null;
  const inRange = dateKey !== null && dateKey >= current.starts_on && dateKey <= current.ends_on;
  const writable = inRange && current.status === "OPEN";
  return { writable, currentPeriod: current, dateKey };
}

module.exports = {
  getOrOpenCurrentPeriod,
  getPeriodByKey,
  listClosedPeriods,
  resolveRequestedPeriod,
  isDateWritable,
  defaultBoundsForNow,
};
