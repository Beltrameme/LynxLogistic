// Orquestación de Liquidaciones > Choferes: mismo período WYN que
// Liquidaciones > Clientes (ver liquidaciones.service.js), pero el
// pricing por envío YA NO se calcula acá — se lee de Driver Daily
// Performance (ver driverDailyPerformance.service.js), que congela cada
// día (incluido el Premio Elite) al cerrar. Este archivo solo agrupa/agrega
// lo que ese módulo ya calculó: por día (para las pestañas del detalle) y
// por Driver (para el listado y el resumen semanal). Sin Express acá.
const { pool } = require("../../config/database");
const repository = require("./driverLiquidaciones.repository");
const sharedRepository = require("../liquidaciones/liquidaciones.repository");
const operationalCorrectionRepo = require("../liquidaciones/deliveryOperationalCorrection.repository");
const { fetchEnviosForPeriod, periodMeta } = require("../liquidaciones/enviosWindow.service");
const settlementPeriod = require("../liquidaciones/settlementPeriod.service");
const dailyPerformance = require("./driverDailyPerformance.service");
const settlementAdjustments = require("../liquidaciones/settlementAdjustments.service");
const { buildDriverPricingContext, priceDeliveryForDriver, PRICING_STATUS, toCents, centsToMoney } = require("../liquidaciones/pricing.service");
const { weekdayLabelEs, parseFechaEstado } = require("../performance/performance.periods");
const { REASON } = require("./eliteDecision.service");

function money(n) {
  return Math.round(n * 100) / 100;
}

async function loadDriverPricingContext() {
  const [driverRows, tariffRows, postalCodeRows, overrideRows, aliasRows, operationalCorrectionRows, polygonRows] = await Promise.all([
    repository.fetchDrivers(),
    repository.fetchDriverTariffs(),
    sharedRepository.fetchTariffPostalCodes(),
    repository.fetchDriverOverrides(),
    repository.fetchDriverAliases(),
    operationalCorrectionRepo.fetchOperationalCorrections(),
    sharedRepository.fetchTariffPolygons("DRIVER"),
  ]);
  return buildDriverPricingContext({ driverRows, tariffRows, postalCodeRows, overrideRows, aliasRows, operationalCorrectionRows, polygonRows });
}

// Envíos cuyo cadete no resolvió a ningún Driver (ver pricing.service.js,
// UNMAPPED_DRIVER): informativo/operativo puro (qué cadetes todavía no
// están mapeados), nunca un dato financiero — por eso se calcula SIEMPRE en
// vivo, incluso para una semana ya cerrada (a diferencia del Premio Elite,
// acá no hay nada que "congelar": es un TODO de configuración, más útil
// actualizado que frozen). Independiente de Driver Daily Performance.
async function computeUnmapped(periodRow) {
  const [{ rows: inPeriod }, ctx] = await Promise.all([
    fetchEnviosForPeriod({ fromKey: periodRow.starts_on, toKey: periodRow.ends_on, key: periodRow.period_key }),
    loadDriverPricingContext(),
  ]);
  let deliveries = 0;
  const distinctCadetes = new Set();
  for (const row of inPeriod) {
    const priced = priceDeliveryForDriver(row, ctx);
    if (priced.status === PRICING_STATUS.UNMAPPED_DRIVER) {
      deliveries += 1;
      if (row.cadete) distinctCadetes.add(row.cadete);
    }
  }
  return { deliveries, distinctCadetes: [...distinctCadetes].sort() };
}

// Trae los días (Driver Daily Performance, TODOS los Drivers) del período
// pedido, sin filtrar por chofer todavía. periodKey ausente = período
// ABIERTO actual; con periodKey, una semana histórica (abierta o cerrada,
// da igual — cada día se resuelve solo, ver getDayRows).
async function fetchDaysForRequestedPeriod(periodKey = null) {
  const periodRow = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  if (!periodRow) return { period: null, days: null };

  const period = {
    ...periodMeta(periodRow.starts_on, periodRow.ends_on, null, periodRow.period_key),
    status: periodRow.status,
    readOnly: periodRow.status !== "OPEN",
    closedAt: periodRow.closed_at,
  };

  let days = await dailyPerformance.getRangeRows(pool, periodRow.starts_on, periodRow.ends_on);

  // Settlement Adjustments (ver informe "LYNX — Ajustes manuales sobre
  // semanas cerradas"): Snapshot + Ajustes = Liquidación Final, aplicado
  // ACÁ — el único choke point que ya usan getDriverDetail/
  // getDriversSummary/getDriversWithDetails (y por lo tanto Excel
  // individual, ZIP masivo y Dashboard) — así todos quedan cubiertos sin
  // tocarlos. Un período OPEN nunca puede tener ajustes (el guard de
  // creación los exige CLOSED), así que solo vale la pena consultarlos acá.
  if (periodRow.status !== "OPEN") {
    days = await settlementAdjustments.applyToDriverDays(days, periodRow.period_key, periodRow.starts_on, periodRow.ends_on);
  }

  return { period, days };
}

// Fila de detalle de UN envío ya calculado, del lado Driver — sale de
// Driver Daily Performance (congelada si el día ya cerró, en vivo si es
// hoy). Conserva el desglose completo (Turbo/×2/Manual) para que
// OverrideEditModal y los badges de excepción sigan funcionando igual.
function toDriverDeliveryDetailRow(r) {
  return {
    lightdata_id: r.lightdata_id,
    tracking: r.numero_tracking,
    fecha_colecta: r.fecha_colecta_raw,
    destinatario: r.destinatario,
    direccion: r.direccion,
    original_direccion: r.original_direccion,
    has_direccion_override: r.has_direccion_override,
    original_cp: r.original_cp,
    cp: r.cp,
    has_postal_code_override: r.has_postal_code_override,
    tier: r.tier, // "Zona" en la UI/Excel
    has_tier_override: r.has_tier_override,
    tariff_name: r.tariff_name,
    estado: r.estado,
    is_turbo: r.is_turbo,
    turbo_source: r.turbo_source,
    turbo_price: r.turbo_price !== null ? Number(r.turbo_price) : null,
    is_double: r.is_double,
    // calculated_base_price: precio de tarifa (turbo o tier) ACTIVO, ANTES
    // de ×2 — informativo. base_price/calculated_price: el comercial YA
    // resuelto (turbo/CP-tier/×2/manual), SIN premio — "Total" (final_price)
    // es el único que SÍ incluye el Premio Elite otorgado.
    calculated_base_price: r.calculated_base_price !== null ? Number(r.calculated_base_price) : null,
    base_price: r.base_price !== null ? Number(r.base_price) : null,
    manual_price: r.manual_price !== null ? Number(r.manual_price) : null,
    calculated_price: r.base_price !== null ? Number(r.base_price) : null,
    elite_eligible: r.elite_eligible,
    elite_awarded: r.elite_awarded,
    elite_bonus: r.elite_bonus !== null ? Number(r.elite_bonus) : 0,
    elite_status: r.elite_status,
    elite_reason: r.elite_reason, // verdad INDIVIDUAL de este envío (ver auditoría "Aura Flex") — nunca el motivo del día
    elite_is_causante: r.elite_is_causante === true,
    elite_day_status: r.elite_day_status,
    elite_day_reason: r.elite_day_reason,
    // operational_status/origen (ver "LYNX — Bloque final: ranking
    // Choferes"): el HECHO normalizado que ya construye buildOperationalFact
    // (OperationalFact, eliteDecision.service.js) — se expone tal cual,
    // nunca se reinterpreta texto crudo acá. Usado por el ranking de
    // incidencias/% Entrega Elite (ver computeChoferesRankingMetrics más
    // abajo) — nunca una segunda clasificación de estado.
    operational_status: r.operational_status ?? null,
    origen: r.origen ?? null,
    // same_day/is_elite_evidence_only (ver auditoría "LYNX — Reasignación
    // Same Day / responsable operativo vs dueño económico"): NUNCA es una
    // comparación de fechas — responde "¿este envío pertenece a la
    // ventana Same Day del driver/día que se está mostrando?". Un envío
    // reasignado después del freeze emite DOS filas (ver
    // buildDayRowsFromRaw): una de evidencia bajo el driver histórico
    // (same_day=true, is_elite_evidence_only=true, economía null/0) y una
    // económica bajo el dueño actual (same_day=false, elite null, cobra
    // la Base real). El resto de los envíos (el caso normal) siempre trae
    // same_day=true/is_elite_evidence_only=false.
    same_day: r.same_day !== false,
    is_elite_evidence_only: r.is_elite_evidence_only === true,
    final_price: r.final_price !== null ? Number(r.final_price) : null,
    pricing_status: r.pricing_status,
    pricing_reason: null,
    has_override: r.has_override,
    override_observation: r.override_observation,
    store_name: r.store_name,
    lightdata_username: r.lightdata_username,
    // Solo-presentación para el Excel (ver auditoría Fase 1.5): el campo ya
    // existe en Driver Daily Performance (fecha_estado_raw, usado para el
    // corte operativo 21:00/23:00) — acá solo se expone, nunca se recalcula.
    // localidad/metodo_envio NO se agregan del lado Driver: no están hoy en
    // el pipeline de Driver Daily Performance ni en driver_daily_snapshot —
    // agregarlos requeriría tocar ese módulo y (para días ya congelados)
    // una migración de columna, fuera del alcance SIMPLE de este cambio.
    fecha_estado: r.fecha_estado_raw,
  };
}

// Resumen de un conjunto de deliveries YA calculados (un Driver, o todos).
// premioElite = suma de elite_bonus (Driver Daily Performance ya decidió
// quién lo ganó y quién no) — nunca se vuelve a evaluar acá. Colecta sigue
// preparada, sin calcular (fuera de alcance de esta iteración).
//
// is_elite_evidence_only (ver auditoría "LYNX — Reasignación Same Day"):
// una fila de EVIDENCIA (el envío quedó bajo otro driver que ahora cobra
// la entrega real) nunca es un envío pagable de ESTE driver — se excluye
// acá de deliveries/pricedDeliveries/base/premio/total, aunque sí sigue
// viva en el array `deliveries` que recibe buildDriverDays/
// deriveDayEliteVerdict (la historia/causante del día no se toca).
function summarizeDriverDeliveries(deliveries) {
  const economicRows = deliveries.filter((d) => !d.is_elite_evidence_only);
  const pricedRows = economicRows.filter((d) => d.pricing_status === PRICING_STATUS.PRICED);
  const baseCents = pricedRows.reduce((sum, d) => sum + toCents(d.base_price), 0);
  const eliteCents = pricedRows.reduce((sum, d) => sum + toCents(d.elite_bonus || 0), 0);
  const totalReparto = centsToMoney(baseCents);
  const premioElite = centsToMoney(eliteCents);
  const colecta = null; // preparado, sin calcular
  const totalFinal = centsToMoney(baseCents + eliteCents);
  return {
    deliveries: economicRows.length,
    pricedDeliveries: pricedRows.length,
    unresolvedDeliveries: economicRows.length - pricedRows.length,
    totalReparto,
    premioElite,
    colecta,
    totalFinal,
    tariffName: (economicRows[0] ?? deliveries[0])?.tariff_name ?? null,
  };
}

// Envíos con incidencia (Flex vs Otras) + % Entrega Elite (ver "LYNX —
// Bloque final: ranking Choferes" y "LYNX — Incidencias Flex/Otras +
// Reasignación Same Day"): agregaciones PURAS sobre deliveries YA
// calculadas — nunca un motor nuevo, nunca se re-evalúa ninguna regla de
// Elite/pricing.
//
// "Envíos con incidencia": operational_status (el mismo HECHO normalizado
// que ya usa calculateEliteForDay, ver eliteDecision.service.js) en
// {RESCHEDULED, ABSENT, DELAYED, IN_PROGRESS} — las 4 categorías que
// representan un intento de entrega fallido o sin resolución, reutilizando
// exactamente las categorías que ya clasifica classifyOperationalStatus
// (performance.statusBreakdown.js). Deliberadamente AFUERA: DELIVERED (a
// cualquier hora — un DELIVERED<21 que pierde el Elite por otro envío NO
// es una incidencia suya, ver auditoría Aura Flex; un DELIVERED tardío
// sigue siendo una entrega concretada, no un intento fallido),
// CANCELLED/REJECTED (decisión de la venta/Store, no del chofer), UNKNOWN
// (el propio motor Elite decide no penalizar por esto, ver REASON.UNKNOWN
// — "no es justo penalizar al conductor por eso").
//
// Flex vs Otras (ver auditoría "LYNX — Auditoría integral pre-liquidación",
// sección 5/6: la columna única mezclaba universos): se separa por
// `origen` contra el MISMO set que ya excluye del denominador de Elite
// (ELITE_DISQUALIFY_EXCLUDED_ORIGINS, Directo/TN) — ninguna exclusión
// nueva. "Otras incidencias" (Directo/TN) nunca participan de Elite, pero
// siguen siendo operativamente interesantes — se cuentan aparte, nunca
// mezcladas.
//
// same_day===false (ver auditoría "LYNX — Reasignación Same Day"): la
// fila ECONÓMICA de un envío reasignado después del freeze (el dueño
// actual, que cobra la entrega pero nunca tuvo ventana Elite propia con
// este envío) se excluye de AMBOS contadores de incidencia y del universo
// Elite — no es su hecho operativo, no es su ventana Same Day. La fila de
// EVIDENCIA (same_day=true, bajo el driver histórico) sigue participando
// normalmente: es exactamente lo que explica su propia pérdida/incidencia
// de ese día.
const INCIDENT_OPERATIONAL_STATUSES = new Set(["RESCHEDULED", "ABSENT", "DELAYED", "IN_PROGRESS"]);

function computeChoferesRankingMetrics(deliveries) {
  const sameDayDeliveries = deliveries.filter((d) => d.same_day !== false);
  const incidentRows = sameDayDeliveries.filter((d) => INCIDENT_OPERATIONAL_STATUSES.has(d.operational_status));
  const incidentFlexRows = incidentRows.filter((d) => !dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS.has(d.origen));
  const incidentOtherRows = incidentRows.filter((d) => dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS.has(d.origen));
  const incidentCountFlex = incidentFlexRows.length;
  const incidentCountOther = incidentOtherRows.length;
  const incidentCount = incidentCountFlex + incidentCountOther; // compatibilidad: total combinado, ya no se usa como única columna

  // % Entrega Elite: performance OPERATIVA individual, nunca premio
  // económico (ver auditoría "Aura Flex" — un DELIVERED<21 que pierde el
  // Elite del día por otro envío sigue contando aquí). Numerador =
  // elite_reason === REASON.DELIVERED_PRE_21 (verdad individual ya
  // calculada por calculateEliteForDay — nunca elite_bonus>0 ni
  // elite_status==="AWARDED", que mezclarían pérdida global con
  // performance individual). Denominador = el mismo universo que ya
  // evalúa el motor Elite: no-TURBO, no-UNPRICED (elite_status real),
  // fuera de ELITE_DISQUALIFY_EXCLUDED_ORIGINS (Directo/TN) y same_day
  // (nunca una fila económica de un envío reasignado).
  const eliteUniverse = sameDayDeliveries.filter(
    (d) => d.elite_status !== "TURBO" && d.elite_status !== "UNPRICED" && !dailyPerformance.ELITE_DISQUALIFY_EXCLUDED_ORIGINS.has(d.origen)
  );
  const eliteEligibleCount = eliteUniverse.length;
  const eliteDeliveredPre21Count = eliteUniverse.filter((d) => d.elite_reason === REASON.DELIVERED_PRE_21).length;
  const elitePercentage = eliteEligibleCount > 0 ? money((eliteDeliveredPre21Count / eliteEligibleCount) * 100) : null;

  return { incidentCount, incidentCountFlex, incidentCountOther, eliteEligibleCount, eliteDeliveredPre21Count, elitePercentage };
}

// Días Elite ganados/perdidos por Driver, en el mismo período — mismo
// criterio que deriveDayEliteVerdict (ya usado por el detalle de UN
// Driver), aplicado día por día a cada Driver presente ese día. No es un
// motor nuevo: agrupa por día+driver y le pasa las filas ya calculadas a
// la MISMA función pura que ya usa getDriverDetail.
function tallyEliteDaysByDriver(days) {
  const wonByDriver = new Map();
  const lostByDriver = new Map();
  for (const { rows } of days) {
    const rowsByDriver = new Map();
    for (const row of rows) {
      const key = String(row.driver_id);
      if (!rowsByDriver.has(key)) rowsByDriver.set(key, []);
      rowsByDriver.get(key).push(row);
    }
    for (const [key, driverRows] of rowsByDriver) {
      const verdict = deriveDayEliteVerdict(driverRows.map(toDriverDeliveryDetailRow));
      if (verdict.status === "GANADO") wonByDriver.set(key, (wonByDriver.get(key) || 0) + 1);
      if (verdict.status === "PERDIDO") lostByDriver.set(key, (lostByDriver.get(key) || 0) + 1);
    }
  }
  return { wonByDriver, lostByDriver };
}

// Arma las 7 pestañas de día (Viernes..Jueves) para UN Driver, a partir de
// los días ya resueltos por fetchDaysForRequestedPeriod.
// Veredicto Elite del día completo, para que el chofer entienda de un
// vistazo por qué ganó o perdió (ver informe "LYNX — Driver Daily
// Performance + Premios Elite", ajuste "Resumen diario"). Se deriva de las
// mismas filas ya congeladas — nunca vuelve a evaluar la regla de negocio,
// solo lee lo que Driver Daily Performance ya decidió.
//
// Ver auditoría "LYNX — Aura Flex / Elite individual vs pérdida global":
// antes esto buscaba "una fila LOST al azar" y usaba SU elite_reason como
// motivo del día — funcionaba solo porque calculateEliteForDay pisaba el
// reason individual de cada candidato con el motivo del día (bug ya
// corregido, ver eliteDecision.service.js). Ahora lee directo
// elite_day_status/elite_day_reason, que cada fila ya trae calculados por
// el mismo motor — y junta los causantes (puede haber más de uno) en vez
// de quedarse con el primero.
//   - Sin envíos priceados ese día -> null (nada que mostrar).
//   - elite_day_status === "PERDIDO" en alguna fila -> "PERDIDO", motivo =
//     elite_day_reason (mismo valor en todas las filas del día), causantes
//     = todas las filas con elite_is_causante=true.
//   - Si no, algún AWARDED -> "GANADO".
//   - Si no (hubo envíos pero ninguno elite-elegible, p.ej. todos después
//     de las 21:00 sin otro incumplimiento) -> null (no aplica "ganó" ni
//     "perdió": nunca hubo premio en juego).
function deriveDayEliteVerdict(deliveries) {
  // Turbo/NON_FLEX (ver informe "LYNX — Ajustes finales de Liquidaciones +
  // Auditoría de Performance", Parte 1, y "LYNX — Cierre definitivo Elite/
  // Snapshot 06/10", punto 4) nunca participan de Premio Elite — se
  // excluyen acá para que un día con TODOS sus envíos Turbo/no-Flex dé
  // veredicto null (el bloque de Premio Elite se oculta solo, ver
  // DriverDetailModal.tsx / driverLiquidacionesExport.js: ambos solo lo
  // muestran `if (eliteStatus)`).
  const priced = deliveries.filter(
    (d) => d.pricing_status === PRICING_STATUS.PRICED && d.elite_status !== "TURBO" && d.elite_status !== "NON_FLEX"
  );
  if (priced.length === 0) return { status: null, reason: null, causantes: [] };
  const lost = priced.find((d) => d.elite_day_status === "PERDIDO");
  if (lost) {
    let causantes = priced
      .filter((d) => d.elite_is_causante)
      .map((d) => ({ lightdata_id: d.lightdata_id, tracking: d.tracking, store_name: d.store_name, reason: d.elite_reason, estado: d.estado, fecha_estado: d.fecha_estado }));
    // Día perdido por CANTIDAD de excepciones (ver "LYNX — Cierre
    // definitivo Elite/Snapshot 06/10", punto 2/6E): Nadie/Reprogramado ya
    // no escalan a hardDisqualifier por su propia hora — un día puede
    // perderse por LATE_EXCEPTION_COUNT sin que NINGUNA fila individual
    // sea "causante" (causantes queda vacío arriba). En ese caso, la
    // evidencia del porqué son las excepciones mismas — nunca se
    // convierten en "causante" individual (eso seguiría siendo
    // elite_is_causante=false en cada una), solo se listan acá como la
    // explicación del conjunto.
    if (causantes.length === 0) {
      causantes = priced
        .filter((d) => d.elite_is_late_exception)
        .map((d) => ({ lightdata_id: d.lightdata_id, tracking: d.tracking, store_name: d.store_name, reason: d.elite_reason, estado: d.estado, fecha_estado: d.fecha_estado }));
    }
    return { status: "PERDIDO", reason: lost.elite_day_reason, causantes };
  }
  const awarded = priced.find((d) => d.elite_status === "AWARDED");
  if (awarded) return { status: "GANADO", reason: null, causantes: [] };
  return { status: null, reason: null, causantes: [] };
}

function buildDriverDays(days, driverId) {
  return days.map(({ dateKey, closed, rows }) => {
    const driverRows = rows.filter((r) => String(r.driver_id) === String(driverId));
    const deliveries = driverRows.map(toDriverDeliveryDetailRow);
    const s = summarizeDriverDeliveries(deliveries);
    const eliteVerdict = deriveDayEliteVerdict(deliveries);
    return {
      dateKey,
      dayLabel: weekdayLabelEs(dateKey),
      closed, // false únicamente para HOY — todavía puede cambiar, ver driverDailyPerformance.service.js
      deliveries,
      eliteStatus: eliteVerdict.status, // "GANADO" | "PERDIDO" | null
      eliteReason: eliteVerdict.reason,
      eliteCausantes: eliteVerdict.causantes, // [{lightdata_id, tracking, store_name, reason}] — todos, no solo el primero
      totals: {
        deliveries: s.deliveries,
        pricedDeliveries: s.pricedDeliveries,
        base: s.totalReparto,
        premios: s.premioElite,
        total: s.totalFinal,
      },
    };
  });
}

// Agrupa TODOS los envíos ya calculados por Driver, de una sola pasada
// (mismo patrón que antes, ahora sobre filas de Driver Daily Performance en
// vez de un pricing pass propio).
function aggregateDrivers(days) {
  const detailsByDriverId = new Map();
  const metaByDriverId = new Map();

  for (const { rows } of days) {
    for (const item of rows) {
      const key = String(item.driver_id);
      if (!detailsByDriverId.has(key)) {
        detailsByDriverId.set(key, []);
        metaByDriverId.set(key, {
          driverId: item.driver_id,
          driverName: null, // se completa más abajo con fetchDrivers (Driver Daily Performance no repite datos del Driver por fila)
          lightdataUsername: item.lightdata_username,
          tariffId: item.tariff_id,
          tariffName: item.tariff_name,
        });
      }
      detailsByDriverId.get(key).push(toDriverDeliveryDetailRow(item));
    }
  }

  return { detailsByDriverId, metaByDriverId };
}

async function driverNamesById() {
  const rows = await repository.fetchDrivers();
  const map = new Map();
  for (const r of rows) {
    const name = [r.first_name, r.last_name].filter(Boolean).join(" ").trim() || null;
    map.set(String(r.id), name);
  }
  return map;
}

async function getDriversSummary(periodKey = null) {
  const { period, days } = await fetchDaysForRequestedPeriod(periodKey);
  if (!period) return { period: null, notFound: true };

  const { detailsByDriverId, metaByDriverId } = aggregateDrivers(days);
  const { wonByDriver, lostByDriver } = tallyEliteDaysByDriver(days);
  const names = await driverNamesById();
  const CONFIG_RANK = { CONFIGURADO: 0, CON_PENDIENTES: 1, SIN_TARIFA: 2 };

  const drivers = [...detailsByDriverId.entries()]
    .map(([key, deliveries]) => {
      const meta = metaByDriverId.get(key);
      const s = summarizeDriverDeliveries(deliveries);
      const ranking = computeChoferesRankingMetrics(deliveries);
      const tariff = meta.tariffId ? { id: meta.tariffId, name: meta.tariffName } : null;
      const configStatus = !tariff ? "SIN_TARIFA" : s.unresolvedDeliveries > 0 ? "CON_PENDIENTES" : "CONFIGURADO";
      return {
        driverId: meta.driverId,
        driverName: names.get(key) || null,
        lightdataUsername: meta.lightdataUsername,
        tariff,
        deliveries: s.deliveries,
        pricedDeliveries: s.pricedDeliveries,
        unresolvedDeliveries: s.unresolvedDeliveries,
        totalReparto: s.totalReparto,
        premioElite: s.premioElite,
        colecta: s.colecta,
        totalFinal: s.totalFinal,
        configStatus,
        // Ranking operativo (ver "LYNX — Bloque final: ranking Choferes") —
        // numerador/denominador exactos documentados en
        // computeChoferesRankingMetrics, arriba.
        incidentCount: ranking.incidentCount,
        incidentCountFlex: ranking.incidentCountFlex,
        incidentCountOther: ranking.incidentCountOther,
        eliteEligibleCount: ranking.eliteEligibleCount,
        eliteDeliveredPre21Count: ranking.eliteDeliveredPre21Count,
        elitePercentage: ranking.elitePercentage, // número 0-100, o null si eliteEligibleCount === 0
        eliteDaysWon: wonByDriver.get(key) || 0,
        eliteDaysLost: lostByDriver.get(key) || 0,
      };
    })
    .sort((a, b) => {
      const rankDiff = CONFIG_RANK[a.configStatus] - CONFIG_RANK[b.configStatus];
      if (rankDiff !== 0) return rankDiff;
      return (a.driverName || a.lightdataUsername || "").localeCompare(b.driverName || b.lightdataUsername || "");
    });

  const periodRowForUnmapped = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  const unmapped = await computeUnmapped(periodRowForUnmapped);

  // allDeliveries (de detailsByDriverId) nunca incluye UNMAPPED_DRIVER —
  // esas filas no tienen driver_id, así que Driver Daily Performance las
  // descarta antes de que lleguen acá (ver computeDayRows). Hay que sumar
  // `unmapped.deliveries` a mano para que totalDeliveries/unresolvedDeliveries
  // sigan representando el universo COMPLETO del período, igual que el lado
  // Store (que sí cuenta UNMAPPED_STORE).
  //
  // is_elite_evidence_only (ver auditoría "LYNX — Reasignación Same Day"):
  // un envío reasignado después del freeze aparece DOS veces en
  // allDeliveries (evidencia bajo el driver histórico + económica bajo el
  // dueño actual) — sin este filtro, el total general del período lo
  // contaría dos veces. Económicamente solo existe una vez, bajo quien
  // cobra de verdad.
  const allDeliveries = [...detailsByDriverId.values()].flat().filter((d) => !d.is_elite_evidence_only);
  const summary = {
    totalDeliveries: allDeliveries.length + unmapped.deliveries,
    pricedDeliveries: allDeliveries.filter((d) => d.pricing_status === PRICING_STATUS.PRICED).length,
    unresolvedDeliveries: allDeliveries.filter((d) => d.pricing_status !== PRICING_STATUS.PRICED).length + unmapped.deliveries,
    totalAmount: money(drivers.reduce((sum, d) => sum + d.totalFinal, 0)),
  };

  return { period, summary, drivers, unmapped };
}

async function getDriverDetail(driverId, periodKey = null) {
  const [{ period, days }, driverRow] = await Promise.all([
    fetchDaysForRequestedPeriod(periodKey),
    repository.fetchDriverById(driverId),
  ]);
  if (!period) return { period: null, notFound: true };

  const driverDays = buildDriverDays(days, driverId);
  const deliveries = driverDays.flatMap((d) => d.deliveries);
  const summary = summarizeDriverDeliveries(deliveries);
  const driverName = driverRow ? [driverRow.first_name, driverRow.last_name].filter(Boolean).join(" ").trim() || null : null;
  const tariff = driverRow?.tariff_id ? { id: driverRow.tariff_id, name: driverRow.tariff_name } : null;
  // Mismo criterio que getDriversSummary (listado): SIN_TARIFA gana sobre
  // CON_PENDIENTES — un Driver sin tarifa asignada nunca "está bien" aunque
  // hoy no tenga envíos.
  const configStatus = !tariff ? "SIN_TARIFA" : summary.unresolvedDeliveries > 0 ? "CON_PENDIENTES" : "CONFIGURADO";

  // Settlement Adjustments (ver informe "LYNX — Ajustes manuales sobre
  // semanas cerradas"): solo tienen sentido sobre una semana ya CLOSED —
  // se evita la consulta en el caso común (semana abierta). availableTariffs
  // alimenta el selector de Vehículo del frontend con las tarifas DRIVER
  // reales (nunca un enum hardcodeado del lado del cliente).
  let adjustments = null;
  let availableTariffs = null;
  if (period.readOnly && driverRow) {
    const [adjustmentsSummary, tariffRows] = await Promise.all([
      settlementAdjustments.getDriverAdjustmentsSummary(driverId, period.key),
      repository.fetchDriverTariffs(),
    ]);
    adjustments = adjustmentsSummary;
    availableTariffs = tariffRows.map((t) => ({ id: t.id, name: t.name }));
  }

  return {
    period,
    driver: driverRow
      ? { id: driverRow.id, name: driverName, lightdataUsername: driverRow.lightdata_username, vehiculo: driverRow.vehiculo, tariff, configStatus, availableTariffs }
      : { id: Number(driverId), name: null, lightdataUsername: null, vehiculo: null, tariff: null, configStatus: null, availableTariffs: null },
    driverFound: Boolean(driverRow),
    days: driverDays,
    summary,
    deliveries, // flat, orden por día — compatibilidad con consumidores existentes (Excel, tests)
    adjustments,
  };
}

async function getDriversWithDetails(periodKey = null) {
  const { period, days } = await fetchDaysForRequestedPeriod(periodKey);
  if (!period) return { period: null, notFound: true };

  const { detailsByDriverId, metaByDriverId } = aggregateDrivers(days);
  const names = await driverNamesById();
  const CONFIG_RANK = { CONFIGURADO: 0, CON_PENDIENTES: 1, SIN_TARIFA: 2 };

  const drivers = [...detailsByDriverId.entries()]
    .map(([key, deliveries]) => {
      const meta = metaByDriverId.get(key);
      const s = summarizeDriverDeliveries(deliveries);
      const tariff = meta.tariffId ? { id: meta.tariffId, name: meta.tariffName } : null;
      const configStatus = !tariff ? "SIN_TARIFA" : s.unresolvedDeliveries > 0 ? "CON_PENDIENTES" : "CONFIGURADO";
      return {
        driverId: meta.driverId,
        driverName: names.get(key) || null,
        lightdataUsername: meta.lightdataUsername,
        tariff,
        deliveries: s.deliveries,
        pricedDeliveries: s.pricedDeliveries,
        unresolvedDeliveries: s.unresolvedDeliveries,
        totalReparto: s.totalReparto,
        premioElite: s.premioElite,
        colecta: s.colecta,
        totalFinal: s.totalFinal,
        configStatus,
      };
    })
    .sort((a, b) => {
      const rankDiff = CONFIG_RANK[a.configStatus] - CONFIG_RANK[b.configStatus];
      if (rankDiff !== 0) return rankDiff;
      return (a.driverName || a.lightdataUsername || "").localeCompare(b.driverName || b.lightdataUsername || "");
    });

  const periodRow = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  const unmapped = await computeUnmapped(periodRow);

  // Ver comentario equivalente en getDriversSummary: UNMAPPED_DRIVER nunca
  // llega a detailsByDriverId, hay que sumarlo a mano; is_elite_evidence_only
  // se excluye para no contar dos veces un envío reasignado.
  const allDeliveries = [...detailsByDriverId.values()].flat().filter((d) => !d.is_elite_evidence_only);
  const summary = {
    totalDeliveries: allDeliveries.length + unmapped.deliveries,
    pricedDeliveries: allDeliveries.filter((d) => d.pricing_status === PRICING_STATUS.PRICED).length,
    unresolvedDeliveries: allDeliveries.filter((d) => d.pricing_status !== PRICING_STATUS.PRICED).length + unmapped.deliveries,
    totalAmount: money(drivers.reduce((sum, d) => sum + d.totalFinal, 0)),
  };

  const detailByDriverId = new Map();
  for (const d of drivers) {
    const driverDays = buildDriverDays(days, d.driverId);
    const deliveries = driverDays.flatMap((day) => day.deliveries);
    detailByDriverId.set(String(d.driverId), { summary: summarizeDriverDeliveries(deliveries), deliveries, days: driverDays });
  }

  return { period, summary, drivers, unmapped, detailByDriverId };
}

function normalizeUsername(v) {
  return v === null || v === undefined ? "" : String(v).trim().toLowerCase();
}

// ¿El cadete (ya sabemos que no es vacío) coincide con el
// lightdata_username PRINCIPAL de este driver, o con alguno de sus alias
// Legacy (driver_legacy_alias, ver informe "LYNX — Mejoras Frontend —
// Auditoría del ciclo semanal")? Única fuente de verdad para "este envío
// es de este driver" fuera del motor de pricing masivo — lo usan
// verifyEnvioBelongsToDriver y setDriverDeliveryOverride.
async function cadeteMatchesDriver(cadete, driverId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM public.driver_data WHERE id = $2 AND lower(btrim(lightdata_username)) = lower(btrim($1))
     UNION ALL
     SELECT 1 FROM public.driver_legacy_alias WHERE driver_id = $2 AND lower(btrim(lightdata_username)) = lower(btrim($1))
     LIMIT 1`,
    [cadete, driverId]
  );
  return rows.length > 0;
}

// ¿El envío realmente pertenece a este Driver? Mismo criterio que
// verifyEnvioBelongsToStore.
async function verifyEnvioBelongsToDriver(envio, driverId) {
  const driver = await repository.fetchDriverById(driverId);
  if (!driver) return false;
  const cadete = normalizeUsername(envio.cadete);
  if (cadete === "") return false;
  return cadeteMatchesDriver(cadete, driverId);
}

async function setDriverDeliveryOverride({ driverId, lightdataId, manualPrice, forceTurbo, doublePrice, postalCodeOverride, direccionOverride, tierOverride, observation, actorId }) {
  const [envio, driver] = await Promise.all([
    sharedRepository.fetchEnvioById(lightdataId),
    repository.fetchDriverById(driverId),
  ]);
  if (!envio) {
    return { ok: false, error: "ENVIO_NOT_FOUND" };
  }
  if (!driver) {
    return { ok: false, error: "DRIVER_NOT_FOUND" };
  }
  const cadete = normalizeUsername(envio.cadete);
  if (cadete === "" || !(await cadeteMatchesDriver(cadete, driverId))) {
    return { ok: false, error: "DRIVER_MISMATCH" };
  }

  // Ciclo de vida de la liquidación (ver informe "Sprint Final — Cierre
  // semanal", Parte 4): mismo guard que el lado Store — un envío de una
  // semana ya cerrada nunca acepta un override nuevo.
  const { writable } = await settlementPeriod.isDateWritable(pool, envio.fecha_colecta);
  if (!writable) {
    return { ok: false, error: "PERIOD_CLOSED" };
  }

  // Cierre operativo del día (23:30 AR — ver DAILY_CLOSE_HOUR/MINUTE) vs
  // cierre administrativo de la semana (PERIOD_CLOSED, ya validado arriba):
  // ver auditoría "LYNX — Aura Flex / Elite individual vs pérdida global",
  // sección 6-7. El Snapshot solo congela el HECHO OPERATIVO (operational_
  // status/status_hour/origen/is_turbo) — CP/Dirección/Zona/Precio
  // manual/×2 Doble viven en una tabla aparte
  // (delivery_operational_correction / legacy_delivery_financial_
  // overrides) que NUNCA formó parte de ese hecho, y el lado Store
  // (liquidaciones.service.js/setDeliveryOverride) ya los deja editables
  // sin este guard — comparten literalmente la misma tabla/lectura (ver
  // auditoría, sección 8), así que bloquearlos acá era una inconsistencia
  // de presentación, no una imposibilidad real del dominio.
  //
  // Turbo es la ÚNICA excepción real: is_turbo SÍ es parte del
  // OperationalFact congelado (ver buildOperationalFactFromSnapshotRow) y
  // participa directamente en calculateEliteForDay — cambiarlo después del
  // cierre podría alterar retroactivamente una decisión Elite ya decidida
  // (sacar/meter un envío del grupo). Por eso Turbo sigue bloqueado por
  // DAY_CLOSED, pero SOLO si realmente está cambiando — si el valor
  // entrante es igual al ya vigente (el caso normal: la UI siempre reenvía
  // el estado actual junto con el campo que sí se edita), no hay nada que
  // proteger y se deja pasar.
  const dayKey = parseFechaEstado(envio.fecha_colecta)?.dateKey;
  if (dayKey && dailyPerformance.isDayClosed(dayKey)) {
    const resolvedForceTurbo = forceTurbo === true;
    const currentCorrection = await operationalCorrectionRepo.fetchOperationalCorrectionByLightdataId(lightdataId);
    const currentForceTurbo = currentCorrection?.force_turbo === true;
    if (resolvedForceTurbo !== currentForceTurbo) {
      return { ok: false, error: "DAY_CLOSED" };
    }
  }

  await Promise.all([
    operationalCorrectionRepo.upsertOperationalCorrection({
      lightdataId,
      postalCodeOverride,
      direccionOverride,
      tierOverride,
      forceTurbo,
      doublePrice,
      observation,
      actorId,
    }),
    repository.upsertDriverOverride({
      lightdataId,
      driverId,
      manualPrice,
      observation,
      actorId,
    }),
  ]);

  const detail = await getDriverDetail(driverId);
  return { ok: true, detail };
}

// Settlement Adjustments (ver informe "LYNX — Ajustes manuales sobre
// semanas cerradas"): a diferencia de setDriverDeliveryOverride (que exige
// período OPEN), esto exige CLOSED — es exactamente el "futuro sistema de
// Ajustes/Compensaciones" que la inmutabilidad del snapshot dejó pendiente
// (ver comentario arriba). settlementAdjustments.insertDriverAdjustment
// valida todo (período CLOSED, tarifa real, motivo obligatorio) y solo
// inserta — armar el detalle actualizado es responsabilidad de ESTE
// archivo (evita una dependencia circular: settlementAdjustments.service.js
// nunca necesita conocer getDriverDetail).
async function setDriverAdjustment({ driverId, periodKey, field, scopeDate, newValue, reason, actorId }) {
  const result = await settlementAdjustments.insertDriverAdjustment({ driverId, periodKey, field, scopeDate, newValue, reason, actorId });
  if (!result.ok) return result;
  const detail = await getDriverDetail(driverId, result.periodKey);
  return { ok: true, detail };
}

async function getDriverAdjustmentHistory(driverId, periodKey) {
  const periodRow = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  if (!periodRow) return { ok: false, error: "PERIODO_NO_ENCONTRADO" };
  const history = await settlementAdjustments.getAdjustmentHistory("DRIVER", driverId, periodRow.period_key);
  return { ok: true, history };
}

// Acciones Masivas de Premio Elite (ver informe "LYNX — Agregar acciones
// masivas de Premio Elite"): pura pasada a settlementAdjustments — nunca
// arma un "detalle" (serían todos los Drivers del período a la vez, muy
// caro); el llamador simplemente vuelve a pedir la lista normal
// (getDriversSummary/getDriversWithDetails, sin cambios) después de esto.
async function applyBulkEliteOverride({ periodKey, scopeDate, direction, reason, actorId }) {
  return settlementAdjustments.applyBulkDriverEliteOverride({ periodKey, scopeDate, direction, reason, actorId });
}

module.exports = {
  fetchDaysForRequestedPeriod,
  getDriversSummary,
  getDriverDetail,
  getDriversWithDetails,
  setDriverDeliveryOverride,
  verifyEnvioBelongsToDriver,
  setDriverAdjustment,
  getDriverAdjustmentHistory,
  applyBulkEliteOverride,
  computeChoferesRankingMetrics,
  tallyEliteDaysByDriver,
  INCIDENT_OPERATIONAL_STATUSES,
  buildDriverDays,
};
