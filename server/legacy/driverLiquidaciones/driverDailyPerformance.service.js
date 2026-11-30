// Driver Daily Performance / Premio Elite (ver informe "LYNX — Driver
// Daily Performance + Premios Elite" y WYN_Propuesta_Choferes_DARK.pdf,
// sección 04/05). Módulo INDEPENDIENTE de settlementSnapshot.service.js:
// ese congela la SEMANA: este congela el DÍA. El Settlement semanal lee de
// acá (ver settlementSnapshot.service.js), nunca vuelve a calcular Premio
// Elite.
//
// Regla de negocio (confirmada contra el PDF + ejemplos del pedido):
//   - El "día" de un envío es fecha_colecta (dateKey) — el mismo criterio
//     que ya usa toda Liquidaciones para la ventana semanal. Nunca cambia.
//   - Elegible para Premio Elite: operationalStatus=DELIVERED, con
//     fecha_estado cayendo ESE MISMO día (mismo dateKey que fecha_colecta)
//     y antes de las 21:00. Un envío entregado al día siguiente NUNCA es
//     elegible, sea o no que haya pasado por "Demorado" en el medio.
//   - Un Driver pierde TODOS los Premios Elite de ese día (no solo el envío
//     problemático) si, ESE MISMO día, tiene al menos un envío:
//       a) Ausente o Reprogramado con fecha_estado >= 21:00,
//       b) Demorado (estado explícito),
//       c) sin resolución final (todavía "en camino"/desconocido), o
//       d) entregado recién al día siguiente de la colecta.
//     (a) y (b)+(c)+(d) son, respectivamente, los dos incumplimientos del
//     PDF ("Nadie/Reprogramado después de las 21:00" y "Envíos en camino
//     después de las 23:00" — un envío que solo se resuelve al otro día
//     NUNCA estuvo resuelto antes de las 23:00 del día que le correspondía).
//   - Monto del premio: FIJO por tarifa (tariffs.premio_elite — Moto $200,
//     Auto/Utilitario $300), no varía por zona (confirmado reconciliando la
//     tabla de precios del PDF: la diferencia "tarifa+Premio" menos "tarifa"
//     es constante en las 4 zonas para cada vehículo).
//   - Cierre operativo del día: 23:30 hora Argentina (ver
//     DAILY_CLOSE_HOUR/DAILY_CLOSE_MINUTE abajo — único lugar del código
//     que define esta hora; cambiarla acá alcanza). A partir de ese
//     instante se escribe UNA sola vez por (driver_id, fecha, lightdata_id)
//     — el snapshot diario es INMUTABLE desde ahí: nada lo vuelve a tocar,
//     ni un override, ni que cambie el estado del envío, la tarifa, el
//     vehículo, el Driver o el Store (ver ajuste "Inmutabilidad del
//     Snapshot" del informe — un override sobre un envío de un día ya
//     cerrado se RECHAZA, nunca se aplica parcialmente). Si algún día hace
//     falta corregir una liquidación ya cerrada, es un sistema de Ajustes/
//     Compensaciones aparte — nunca reescribir este histórico. Antes de
//     las 23:30 del día de HOY, todo se calcula en vivo (todavía puede
//     cambiar).
//
// Rendimiento (ver auditoría real contra la suite completa): calcular un
// día implica cargar TODO el contexto de pricing (Drivers/Tarifas/CPs/
// Overrides/Alias) + la ventana de envíos — si se hiciera una vez POR DÍA
// para una semana de 7, una sola vista de Choferes dispararía ~7x esa
// carga y agotaba el pool de conexiones bajo uso concurrente (reproducido
// con evidencia real). Por eso getRangeRows (el camino real que usa
// Choferes/Excel/Settlement) carga el contexto y la ventana de envíos UNA
// sola vez para toda la semana — computeDayRows/ensureDaySnapshot (por
// día) se conservan para uso puntual (tests, debug), nunca para una
// semana completa.
const { fetchEnviosForPeriod } = require("../liquidaciones/enviosWindow.service");
const liquidacionesRepo = require("../liquidaciones/liquidaciones.repository");
const operationalCorrectionRepo = require("../liquidaciones/deliveryOperationalCorrection.repository");
const driverRepo = require("./driverLiquidaciones.repository");
const { buildDriverPricingContext, priceDeliveryForDriver, PRICING_STATUS } = require("../liquidaciones/pricing.service");
const { parseFechaEstado, argentinaNowParts, formatDateKey, addDaysToKey } = require("../performance/performance.periods");
const { classifyOperationalStatus } = require("../performance/performance.statusBreakdown");
const { calculateEliteForDay } = require("./eliteDecision.service");
const historialRepo = require("../lightdata/enviosEstadoHistorial.repository");
const { resolveEliteOperationalFact } = require("../lightdata/operationalCloseResolver");

const REASON_LABEL = {
  NADIE_DESPUES_21: "Nadie en el domicilio después de las 21:00",
  REPROGRAMADO_DESPUES_21: "Reprogramado después de las 21:00",
  DEMORADO: "Demorado",
  SIN_RESOLUCION_23HS: "Sin resolución antes de las 23:00",
  ENTREGADO_DIA_SIGUIENTE: "Entregado al día siguiente de la colecta",
};

// Hora de cierre operativo del día (Argentina) — el único lugar del código
// que la define. Cambiarla acá alcanza para modificar cuándo Driver Daily
// Performance congela el día, sin recorrer nada más.
const DAILY_CLOSE_HOUR = 23;
const DAILY_CLOSE_MINUTE = 30;

// legacy.envios.origen que NUNCA pueden disparar la pérdida del Premio
// Elite del día para el resto de los envíos de un Driver (ver informe
// "LYNX — Corrección Operativa del Delivery + Auditoría Premio Elite",
// Parte 2): auditoría real sobre el 18/09 mostró que "Directo"/"TN" tienen
// 8-10x más tasa de entrega en días posteriores que MercadoLibre (34.5%/
// 41.7% vs 4.4%), con observaciones ("despachar en sucursal Andreani",
// horarios de atención acotados) que indican otro circuito logístico, no
// same-day — no deberían poder "contagiar" un mal día a los envíos
// MercadoLibre (same-day) del mismo chofer. Único lugar del código que
// define esta lista — agregar/quitar un origen acá alcanza.
const ELITE_DISQUALIFY_EXCLUDED_ORIGINS = new Set(["Directo", "TN"]);

// isFlexDelivery (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10",
// punto 3-4): definición POSITIVA de qué envío participa de Same Day
// Elite, reemplaza la dependencia de ELITE_DISQUALIFY_EXCLUDED_ORIGINS
// (una blacklist de 2 orígenes) como aproximación de "no Flex" — esa
// blacklist solo decidía quién no puede DESCALIFICAR a otros, nunca
// excluía a nadie de poder GANAR/ser causante él mismo (confirmado con
// datos reales de producción: envíos Shopify/WooCommerce ganaban y
// descalificaban Elite, contra la regla de negocio "Elite mide
// exclusivamente Flex").
//
// Auditado contra producción real (semana completa, 30.358 envíos):
// únicos orígenes existentes hoy — MercadoLibre (27.405, el único canal
// Flex real), Directo (1.993), TN (873), Shopify (23), Woo (11), y un
// remanente con origen NULL/no determinado. origen=NULL se trata
// SIEMPRE como no-Flex (nunca se asume Flex por default — ver decisión
// explícita del usuario).
//
// Turbo es una dimensión SEPARADA (fact.is_turbo) — ya excluido
// correctamente de Elite por calculateEliteForDay (ver classifyDelivery),
// sin cambios acá. Un envío Turbo SIGUE siendo origen="MercadoLibre" (es
// Flex en el sentido de canal), por eso isFlexDelivery NO vuelve a
// chequear is_turbo — ambos checks son independientes y se combinan
// aguas abajo (ver buildDayRowsFromRaw): no-Flex -> NON_FLEX; Flex+Turbo
// -> TURBO (mecanismo ya existente); Flex sin Turbo -> evaluación Elite
// real.
const FLEX_ORIGIN = "MercadoLibre";
function isFlexDelivery(origen) {
  return origen === FLEX_ORIGIN;
}

function todayKey() {
  return argentinaNowParts().dateKey;
}

// Un día se puede congelar (para siempre) en cuanto pasó su propio cierre
// operativo (23:30 Argentina) — no a medianoche. Antes de eso, HOY sigue
// abierto y se calcula en vivo. No importa si algún envío de ese día recién
// se resuelve más tarde: por definición, si no se resolvió ANTES del
// cierre, ya perdió el Premio — no hay nada que esperar.
function isDayClosed(dateKey) {
  const now = argentinaNowParts();
  if (dateKey < now.dateKey) return true;
  if (dateKey > now.dateKey) return false;
  return now.hour > DAILY_CLOSE_HOUR || (now.hour === DAILY_CLOSE_HOUR && now.minute >= DAILY_CLOSE_MINUTE);
}

async function loadDriverPricingContext() {
  const [driverRows, tariffRows, postalCodeRows, overrideRows, aliasRows, operationalCorrectionRows, polygonRows] = await Promise.all([
    driverRepo.fetchDrivers(),
    driverRepo.fetchDriverTariffs(),
    liquidacionesRepo.fetchTariffPostalCodes(),
    driverRepo.fetchDriverOverrides(),
    driverRepo.fetchDriverAliases(),
    operationalCorrectionRepo.fetchOperationalCorrections(),
    liquidacionesRepo.fetchTariffPolygons("DRIVER"),
  ]);
  return buildDriverPricingContext({ driverRows, tariffRows, postalCodeRows, overrideRows, aliasRows, operationalCorrectionRows, polygonRows });
}

// Construye el OperationalFact de UN envío (fila cruda de legacy.envios +
// driver/turbo ya resueltos por pricing) — ver informe "LYNX — Fase
// 1.5.4, paso 4". Es el único lugar donde día abierto normaliza texto
// crudo (classifyOperationalStatus) y hora (parseFechaEstado) antes de
// pasarlo a calculateEliteForDay, que nunca vuelve a tocar "Entregado"/
// "Nadie"/etc. ni strings de fecha — la frontera es exactamente
// raw status -> classifyOperationalStatus -> OperationalFact ->
// calculateEliteForDay. No incluye `same_day_as_colecta`: esa comparación
// queda eliminada como regla (decisión cerrada, ver informe) — el hecho
// relevante es el operational_status normalizado tal cual estaba en el
// momento capturado, nunca una comparación contra fecha_colecta.
// `resolvedHistoryFact` (ver "LYNX — Historial Operativo / OperationalCloseResolver"):
// opcional, el hecho que devolvió resolveOperationalClose para este
// lightdata_id a partir del historial poller — cuando existe, reemplaza
// estado/estado_ml/fecha_estado/origen de `row` (el estado ACTUAL de
// legacy.envios, que puede haber sido sobreescrito por una transición
// administrativa posterior, ver caso Brian Gonzalez). Sin historial
// (null — el caso normal para todo lo anterior al deploy de este
// mecanismo), el comportamiento es IDÉNTICO al de siempre: se usa `row`
// tal cual. `row.lightdata_id` nunca cambia (es el identificador, no un
// hecho operativo).
function buildOperationalFact(row, driverId, isTurbo, dateKey, resolvedHistoryFact = null) {
  const source = resolvedHistoryFact || row;
  const { status: operationalStatus } = classifyOperationalStatus(source.estado, source.estado_ml);
  const parsedEstado = parseFechaEstado(source.fecha_estado);
  const statusHour = parsedEstado && parsedEstado.hour !== null && parsedEstado.hour !== undefined ? parsedEstado.hour : null;
  return {
    lightdata_id: row.lightdata_id,
    driver_id: driverId,
    operational_day: dateKey,
    operational_status: operationalStatus,
    status_hour: statusHour,
    origen: source.origen,
    is_turbo: isTurbo,
  };
}

// Construye el OperationalFact de UNA fila YA CONGELADA de
// driver_daily_snapshot (ver informe "LYNX — Fase 1.5.4, Snapshot
// cerrado"). Deliberadamente NO llama classifyOperationalStatus: el hecho
// ya está normalizado y congelado en operational_status (filas escritas
// desde que insertDaySnapshotRows empezó a persistir estado_ml/origen,
// ver más abajo) — reinterpretar estado/estado_ml otra vez en cada
// lectura reabriría exactamente lo que se congeló (y, peor, usando la
// versión ACTUAL de classifyOperationalStatus contra un estado crudo
// histórico, pisando silenciosamente cuál fue la clasificación real
// observada al cierre). status_hour sí se deriva de fecha_estado_raw con
// el mismo parser/timezone que el día abierto (parseFechaEstado) — es una
// extracción mecánica de un timestamp ya congelado, no una reinterpretación
// de negocio. Filas congeladas ANTES de esta migración tienen
// origen=NULL — se propaga tal cual (ver nota en server/migration: nunca
// se completa consultando legacy.envios).
function buildOperationalFactFromSnapshotRow(row) {
  const parsedEstado = parseFechaEstado(row.fecha_estado_raw);
  const statusHour = parsedEstado && parsedEstado.hour !== null && parsedEstado.hour !== undefined ? parsedEstado.hour : null;
  const dateKey = row.fecha instanceof Date ? formatDateKey(row.fecha) : String(row.fecha).slice(0, 10);
  return {
    lightdata_id: row.lightdata_id,
    driver_id: row.driver_id,
    operational_day: dateKey,
    operational_status: row.operational_status,
    status_hour: statusHour,
    origen: row.origen,
    is_turbo: row.is_turbo,
  };
}

// HUÉRFANA desde la integración del día abierto (ver informe "LYNX — Fase
// 1.5.4, paso 4", punto 9): buildDayRowsFromRaw ya no la llama —
// reemplazada por buildOperationalFact + calculateEliteForDay
// (eliteDecision.service.js). Se deja sin borrar a propósito (pedido
// explícito: no limpiar todavía) y sin ninguna otra referencia real en el
// repo (confirmado por grep — solo queda mencionada en comentarios de
// tests). Clasifica UN envío (fila cruda de legacy.envios) para Premio
// Elite. Puro. isTurbo (ver informe "LYNX — Ajustes finales de
// Liquidaciones + Auditoría de Performance", Parte 1): Turbo tiene su
// propio esquema de incentivos, todavía sin implementar — hasta que
// exista, un envío Turbo queda TOTALMENTE afuera de Premio Elite: no
// participa del cálculo diario, no contagia el día de otros envíos del
// mismo Driver, nunca gana ni pierde. Se corta ANTES de evaluar cualquier
// otra condición — un Turbo entregado después de las 21:00, por ejemplo,
// tampoco puede disparar NADIE_DESPUES_21 para el resto del día.
function classifyEliteRow(row, dateKey, isTurbo) {
  const { status: operationalStatus } = classifyOperationalStatus(row.estado, row.estado_ml);
  if (isTurbo) {
    return { operationalStatus, eliteEligible: false, disqualifies: false, disqualifyReason: null, isTurbo: true };
  }

  const parsedEstado = parseFechaEstado(row.fecha_estado);
  const hasHour = Boolean(parsedEstado) && parsedEstado.hour !== null;
  const sameDayAsColecta = Boolean(parsedEstado) && parsedEstado.dateKey === dateKey;

  const eliteEligible = operationalStatus === "DELIVERED" && sameDayAsColecta && hasHour && parsedEstado.hour < 21;

  let disqualifies = false;
  let disqualifyReason = null;
  if ((operationalStatus === "ABSENT" || operationalStatus === "RESCHEDULED") && hasHour && parsedEstado.hour >= 21) {
    disqualifies = true;
    disqualifyReason = operationalStatus === "ABSENT" ? "NADIE_DESPUES_21" : "REPROGRAMADO_DESPUES_21";
  } else if (operationalStatus === "DELAYED") {
    disqualifies = true;
    disqualifyReason = "DEMORADO";
  } else if (operationalStatus === "IN_PROGRESS" || operationalStatus === "UNKNOWN") {
    disqualifies = true;
    disqualifyReason = "SIN_RESOLUCION_23HS";
  } else if (operationalStatus === "DELIVERED" && !sameDayAsColecta) {
    disqualifies = true;
    disqualifyReason = "ENTREGADO_DIA_SIGUIENTE";
  }

  return { operationalStatus, eliteEligible, disqualifies, disqualifyReason };
}

// Núcleo puro: dado el contexto de pricing YA CARGADO y las filas crudas de
// UN día (YA filtradas a ese día), arma las filas finales — nunca toca la
// DB. Reutilizado por computeDayRows (un día suelto), ensureRangeSnapshots
// (freeze operativo) y getRangeRows (lectura, días abiertos Y cerrados —
// ver informe "LYNX — Fase 1.5.4, Snapshot cerrado, continuación").
//
// Decisión Elite (ver informe "LYNX — Fase 1.5.4, paso 4"): ya NO viene de
// classifyEliteRow — viene de calculateEliteForDay (eliteDecision.service.js),
// la función de dominio pura. Separación en 3 pasadas explícitas:
//   1) pricing + construir OperationalFact por fila (normalización);
//   2) agrupar por driver_id (precondición real de calculateEliteForDay:
//      un solo driver_id + operational_day por ejecución) y resolver la
//      decisión Elite de cada grupo;
//   3) aplicar el Economic Result (elite_bonus/final_price, SIN cambios
//      respecto del cálculo de siempre) + adaptar UNPRICED al contrato
//      legacy — UNPRICED es un estado de PRICING, nunca una decisión
//      Elite (ver informe), así que se aplica ACÁ, después de
//      calculateEliteForDay, nunca adentro de ese dominio.
//
// frozenRowsByLightdataId (UN SOLO MOTOR, nunca dos — ver informe): Map
// opcional lightdata_id -> fila YA CONGELADA de driver_daily_snapshot.
// Cuando existe para una fila, el HECHO OPERATIVO (operational_status,
// status_hour, origen, is_turbo de Elite, y el estado/fecha_estado crudo
// que se muestra) viene del Snapshot — nunca se vuelve a derivar de
// legacy.envios, que puede haber cambiado desde el cierre. El PRICING
// (tarifa, CP/tier, Turbo de pricing, overrides, premio_elite) sigue
// siendo 100% dinámico siempre, se recalcule un día abierto o cerrado —
// hasta que exista Guardar Semana (fuera de esta etapa), la liquidación
// completa es dinámica; solo el hecho operativo Same Day es inmutable.
// driver_id para agrupar/pricing sigue resolviéndose en vivo vía
// priceDeliveryForDriver (misma resolución cadete->Driver que día
// abierto) — si algún día el cadete de un envío ya congelado cambia
// (reasignación), la fila podría agruparse distinto a como se congeló;
// es el mismo límite ya documentado y deferido ("identidad Delivery +
// operational_day", fuera de alcance de esta etapa).
// `resolvedFactsByLightdataId` (ver "LYNX — Historial Operativo"):
// Map opcional lightdata_id(string) -> fila resuelta por
// resolveOperationalClose. Solo importa para filas SIN frozenRow (un día
// ya congelado ya tiene su propio hecho inmutable vía
// buildOperationalFactFromSnapshotRow — el historial nunca lo reabre).
// null/vacío = comportamiento idéntico al de antes de este mecanismo.
function buildDayRowsFromRaw(rawRowsForDay, dateKey, ctx, frozenRowsByLightdataId = null, resolvedFactsByLightdataId = null) {
  const enriched = rawRowsForDay.map((row) => {
    const priced = priceDeliveryForDriver(row, ctx);
    const frozenRow = frozenRowsByLightdataId?.get(String(row.lightdata_id)) ?? null;
    const resolvedHistoryFact = resolvedFactsByLightdataId?.get(String(row.lightdata_id)) ?? null;
    let fact = null;
    if (priced.driverId) {
      fact = frozenRow
        ? { ...buildOperationalFactFromSnapshotRow(frozenRow), driver_id: priced.driverId }
        : buildOperationalFact(row, priced.driverId, priced.isTurbo, dateKey, resolvedHistoryFact);
    }
    return { row, priced, fact, frozenRow, resolvedHistoryFact };
  });

  // Agrupación explícita por driver — nunca implícita en el orden de SQL.
  // Las filas sin Driver resuelto no entran a ningún grupo (mismo criterio
  // que el código legacy: "sin Driver resuelto, no hay a quién asignarle
  // día/premio").
  //
  // Driver de AGRUPACIÓN ELITE vs. Driver ECONÓMICO (ver informe "LYNX —
  // Fase 1.5.4, reasignación posterior al cierre"): si el envío ya tiene
  // hecho congelado, agrupa bajo el driver QUE LO TENÍA AL CIERRE
  // (frozenRow.driver_id) — una reasignación posterior (hoy, o a futuro
  // vía Baúl) no debe poder reescribir retroactivamente la composición de
  // una jornada Elite ya cerrada. La atribución ECONÓMICA de la fila de
  // salida (quién cobra, tarifa, base_price/final_price — ver más abajo,
  // `driver_id: priced.driverId`) sigue siendo siempre la resolución EN
  // VIVO del cadete, sin cambios. Sin frozenRow (día abierto, o envío
  // todavía sin congelar), el comportamiento es idéntico al actual.
  const factsByDriver = new Map(); // driverId(string) -> OperationalFact[]
  for (const { priced, fact, frozenRow } of enriched) {
    if (!priced.driverId || !fact) continue;
    // Universo Flex (ver "LYNX — Cierre definitivo Elite/Snapshot 06/10",
    // punto 4): un envío no-Flex NUNCA entra a calculateEliteForDay — ni
    // como candidato, ni como excepción, ni como descalificador. Se
    // sintetiza su propia decisión NON_FLEX más abajo, fuera del motor.
    if (!isFlexDelivery(fact.origen)) continue;
    const key = String(frozenRow ? frozenRow.driver_id : priced.driverId);
    if (!factsByDriver.has(key)) factsByDriver.set(key, []);
    factsByDriver.get(key).push(fact);
  }

  // dayByGroupKey (ver auditoría "LYNX — Aura Flex / Elite individual vs
  // pérdida global"): calculateEliteForDay ahora devuelve, además del Map
  // por Delivery, el veredicto del DÍA separado (disqualified/reason/
  // causanteIds) — se guarda una vez por grupo (driver de agrupación) y se
  // adjunta a cada fila de ese grupo más abajo, para que nadie aguas abajo
  // tenga que volver a adivinarlo buscando una fila LOST al azar.
  const decisionByLightdataId = new Map(); // lightdata_id -> EliteDecision
  const dayByGroupKey = new Map(); // driverKey -> { disqualified, reason, causanteIds }
  for (const [groupKey, facts] of factsByDriver) {
    const { decisions, day } = calculateEliteForDay(facts, { excludedOrigins: ELITE_DISQUALIFY_EXCLUDED_ORIGINS });
    for (const [lightdataId, decision] of decisions) {
      decisionByLightdataId.set(lightdataId, decision);
    }
    dayByGroupKey.set(groupKey, day);
  }

  const finalRows = [];
  for (const { row, priced, fact, frozenRow, resolvedHistoryFact } of enriched) {
    if (!priced.driverId) continue; // sin Driver resuelto, no hay a quién asignarle día/premio

    // No-Flex (ver punto 4): nunca pasó por calculateEliteForDay, así que
    // no hay nada que buscar en decisionByLightdataId — se sintetiza una
    // decisión propia, siempre neutra (nunca elegible, nunca causante,
    // nunca cuenta como excepción de nadie). Sigue cobrando su base
    // económica con normalidad (ver `basePrice`/`finalPriceValue` abajo,
    // que no dependen de esto).
    const isFlex = isFlexDelivery(fact.origen);
    const decision = isFlex
      ? decisionByLightdataId.get(fact.lightdata_id)
      : { eligible: false, awarded: false, status: "NON_FLEX", reason: null, isCausante: false, isLateException: false };
    const groupKey = String(frozenRow ? frozenRow.driver_id : priced.driverId);
    const dayInfo = dayByGroupKey.get(groupKey) || { disqualified: false, reason: null, causanteIds: [] };

    const tariff = priced.tariffId ? ctx.tariffById.get(String(priced.tariffId)) : null;
    const eliteBonusAmount = tariff?.premio_elite !== null && tariff?.premio_elite !== undefined ? Number(tariff.premio_elite) : 0;
    const eliteBonus = decision.awarded ? eliteBonusAmount : 0;

    const basePrice = priced.finalPrice; // comercial ya resuelto (turbo/tier/manual), SIN premio
    const finalPriceValue = basePrice !== null ? Math.round((Number(basePrice) + eliteBonus) * 100) / 100 : null;

    // UNPRICED (estado de pricing, no de Elite) y TURBO/NON_FLEX ya
    // resueltos antes de llegar acá se adaptan al contrato legacy — misma
    // precedencia que el código anterior, con NON_FLEX agregado al mismo
    // nivel que TURBO (ver punto 4): ambos son "fuera de medición Elite"
    // por motivos estructurales, se muestran igual aunque el pricing
    // todavía no esté resuelto — TURBO/NON_FLEX > UNPRICED > decisión real.
    let eliteStatus;
    let eliteReason;
    if (decision.status === "TURBO" || decision.status === "NON_FLEX") {
      eliteStatus = decision.status;
      eliteReason = null;
    } else if (priced.status !== PRICING_STATUS.PRICED) {
      eliteStatus = "UNPRICED";
      eliteReason = null;
    } else {
      eliteStatus = decision.status;
      eliteReason = decision.reason;
    }

    // Reasignación posterior al freeze (ver auditoría "LYNX — Reasignación
    // Same Day / responsable operativo vs dueño económico"): si el envío
    // ya tiene hecho congelado (frozenRow) bajo UN driver, y el cadete
    // ACTUAL resuelve a OTRO driver, hay dos verdades simultáneas que
    // nunca deben mezclarse en una sola fila:
    //   - responsable operativo histórico del Same Day (frozenRow.driver_id)
    //   - dueño económico actual (priced.driverId)
    // Se emiten DOS filas del mismo envío — nunca se reabre el Snapshot,
    // nunca se duplica plata (una de las dos siempre tiene la economía en
    // null/0), nunca se recalcula Elite (ambas reusan exactamente la
    // misma `decision`/`dayInfo` ya calculada arriba).
    const isReassigned = Boolean(frozenRow) && String(frozenRow.driver_id) !== String(priced.driverId);

    if (isReassigned) {
      // Fila EVIDENCIA — bajo el driver que lo tenía al cierre. Reconstruida
      // desde frozenRow (el hecho YA congelado), nunca desde `priced` (que
      // resuelve la tarifa/username del dueño ECONÓMICO actual, no la de
      // este driver histórico). Economía en null/0: no es un pago vigente,
      // es la prueba de por qué este driver ganó/perdió Elite ese día.
      finalRows.push({
        driver_id: frozenRow.driver_id,
        fecha: dateKey,
        lightdata_id: row.lightdata_id,
        numero_tracking: frozenRow.numero_tracking,
        store_name: frozenRow.store_name,
        destinatario: frozenRow.destinatario,
        direccion: frozenRow.direccion,
        original_direccion: frozenRow.original_direccion,
        has_direccion_override: frozenRow.has_direccion_override,
        has_tier_override: frozenRow.has_tier_override,
        cp: frozenRow.cp,
        tier: frozenRow.tier,
        tariff_id: frozenRow.tariff_id,
        tariff_name: frozenRow.tariff_name,
        pricing_status: frozenRow.pricing_status,
        original_cp: frozenRow.original_cp,
        has_postal_code_override: frozenRow.has_postal_code_override,
        is_turbo: frozenRow.is_turbo,
        turbo_source: frozenRow.turbo_source,
        turbo_price: frozenRow.turbo_price,
        is_double: frozenRow.is_double,
        calculated_base_price: null,
        manual_price: frozenRow.manual_price,
        has_override: frozenRow.has_override,
        override_observation: frozenRow.override_observation,
        lightdata_username: frozenRow.lightdata_username,
        base_price: null,
        elite_eligible: decision.eligible,
        elite_awarded: decision.awarded,
        elite_bonus: 0,
        final_price: null,
        elite_status: eliteStatus,
        elite_reason: eliteReason,
        elite_is_causante: decision.isCausante === true,
        // elite_is_late_exception (ver "LYNX — Cierre definitivo Elite/
        // Snapshot 06/10", punto 6E): esta fila es una de las excepciones
        // Nadie/Reprogramado post21 que SUMAN al umbral ≤2 — nunca
        // "causante" individualmente, pero sí evidencia del conjunto
        // cuando el día se pierde por cantidad (día.reason =
        // LATE_EXCEPTION_COUNT).
        elite_is_late_exception: decision.isLateException === true,
        elite_day_status: dayInfo.disqualified ? "PERDIDO" : null,
        elite_day_reason: dayInfo.reason,
        operational_status: fact.operational_status,
        estado: frozenRow.estado,
        estado_ml: frozenRow.estado_ml ?? null,
        origen: fact.origen,
        fecha_estado_raw: frozenRow.fecha_estado_raw,
        fecha_colecta_raw: frozenRow.fecha_colecta_raw,
        // same_day (ver "LYNX — Reasignación Same Day"): no es una simple
        // comparación de fechas — es "¿este envío pertenece a la ventana
        // Same Day del driver/día que se está mostrando?". Para esta fila
        // (el driver que lo tenía al cierre), sí.
        same_day: true,
        // is_elite_evidence_only: nunca es un envío pagable — se excluye de
        // cantidad económica/pricedDeliveries/base/premio/total en
        // summarizeDriverDeliveries, pero SÍ participa de la historia/
        // performance Elite de este driver (incidencias, causante, % Elite).
        is_elite_evidence_only: true,
      });

      // Fila ECONÓMICA — bajo el dueño actual. Cobra la entrega real, pero
      // la ventana Elite de este envío ya fue consumida por el driver
      // histórico de arriba: nunca gana/pierde Elite por esto, nunca
      // aparece como causante, nunca hereda el veredicto del día ajeno, y
      // no se le muestra el motivo individual (pertenece a la
      // responsabilidad histórica del otro driver, no a su propia
      // performance de hoy).
      finalRows.push({
        driver_id: priced.driverId,
        fecha: dateKey,
        lightdata_id: row.lightdata_id,
        numero_tracking: row.numero_tracking,
        store_name: row.nombre_fantasia || null,
        destinatario: row.nombre_destinatario || null,
        direccion: priced.direccion || null,
        original_direccion: priced.originalDireccion || null,
        has_direccion_override: priced.hasDireccionOverride,
        has_tier_override: priced.hasTierOverride,
        cp: priced.cp,
        tier: priced.tier,
        tariff_id: priced.tariffId,
        tariff_name: priced.tariffName,
        pricing_status: priced.status,
        original_cp: priced.originalPostalCode,
        has_postal_code_override: priced.hasPostalCodeOverride,
        is_turbo: priced.isTurbo,
        turbo_source: priced.turboSource,
        turbo_price: priced.turboPrice,
        is_double: priced.isDouble,
        calculated_base_price: priced.calculatedBasePrice,
        manual_price: priced.manualPrice,
        has_override: priced.hasOverride,
        override_observation: priced.overrideObservation,
        lightdata_username: priced.lightdataUsername,
        base_price: basePrice,
        elite_eligible: false,
        elite_awarded: false,
        elite_bonus: 0,
        final_price: basePrice !== null ? basePrice : null,
        elite_status: null,
        elite_reason: null,
        elite_is_causante: false,
        elite_is_late_exception: false,
        elite_day_status: null,
        elite_day_reason: null,
        operational_status: fact.operational_status,
        // A diferencia de la fila evidencia (que SIEMPRE muestra el texto
        // congelado del jueves), esta fila es económica: el dueño actual
        // puede haber entregado X recién ahora, y mostrarle "Reprogramado"
        // (el estado del jueves) sería confuso junto a un pago real. Se
        // muestra el estado ACTUAL de legacy.envios — operational_status
        // (interno, nunca se expone como texto) sigue viniendo del hecho
        // congelado, pero ya queda excluido de incidencias/Elite por
        // same_day=false más abajo, así que no hay contradicción visible.
        estado: row.estado,
        estado_ml: row.estado_ml ?? null,
        origen: fact.origen,
        fecha_estado_raw: row.fecha_estado,
        fecha_colecta_raw: row.fecha_colecta,
        same_day: false,
        is_elite_evidence_only: false,
      });
      continue;
    }

    finalRows.push({
      driver_id: priced.driverId,
      fecha: dateKey,
      lightdata_id: row.lightdata_id,
      numero_tracking: row.numero_tracking,
      store_name: row.nombre_fantasia || null,
      destinatario: row.nombre_destinatario || null,
      direccion: priced.direccion || null,
      original_direccion: priced.originalDireccion || null,
      has_direccion_override: priced.hasDireccionOverride,
      has_tier_override: priced.hasTierOverride,
      cp: priced.cp,
      tier: priced.tier,
      tariff_id: priced.tariffId,
      tariff_name: priced.tariffName,
      pricing_status: priced.status,
      // Desglose comercial completo — preservado tal cual lo devuelve
      // priceDeliveryForDriver, para que OverrideEditModal / los badges de
      // excepción (Turbo/×2/Manual) sigan funcionando igual sobre un día
      // ya congelado (ver comentario en server/sql).
      original_cp: priced.originalPostalCode,
      has_postal_code_override: priced.hasPostalCodeOverride,
      is_turbo: priced.isTurbo,
      turbo_source: priced.turboSource,
      turbo_price: priced.turboPrice,
      is_double: priced.isDouble,
      calculated_base_price: priced.calculatedBasePrice,
      manual_price: priced.manualPrice,
      has_override: priced.hasOverride,
      override_observation: priced.overrideObservation,
      lightdata_username: priced.lightdataUsername,
      base_price: basePrice,
      elite_eligible: decision.eligible,
      elite_awarded: decision.awarded,
      elite_bonus: eliteBonus,
      final_price: finalPriceValue,
      elite_status: eliteStatus,
      elite_reason: eliteReason, // verdad INDIVIDUAL de este envío — nunca el motivo del día (ver auditoría "Aura Flex")
      elite_is_causante: decision.isCausante === true, // este envío fue uno de los que descalificó el día (puede haber más de uno)
      elite_is_late_exception: decision.isLateException === true, // excepción Nadie/Reprogramado post21 — suma al umbral ≤2, nunca "causante" por sí sola
      elite_day_status: dayInfo.disqualified ? "PERDIDO" : null, // veredicto del DÍA completo (grupo), igual para toda la jornada de este driver
      elite_day_reason: dayInfo.reason, // motivo del día — lo que antes se mezclaba con elite_reason
      operational_status: fact.operational_status,
      // Si hay fila congelada, el texto/hora que se MUESTRA también viene
      // del Snapshot — mostrar "Entregado" (estado actual, ya mutado) al
      // lado de un Premio "Perdido — en camino al cierre" sería
      // contradictorio con el propio hecho que se está decidiendo. Solo
      // pricing queda dinámico; lo que se exhibe del lado operativo es
      // consistente con la decisión.
      //
      // Mismo criterio aplica al historial (ver "LYNX — Historial
      // Operativo"): sin frozenRow pero CON resolvedHistoryFact, se
      // muestra el hecho resuelto (ej. "Nadie" 16:50), nunca el estado
      // actual de legacy.envios que pudo haber sido sobreescrito por una
      // transición administrativa posterior (caso Brian Gonzalez).
      estado: frozenRow ? frozenRow.estado : (resolvedHistoryFact ? resolvedHistoryFact.estado : row.estado), // texto operativo crudo — para mostrar, nunca para decidir nada
      estado_ml: (frozenRow ? frozenRow.estado_ml : (resolvedHistoryFact ? resolvedHistoryFact.estado_ml : row.estado_ml)) ?? null,
      origen: fact.origen,
      fecha_estado_raw: frozenRow ? frozenRow.fecha_estado_raw : (resolvedHistoryFact ? resolvedHistoryFact.fecha_estado : row.fecha_estado),
      fecha_colecta_raw: frozenRow ? frozenRow.fecha_colecta_raw : row.fecha_colecta,
      same_day: true,
      is_elite_evidence_only: false,
    });
  }
  return finalRows;
}

// Computa TODAS las filas (todos los Drivers) de UN día suelto — carga su
// propio contexto y ventana. Para una semana completa usar
// ensureRangeSnapshots/getRangeRows (comparten una sola carga), nunca
// llamar esto en loop.
// Dadas filas crudas de legacy.envios, consulta el historial poller de
// sus lightdata_id y devuelve Map<string, fila resuelta> — solo entradas
// para los ids que SÍ tienen historial (ver resolveOperationalClose). UNA
// sola consulta para todas las filas recibidas, mismo criterio de
// rendimiento que loadDriverPricingContext/fetchEnviosForPeriod en este
// archivo (nunca una consulta por fila).
// `operationalDay` se deriva de fecha_colecta de CADA fila (no un único
// valor para todo el batch — ensureRangeSnapshots puede traer varios días
// a la vez, ver "LYNX — Cierre definitivo Elite/Snapshot 06/10", punto 1):
// es el mismo criterio que ya usa el resto de este archivo
// (parseFechaEstado(row.fecha_colecta)?.dateKey) para decidir a qué día
// pertenece un envío.
async function buildResolvedFactsMap(rawRows) {
  const ids = rawRows.map((r) => r.lightdata_id);
  const historyByd = await historialRepo.fetchPollerHistoryByLightdataIds(ids);
  const resolved = new Map();
  for (const row of rawRows) {
    const key = String(row.lightdata_id);
    const historyRows = historyByd.get(key);
    if (!historyRows) continue;
    const operationalDay = parseFechaEstado(row.fecha_colecta)?.dateKey;
    const { fact } = resolveEliteOperationalFact(historyRows, { operationalDay });
    if (fact) resolved.set(key, fact);
  }
  return resolved;
}

async function computeDayRows(dateKey) {
  const [inDay, ctx] = await Promise.all([
    fetchEnviosForPeriod({ fromKey: dateKey, toKey: dateKey, key: dateKey }).then((r) => r.rows),
    loadDriverPricingContext(),
  ]);
  const resolvedFacts = await buildResolvedFactsMap(inDay);
  return buildDayRowsFromRaw(inDay, dateKey, ctx, null, resolvedFacts);
}

async function insertDaySnapshotRows(client, rows) {
  for (const r of rows) {
    await client.query(
      `INSERT INTO public.driver_daily_snapshot
         (driver_id, fecha, lightdata_id, numero_tracking, store_name, destinatario, direccion, original_direccion,
          has_direccion_override, has_tier_override, cp, tier,
          tariff_id, tariff_name, pricing_status, original_cp, has_postal_code_override, is_turbo, turbo_source,
          turbo_price, is_double, calculated_base_price, manual_price, has_override, override_observation, lightdata_username,
          base_price, elite_eligible, elite_awarded, elite_bonus,
          final_price, elite_status, elite_reason, operational_status, estado, estado_ml, origen, fecha_estado_raw, fecha_colecta_raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39)
       ON CONFLICT (driver_id, fecha, lightdata_id) DO NOTHING`,
      [
        r.driver_id, r.fecha, r.lightdata_id, r.numero_tracking, r.store_name, r.destinatario, r.direccion, r.original_direccion,
        r.has_direccion_override, r.has_tier_override, r.cp, r.tier,
        r.tariff_id, r.tariff_name, r.pricing_status, r.original_cp, r.has_postal_code_override, r.is_turbo, r.turbo_source,
        r.turbo_price, r.is_double, r.calculated_base_price, r.manual_price, r.has_override, r.override_observation, r.lightdata_username,
        r.base_price, r.elite_eligible, r.elite_awarded, r.elite_bonus,
        r.final_price, r.elite_status, r.elite_reason, r.operational_status, r.estado, r.estado_ml, r.origen, r.fecha_estado_raw, r.fecha_colecta_raw,
      ]
    );
  }
}

// Idempotente: si ya hay al menos una fila para ese día, no hace nada — un
// día congelado nunca se recalcula. Nunca lanza (mismo patrón que
// settlementSnapshot.service.js): si falla, el próximo intento (próxima
// lectura de ese día) lo reintenta solo. Uso puntual (un día suelto); para
// una semana completa usar ensureRangeSnapshots.
async function ensureDaySnapshot(pool, dateKey) {
  if (!isDayClosed(dateKey)) return;
  try {
    const existing = await pool.query(`SELECT 1 FROM public.driver_daily_snapshot WHERE fecha = $1 LIMIT 1`, [dateKey]);
    if (existing.rows.length) return;

    const rows = await computeDayRows(dateKey);
    if (rows.length === 0) return;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await insertDaySnapshotRows(client, rows);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error(`❌ No se pudo congelar el snapshot diario del ${dateKey}:`, err);
  }
}

function daysInRange(fromKey, toKey) {
  const days = [];
  let cursor = fromKey;
  while (cursor <= toKey) {
    days.push(cursor);
    cursor = addDaysToKey(cursor, 1);
  }
  return days;
}

// Congela TODOS los días ya cerrados de [fromKey, toKey] que todavía no
// tengan snapshot — UNA sola carga de contexto + UNA sola ventana de
// envíos para todo el rango, sin importar cuántos días falten (ver nota de
// rendimiento arriba). Nunca lanza.
//
// Devuelve { ok: true } cuando el rango queda confirmado sin nada
// pendiente (ya sea porque no había nada que congelar, o porque se acaba
// de congelar con éxito), y { ok: false } si hubo un error real — el
// único caller que mira este valor es driverDailyFreezeJob.js, para saber
// si puede confiar en la confirmación y saltear la DB en los próximos
// ticks (ver README, "¿Por qué polling...?"); getRangeRows lo sigue
// ignorando como siempre.
async function ensureRangeSnapshots(pool, fromKey, toKey) {
  const closedDays = daysInRange(fromKey, toKey).filter(isDayClosed);
  if (closedDays.length === 0) return { ok: true };

  try {
    const existing = await pool.query(
      `SELECT DISTINCT fecha::text AS fecha FROM public.driver_daily_snapshot WHERE fecha = ANY($1::date[])`,
      [closedDays]
    );
    const already = new Set(existing.rows.map((r) => r.fecha));
    const missingDays = closedDays.filter((d) => !already.has(d));
    if (missingDays.length === 0) return { ok: true };

    const minDay = missingDays.reduce((a, b) => (a < b ? a : b));
    const maxDay = missingDays.reduce((a, b) => (a > b ? a : b));
    const [inRange, ctx] = await Promise.all([
      fetchEnviosForPeriod({ fromKey: minDay, toKey: maxDay, key: minDay }).then((r) => r.rows),
      loadDriverPricingContext(),
    ]);

    const rawByDay = new Map();
    for (const row of inRange) {
      const dateKey = parseFechaEstado(row.fecha_colecta)?.dateKey;
      if (!dateKey || !missingDays.includes(dateKey)) continue;
      if (!rawByDay.has(dateKey)) rawByDay.set(dateKey, []);
      rawByDay.get(dateKey).push(row);
    }

    // Este es el momento del FREEZE — la última oportunidad de preferir el
    // hecho resuelto por el historial antes de que quede inmutable para
    // siempre en driver_daily_snapshot (ver "LYNX — Historial Operativo").
    const resolvedFacts = await buildResolvedFactsMap(inRange);
    const allRows = missingDays.flatMap((dateKey) =>
      buildDayRowsFromRaw(rawByDay.get(dateKey) || [], dateKey, ctx, null, resolvedFacts)
    );
    if (allRows.length === 0) return { ok: true };

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await insertDaySnapshotRows(client, allRows);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return { ok: true };
  } catch (err) {
    console.error(`❌ No se pudo congelar el rango ${fromKey}..${toKey}:`, err);
    return { ok: false };
  }
}

// Recomputa (SIN escribir nada — nunca toca driver_daily_snapshot) las
// filas de UNO O MÁS Drivers para un rango, usando una tarifa distinta a
// la que tienen asignada hoy — para Ajustes Manuales de Vehículo sobre una
// semana ya congelada (ver informe "LYNX — Ajustes manuales sobre semanas
// cerradas" / settlementAdjustments.service.js). `overrideTariffIdByDriverId`
// es un Map driverId(string) -> tariffId. Reutiliza EXACTAMENTE el mismo
// cómputo que ensureRangeSnapshots (loadDriverPricingContext +
// buildDayRowsFromRaw) — UNA sola carga de contexto/ventana de envíos sin
// importar cuántos Drivers traiga el Map (ver informe "LYNX — Ajustes
// finales de Liquidaciones + Auditoría de Performance", hallazgo de
// performance: antes se cargaba todo esto una vez POR DRIVER, mismo
// patrón N+1 que ya se había corregido acá mismo para el freeze normal) —
// ctx.driverById queda pisado con la tarifa nueva para CADA driver del Map
// antes de preciar, y el resultado nunca se inserta en la DB. Devuelve un
// Map driverId(string) -> filas[], una entrada por cada driver del Map de
// entrada. El llamador decide si usar este resultado en vez de las filas
// congeladas — el snapshot original queda 100% intacto.
async function recomputeDriverRowsWithTariffOverride(overrideTariffIdByDriverId, fromKey, toKey) {
  const ctx = await loadDriverPricingContext();
  const driverIds = [];
  for (const [driverId, tariffId] of overrideTariffIdByDriverId) {
    const key = String(driverId);
    const original = ctx.driverById.get(key);
    if (!original) continue;
    ctx.driverById.set(key, { ...original, tarifa_id: tariffId });
    driverIds.push(key);
  }
  if (driverIds.length === 0) return new Map();

  const { rows: inRange } = await fetchEnviosForPeriod({ fromKey, toKey, key: fromKey });
  const rawByDay = new Map();
  for (const row of inRange) {
    const dateKey = parseFechaEstado(row.fecha_colecta)?.dateKey;
    if (!dateKey || dateKey < fromKey || dateKey > toKey) continue;
    if (!rawByDay.has(dateKey)) rawByDay.set(dateKey, []);
    rawByDay.get(dateKey).push(row);
  }

  const days = daysInRange(fromKey, toKey);
  const allRows = days.flatMap((dateKey) => buildDayRowsFromRaw(rawByDay.get(dateKey) || [], dateKey, ctx));

  const rowsByDriverId = new Map(driverIds.map((id) => [id, []]));
  for (const row of allRows) {
    const key = String(row.driver_id);
    if (rowsByDriverId.has(key)) rowsByDriverId.get(key).push(row);
  }
  return rowsByDriverId;
}

async function getDaySnapshotRows(pool, dateKey, driverId = null) {
  const params = driverId ? [dateKey, driverId] : [dateKey];
  const { rows } = await pool.query(
    `SELECT * FROM public.driver_daily_snapshot WHERE fecha = $1 ${driverId ? "AND driver_id = $2" : ""} ORDER BY lightdata_id`,
    params
  );
  return rows;
}

// Único punto de lectura de UN día para el resto del sistema: si ya cerró,
// congela (si hace falta) y lee el congelado; si es HOY, calcula en vivo y
// avisa `closed:false` (todavía puede cambiar — mismo espíritu que
// PENDING/CURRENT_DAY_NOT_CLOSED en performance.sla.js). Uso puntual (un
// día suelto); para una semana completa usar getRangeRows.
async function getDayRows(pool, dateKey, driverId = null) {
  if (isDayClosed(dateKey)) {
    await ensureDaySnapshot(pool, dateKey);
    return { closed: true, rows: await getDaySnapshotRows(pool, dateKey, driverId) };
  }
  const rows = await computeDayRows(dateKey);
  return { closed: false, rows: driverId ? rows.filter((r) => String(r.driver_id) === String(driverId)) : rows };
}

// Camino REAL para una semana (Choferes, Excel, Settlement semanal):
// congela todo lo que falte de una sola pasada (ensureRangeSnapshots) y
// después hace UNA sola lectura para los días cerrados + (si corresponde)
// un cómputo en vivo para HOY — nunca un round-trip completo por día.
// Ver informe "LYNX — Fase 1.5.4, Snapshot cerrado (continuación)": un día
// operativamente cerrado ya NO lee elite_*/base_price/final_price
// directo de la columna congelada. Lee el HECHO operativo del Snapshot
// (operational_status/estado/estado_ml/origen/is_turbo al cierre) y
// recalcula la decisión Elite + el pricing EN VIVO — exactamente el mismo
// motor que un día abierto (buildDayRowsFromRaw + calculateEliteForDay),
// nunca uno paralelo. Lo único que distingue a un día cerrado de uno
// abierto es DE DÓNDE sale el hecho operativo — el resto de la
// liquidación sigue siendo dinámica hasta que exista Guardar Semana
// (fuera de esta etapa).
//
// Límite conocido y aceptado (igual que el ya documentado sobre
// reasignación de driver_id, fuera de alcance de esta etapa): si un
// envío que ya tiene Snapshot deja de aparecer en la ventana viva de
// legacy.envios (por ejemplo, se borró), no se incluye en el resultado —
// mismo comportamiento que ya tenía el día abierto para cualquier envío
// que no esté en la ventana.
async function getRangeRows(pool, fromKey, toKey, driverId = null) {
  const days = daysInRange(fromKey, toKey);
  await ensureRangeSnapshots(pool, fromKey, toKey);

  const closedDays = days.filter(isDayClosed);
  const openDays = days.filter((d) => !isDayClosed(d));

  const rowsByDay = new Map(days.map((d) => [d, []]));

  if (closedDays.length > 0) {
    const fromClosed = closedDays[0];
    const toClosed = closedDays[closedDays.length - 1];

    // Hechos operativos congelados — nunca elite_*/pricing de acá.
    const { rows: snapshotRows } = await pool.query(
      `SELECT * FROM public.driver_daily_snapshot WHERE fecha >= $1 AND fecha <= $2 ORDER BY fecha, lightdata_id`,
      [fromClosed, toClosed]
    );
    const frozenRowsByDay = new Map();
    for (const row of snapshotRows) {
      const key = row.fecha instanceof Date ? formatDateKey(row.fecha) : String(row.fecha).slice(0, 10);
      if (!frozenRowsByDay.has(key)) frozenRowsByDay.set(key, new Map());
      frozenRowsByDay.get(key).set(String(row.lightdata_id), row);
    }

    // Pricing dinámico: misma carga que ensureRangeSnapshots (UNA sola
    // ventana + UN solo contexto para todo el rango cerrado, nunca una
    // consulta por día).
    const [inRange, ctx] = await Promise.all([
      fetchEnviosForPeriod({ fromKey: fromClosed, toKey: toClosed, key: fromClosed }).then((r) => r.rows),
      loadDriverPricingContext(),
    ]);
    const rawByDay = new Map();
    for (const row of inRange) {
      const dateKey = parseFechaEstado(row.fecha_colecta)?.dateKey;
      if (!dateKey || !closedDays.includes(dateKey)) continue;
      if (!rawByDay.has(dateKey)) rawByDay.set(dateKey, []);
      rawByDay.get(dateKey).push(row);
    }

    for (const dateKey of closedDays) {
      const rows = buildDayRowsFromRaw(rawByDay.get(dateKey) || [], dateKey, ctx, frozenRowsByDay.get(dateKey) || null);
      rowsByDay.set(dateKey, driverId ? rows.filter((r) => String(r.driver_id) === String(driverId)) : rows);
    }
  }

  // Hoy (si cae en el rango) es el único día que puede necesitar cómputo en
  // vivo — nunca más de uno por llamada.
  for (const dateKey of openDays) {
    const rows = await computeDayRows(dateKey);
    rowsByDay.set(dateKey, driverId ? rows.filter((r) => String(r.driver_id) === String(driverId)) : rows);
  }

  return days.map((dateKey) => ({ dateKey, closed: isDayClosed(dateKey), rows: rowsByDay.get(dateKey) || [] }));
}

module.exports = {
  REASON_LABEL,
  DAILY_CLOSE_HOUR,
  DAILY_CLOSE_MINUTE,
  ELITE_DISQUALIFY_EXCLUDED_ORIGINS,
  isFlexDelivery,
  todayKey,
  isDayClosed,
  computeDayRows,
  ensureDaySnapshot,
  ensureRangeSnapshots,
  recomputeDriverRowsWithTariffOverride,
  getDaySnapshotRows,
  getDayRows,
  getRangeRows,
  // Exportadas para el bloque "Snapshot cerrado" (ver informe "LYNX —
  // Fase 1.5.4"): buildOperationalFactFromSnapshotRow todavía NO está
  // integrada a getRangeRows — ver STOP reportado (elite_bonus de un día
  // cerrado necesitaría tariffs.premio_elite ACTUAL, que es mutable).
  // Exportada para poder testear la construcción del hecho en aislado.
  buildOperationalFactFromSnapshotRow,
};
