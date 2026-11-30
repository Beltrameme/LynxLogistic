// Orquestación de Liquidaciones > Clientes: resuelve el período pedido
// (abierto por defecto, o una semana histórica cerrada — ver
// settlementPeriod.service.js/resolveRequestedPeriod — la regla viernes a
// jueves vive únicamente en performance.periods.js), carga legacy.envios de
// esa ventana, precia cada fila con pricing.service.js (incluye overrides
// financieros manuales, ver legacy_delivery_financial_overrides) y agrega
// por Store. Sin Express acá.
//
// Todo (resumen, detalle de un Store, y el export masivo) parte de la MISMA
// pasada de fetch+pricing (fetchPricedEnviosForRequestedPeriod +
// aggregateClientes) — nunca se re-consulta la DB ni se re-calcula un
// precio por Store, ni siquiera para el export masivo de ~180 clientes (ver
// auditoría de performance de la iteración de escalado).
const { pool } = require("../../config/database");
const repository = require("./liquidaciones.repository");
const operationalCorrectionRepo = require("./deliveryOperationalCorrection.repository");
const driverRepository = require("../driverLiquidaciones/driverLiquidaciones.repository");
const { fetchEnviosForPeriod, periodMeta } = require("./enviosWindow.service");
const settlementPeriod = require("./settlementPeriod.service");
const settlementSnapshot = require("./settlementSnapshot.service");
const { buildPricingContext, priceDelivery, PRICING_STATUS, applyDiscount, toCents, centsToMoney } = require("./pricing.service");

function money(n) {
  return Math.round(n * 100) / 100;
}

// Nombre real del Driver a partir del username/alias de LightData (ver
// auditoría UX — "Driver: mostrar nombre real, nunca username legacy"):
// Store solo conoce `cadete` (username crudo) — nunca resuelve un Driver
// entity para pricing, así que esto es EXCLUSIVAMENTE resolución de
// presentación. Reutiliza fetchDrivers()/fetchDriverAliases() — las MISMAS
// fuentes que ya usa driverLiquidaciones.service.js/driverNamesById para
// el nombre del propio Driver — nunca una tabla/relación nueva, nunca
// modifica el matching real de cadete->driver_id. Devuelve Map<username
// normalizado, nombre real | null>; ausencia de match = sin nombre, el
// caller decide el fallback al username.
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

async function loadPricingContext() {
  const [storeMapRows, storeRows, tariffRows, postalCodeRows, financialConfigRows, overrideRows, operationalCorrectionRows, polygonRows] = await Promise.all([
    repository.fetchStoreMap(),
    repository.fetchStores(),
    repository.fetchStoreTariffs(),
    repository.fetchTariffPostalCodes(),
    repository.fetchFinancialConfig(),
    repository.fetchOverrides(),
    operationalCorrectionRepo.fetchOperationalCorrections(),
    repository.fetchTariffPolygons("STORE"),
  ]);
  return buildPricingContext({ storeMapRows, storeRows, tariffRows, postalCodeRows, financialConfigRows, overrideRows, operationalCorrectionRows, polygonRows });
}

// Trae y precia TODOS los envíos del período pedido, sin filtrar por Store
// todavía — resumen, detalle de un Store y el export masivo parten de esta
// misma pasada para no duplicar la lógica de período. El fetch+filtro de
// ventana vive en enviosWindow.service.js, compartido con Choferes.
//
// periodKey (ver informe "Sprint Final — Cierre semanal", Parte 4/10):
// ausente = el período ABIERTO actual (se abre solo si hace falta, nunca
// una acción manual). Con periodKey se abre una semana HISTÓRICA tal cual
// quedó — mismo cálculo, misma función, la única diferencia es de qué
// filas de legacy.envios parte. `period.readOnly` (true si la semana ya
// cerró) es lo único que el resto del sistema necesita para bloquear
// edición — nunca una copia de los datos, siempre se calcula en vivo.
// Devuelve period=null si periodKey no existe (404, responsabilidad del
// router).
async function fetchPricedEnviosForRequestedPeriod(periodKey = null) {
  const periodRow = await settlementPeriod.resolveRequestedPeriod(pool, periodKey);
  if (!periodRow) return { period: null, priced: null };

  const period = {
    ...periodMeta(periodRow.starts_on, periodRow.ends_on, null, periodRow.period_key),
    status: periodRow.status,
    readOnly: periodRow.status !== "OPEN",
    closedAt: periodRow.closed_at,
  };

  // Semana ya cerrada: lee el cálculo YA CONGELADO (ver
  // settlementSnapshot.service.js), nunca recalcula en vivo — así un
  // cambio de tarifa/descuento/CP hoy no altera una semana histórica. Si
  // por lo que sea todavía no existe snapshot (gap de una semana cerrada
  // antes de que existiera este mecanismo), se congela ahora mismo con los
  // datos actuales — es el mejor esfuerzo posible sin el dato original.
  if (periodRow.status !== "OPEN") {
    await settlementSnapshot.ensurePeriodSnapshot(pool, periodRow);
    const snapshot = await settlementSnapshot.getStoreSnapshot(pool, periodRow.period_key);
    if (snapshot) return { period, priced: snapshot };
  }

  const [{ rows: inPeriod }, ctx, driverNames] = await Promise.all([
    fetchEnviosForPeriod({ fromKey: periodRow.starts_on, toKey: periodRow.ends_on, key: periodRow.period_key }),
    loadPricingContext(),
    loadDriverNamesByUsername(),
  ]);

  const priced = inPeriod.map((row) => ({
    ...priceDelivery(row, ctx),
    // direccion/originalDireccion/hasDireccionOverride: NO se pisan acá —
    // ya vienen resueltos por priceAgainstTariff (Corrección Operativa del
    // Delivery, ver informe "LYNX — Corrección Operativa del Delivery +
    // Auditoría Premio Elite") en el spread de arriba.
    lightdata_id: row.lightdata_id,
    numero_tracking: row.numero_tracking,
    nombre_fantasia: row.nombre_fantasia,
    nombre_destinatario: row.nombre_destinatario,
    fecha_colecta: row.fecha_colecta,
    zonas_costos_lightdata: row.zonas_costos,
    estado: row.estado, // estado OPERATIVO real (legacy.envios.estado) — nunca confundir con pricing_status, ver liquidacionesExport.js
    // Campos de solo-presentación para el Excel (ver auditoría Fase 1.5):
    // nunca participan de pricing/agregación, solo se exponen tal cual.
    fecha_estado: row.fecha_estado,
    localidad: row.localidad,
    metodo_envio: row.metodo_envio,
    cadete: row.cadete,
    // Nombre real del Driver (ver auditoría UX) — null si no matchea a
    // ningún Driver Lynx; el caller (frontend/Excel) decide el fallback a
    // `cadete`, mismo criterio que ya usa Choferes para su propio nombre.
    driver_name: row.cadete ? driverNames.get(String(row.cadete).trim().toLowerCase()) || null : null,
  }));

  return { period, priced };
}

// Fila de detalle de UN envío ya calculado: misma forma para la UI, el
// detalle individual y ambos exports (Excel individual y masivo) — un solo
// lugar que decide qué campos expone y cómo se llaman. Conserva SIEMPRE el
// valor calculado automático (calculated_*) además del final realmente
// aplicado (final_price) — un override nunca destruye el cálculo original.
function toDeliveryDetailRow(r) {
  return {
    lightdata_id: r.lightdata_id,
    tracking: r.numero_tracking,
    fecha_colecta: r.fecha_colecta,
    destinatario: r.nombre_destinatario,
    // original_direccion: legacy.envios.direccion tal cual. direccion: la
    // EFECTIVA (con corrección operativa aplicada si existe) — mismo
    // criterio que CP (ver informe "LYNX — Corrección Operativa del
    // Delivery + Auditoría Premio Elite", Parte 1).
    original_direccion: r.originalDireccion,
    direccion: r.direccion,
    has_direccion_override: r.hasDireccionOverride,
    // originalPostalCode: legacy.envios.cp tal cual, nunca se toca. cp: el
    // EFECTIVO (con corrección aplicada si existe) — es el que usa el
    // pricing y el que se muestra en todos lados excepto en el propio modal
    // de edición, que además quiere comparar ambos.
    original_cp: r.originalPostalCode,
    cp: r.cp,
    has_postal_code_override: r.hasPostalCodeOverride,
    tier: r.tier,
    has_tier_override: r.hasTierOverride,
    tariff_name: r.tariffName,
    // Estado OPERATIVO real del envío (legacy.envios.estado, vía LightData) —
    // NUNCA el pricing_status interno. "Valorizado" no es un estado del
    // envío, es un estado del proceso financiero de Lynx (ver informe).
    estado: r.estado,
    is_turbo: r.isTurbo,
    turbo_source: r.turboSource, // "REAL" | "MANUAL" | null
    turbo_price: r.turboPrice, // preview (precio COMERCIAL, sin descuento), exista o no isTurbo activo
    is_double: r.isDouble,
    calculated_base_price: r.calculatedBasePrice,
    calculated_price: r.calculatedFinalPrice, // precio COMERCIAL (turbo/tier, ×2 si corresponde) — SIN descuento
    discount: r.discount, // % del Store, informativo — el descuento se aplica agregado, nunca acá
    manual_price: r.manualPrice,
    final_price: r.finalPrice, // precio COMERCIAL final de la fila (manual ?? calculado) — SIN descuento
    pricing_status: r.status,
    pricing_reason: r.reason,
    has_override: r.hasOverride,
    override_observation: r.overrideObservation,
    zonas_costos_lightdata: r.zonas_costos_lightdata,
    // Cobranza (ver informe "Nueva respuesta LightData"): dinero del Seller
    // cobrado en la entrega — NUNCA entra en final_price, es un concepto de
    // liquidación aparte del pricing (ver summarizeDeliveries).
    lightdata_cobranza: r.lightdataCobranza,
    cobranza: r.cobranza,
    has_cobranza_override: r.hasCobranzaOverride,
    // Solo-presentación (ver auditoría Fase 1.5 — Excel): nunca entran a
    // pricing/agregación.
    fecha_estado: r.fecha_estado,
    localidad: r.localidad,
    metodo_envio: r.metodo_envio,
    cadete: r.cadete,
    driver_name: r.driver_name,
  };
}

// Resumen de un conjunto de deliveries YA calculados (un Store). Reutilizado
// por getClienteDetail y por cada hoja del export masivo — una sola fórmula
// de agregación, nunca una segunda cuenta paralela.
//
// Semántica comercial (ver informe de la iteración "presentación de
// liquidaciones"): la tarifa pertenece al ENVÍO, el descuento pertenece a
// la LIQUIDACIÓN DEL CLIENTE. subtotal = SUMA de los precios COMERCIALES de
// cada envío (final_price, que YA es turbo/tier/×2/manual pero nunca lleva
// descuento). El descuento del Store se aplica UNA sola vez, acá, sobre
// ese subtotal — nunca por fila. Suma en centavos enteros (toCents) para
// no arrastrar drift de punto flotante al sumar potencialmente cientos de
// filas; applyDiscount() es la MISMA función cents-safe que antes se usaba
// por fila, reutilizada acá a nivel agregado.
// Cobranzas (ver informe "Nueva respuesta LightData"): dinero del Seller
// que Lynx cobró en la entrega, SIEMPRE resta del pago al cliente — nunca
// se mezcla con el precio del envío (subtotal/total arriba ya están
// resueltos sin tocar cobranza). Se suma sobre TODOS los envíos del
// período, no solo los PRICED: una cobranza cobrada en un envío que no
// pudo valorizarse igual es plata real a descontar. Si las cobranzas
// superan la liquidación, el resultado nunca se muestra negativo — pasa a
// ser "MONTO A RENDIR" (el Store le debe la diferencia a Lynx).
function summarizeDeliveries(deliveries) {
  const pricedRows = deliveries.filter((d) => d.pricing_status === PRICING_STATUS.PRICED);
  const subtotalCents = pricedRows.reduce((sum, d) => sum + toCents(d.final_price), 0);
  const subtotal = centsToMoney(subtotalCents);
  const discount = deliveries[0]?.discount ?? 0;
  const total = applyDiscount(subtotal, discount);
  const discountAmount = centsToMoney(subtotalCents - toCents(total));

  const cobranzaCents = deliveries.reduce((sum, d) => sum + (d.cobranza !== null ? toCents(d.cobranza) : 0), 0);
  const cobranzaTotal = centsToMoney(cobranzaCents);
  const netCents = toCents(total) - cobranzaCents;
  const settleType = netCents >= 0 ? "TOTAL_A_PAGAR" : "MONTO_A_RENDIR";
  const netAmount = centsToMoney(Math.abs(netCents));

  return {
    deliveries: deliveries.length,
    pricedDeliveries: pricedRows.length,
    unresolvedDeliveries: deliveries.length - pricedRows.length,
    subtotalBeforeDiscount: subtotal,
    discountAmount,
    total, // "Liquidación": subtotal - descuento, SIN cobranzas
    discount,
    tariffName: deliveries[0]?.tariff_name ?? null,
    cobranzaTotal,
    settleType, // "TOTAL_A_PAGAR" | "MONTO_A_RENDIR" — nunca un monto negativo
    netAmount, // siempre >= 0; el signo/etiqueta lo da settleType
  };
}

// Agrupa TODOS los envíos ya precios por Store, de una sola pasada.
// `detailsByStoreId` queda disponible para quien necesite el detalle de
// varios/todos los Stores sin volver a tocar la DB (export masivo).
function aggregateClientes(priced) {
  const detailsByStoreId = new Map(); // storeId(string) -> deliveryRow[]
  const legacyNamesByStore = new Map();
  const metaByStoreId = new Map(); // storeId(string) -> {storeId, storeName, tariffId, tariffName}
  let unmappedDeliveries = 0;
  const unmappedNames = new Set();

  for (const item of priced) {
    if (item.status === PRICING_STATUS.UNMAPPED_STORE) {
      unmappedDeliveries += 1;
      if (item.nombre_fantasia) unmappedNames.add(item.nombre_fantasia);
      continue;
    }

    const key = String(item.storeId);
    if (!detailsByStoreId.has(key)) {
      detailsByStoreId.set(key, []);
      legacyNamesByStore.set(key, new Set());
      metaByStoreId.set(key, {
        storeId: item.storeId,
        storeName: item.storeName,
        tariffId: item.tariffId,
        tariffName: item.tariffName,
      });
    }
    detailsByStoreId.get(key).push(toDeliveryDetailRow(item));
    if (item.nombre_fantasia) legacyNamesByStore.get(key).add(item.nombre_fantasia);
  }

  // configStatus: para que Liquidaciones también sirva como radar de qué
  // Stores todavía necesitan configuración — CONFIGURADO nunca implica
  // "todo en $0 está bien", solo que el Store tiene tarifa y no le quedó
  // ningún envío pendiente esta semana.
  const CONFIG_RANK = { CONFIGURADO: 0, CON_PENDIENTES: 1, SIN_TARIFA: 2 };

  const clients = [...detailsByStoreId.entries()]
    .map(([key, deliveries]) => {
      const meta = metaByStoreId.get(key);
      const s = summarizeDeliveries(deliveries);
      const tariff = meta.tariffId ? { id: meta.tariffId, name: meta.tariffName } : null;
      const configStatus = !tariff ? "SIN_TARIFA" : s.unresolvedDeliveries > 0 ? "CON_PENDIENTES" : "CONFIGURADO";
      return {
        storeId: meta.storeId,
        storeName: meta.storeName,
        tariff,
        discount: s.discount,
        deliveries: s.deliveries,
        pricedDeliveries: s.pricedDeliveries,
        unresolvedDeliveries: s.unresolvedDeliveries,
        subtotalBeforeDiscount: s.subtotalBeforeDiscount,
        discountAmount: s.discountAmount,
        total: s.total, // "Liquidación": subtotal - descuento, SIN cobranzas (sin cambios de significado)
        cobranzaTotal: s.cobranzaTotal,
        settleType: s.settleType,
        netAmount: s.netAmount,
        legacyNames: [...(legacyNamesByStore.get(key) || [])].sort(),
        configStatus,
      };
    })
    .sort((a, b) => {
      const rankDiff = CONFIG_RANK[a.configStatus] - CONFIG_RANK[b.configStatus];
      if (rankDiff !== 0) return rankDiff;
      return (a.storeName || "").localeCompare(b.storeName || "");
    });

  const summary = {
    totalDeliveries: priced.length,
    pricedDeliveries: priced.filter((p) => p.status === PRICING_STATUS.PRICED).length,
    unresolvedDeliveries: priced.filter((p) => p.status !== PRICING_STATUS.PRICED).length,
    totalAmount: money(clients.reduce((sum, c) => sum + c.total, 0)),
  };

  return {
    clients,
    summary,
    unmapped: { deliveries: unmappedDeliveries, distinctLegacyNames: [...unmappedNames].sort() },
    detailsByStoreId,
  };
}

async function getClientesSummary(periodKey = null) {
  const { period, priced } = await fetchPricedEnviosForRequestedPeriod(periodKey);
  if (!period) return { period: null, notFound: true };
  const { clients, summary, unmapped } = aggregateClientes(priced);
  return { period, summary, clients, unmapped };
}

async function getClienteDetail(storeId, periodKey = null) {
  const [{ period, priced }, storeRow] = await Promise.all([
    fetchPricedEnviosForRequestedPeriod(periodKey),
    repository.fetchStoreById(storeId),
  ]);
  if (!period) return { period: null, notFound: true };

  const deliveries = priced
    .filter((p) => String(p.storeId) === String(storeId))
    .map(toDeliveryDetailRow);
  const summary = summarizeDeliveries(deliveries);

  return {
    period,
    store: storeRow ? { id: storeRow.id, name: storeRow.nombre_fantasia } : { id: Number(storeId), name: null },
    storeFound: Boolean(storeRow),
    summary,
    deliveries,
  };
}

// Para el export masivo: UNA sola pasada de fetch+pricing+agregación,
// resumen + detalle de CADA Store ya agrupado — nunca vuelve a tocar la DB
// por Store (ver sección de performance del informe de la iteración).
async function getClientesWithDetails(periodKey = null) {
  const { period, priced } = await fetchPricedEnviosForRequestedPeriod(periodKey);
  if (!period) return { period: null, notFound: true };
  const { clients, summary, unmapped, detailsByStoreId } = aggregateClientes(priced);

  const detailByStoreId = new Map();
  for (const c of clients) {
    const deliveries = detailsByStoreId.get(String(c.storeId)) || [];
    detailByStoreId.set(String(c.storeId), { summary: summarizeDeliveries(deliveries), deliveries });
  }

  return { period, summary, clients, unmapped, detailByStoreId };
}

// Caja (ver informe "Sprint Operativo — cierre", Parte 5): SOLO los envíos
// con cobranza > 0 del período — un envío con total_cobranza == 0 (o sin
// cobranza) se descarta directamente, no aparece ni en $0. Reutiliza la
// MISMA pasada de fetch+pricing que el resto de Liquidaciones (nunca una
// segunda consulta/cálculo) — la Caja es una vista distinta de los mismos
// datos, no un módulo de pricing nuevo. Nunca se mezcla con la liquidación:
// no expone precio, descuento ni total, solo Tracking/Store/Fecha/Cobranza/Estado.
async function getCajaEnvios(periodKey = null) {
  const { period, clients, detailByStoreId, notFound } = await getClientesWithDetails(periodKey);
  if (notFound) return { period: null, notFound: true };
  const storeNameById = new Map(clients.map((c) => [String(c.storeId), c.storeName]));

  const envios = [];
  for (const [storeId, { deliveries }] of detailByStoreId) {
    for (const d of deliveries) {
      if (!d.cobranza || d.cobranza <= 0) continue;
      envios.push({
        lightdata_id: d.lightdata_id,
        tracking: d.tracking,
        store_name: storeNameById.get(storeId) || null,
        fecha_colecta: d.fecha_colecta,
        cobranza: d.cobranza,
        estado: d.estado,
      });
    }
  }

  const total = envios.reduce((sum, e) => sum + e.cobranza, 0);
  return { period, envios, total };
}

// ¿El envío realmente pertenece a este Store? Mismo legacy_store_map que
// usa el pricing. Reutilizada por setDeliveryOverride y por
// operationalReports.service.js (crear un Reporte Operativo de Store
// necesita la MISMA validación, nunca una segunda versión de esto).
async function verifyEnvioBelongsToStore(envio, storeId) {
  const storeMapRows = await repository.fetchStoreMap();
  const legacyName = String(envio.nombre_fantasia || "").trim();
  const resolvedStoreId = storeMapRows.find((r) => r.legacy_nombre_fantasia === legacyName)?.store_id;
  return Boolean(resolvedStoreId) && String(resolvedStoreId) === String(storeId);
}

// Crea/actualiza/limpia el override financiero manual de UN envío. Valida
// que el envío realmente pertenezca al Store indicado (resuelto por el
// mismo legacy_store_map que usa el pricing) ANTES de escribir — nunca
// confía en el storeId que manda el cliente sin verificarlo server-side.
// Devuelve el detalle del cliente ya refrescado (misma pasada de pricing),
// para que la UI pueda repintar sin un segundo request.
// Escribe la Corrección Operativa del Delivery (compartida — ver informe
// "LYNX — Corrección Operativa del Delivery + Auditoría Premio Elite",
// Parte 1) + el override financiero propio de Store, en la MISMA llamada.
// Corregir el CP desde Clientes ahora deja la MISMA fila que vería
// Choferes si corrigiera lo mismo — nunca dos copias independientes.
async function setDeliveryOverride({ storeId, lightdataId, manualPrice, forceTurbo, doublePrice, postalCodeOverride, direccionOverride, tierOverride, cobranzaOverride, observation, actorId }) {
  const envio = await repository.fetchEnvioById(lightdataId);
  if (!envio) {
    return { ok: false, error: "ENVIO_NOT_FOUND" };
  }

  if (!(await verifyEnvioBelongsToStore(envio, storeId))) {
    return { ok: false, error: "STORE_MISMATCH" };
  }

  // Ciclo de vida de la liquidación (ver informe "Sprint Final — Cierre
  // semanal", Parte 4): un envío de una semana ya CERRADA es de solo
  // lectura — ningún override nuevo, pase lo que pase. Única fuente de
  // verdad: la fecha_colecta del envío contra el período hoy abierto.
  const { writable } = await settlementPeriod.isDateWritable(pool, envio.fecha_colecta);
  if (!writable) {
    return { ok: false, error: "PERIOD_CLOSED" };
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
    repository.upsertOverride({
      lightdataId,
      storeId,
      manualPrice,
      cobranzaOverride,
      observation,
      actorId,
    }),
  ]);

  const detail = await getClienteDetail(storeId);
  return { ok: true, detail };
}

module.exports = {
  fetchPricedEnviosForRequestedPeriod,
  getClientesSummary,
  getClienteDetail,
  getClientesWithDetails,
  getCajaEnvios,
  setDeliveryOverride,
  verifyEnvioBelongsToStore,
};
