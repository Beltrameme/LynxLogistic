// Congelado de una semana al cerrarse (ver informe "LYNX — Mejoras
// Frontend + Auditoría del ciclo semanal de Liquidaciones", Parte 2,
// hallazgo de solo-lectura): el pricing de Clientes/Choferes es 100% en
// vivo (recalcula tarifa/descuento/CP-tier ACTUALES en cada request) — eso
// es lo correcto para el período OPEN, pero significa que editar una
// tarifa, un descuento o un CP hoy todavía altera los totales de una
// semana YA CERRADA, porque nada frenaba ese recálculo. Para que "solo
// lectura" sea una garantía real (no solo "no se puede tocar el override"),
// se congela el resultado YA CALCULADO de cada envío — Store y Driver, las
// dos pasadas de pricing.service.js — en el instante exacto de la
// transición OPEN->CLOSED (ver el hook en settlementPeriod.service.js).
// Una vez escrito, JAMÁS se sobreescribe (ON CONFLICT DO NOTHING): mejor
// reintentar completo la próxima vez que mezclar dos pasadas distintas.
const { fetchEnviosForPeriod } = require("./enviosWindow.service");
const liquidacionesRepo = require("./liquidaciones.repository");
const operationalCorrectionRepo = require("./deliveryOperationalCorrection.repository");
const driverRepository = require("../driverLiquidaciones/driverLiquidaciones.repository");
const { buildPricingContext, priceDelivery } = require("./pricing.service");

// Mismo mecanismo que liquidaciones.service.js/loadDriverNamesByUsername
// (duplicado a propósito, no importado: esta función de snapshot está
// pensada para no depender de nada fuera de este archivo + sus
// repositorios, ver comentario de arriba "no debería notar la
// diferencia"). Resolución de presentación únicamente — nunca cambia el
// matching real de cadete->driver_id.
async function loadDriverNamesByUsername() {
  const [drivers, aliases] = await Promise.all([
    driverRepository.fetchDrivers(),
    driverRepository.fetchDriverAliases(),
  ]);
  const nameById = new Map();
  for (const d of drivers) {
    const name = [d.first_name, d.last_name].filter(Boolean).join(" ").trim() || null;
    if (name) nameById.set(String(d.id), name);
  }
  const byUsername = new Map();
  for (const d of drivers) {
    if (d.lightdata_username && nameById.has(String(d.id))) {
      byUsername.set(String(d.lightdata_username).trim().toLowerCase(), nameById.get(String(d.id)));
    }
  }
  for (const a of aliases) {
    if (a.lightdata_username && nameById.has(String(a.driver_id))) {
      byUsername.set(String(a.lightdata_username).trim().toLowerCase(), nameById.get(String(a.driver_id)));
    }
  }
  return byUsername;
}

async function loadStorePricingContext() {
  const [storeMapRows, storeRows, tariffRows, postalCodeRows, financialConfigRows, overrideRows, operationalCorrectionRows, polygonRows] = await Promise.all([
    liquidacionesRepo.fetchStoreMap(),
    liquidacionesRepo.fetchStores(),
    liquidacionesRepo.fetchStoreTariffs(),
    liquidacionesRepo.fetchTariffPostalCodes(),
    liquidacionesRepo.fetchFinancialConfig(),
    liquidacionesRepo.fetchOverrides(),
    operationalCorrectionRepo.fetchOperationalCorrections(),
    liquidacionesRepo.fetchTariffPolygons("STORE"),
  ]);
  return buildPricingContext({ storeMapRows, storeRows, tariffRows, postalCodeRows, financialConfigRows, overrideRows, operationalCorrectionRows, polygonRows });
}

// Lado Driver (ver informe "LYNX — Driver Daily Performance + Premios
// Elite"): YA NO se calcula acá — Settlement semanal nunca vuelve a
// calcular Premio Elite ni precio base, exclusivamente SUMA/lee lo que
// Driver Daily Performance ya congeló día por día (ver
// driverDailyPerformance.service.js). driver_priced (la columna) NUNCA se
// llena de datos reales por eso mismo — ver informe "LYNX — Ajustes
// finales de Liquidaciones + Auditoría de Performance", hallazgo de
// performance: se detectó que esto llamaba a getRangeRows() (una pasada
// completa de Driver Daily Performance) para armar un blob que
// getDriverSnapshot() expone pero que NINGÚN caller en todo el repo lee —
// puro trabajo + storage JSONB desperdiciado en cada cierre/primera
// lectura de un período (bloqueante en fetchPricedEnviosForRequestedPeriod,
// el lado Store). driverLiquidaciones.service.js/fetchDaysForRequestedPeriod
// ya llama getRangeRows por su cuenta para cualquier lectura del lado
// Driver (y el cron driverDailyFreezeJob.js lo congela proactivo cerca de
// las 23:30) — nada depende de que ESTA función también lo dispare.
// La columna queda en el schema (evita una migración) con un array vacío.

// Misma forma exacta que `priced` en fetchPricedEnviosForRequestedPeriod —
// el snapshot tiene que poder sustituir esa variable sin que el resto del
// pipeline (aggregateClientes, toDeliveryDetailRow, etc.) note la
// diferencia.
async function computeSnapshotRows(periodRow) {
  const [{ rows: inPeriod }, storeCtx, driverNames] = await Promise.all([
    fetchEnviosForPeriod({ fromKey: periodRow.starts_on, toKey: periodRow.ends_on, key: periodRow.period_key }),
    loadStorePricingContext(),
    loadDriverNamesByUsername(),
  ]);

  const storePriced = inPeriod.map((row) => ({
    ...priceDelivery(row, storeCtx),
    lightdata_id: row.lightdata_id,
    numero_tracking: row.numero_tracking,
    nombre_fantasia: row.nombre_fantasia,
    nombre_destinatario: row.nombre_destinatario,
    fecha_colecta: row.fecha_colecta,
    zonas_costos_lightdata: row.zonas_costos,
    estado: row.estado,
    // Solo-presentación (ver auditoría Fase 1.5 — Excel), misma forma que
    // `priced` en liquidaciones.service.js — semanas que se cierren DESPUÉS
    // de este cambio quedan con estos campos disponibles para su Excel;
    // semanas ya congeladas antes no los tienen (snapshot inmutable, nunca
    // se re-escribe) y el export los muestra vacíos para esos casos.
    fecha_estado: row.fecha_estado,
    localidad: row.localidad,
    metodo_envio: row.metodo_envio,
    cadete: row.cadete,
    driver_name: row.cadete ? driverNames.get(String(row.cadete).trim().toLowerCase()) || null : null,
  }));

  return { storePriced };
}

// Idempotente: si ya existe un snapshot para ese period_key, no hace nada
// — nunca se sobreescribe un congelado ya tomado. Nunca lanza: un fallo acá
// no puede tumbar la transición de período (ver getOrOpenCurrentPeriod);
// si algo sale mal, la próxima vez que alguien dispare la transición (o
// pida esa semana histórica) lo reintenta solo, porque la fila todavía no
// existe.
async function ensurePeriodSnapshot(pool, periodRow) {
  try {
    const existing = await pool.query(`SELECT 1 FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodRow.period_key]);
    if (existing.rows.length) return;

    const { storePriced } = await computeSnapshotRows(periodRow);

    await pool.query(
      `INSERT INTO public.settlement_period_snapshot (period_key, store_priced, driver_priced)
       VALUES ($1, $2, $3)
       ON CONFLICT (period_key) DO NOTHING`,
      [periodRow.period_key, JSON.stringify(storePriced), "[]"]
    );
  } catch (err) {
    console.error(`❌ No se pudo congelar el snapshot del período ${periodRow.period_key}:`, err);
  }
}

async function getStoreSnapshot(pool, periodKey) {
  const { rows } = await pool.query(`SELECT store_priced FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
  return rows[0]?.store_priced ?? null;
}

async function getDriverSnapshot(pool, periodKey) {
  const { rows } = await pool.query(`SELECT driver_priced FROM public.settlement_period_snapshot WHERE period_key = $1`, [periodKey]);
  return rows[0]?.driver_priced ?? null;
}

module.exports = { ensurePeriodSnapshot, getStoreSnapshot, getDriverSnapshot };
