// Turbo (real/manual) + overrides financieros manuales: precedencia de
// pricing, puro (sin DB) — fixtures de contexto, como liquidacionesPricing.test.js.
//
// Precedencia crítica (ver informe de la iteración "overrides" y
// "presentación de liquidaciones"):
//   1. manual_price explícito           -> SIEMPRE gana. Es el precio COMERCIAL, no un final ya descontado.
//   2. ×2 Doble                         -> el doble del precio COMERCIAL aplicable (turbo o tier), SIN descuento.
//   3. Turbo (real o manual)            -> tariff.price_turbo, SIN descuento.
//   4. CP -> tier normal, SIN descuento.
//   5. Pendiente si nada de eso resuelve.
// El descuento del Store NUNCA se aplica por fila — se aplica UNA sola vez
// sobre el subtotal de la liquidación (ver liquidacionesService.test.js).
//
// Turbo REAL: fuente ÚNICA y OFICIAL es legacy.envios.turbo ("Si"/"No",
// nueva respuesta de LightData) — origen queda puramente informativo, ya
// NO se usa para detectar Turbo (ver pricing.service.js/isRealTurbo).
const test = require("node:test");
const assert = require("node:assert/strict");

const { PRICING_STATUS, buildPricingContext, priceDelivery, isRealTurbo } = require("../legacy/liquidaciones/pricing.service");

const TARIFF_ST = { id: 4, name: "ST", type: "STORE", price_caba: 3600, price_gba1: 5000, price_gba2: 6850, price_gba3: 7500, price_turbo: 8000 };
const TARIFF_ST_NO_TURBO = { id: 5, name: "ST_NOTURBO", type: "STORE", price_caba: 3600, price_gba1: 5000, price_gba2: 6850, price_gba3: 7500, price_turbo: null };
const STORE = { id: 1, nombre_fantasia: "Love Is Back", tarifa_id: 4 };
const STORE_NO_TURBO_TARIFF = { id: 2, nombre_fantasia: "Sin Turbo", tarifa_id: 5 };

function fixtureContext({ tariffs = [TARIFF_ST, TARIFF_ST_NO_TURBO], stores = [STORE, STORE_NO_TURBO_TARIFF], postalCodes = [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }, { tariff_id: 5, postal_code: "1000", tier: "CABA" }], discounts = [{ store_id: 1, descuento: 0 }], overrides = [] } = {}) {
  return buildPricingContext({
    storeMapRows: [
      { legacy_nombre_fantasia: "LOVE IS BACK", store_id: 1 },
      { legacy_nombre_fantasia: "SIN TURBO", store_id: 2 },
    ],
    storeRows: stores,
    tariffRows: tariffs,
    postalCodeRows: postalCodes,
    financialConfigRows: discounts,
    overrideRows: overrides,
  });
}

// --- isRealTurbo -------------------------------------------------------

test("isRealTurbo - turbo='Si' es Turbo real (trim+case-insensitive)", () => {
  assert.equal(isRealTurbo({ turbo: "Si" }), true);
  assert.equal(isRealTurbo({ turbo: "si" }), true);
  assert.equal(isRealTurbo({ turbo: " SI " }), true);
});

test("isRealTurbo - turbo='No' NUNCA es Turbo", () => {
  assert.equal(isRealTurbo({ turbo: "No" }), false);
});

test("isRealTurbo - string vacío y null son false, nunca se infiere Turbo de la nada", () => {
  assert.equal(isRealTurbo({ turbo: "" }), false);
  assert.equal(isRealTurbo({ turbo: null }), false);
  assert.equal(isRealTurbo({}), false);
});

test("isRealTurbo - origen ya NO participa, ni con el viejo valor 'ML TURBO'", () => {
  assert.equal(isRealTurbo({ origen: "ML TURBO" }), false, "origen es puramente informativo — solo el campo turbo decide");
  assert.equal(isRealTurbo({ origen: "ML TURBO", turbo: "No" }), false);
});

test("isRealTurbo - 'Directo'/'TN' (otros orígenes reales del dataset) no afectan la detección de Turbo", () => {
  assert.equal(isRealTurbo({ origen: "Directo", turbo: "No" }), false);
  assert.equal(isRealTurbo({ origen: "TN", turbo: "Si" }), true);
});

// --- pricing normal CP (control, sin turbo ni override) --------------------

test("precedencia - sin turbo ni override, precia por CP/tier como siempre", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.status, PRICING_STATUS.PRICED);
  assert.equal(r.isTurbo, false);
  assert.equal(r.tier, "CABA");
  assert.equal(r.finalPrice, 3600);
  assert.equal(r.hasOverride, false);
});

// --- Turbo real (legacy.envios.turbo = "Si") -----------------------

test("Turbo real - turbo='Si' usa price_turbo y no CP/tier", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre", turbo: "Si" }, ctx);
  assert.equal(r.isTurbo, true);
  assert.equal(r.turboSource, "REAL");
  assert.equal(r.tier, null, "Turbo no usa CP/tier para el precio");
  assert.equal(r.calculatedBasePrice, 8000);
  assert.equal(r.finalPrice, 8000);
});

test("Turbo sin price_turbo configurado -> TURBO_PRICE_NOT_CONFIGURED, nunca $0", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "SIN TURBO", cp: "1000", origen: "MercadoLibre", turbo: "Si" }, ctx);
  assert.equal(r.isTurbo, true);
  assert.equal(r.status, PRICING_STATUS.TURBO_PRICE_NOT_CONFIGURED);
  assert.equal(r.finalPrice, null);
  assert.notEqual(r.finalPrice, 0);
});

// --- Turbo manual ("falso Turbo") -------------------------------------------

test("Turbo manual - force_turbo=true usa price_turbo aunque origen sea MercadoLibre", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: null, force_turbo: true, observation: "Flex cobrado como Turbo" }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.isTurbo, true);
  assert.equal(r.turboSource, "MANUAL");
  assert.equal(r.finalPrice, 8000);
  assert.equal(r.hasOverride, true);
  assert.equal(r.overrideObservation, "Flex cobrado como Turbo");
});

// --- manual_price ------------------------------------------------------

test("manual_price - gana sobre el cálculo normal; el calculado NUNCA lleva el descuento del Store (eso es agregado)", () => {
  const ctx = fixtureContext({ discounts: [{ store_id: 1, descuento: 0.1 }], overrides: [{ lightdata_id: 1, store_id: 1, manual_price: 2000, force_turbo: false }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.manualPrice, 2000);
  assert.equal(r.finalPrice, 2000, "el manual_price es el precio COMERCIAL tal cual — no es un final ya descontado");
  assert.equal(r.calculatedFinalPrice, 3600, "el calculado se conserva SIN descuento (3600, no 3240) — el 10% es de la liquidación, no del envío");
  assert.equal(r.status, PRICING_STATUS.PRICED);
});

test("manual_price - rescata un envío que ni siquiera tiene tarifa asignada", () => {
  const ctx = fixtureContext({ stores: [{ id: 1, nombre_fantasia: "Love Is Back", tarifa_id: null }], overrides: [{ lightdata_id: 1, store_id: 1, manual_price: 1500, force_turbo: false }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.status, PRICING_STATUS.PRICED);
  assert.equal(r.finalPrice, 1500);
  assert.equal(r.calculatedBasePrice, null, "sin tarifa, no hay calculado posible, pero el manual igual resuelve");
});

// --- manual_price + Turbo: manual siempre gana -------------------------------

test("manual_price + Turbo manual - el precio manual gana, pero el badge Turbo sigue mostrándose", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: 999, force_turbo: true }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.finalPrice, 999, "manual_price > Turbo, incluso siendo force_turbo=true");
  assert.equal(r.isTurbo, true, "el estado visual TURBO MANUAL se conserva independientemente del precio");
  assert.equal(r.turboSource, "MANUAL");
});

// --- Quitar override -----------------------------------------------------

test("quitar override - sin fila en overrideByLightdataId, vuelve exactamente al cálculo CP/tier normal", () => {
  const ctxConOverride = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: 999, force_turbo: true }] });
  const conOverride = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctxConOverride);
  assert.equal(conOverride.finalPrice, 999);

  const ctxSinOverride = fixtureContext({ overrides: [] }); // simula haber borrado la fila de override
  const sinOverride = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctxSinOverride);
  assert.equal(sinOverride.isTurbo, false);
  assert.equal(sinOverride.manualPrice, null);
  assert.equal(sinOverride.hasOverride, false);
  assert.equal(sinOverride.finalPrice, 3600, "vuelve al CP/tier normal (ST/CABA = 3600)");
});

// --- zonas_costos/origen/metodo_envio de Lightdata nunca participan ---------

test("Turbo real nunca se infiere de zonas_costos/metodo_envio/origen, solo del campo turbo", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "ML TURBO", zonas_costos: "ML DIRECTO", metodo_envio: "", turbo: "No" }, ctx);
  assert.equal(r.isTurbo, false, "metodo_envio vacío / zonas_costos / origen NUNCA implican Turbo — solo turbo='Si' lo hace");
});

// --- ×2 Doble --------------------------------------------------------------

test("DOUBLE - normal $3.600 ×2 -> $7.200 (el doble del precio comercial aplicable)", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: null, force_turbo: false, double_price: true }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.isDouble, true);
  assert.equal(r.calculatedBasePrice, 3600, "el precio de tarifa base (sin ×2) se conserva para auditoría");
  assert.equal(r.calculatedFinalPrice, 7200, "el calculado ya refleja el ×2 activo — es una regla determinística, no un override manual");
  assert.equal(r.finalPrice, 7200);
});

test("DOUBLE - Turbo $8.000 + ×2 -> $16.000 (doble se aplica sobre el precio ya turbo)", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: null, force_turbo: true, double_price: true }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.isTurbo, true);
  assert.equal(r.isDouble, true);
  assert.equal(r.calculatedBasePrice, 8000, "el precio turbo base (sin ×2) se conserva");
  assert.equal(r.calculatedFinalPrice, 16000);
  assert.equal(r.finalPrice, 16000);
});

test("DOUBLE - el descuento del Store NUNCA se aplica por fila, ni antes ni después de duplicar", () => {
  const ctx = fixtureContext({ discounts: [{ store_id: 1, descuento: 0.1 }], overrides: [{ lightdata_id: 1, store_id: 1, manual_price: null, force_turbo: false, double_price: true }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  // base 3600 (SIN descontar) ×2 = 7200 — el 10% del Store es de la
  // liquidación completa, no de este envío (ver informe de la iteración).
  assert.equal(r.calculatedFinalPrice, 7200);
  assert.equal(r.finalPrice, 7200);
  assert.equal(r.discount, 0.1, "el % viaja informativo, pero no se resta acá");
});

test("DOUBLE - manual_price siempre gana, incluso sobre ×2", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: 1000, force_turbo: false, double_price: true }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.finalPrice, 1000, "manual_price > DOUBLE");
  assert.equal(r.isDouble, true, "el badge ×2 Doble se conserva aunque no determine el precio");
});

test("DOUBLE - sin cálculo posible (NO_TIER), ×2 no inventa un precio", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, manual_price: null, force_turbo: false, double_price: true }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "9999", origen: "MercadoLibre" }, ctx);
  assert.equal(r.status, PRICING_STATUS.NO_TIER);
  assert.equal(r.finalPrice, null);
  assert.notEqual(r.finalPrice, 0);
});

// --- preview de Turbo (turboPrice) para el modal de edición ---------------

test("turboPrice - preview del precio Turbo existe aunque isTurbo no esté activo ahora", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.isTurbo, false);
  assert.equal(r.turboPrice, 8000, "el preview de Turbo se calcula aunque hoy no esté aplicado");
});

test("turboPrice - null si la tarifa no tiene price_turbo configurado", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "SIN TURBO", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.turboPrice, null);
});

// --- 📍 Corrección de CP (postal_code_override) ----------------------------
// effectivePostalCode = postal_code_override ?? legacy.envios.cp. NUNCA se
// toca legacy.envios.cp — la corrección vive exclusivamente en el override
// (ver informe de la iteración "corrección de CP").

test("CP override - sin CP original (NULL/vacío), el override lo resuelve y recalcula", () => {
  const postalCodes = [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }, { tariff_id: 4, postal_code: "1842", tier: "GBA1" }];
  const ctx = fixtureContext({ postalCodes, overrides: [{ lightdata_id: 1, store_id: 1, postal_code_override: "1842" }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: null, origen: "MercadoLibre" }, ctx);
  assert.equal(r.originalPostalCode, null, "el CP original informado por LightData se conserva tal cual (vacío)");
  assert.equal(r.cp, "1842", "effectivePostalCode usa la corrección");
  assert.equal(r.hasPostalCodeOverride, true);
  assert.equal(r.tier, "GBA1");
  assert.equal(r.status, PRICING_STATUS.PRICED);
  assert.equal(r.finalPrice, 5000);
});

test("CP override - corrige un CP incorrecto de LightData (originalPostalCode se conserva para auditoría)", () => {
  const postalCodes = [{ tariff_id: 4, postal_code: "1708", tier: "GBA2" }];
  const ctx = fixtureContext({ postalCodes, overrides: [{ lightdata_id: 1, store_id: 1, postal_code_override: "1708" }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1642", origen: "MercadoLibre" }, ctx);
  assert.equal(r.originalPostalCode, "1642", "el CP informado por LightData NUNCA se pierde, aunque esté \"mal\"");
  assert.equal(r.cp, "1708", "el efectivo es el corregido");
  assert.equal(r.tier, "GBA2");
  assert.equal(r.finalPrice, 6850);
});

test("CP override - el CP corregido tampoco tiene tier cargado -> sigue NO_TIER, no se inventa una zona", () => {
  const ctx = fixtureContext({ postalCodes: [], overrides: [{ lightdata_id: 1, store_id: 1, postal_code_override: "9999" }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: null, origen: "MercadoLibre" }, ctx);
  assert.equal(r.cp, "9999");
  assert.equal(r.status, PRICING_STATUS.NO_TIER);
  assert.equal(r.finalPrice, null);
  assert.notEqual(r.finalPrice, 0);
});

test("CP override - sin override, effectivePostalCode es exactamente el original de LightData", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctx);
  assert.equal(r.originalPostalCode, "1000");
  assert.equal(r.cp, "1000");
  assert.equal(r.hasPostalCodeOverride, false);
});

test("CP override - Turbo activo ignora el CP (corregido o no): nunca usa CP/tier para el precio", () => {
  const ctx = fixtureContext({ overrides: [{ lightdata_id: 1, store_id: 1, force_turbo: true, postal_code_override: "1842" }] });
  const r = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: null, origen: "MercadoLibre" }, ctx);
  assert.equal(r.isTurbo, true);
  assert.equal(r.tier, null, "Turbo no consulta tariff_postal_codes");
  assert.equal(r.finalPrice, 8000);
});

test("CP override - quitar la corrección (override sin fila) vuelve exactamente al CP original de LightData", () => {
  const postalCodes = [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }, { tariff_id: 4, postal_code: "1842", tier: "GBA1" }];
  const ctxConOverride = fixtureContext({ postalCodes, overrides: [{ lightdata_id: 1, store_id: 1, postal_code_override: "1842" }] });
  const conOverride = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctxConOverride);
  assert.equal(conOverride.cp, "1842");
  assert.equal(conOverride.finalPrice, 5000);

  const ctxSinOverride = fixtureContext({ postalCodes, overrides: [] });
  const sinOverride = priceDelivery({ lightdata_id: 1, nombre_fantasia: "LOVE IS BACK", cp: "1000", origen: "MercadoLibre" }, ctxSinOverride);
  assert.equal(sinOverride.cp, "1000", "vuelve al CP original de LightData");
  assert.equal(sinOverride.hasPostalCodeOverride, false);
  assert.equal(sinOverride.finalPrice, 3600);
});
