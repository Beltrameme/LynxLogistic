// Settlement Adjustments (ver informe "LYNX — Ajustes manuales sobre
// semanas cerradas"): capa de correcciones POR ENCIMA de los snapshots
// inmutables — nunca los reescribe. "Vigente" para (entity, field,
// scope_date) es siempre la fila más reciente en settlement_adjustments
// (append-only, ver repository). La liquidación mostrada/exportada de una
// semana cerrada es SIEMPRE Snapshot + Ajustes — nunca el snapshot solo.
//
// Genérico por entity_type (DRIVER/STORE) en la tabla y el repository;
// hoy solo hay orquestación del lado Driver acá (insertDriverAdjustment/
// applyToDriverDays). Cuando se necesite Store, se agrega
// insertStoreAdjustment/applyToStoreDeliveries reutilizando exactamente
// el mismo repository — nunca una segunda tabla ni un segundo criterio de
// "vigente".
const { pool } = require("../../config/database");
const repository = require("./settlementAdjustments.repository");
const settlementPeriod = require("./settlementPeriod.service");
const driverRepo = require("../driverLiquidaciones/driverLiquidaciones.repository");
const dailyPerformance = require("../driverLiquidaciones/driverDailyPerformance.service");
const { formatDateKey } = require("../performance/performance.periods");
const { PRICING_STATUS } = require("../liquidaciones/pricing.service");

const ELITE_OVERRIDE_VALUES = new Set(["AUTOMATICO", "GANADO", "PERDIDO"]);

function scopeDateKey(rawScopeDate) {
  if (rawScopeDate === null || rawScopeDate === undefined) return null;
  return rawScopeDate instanceof Date ? formatDateKey(rawScopeDate) : String(rawScopeDate).slice(0, 10);
}

// Crea UN ajuste de Driver — siempre append-only (nunca actualiza el
// anterior). Válido únicamente sobre un período ya CLOSED (guard inverso al
// de los overrides normales, que exigen período OPEN — ver
// driverLiquidaciones.service.js/setDriverDeliveryOverride).
async function insertDriverAdjustment({ driverId, periodKey, field, scopeDate, newValue, reason, actorId }) {
  if (!field || (field !== "VEHICULO" && field !== "ELITE_OVERRIDE")) {
    return { ok: false, error: "FIELD_INVALIDO" };
  }
  const trimmedReason = String(reason || "").trim();
  if (!trimmedReason) {
    return { ok: false, error: "MOTIVO_REQUERIDO" };
  }

  const periodRow = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  if (!periodRow) return { ok: false, error: "PERIODO_NO_ENCONTRADO" };
  if (periodRow.status !== "CLOSED") {
    return { ok: false, error: "PERIOD_NOT_CLOSED" };
  }

  const driver = await driverRepo.fetchDriverById(driverId);
  if (!driver) return { ok: false, error: "DRIVER_NOT_FOUND" };

  const active = await repository.fetchActiveAdjustments("DRIVER", driverId, periodRow.period_key);
  const resolvedNewValue = String(newValue || "").trim();

  if (field === "VEHICULO") {
    const tariffRows = await driverRepo.fetchDriverTariffs();
    const match = tariffRows.find((t) => t.name === resolvedNewValue);
    if (!match) return { ok: false, error: "TARIFA_INVALIDA" };

    const previous = active.find((a) => a.field === "VEHICULO" && scopeDateKey(a.scope_date) === null);
    let previousValue;
    if (previous) {
      previousValue = previous.new_value;
    } else {
      const currentTariff = driver.tarifa_id ? tariffRows.find((t) => String(t.id) === String(driver.tarifa_id)) : null;
      previousValue = currentTariff ? currentTariff.name : "SIN_TARIFA";
    }

    const inserted = await repository.insertAdjustment({
      entityType: "DRIVER",
      entityId: driverId,
      periodKey: periodRow.period_key,
      field: "VEHICULO",
      scopeDate: null,
      previousValue,
      newValue: resolvedNewValue,
      reason: trimmedReason,
      actorId,
    });
    return { ok: true, adjustment: inserted, periodKey: periodRow.period_key };
  }

  // ELITE_OVERRIDE — siempre por día (ver informe, confirmado con el usuario).
  if (!ELITE_OVERRIDE_VALUES.has(resolvedNewValue)) {
    return { ok: false, error: "VALOR_INVALIDO" };
  }
  const resolvedScopeDate = scopeDateKey(scopeDate);
  if (!resolvedScopeDate) return { ok: false, error: "FECHA_REQUERIDA" };
  if (resolvedScopeDate < periodRow.starts_on || resolvedScopeDate > periodRow.ends_on) {
    return { ok: false, error: "FECHA_FUERA_DE_RANGO" };
  }

  const previous = active.find((a) => a.field === "ELITE_OVERRIDE" && scopeDateKey(a.scope_date) === resolvedScopeDate);
  const previousValue = previous ? previous.new_value : "AUTOMATICO";

  const inserted = await repository.insertAdjustment({
    entityType: "DRIVER",
    entityId: driverId,
    periodKey: periodRow.period_key,
    field: "ELITE_OVERRIDE",
    scopeDate: resolvedScopeDate,
    previousValue,
    newValue: resolvedNewValue,
    reason: trimmedReason,
    actorId,
  });
  return { ok: true, adjustment: inserted, periodKey: periodRow.period_key };
}

// Historial completo (Caso 3 del informe) — usuario/fecha/campo/valor
// anterior/valor nuevo/motivo, más reciente primero. Genérico por
// entity_type, ya utilizable para Store el día que haga falta.
async function getAdjustmentHistory(entityType, entityId, periodKey) {
  const rows = await repository.fetchAdjustmentHistory(entityType, entityId, periodKey);
  return rows.map((r) => ({
    id: r.id,
    field: r.field,
    scopeDate: scopeDateKey(r.scope_date),
    previousValue: r.previous_value,
    newValue: r.new_value,
    reason: r.reason,
    createdAt: r.created_at,
    createdBy: {
      id: r.created_by,
      username: r.created_by_username,
      name: [r.created_by_first_name, r.created_by_last_name].filter(Boolean).join(" ").trim() || null,
    },
  }));
}

// Ajustes vigentes de UN Driver en un período, en la forma que consume el
// frontend (banner ⚠ + precarga del formulario) — ver
// driverLiquidaciones.service.js/getDriverDetail.
async function getDriverAdjustmentsSummary(driverId, periodKey) {
  const active = await repository.fetchActiveAdjustments("DRIVER", driverId, periodKey);
  const vehiculo = active.find((a) => a.field === "VEHICULO" && a.new_value !== "AUTOMATICO") || null;
  const eliteByDay = {};
  for (const a of active) {
    if (a.field !== "ELITE_OVERRIDE" || a.new_value === "AUTOMATICO") continue;
    const dateKey = scopeDateKey(a.scope_date);
    if (dateKey) eliteByDay[dateKey] = { direction: a.new_value, reason: a.reason, updatedAt: a.created_at };
  }
  const hasAny = Boolean(vehiculo) || Object.keys(eliteByDay).length > 0;
  return {
    hasAny,
    vehiculo: vehiculo ? { value: vehiculo.new_value, reason: vehiculo.reason, updatedAt: vehiculo.created_at } : null,
    eliteByDay,
  };
}

// Fuerza el resultado Elite de un DÍA ya calculado (frozen o recién
// re-tarifado por un ajuste de Vehículo) para UN Driver.
//
// BUG encontrado en auditoría ("LYNX — Auditoría: Premio Elite manual no
// funciona"): esta función filtraba antes por `!r.elite_eligible` — es
// decir, ignoraba por completo cualquier envío que el cálculo automático
// nunca hubiera considerado elegible (p.ej. entregado después de las
// 21:00, o al día siguiente: elite_status="NOT_ELIGIBLE"). El INSERT en
// settlement_adjustments se hacía bien, la transacción comiteaba bien, la
// lectura posterior volvía a aplicar el ajuste bien — pero para un envío
// NOT_ELIGIBLE, applyEliteOverrideToDay literalmente nunca lo tocaba, así
// que el resultado leído quedaba idéntico al de antes. Confirmado con
// datos reales: ~8.8% de los envíos del snapshot actual son
// NOT_ELIGIBLE, y hay días enteros 100% NOT_ELIGIBLE — para esos días, el
// botón era un no-op invisible de punta a punta, tanto en el ajuste
// individual como en las Acciones Masivas (ambos pasan por acá).
//
// El criterio correcto para "¿esta fila puede recibir un Premio forzado
// por un admin?" nunca fue elite_eligible (esa es la elegibilidad
// AUTOMÁTICA, la que el override existe justamente para poder anular) —
// es pricing_status === PRICED (hay un base_price real sobre el que sumar
// el bonus) y no ser Turbo (Turbo no participa de Premio Elite, ver
// informe "LYNX — Ajustes finales de Liquidaciones + Auditoría de
// Performance", Parte 1 — un admin no puede forzarlo tampoco). Con este
// criterio, LOST/AWARDED (que siempre fueron PRICED y no-Turbo) se
// comportan exactamente igual que antes; NOT_ELIGIBLE PRICED ahora sí
// responde al override; UNPRICED y TURBO siguen (correctamente) sin verse
// afectados.
function applyEliteOverrideToDay(rows, driverId, direction, reason, tariffById) {
  return rows.map((r) => {
    if (String(r.driver_id) !== String(driverId)) return r;
    if (r.pricing_status !== PRICING_STATUS.PRICED || r.is_turbo) return r;
    const basePrice = r.base_price !== null && r.base_price !== undefined ? Number(r.base_price) : null;
    if (direction === "GANADO") {
      const tariff = r.tariff_id ? tariffById.get(String(r.tariff_id)) : null;
      const bonus = tariff?.premio_elite !== null && tariff?.premio_elite !== undefined ? Number(tariff.premio_elite) : 0;
      return {
        ...r,
        elite_awarded: true,
        elite_bonus: bonus,
        elite_status: "AWARDED",
        elite_reason: null,
        // Ver auditoría "LYNX — Aura Flex / Elite individual vs pérdida
        // global": deriveDayEliteVerdict ahora lee elite_day_status/
        // elite_day_reason en vez de adivinar desde una fila LOST al azar
        // — un ajuste manual tiene que mantener estos campos consistentes
        // con lo que fuerza, igual que ya hacía con elite_status/reason.
        elite_day_status: null,
        elite_day_reason: null,
        elite_is_causante: false,
        final_price: basePrice !== null ? Math.round((basePrice + bonus) * 100) / 100 : null,
      };
    }
    // PERDIDO: un ajuste manual anula el día ENTERO sin señalar un envío
    // puntual como causante — elite_is_causante queda false para todos,
    // así la UI/Excel los muestra como "individualmente exitosos, premio
    // anulado" en vez de inventar un causante que el admin nunca eligió.
    return {
      ...r,
      elite_awarded: false,
      elite_bonus: 0,
      elite_status: "LOST",
      elite_reason: `Premio perdido — Ajuste manual: ${reason}`,
      elite_day_status: "PERDIDO",
      elite_day_reason: `Ajuste manual: ${reason}`,
      elite_is_causante: false,
      final_price: basePrice,
    };
  });
}

// El fold "Snapshot + Ajustes = Liquidación Final" (Caso 7 del informe):
// aplicado adentro de fetchDaysForRequestedPeriod, ANTES de que
// getDriverDetail/getDriversSummary/getDriversWithDetails agrupen por
// Driver — así Excel individual, ZIP masivo, Dashboard y la API quedan
// cubiertos de una sola vez, sin tocar esos consumidores. Solo se llama
// para períodos ya CLOSED (ver el guard en el propio call site) — un
// período abierto nunca tiene ajustes posibles.
async function applyToDriverDays(days, periodKey, fromKey, toKey) {
  const active = await repository.fetchActiveAdjustmentsForPeriod("DRIVER", periodKey);
  if (active.length === 0) return days;

  const byDriver = new Map();
  for (const row of active) {
    if (row.new_value === "AUTOMATICO") continue; // sin efecto, nada que aplicar
    const key = String(row.entity_id);
    if (!byDriver.has(key)) byDriver.set(key, { vehiculo: null, eliteByDate: new Map() });
    const bucket = byDriver.get(key);
    if (row.field === "VEHICULO") {
      bucket.vehiculo = row;
    } else if (row.field === "ELITE_OVERRIDE") {
      const dateKey = scopeDateKey(row.scope_date);
      if (dateKey) bucket.eliteByDate.set(dateKey, row);
    }
  }
  for (const [key, bucket] of byDriver) {
    if (!bucket.vehiculo && bucket.eliteByDate.size === 0) byDriver.delete(key);
  }
  if (byDriver.size === 0) return days;

  const tariffRows = await driverRepo.fetchDriverTariffs();
  const tariffByName = new Map(tariffRows.map((t) => [t.name, t]));
  const tariffById = new Map(tariffRows.map((t) => [String(t.id), t]));

  // Recomputa (en memoria, nunca escribe driver_daily_snapshot) TODAS las
  // filas de TODOS los Drivers con un ajuste de Vehículo vigente EN UNA
  // SOLA pasada (ver informe "LYNX — Ajustes finales de Liquidaciones +
  // Auditoría de Performance", hallazgo de performance: antes era una
  // carga de contexto/ventana de envíos POR DRIVER), agrupadas por día
  // para reemplazar sus filas originales día por día más abajo.
  const overrideTariffIdByDriverId = new Map();
  for (const [driverId, bucket] of byDriver) {
    if (!bucket.vehiculo) continue;
    const targetTariff = tariffByName.get(bucket.vehiculo.new_value);
    if (!targetTariff) continue; // tarifa ya no existe — se ignora el ajuste, nunca rompe la lectura
    overrideTariffIdByDriverId.set(driverId, targetTariff.id);
  }
  const recomputedRowsByDriverId = overrideTariffIdByDriverId.size
    ? await dailyPerformance.recomputeDriverRowsWithTariffOverride(overrideTariffIdByDriverId, fromKey, toKey)
    : new Map();

  const recomputedByDriverAndDay = new Map();
  for (const [driverId, rows] of recomputedRowsByDriverId) {
    const byDay = new Map();
    for (const r of rows) {
      if (!byDay.has(r.fecha)) byDay.set(r.fecha, []);
      byDay.get(r.fecha).push(r);
    }
    recomputedByDriverAndDay.set(driverId, byDay);
  }

  return days.map((day) => {
    let rows = day.rows;
    let touched = false;
    for (const [driverId, bucket] of byDriver) {
      const dayRecompute = recomputedByDriverAndDay.get(driverId)?.get(day.dateKey);
      if (dayRecompute) {
        rows = [...rows.filter((r) => String(r.driver_id) !== driverId), ...dayRecompute];
        touched = true;
      }
      const eliteRow = bucket.eliteByDate.get(day.dateKey);
      if (eliteRow) {
        rows = applyEliteOverrideToDay(rows, driverId, eliteRow.new_value, eliteRow.reason, tariffById);
        touched = true;
      }
    }
    return touched ? { ...day, rows } : day;
  });
}

// Acciones Masivas de Premio Elite (ver informe "LYNX — Agregar acciones
// masivas de Premio Elite"): NO es un mecanismo nuevo — recorre todos los
// Drivers con actividad en el alcance pedido y les aplica, uno por uno,
// EXACTAMENTE insertDriverAdjustment (la misma función que ya usa el ajuste
// individual, sin tocarla) con field="ELITE_OVERRIDE". "Semana completa" =
// un ajuste por cada día del período, por cada Driver con actividad ese
// día (varias filas append-only, mismo criterio de siempre — nunca una
// fila "semana completa" nueva, ELITE_OVERRIDE siempre fue por día). "Un
// día" = un ajuste por Driver con actividad ESE día. El motivo se
// prefija "[Acción masiva]" para que el historial individual de cada
// Driver deje claro que ese ajuste puntual vino de acá.
async function applyBulkDriverEliteOverride({ periodKey, scopeDate, direction, reason, actorId }) {
  if (!ELITE_OVERRIDE_VALUES.has(direction) || direction === "AUTOMATICO") {
    return { ok: false, error: "VALOR_INVALIDO" };
  }
  const trimmedReason = String(reason || "").trim();
  if (!trimmedReason) return { ok: false, error: "MOTIVO_REQUERIDO" };

  const periodRow = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  if (!periodRow) return { ok: false, error: "PERIODO_NO_ENCONTRADO" };
  if (periodRow.status !== "CLOSED") return { ok: false, error: "PERIOD_NOT_CLOSED" };

  const resolvedScopeDate = scopeDate ? scopeDateKey(scopeDate) : null;
  if (resolvedScopeDate && (resolvedScopeDate < periodRow.starts_on || resolvedScopeDate > periodRow.ends_on)) {
    return { ok: false, error: "FECHA_FUERA_DE_RANGO" };
  }

  const days = await dailyPerformance.getRangeRows(pool, periodRow.starts_on, periodRow.ends_on);
  const targetDays = resolvedScopeDate ? days.filter((d) => d.dateKey === resolvedScopeDate) : days;

  const bulkReason = `[Acción masiva] ${trimmedReason}`;
  // (driverId, dateKey) por cada combinación con actividad en el alcance —
  // cada uno se aplica con la MISMA insertDriverAdjustment de siempre, sin
  // tocarla. Medido con datos reales: 89 Drivers en un solo día,
  // secuencial, tardaba más de un minuto — se procesa en tandas
  // concurrentes (BATCH_SIZE) para que un botón de admin no quede
  // colgado varios minutos en una semana con muchos Drivers; no cambia
  // QUÉ se hace, solo CUÁNDO se dispara cada llamada.
  const BATCH_SIZE = 10;
  const jobs = [];
  for (const day of targetDays) {
    const driverIds = [...new Set(day.rows.map((r) => String(r.driver_id)))];
    for (const driverId of driverIds) {
      jobs.push({ driverId, dateKey: day.dateKey });
    }
  }

  const results = [];
  for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
    const batch = jobs.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(({ driverId, dateKey }) =>
        insertDriverAdjustment({
          driverId: Number(driverId),
          periodKey: periodRow.period_key,
          field: "ELITE_OVERRIDE",
          scopeDate: dateKey,
          newValue: direction,
          reason: bulkReason,
          actorId,
        }).then((result) => ({ driverId, dateKey, ok: result.ok, error: result.error }))
      )
    );
    results.push(...batchResults);
  }

  const appliedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - appliedCount;
  return { ok: true, periodKey: periodRow.period_key, scope: resolvedScopeDate ? "DAY" : "WEEK", appliedCount, failedCount, results };
}

module.exports = {
  insertDriverAdjustment,
  getAdjustmentHistory,
  getDriverAdjustmentsSummary,
  applyToDriverDays,
  applyBulkDriverEliteOverride,
};
