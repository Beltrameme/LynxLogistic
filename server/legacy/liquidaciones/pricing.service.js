// Motor de pricing Cliente (Store) para Liquidaciones. Puro: no toca la
// base de datos ni Express — recibe filas ya cargadas y devuelve el
// resultado. Así se puede testear con fixtures, sin DB real.
//
// Pipeline (ver informe de diseño de la iteración):
//   delivery.nombre_fantasia -> legacy_store_map -> store_data -> tarifa_id
//   -> tariffs (type='STORE') -> Turbo (real o manual) ? price_turbo
//                               : effectivePostalCode -> tariff_postal_codes -> tier -> price_<tier>
//   -> commercialPrice (×2 Doble si aplica) -> override.manual_price (si existe) -> finalPrice
//
// IMPORTANTE — semántica de descuento (ver informe de la iteración
// "presentación de liquidaciones"): la tarifa pertenece al ENVÍO, el
// descuento pertenece a la LIQUIDACIÓN DEL CLIENTE. Por eso acá NUNCA se
// aplica el descuento del Store por fila — cada envío expone su precio
// COMERCIAL completo (turbo/CP-tier/×2/manual, lo que corresponda), y el
// descuento se aplica UNA sola vez, a nivel agregado, sobre la suma de esos
// precios (ver liquidaciones.service.js: subtotal -> descuento -> total).
//
// Precedencia de pricing (ver informe de la iteración "overrides"):
//   1. manual_price explícito (override) — SIEMPRE gana. Es el precio
//      COMERCIAL asignado a mano, no un "final ya descontado": entra al
//      subtotal igual que cualquier otro precio.
//   2. ×2 Doble — el doble del precio comercial aplicable (turbo o CP/tier).
//   3. Turbo (real o manual) -> tariff.price_turbo.
//   4. effectivePostalCode -> tier -> price_<tier> normal.
//   5. Pendiente (estado explícito) si nada de lo anterior resuelve.
//
// CP override (ver informe de la iteración "corrección de CP"):
// effectivePostalCode = override.postal_code_override ?? legacy.envios.cp.
// legacy.envios.cp NUNCA se modifica — la corrección vive exclusivamente en
// legacy_delivery_financial_overrides, igual que manual_price/force_turbo.
//
// Fuente de precios: EXCLUSIVAMENTE nuestras tariffs/tariff_postal_codes.
// legacy.envios.zonas_costos (Lightdata) nunca se usa para calcular precio,
// solo se puede mostrar como dato de auditoría/comparación. NO se infieren
// zonas por rango numérico de CP — si el CP (original o corregido) no está
// cargado en tariff_postal_codes para esa tarifa, el envío queda pendiente.
//
// Polígonos (Sistema → Zonas → Configuración, apagado de fábrica): si la
// configuración dice que la liquidación va por polígono, el llamador pasa
// `polygonRows` (polígonos de las zonas vinculadas a cada tarifa) y un envío
// con latitud/longitud de LightData que cae en uno toma el tier de ese
// vínculo antes de mirar el CP. No pisa nada manual: Turbo, tier_override,
// CP corregido o dirección corregida siguen mandando (con la dirección o el
// CP corregidos, las coordenadas de LightData ya no son confiables). Sin
// polygonRows, todo queda exactamente como antes.
//
// Un envío que no puede valorizarse NUNCA se convierte en $0: queda con un
// estado explícito (ver PRICING_STATUS) y calculatedBasePrice/finalPrice en
// null — salvo que tenga manual_price, que por definición SIEMPRE valoriza.

const PRICING_STATUS = {
  PRICED: "PRICED",
  UNMAPPED_STORE: "UNMAPPED_STORE",
  // Liquidaciones -> Choferes: cadete NULL/vacío, o cadete que no matchea
  // ningún driver_data.lightdata_username (ver server/legacy/driverLink/).
  // Mismo nivel que UNMAPPED_STORE — nunca se infiere, nunca $0.
  UNMAPPED_DRIVER: "UNMAPPED_DRIVER",
  NO_TARIFF: "NO_TARIFF",
  UNKNOWN_POSTAL_CODE: "UNKNOWN_POSTAL_CODE",
  NO_TIER: "NO_TIER",
  INVALID_PRICE: "INVALID_PRICE",
  TURBO_PRICE_NOT_CONFIGURED: "TURBO_PRICE_NOT_CONFIGURED",
};

const TIER_PRICE_FIELD = {
  CABA: "price_caba",
  GBA1: "price_gba1",
  GBA2: "price_gba2",
  GBA3: "price_gba3",
};

const POSTAL_CODE_RE = /^\d{4}$/;

const tariffPolygons = require("../../current/zones/tariffPolygons");

// Detección de ML Turbo REAL. Fuente ÚNICA y OFICIAL: legacy.envios.turbo
// ("Si"/"No", tal como lo copia lightdataPollerMapper.js de la respuesta
// real de LightData). origen queda PURAMENTE informativo — ya NO se infiere
// Turbo desde origen="ML TURBO" (LightData nunca llegó a exponer eso; ver
// historial de este archivo). Encapsulado a propósito: si LightData volviera
// a cambiar el contrato, este es el ÚNICO lugar que hay que tocar — nada de
// heurísticas con costo_envio, metodo_envio vacío, CP, horario, etc.
function isRealTurbo(row) {
  const normalized = String(row?.turbo ?? "").trim().toLowerCase();
  return normalized === "si";
}

// Plata en centavos enteros hasta el último paso: evita el drift de punto
// flotante de JS (p.ej. sumar cientos de precios en float puede acumular
// error). El descuento se aplica como basis points (0.05 -> 500) sobre
// centavos enteros, con un único redondeo al final. Exportadas para que
// liquidaciones.service.js use la MISMA aritmética al sumar el subtotal de
// una liquidación completa — nunca una segunda implementación paralela.
function toCents(n) {
  return Math.round(Number(n) * 100);
}
function centsToMoney(c) {
  return c / 100;
}
function applyDiscount(basePrice, descuento) {
  const baseCents = toCents(basePrice);
  const bps = Math.round(Number(descuento) * 10000);
  const finalCents = Math.round((baseCents * (10000 - bps)) / 10000);
  return centsToMoney(finalCents);
}
function doubleMoney(price) {
  return centsToMoney(toCents(price) * 2);
}

// Une la Corrección Operativa del Delivery (compartida, ver informe "LYNX —
// Corrección Operativa del Delivery + Auditoría Premio Elite", Parte 1:
// CP/dirección/zona/Turbo/×2 Doble — UNA sola fuente para Store y Driver)
// con el override FINANCIERO propio de cada entidad (manual_price/
// cobranza_override, que sí son números distintos Store vs Driver). Un
// mismo envío corregido desde Clientes o desde Choferes termina leyendo
// exactamente la misma fila operativa en ambos lados — nunca dos copias
// que puedan desincronizarse.
function mergeOverrideMaps(operationalRows, financialRows) {
  const operationalById = new Map();
  for (const r of operationalRows) operationalById.set(String(r.lightdata_id), r);

  const financialById = new Map();
  for (const r of financialRows) financialById.set(String(r.lightdata_id), r);

  const merged = new Map();
  const allIds = new Set([...operationalById.keys(), ...financialById.keys()]);
  for (const id of allIds) {
    merged.set(id, { ...(operationalById.get(id) || {}), ...(financialById.get(id) || {}) });
  }
  return merged;
}

// Arma los mapas de lookup una sola vez por request, no por fila.
function buildPricingContext({ storeMapRows, storeRows, tariffRows, postalCodeRows, financialConfigRows, overrideRows = [], operationalCorrectionRows = [], polygonRows = [] }) {
  const storeIdByLegacyName = new Map();
  for (const r of storeMapRows) storeIdByLegacyName.set(r.legacy_nombre_fantasia, r.store_id);

  const storeById = new Map();
  for (const r of storeRows) storeById.set(String(r.id), r);

  const tariffById = new Map();
  for (const r of tariffRows) tariffById.set(String(r.id), r);

  const tierByTariffCp = new Map();
  for (const r of postalCodeRows) tierByTariffCp.set(`${r.tariff_id}:${r.postal_code}`, r.tier);

  const discountByStoreId = new Map();
  for (const r of financialConfigRows) discountByStoreId.set(String(r.store_id), Number(r.descuento));

  const overrideByLightdataId = mergeOverrideMaps(operationalCorrectionRows, overrideRows);

  const polygonsByTariff = tariffPolygons.indexByTariff(polygonRows ?? []);

  return { storeIdByLegacyName, storeById, tariffById, tierByTariffCp, discountByStoreId, overrideByLightdataId, polygonsByTariff };
}

function baseResult(overrides) {
  return {
    status: null,
    reason: null,
    storeId: null,
    storeName: null,
    tariffId: null,
    tariffName: null,
    originalPostalCode: null, // legacy.envios.cp, tal cual — nunca se toca
    cp: null, // effectivePostalCode: postal_code_override ?? originalPostalCode (lo que se usa/muestra)
    hasPostalCodeOverride: false,
    originalDireccion: null, // legacy.envios.direccion, tal cual — nunca se toca
    direccion: null, // direccion_override ?? originalDireccion (lo que se usa/muestra)
    hasDireccionOverride: false,
    hasTierOverride: false, // tier vino de tier_override (bypass del lookup CP->tier), no del cálculo automático
    tier: null,
    isTurbo: false,
    turboSource: null, // "REAL" | "MANUAL" | null
    turboPrice: null, // preview: precio Turbo de la tarifa (SIN descuento — el descuento es agregado), exista o no isTurbo activo ahora
    isDouble: false,
    calculatedBasePrice: null, // precio de tarifa (turbo o tier) ACTIVO, ANTES de ×2. Nunca lleva descuento.
    calculatedFinalPrice: null, // precio COMERCIAL del envío: calculatedBasePrice ×2 si corresponde. Tampoco lleva descuento — eso es agregado (ver liquidaciones.service.js).
    discount: null, // % de descuento del Store, informativo — NO se aplica acá
    manualPrice: null, // override.manual_price: precio COMERCIAL asignado a mano, entra al subtotal igual que cualquier otro
    finalPrice: null, // precio COMERCIAL final de la fila: manualPrice ?? calculatedFinalPrice — SIN descuento
    hasOverride: false,
    overrideObservation: null,
    // Cobranza (ver informe "Nueva respuesta LightData"): dinero del Seller
    // que Lynx cobra en la entrega y descuenta de la liquidación del Store.
    // NUNCA participa de manualPrice/calculatedFinalPrice/finalPrice — es un
    // concepto de liquidación paralelo al pricing, no un componente de él.
    lightdataCobranza: null, // legacy.envios.total_cobranza tal cual, nunca se toca
    cobranza: null, // efectivo: cobranzaOverride ?? lightdataCobranza (lo que se usa/muestra)
    hasCobranzaOverride: false,
    ...overrides,
  };
}

// Extrae del override (ya fusionado: Corrección Operativa del Delivery +
// override financiero de la entidad, ver mergeOverrideMaps) los campos de
// excepción, más las banderas derivadas (hasOverride/overrideObservation).
// Puro, entity-agnostic: Store y Driver comparten exactamente la misma
// Corrección Operativa (CP/dirección/zona/turbo/doble) — solo el override
// financiero (manual_price/cobranza) cambia de qué tabla vino.
function extractOverrideFields(override) {
  const manualPrice = override?.manual_price !== undefined && override?.manual_price !== null ? Number(override.manual_price) : null;
  const forceTurbo = override?.force_turbo === true;
  const isDouble = override?.double_price === true;
  const postalCodeOverrideRaw = override?.postal_code_override ?? null;
  const hasPostalCodeOverride = postalCodeOverrideRaw !== null && postalCodeOverrideRaw !== "";
  const direccionOverrideRaw = override?.direccion_override ?? null;
  const hasDireccionOverride = direccionOverrideRaw !== null && direccionOverrideRaw !== "";
  const tierOverrideRaw = override?.tier_override ?? null;
  const hasTierOverride = tierOverrideRaw !== null && tierOverrideRaw !== "";
  const cobranzaOverride = override?.cobranza_override !== undefined && override?.cobranza_override !== null ? Number(override.cobranza_override) : null;
  const hasCobranzaOverride = cobranzaOverride !== null;
  const hasOverride = manualPrice !== null || forceTurbo || isDouble || hasPostalCodeOverride || hasDireccionOverride || hasTierOverride || hasCobranzaOverride;
  const overrideObservation = hasOverride ? override?.observation ?? null : null;
  return {
    manualPrice, forceTurbo, isDouble, postalCodeOverrideRaw, hasPostalCodeOverride,
    direccionOverrideRaw, hasDireccionOverride, tierOverrideRaw, hasTierOverride,
    cobranzaOverride, hasCobranzaOverride, hasOverride, overrideObservation,
  };
}

// legacy.envios.total_cobranza es TEXT (copiado literal de LightData, igual
// que costo_envio) — puede venir ausente, vacío, o no numérico. Nunca se
// infiere: si no parsea a un número válido, es null (sin cobranza), jamás 0.
function parseCobranza(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// Núcleo de pricing: dado un envío YA resuelto a una entidad (Store o
// Driver, según quien llame) con su `tariff` (o null si la entidad no
// tiene una asignada) y su `override`, calcula el precio COMERCIAL
// (turbo/CP-tier/×2/manual). Puro y entity-agnostic — nunca supo ni le
// importa si la entidad es un Store o un Driver; eso lo agrega el
// llamador (storeId/storeName+discount en priceDelivery, driverId/
// driverName+lightdataUsername en priceDeliveryForDriver). `tierByTariffCp`
// es la misma tabla tariff_postal_codes para ambos tipos de tarifa.
//
// Devuelve un objeto PARCIAL — nunca status/reason de "entidad no
// resuelta" (UNMAPPED_STORE, etc.), eso es responsabilidad exclusiva del
// llamador, que conoce su propia entidad.
function priceAgainstTariff(row, tariff, override, tierByTariffCp, polygonsByTariff = null) {
  const {
    manualPrice, forceTurbo, isDouble, postalCodeOverrideRaw, hasPostalCodeOverride,
    direccionOverrideRaw, hasDireccionOverride, tierOverrideRaw, hasTierOverride,
    cobranzaOverride, hasCobranzaOverride, hasOverride, overrideObservation,
  } = extractOverrideFields(override);
  const originalPostalCode = row.cp || null;
  const effectivePostalCode = hasPostalCodeOverride ? String(postalCodeOverrideRaw).trim() : originalPostalCode;
  const originalDireccion = row.direccion || null;
  const effectiveDireccion = hasDireccionOverride ? direccionOverrideRaw : originalDireccion;
  const realTurbo = isRealTurbo(row);
  const isTurbo = forceTurbo || realTurbo;
  const turboSource = forceTurbo ? "MANUAL" : realTurbo ? "REAL" : null;
  const lightdataCobranza = parseCobranza(row.total_cobranza);
  const cobranza = hasCobranzaOverride ? cobranzaOverride : lightdataCobranza;

  const identity = {
    originalPostalCode, cp: effectivePostalCode, hasPostalCodeOverride,
    originalDireccion, direccion: effectiveDireccion, hasDireccionOverride,
    isTurbo, turboSource, isDouble, overrideObservation, lightdataCobranza, cobranza, hasCobranzaOverride,
  };

  if (!tariff) {
    // Sin tarifa asignada: el cálculo automático no puede resolver nada,
    // pero un manual_price SÍ puede rescatar el envío (ver "resolver
    // excepciones esta semana" en el informe de la iteración).
    if (manualPrice !== null) {
      return { ...identity, status: PRICING_STATUS.PRICED, manualPrice, finalPrice: manualPrice, hasOverride: true };
    }
    return { ...identity, status: PRICING_STATUS.NO_TARIFF, hasOverride };
  }

  // Preview de Turbo: independiente de si isTurbo está activo ahora, para
  // que el modal de edición pueda mostrar "Turbo $X" antes de confirmar.
  // Precio COMERCIAL puro — sin descuento, eso es agregado (Store) o
  // todavía no existe (Driver, ver informe Liquidaciones -> Choferes).
  const turboPriceRaw = tariff.price_turbo;
  const turboPrice = turboPriceRaw !== null && turboPriceRaw !== undefined ? Number(turboPriceRaw) : null;

  // --- Resolución del precio COMERCIAL activo (turbo o CP/tier) ------------
  let calcStatus = null;
  let calcReason = null;
  let calculatedBasePrice = null;
  let tier = null;
  // Polígono antes que CP, salvo que haya algo puesto a mano (ver arriba).
  const polygonTier = !isTurbo && !hasTierOverride && !hasPostalCodeOverride && !hasDireccionOverride
    ? tariffPolygons.tierAt(polygonsByTariff?.get(String(tariff.id)), row.latitud, row.longitud)
    : null;

  if (isTurbo) {
    if (turboPriceRaw === null || turboPriceRaw === undefined) {
      calcStatus = PRICING_STATUS.TURBO_PRICE_NOT_CONFIGURED;
      calcReason = `Tarifa ${tariff.name} sin price_turbo configurado`;
    } else {
      calculatedBasePrice = Number(turboPriceRaw);
    }
  } else if (hasTierOverride) {
    // Zona forzada directamente (ver informe "LYNX — Corrección Operativa
    // del Delivery", Parte 1) — bypass del lookup CP->tier vía
    // tariff_postal_codes, para el puñado de casos donde el CP ya está
    // bien pero la zona que le asigna la tarifa es incorrecta.
    tier = tierOverrideRaw;
    const basePriceRaw = tariff[TIER_PRICE_FIELD[tier]];
    if (basePriceRaw === null || basePriceRaw === undefined || Number.isNaN(Number(basePriceRaw))) {
      calcStatus = PRICING_STATUS.INVALID_PRICE;
      calcReason = `Tarifa ${tariff.name} sin precio cargado para ${tier}`;
    } else {
      calculatedBasePrice = Number(basePriceRaw);
    }
  } else if (polygonTier) {
    // Cayó en un polígono de una zona vinculada a esta tarifa (ver arriba).
    tier = polygonTier.tier;
    const basePriceRaw = tariff[TIER_PRICE_FIELD[tier]];
    if (basePriceRaw === null || basePriceRaw === undefined || Number.isNaN(Number(basePriceRaw))) {
      calcStatus = PRICING_STATUS.INVALID_PRICE;
      calcReason = `Tarifa ${tariff.name} sin precio cargado para ${tier}`;
    } else {
      calculatedBasePrice = Number(basePriceRaw);
    }
  } else {
    const cp = String(effectivePostalCode || "").trim();
    if (!POSTAL_CODE_RE.test(cp)) {
      calcStatus = PRICING_STATUS.UNKNOWN_POSTAL_CODE;
      calcReason = `CP inválido o ausente: "${effectivePostalCode || ""}"`;
    } else {
      tier = tierByTariffCp.get(`${tariff.id}:${cp}`);
      if (!tier) {
        calcStatus = PRICING_STATUS.NO_TIER;
        calcReason = `CP ${cp} sin zona cargada para la tarifa ${tariff.name}`;
      } else {
        const basePriceRaw = tariff[TIER_PRICE_FIELD[tier]];
        if (basePriceRaw === null || basePriceRaw === undefined || Number.isNaN(Number(basePriceRaw))) {
          calcStatus = PRICING_STATUS.INVALID_PRICE;
          calcReason = `Tarifa ${tariff.name} sin precio cargado para ${tier}`;
        } else {
          calculatedBasePrice = Number(basePriceRaw);
        }
      }
    }
  }

  // Precio COMERCIAL de la fila: calculatedBasePrice, ×2 si corresponde.
  // NUNCA lleva el descuento del Store acá — eso se aplica una sola vez,
  // a nivel de la liquidación completa (ver liquidaciones.service.js).
  const calculatedFinalPrice = calculatedBasePrice !== null ? (isDouble ? doubleMoney(calculatedBasePrice) : calculatedBasePrice) : null;

  const withTariff = { ...identity, tariffId: tariff.id, tariffName: tariff.name, tier, hasTierOverride, turboPrice, ...(polygonTier ? { tierZone: polygonTier.zone_name } : {}) };

  // --- manual_price siempre gana, incluso si el cálculo automático falló ---
  // Es el precio COMERCIAL asignado a mano, no un "final ya descontado":
  // entra al subtotal de la liquidación igual que cualquier otro precio.
  if (manualPrice !== null) {
    return { ...withTariff, status: PRICING_STATUS.PRICED, calculatedBasePrice, calculatedFinalPrice, manualPrice, finalPrice: manualPrice, hasOverride: true };
  }

  if (calcStatus) {
    return { ...withTariff, status: calcStatus, reason: calcReason, hasOverride };
  }

  return { ...withTariff, status: PRICING_STATUS.PRICED, calculatedBasePrice, calculatedFinalPrice, finalPrice: calculatedFinalPrice, hasOverride };
}

// Precia UN envío (fila mínima: nombre_fantasia, cp, origen, lightdata_id)
// contra el contexto ya cargado. No muta `row` ni `ctx`.
function priceDelivery(row, ctx) {
  const legacyName = String(row.nombre_fantasia || "").trim();
  const storeId = legacyName ? ctx.storeIdByLegacyName.get(legacyName) : undefined;

  if (!storeId) {
    return baseResult({
      status: PRICING_STATUS.UNMAPPED_STORE,
      reason: legacyName ? `Store legacy "${legacyName}" no está mapeado` : "Envío sin nombre_fantasia (Store)",
      originalPostalCode: row.cp || null,
      cp: row.cp || null,
    });
  }

  // El descuento depende solo del Store, no de si este envío puntual llega
  // a valorizarse — se resuelve apenas se conoce el Store para que el
  // resumen por cliente siempre pueda mostrarlo (informativo, nunca se
  // aplica por fila).
  const discount = ctx.discountByStoreId.get(String(storeId)) ?? 0;
  const store = ctx.storeById.get(String(storeId));
  const tariff = store?.tarifa_id ? ctx.tariffById.get(String(store.tarifa_id)) : null;
  const override = row.lightdata_id !== undefined ? ctx.overrideByLightdataId.get(String(row.lightdata_id)) : null;

  const core = priceAgainstTariff(row, tariff, override, ctx.tierByTariffCp, ctx.polygonsByTariff);
  const reason = core.status === PRICING_STATUS.NO_TARIFF ? `Store "${store?.nombre_fantasia || storeId}" sin tarifa STORE asignada` : core.reason;

  return baseResult({
    ...core,
    reason,
    storeId,
    storeName: store?.nombre_fantasia || null,
    discount,
  });
}

// ============================================================
// Liquidaciones -> Choferes: mismo motor (priceAgainstTariff), distinta
// resolución de entidad. Pipeline:
//   delivery.cadete -> normalize(TRIM+lowercase) -> driver_data.lightdata_username
//   -> driver_data.tarifa_id -> tariffs (type='DRIVER') -> priceAgainstTariff
// Sin descuento (no es un concepto de Driver, ver informe): el campo
// `discount` de baseResult simplemente no existe en baseDriverResult.
// Premio Elite/Colecta: preparados pero NO calculados todavía (ver
// driverLiquidaciones.service.js summarizeDriverDeliveries).
// ============================================================

function baseDriverResult(overrides) {
  return {
    status: null,
    reason: null,
    driverId: null,
    driverName: null, // first_name + last_name de driver_data/users, o null si "NECESITA_IDENTIDAD"
    lightdataUsername: null,
    tariffId: null,
    tariffName: null,
    originalPostalCode: null,
    cp: null,
    hasPostalCodeOverride: false,
    originalDireccion: null,
    direccion: null,
    hasDireccionOverride: false,
    hasTierOverride: false,
    tier: null,
    isTurbo: false,
    turboSource: null,
    turboPrice: null,
    isDouble: false,
    calculatedBasePrice: null,
    calculatedFinalPrice: null,
    manualPrice: null,
    finalPrice: null,
    hasOverride: false,
    overrideObservation: null,
    ...overrides,
  };
}

// Arma los mapas de lookup del lado Driver, una sola vez por request.
// driverRows: { id, lightdata_username, tarifa_id, first_name, last_name }
// (ver driverLiquidaciones.repository.js) — el matching es EXACTAMENTE el
// mismo normalize (TRIM + case-insensitive) que server/legacy/driverLink/,
// nunca fuzzy.
function buildDriverPricingContext({ driverRows, tariffRows, postalCodeRows, overrideRows = [], aliasRows = [], operationalCorrectionRows = [], polygonRows = [] }) {
  const driverIdByLightdataUsername = new Map();
  for (const r of driverRows) {
    if (!r.lightdata_username) continue;
    driverIdByLightdataUsername.set(String(r.lightdata_username).trim().toLowerCase(), r.id);
  }
  // Alias Legacy ADICIONALES (driver_legacy_alias, ver informe "LYNX —
  // Mejoras Frontend — Auditoría del ciclo semanal"): mismo Map, mismo
  // criterio case-insensitive — un cadete que matchea un alias resuelve al
  // driver_id del alias exactamente igual que si matcheara el
  // lightdata_username principal. Nunca pisa una entrada ya puesta por el
  // principal (ver validación de colisión en el endpoint POST del alias).
  for (const a of aliasRows) {
    if (!a.lightdata_username) continue;
    driverIdByLightdataUsername.set(String(a.lightdata_username).trim().toLowerCase(), a.driver_id);
  }

  const driverById = new Map();
  for (const r of driverRows) driverById.set(String(r.id), r);

  const tariffById = new Map();
  for (const r of tariffRows) tariffById.set(String(r.id), r);

  const tierByTariffCp = new Map();
  for (const r of postalCodeRows) tierByTariffCp.set(`${r.tariff_id}:${r.postal_code}`, r.tier);

  const overrideByLightdataId = mergeOverrideMaps(operationalCorrectionRows, overrideRows);

  const polygonsByTariff = tariffPolygons.indexByTariff(polygonRows ?? []);

  return { driverIdByLightdataUsername, driverById, tariffById, tierByTariffCp, overrideByLightdataId, polygonsByTariff };
}

// Precia UN envío del lado Driver (fila mínima: cadete, cp, origen,
// lightdata_id) contra el contexto ya cargado. No muta `row` ni `ctx`.
function priceDeliveryForDriver(row, ctx) {
  const cadete = String(row.cadete || "").trim();
  const driverId = cadete ? ctx.driverIdByLightdataUsername.get(cadete.toLowerCase()) : undefined;

  if (!driverId) {
    return baseDriverResult({
      status: PRICING_STATUS.UNMAPPED_DRIVER,
      reason: cadete ? `cadete "${cadete}" no está vinculado a ningún Driver Lynx` : "Envío sin cadete asignado",
      originalPostalCode: row.cp || null,
      cp: row.cp || null,
    });
  }

  const driver = ctx.driverById.get(String(driverId));
  const tariff = driver?.tarifa_id ? ctx.tariffById.get(String(driver.tarifa_id)) : null;
  const override = row.lightdata_id !== undefined ? ctx.overrideByLightdataId.get(String(row.lightdata_id)) : null;

  const core = priceAgainstTariff(row, tariff, override, ctx.tierByTariffCp, ctx.polygonsByTariff);
  const reason = core.status === PRICING_STATUS.NO_TARIFF ? `Driver "${driver?.lightdata_username || driverId}" sin tarifa DRIVER asignada` : core.reason;
  const driverName = driver ? [driver.first_name, driver.last_name].filter(Boolean).join(" ").trim() || null : null;

  return baseDriverResult({
    ...core,
    reason,
    driverId,
    driverName,
    lightdataUsername: driver?.lightdata_username || null,
  });
}

module.exports = {
  PRICING_STATUS,
  TIER_PRICE_FIELD,
  buildPricingContext,
  priceDelivery,
  priceAgainstTariff,
  buildDriverPricingContext,
  priceDeliveryForDriver,
  applyDiscount,
  isRealTurbo,
  parseCobranza,
  toCents,
  centsToMoney,
};
