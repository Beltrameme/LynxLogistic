// Motor de pricing de Liquidaciones > Clientes: puro, sin DB — arma un
// contexto de fixtures (Store/tarifa/CP/descuento) y valida mapping,
// fórmula de precio y todos los estados de error definidos.
const test = require("node:test");
const assert = require("node:assert/strict");

const { PRICING_STATUS, buildPricingContext, priceDelivery, applyDiscount, buildDriverPricingContext, priceDeliveryForDriver } = require("../legacy/liquidaciones/pricing.service");
const { TARIFFS_STORE } = require("../legacy/liquidaciones/seedPilot");

// --- Fixture: Love Is Back (ST, 0%) + Pensado por Bebés (BC, 5%) ---------
const TARIFF_ST = { id: 4, name: "ST", type: "STORE", price_caba: 3600, price_gba1: 5000, price_gba2: 6850, price_gba3: 7500 };
const TARIFF_BC = { id: 3, name: "BC", type: "STORE", price_caba: 4470, price_gba1: 6260, price_gba2: 8550, price_gba3: 9390 };

const STORE_LOVE = { id: 1, nombre_fantasia: "Love Is Back", tarifa_id: 4 };
const STORE_PPB = { id: 2, nombre_fantasia: "Pensado por Bebés", tarifa_id: 3 };

function fixtureContext({ tariffs = [TARIFF_ST, TARIFF_BC], stores = [STORE_LOVE, STORE_PPB], postalCodes = [], discounts = [{ store_id: 1, descuento: 0 }, { store_id: 2, descuento: 0.05 }], storeMap } = {}) {
  return buildPricingContext({
    storeMapRows:
      storeMap ??
      [
        { legacy_nombre_fantasia: "LOVE IS BACK", store_id: 1 },
        { legacy_nombre_fantasia: "LOVE IS BACK 1", store_id: 1 },
        { legacy_nombre_fantasia: "LOVE IS BACK 2", store_id: 1 },
        { legacy_nombre_fantasia: "PPB", store_id: 2 },
      ],
    storeRows: stores,
    tariffRows: tariffs,
    postalCodeRows: postalCodes,
    financialConfigRows: discounts,
  });
}

// --- MAPPING ---------------------------------------------------------------

test("mapping - LOVE IS BACK, LOVE IS BACK 1 y LOVE IS BACK 2 resuelven al mismo Store", () => {
  const ctx = fixtureContext();
  const a = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000" }, ctx);
  const b = priceDelivery({ nombre_fantasia: "LOVE IS BACK 1", cp: "1000" }, ctx);
  const c = priceDelivery({ nombre_fantasia: "LOVE IS BACK 2", cp: "1000" }, ctx);
  assert.equal(a.storeId, 1);
  assert.equal(b.storeId, 1);
  assert.equal(c.storeId, 1);
  assert.equal(a.storeName, "Love Is Back");
});

test("mapping - PPB resuelve a Pensado por Bebés", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ nombre_fantasia: "PPB", cp: "1000" }, ctx);
  assert.equal(r.storeId, 2);
  assert.equal(r.storeName, "Pensado por Bebés");
});

test("mapping - un nombre_fantasia desconocido nunca se infiere: UNMAPPED_STORE", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ nombre_fantasia: "SQUADRA", cp: "1000" }, ctx);
  assert.equal(r.status, PRICING_STATUS.UNMAPPED_STORE);
  assert.equal(r.storeId, null);
  assert.equal(r.finalPrice, null);
});

test("mapping - matching es exacto: 'love is back' en minúsculas NO matchea 'LOVE IS BACK'", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ nombre_fantasia: "love is back", cp: "1000" }, ctx);
  assert.equal(r.status, PRICING_STATUS.UNMAPPED_STORE);
});

// --- TARIFAS: valores exactos confirmados -----------------------------------

test("tarifas - BA/BF/BC/ST traen exactamente los valores confirmados por el negocio", () => {
  const byName = Object.fromEntries(TARIFFS_STORE.map((t) => [t.name, t]));
  assert.deepEqual(byName.BA, { name: "BA", type: "STORE", price_caba: 4124, price_gba1: 5777, price_gba2: 7430, price_gba3: 8669 });
  assert.deepEqual(byName.BF, { name: "BF", type: "STORE", price_caba: 4990, price_gba1: 6990, price_gba2: 8990, price_gba3: 10490 });
  assert.deepEqual(byName.BC, { name: "BC", type: "STORE", price_caba: 4470, price_gba1: 6260, price_gba2: 8550, price_gba3: 9390 });
  assert.deepEqual(byName.ST, { name: "ST", type: "STORE", price_caba: 3600, price_gba1: 5000, price_gba2: 6850, price_gba3: 7500 });
});

// --- PRICING: Love Is Back / ST, sin descuento ------------------------------

test("pricing - Love Is Back (ST, 0%): CABA/GBA1/GBA2/GBA3 sin descuento", () => {
  const postalCodes = [
    { tariff_id: 4, postal_code: "1000", tier: "CABA" },
    { tariff_id: 4, postal_code: "1600", tier: "GBA1" },
    { tariff_id: 4, postal_code: "1700", tier: "GBA2" },
    { tariff_id: 4, postal_code: "1900", tier: "GBA3" },
  ];
  const ctx = fixtureContext({ postalCodes });
  const caba = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000" }, ctx);
  const gba1 = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1600" }, ctx);
  const gba2 = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1700" }, ctx);
  const gba3 = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1900" }, ctx);

  assert.equal(caba.status, PRICING_STATUS.PRICED);
  assert.equal(caba.finalPrice, 3600);
  assert.equal(gba1.finalPrice, 5000);
  assert.equal(gba2.finalPrice, 6850);
  assert.equal(gba3.finalPrice, 7500);
});

// --- PRICING: PPB / BC — la fila NUNCA lleva el descuento del Store --------
//
// Semántica confirmada (ver informe de la iteración "presentación de
// liquidaciones"): la tarifa pertenece al ENVÍO, el descuento pertenece a
// la LIQUIDACIÓN DEL CLIENTE. Cada fila muestra el precio COMERCIAL de
// tarifa tal cual — el 5% de PPB se aplica una sola vez, después, sobre el
// SUBTOTAL de la liquidación completa (ver liquidacionesService.test.js).

test("pricing - PPB (BC, -5%): la fila muestra el precio de tarifa SIN descontar (el descuento es de la liquidación, no del envío)", () => {
  const postalCodes = [
    { tariff_id: 3, postal_code: "1000", tier: "CABA" },
    { tariff_id: 3, postal_code: "1600", tier: "GBA1" },
    { tariff_id: 3, postal_code: "1700", tier: "GBA2" },
    { tariff_id: 3, postal_code: "1900", tier: "GBA3" },
  ];
  const ctx = fixtureContext({ postalCodes });
  const caba = priceDelivery({ nombre_fantasia: "PPB", cp: "1000" }, ctx);
  const gba1 = priceDelivery({ nombre_fantasia: "PPB", cp: "1600" }, ctx);
  const gba2 = priceDelivery({ nombre_fantasia: "PPB", cp: "1700" }, ctx);
  const gba3 = priceDelivery({ nombre_fantasia: "PPB", cp: "1900" }, ctx);

  assert.equal(caba.calculatedBasePrice, 4470);
  assert.equal(caba.discount, 0.05, "el % del Store viaja informativo en la fila, pero no se aplica acá");
  assert.equal(caba.finalPrice, 4470, "NUNCA 4246.5 — esa resta es responsabilidad de la liquidación, no del envío");

  assert.equal(gba1.finalPrice, 6260);
  assert.equal(gba2.finalPrice, 8550, "ejemplo explícito del informe: BC/GBA2 = $8.550 en la fila, aunque el cliente tenga 10%/5%");
  assert.equal(gba3.finalPrice, 9390);
});

test("agregado - el descuento del Store se aplica UNA vez sobre el subtotal, nunca por fila (ejemplo del informe)", () => {
  // envío manual = $5.000, otro envío = $8.000, subtotal = $13.000,
  // descuento 10% = $1.300, TOTAL = $11.700.
  const subtotal = 5000 + 8000;
  const total = applyDiscount(subtotal, 0.1);
  assert.equal(subtotal, 13000);
  assert.equal(total, 11700);
});

test("pricing - applyDiscount no arrastra error de punto flotante (4470 * 0.95)", () => {
  // 4470 * 0.95 en JS "crudo" puede no dar 4246.5 exacto por binario — el
  // motor pasa por centavos enteros + basis points para evitar el drift.
  // (Ya no se usa por fila, pero SÍ se reutiliza a nivel agregado — ver
  // liquidacionesService.test.js.)
  assert.equal(applyDiscount(4470, 0.05), 4246.5);
  assert.equal(applyDiscount(6260, 0.05), 5947);
  assert.equal(applyDiscount(8550, 0.05), 8122.5);
  assert.equal(applyDiscount(9390, 0.05), 8920.5);
});

// --- ERRORES: nunca $0, siempre un estado explícito -------------------------

test("errores - CP sin tier cargado -> NO_TIER, nunca $0", () => {
  const ctx = fixtureContext({ postalCodes: [] });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "9999" }, ctx);
  assert.equal(r.status, PRICING_STATUS.NO_TIER);
  assert.equal(r.finalPrice, null);
  assert.notEqual(r.finalPrice, 0);
});

test("errores - Store sin tarifa asignada -> NO_TARIFF", () => {
  const ctx = fixtureContext({ stores: [{ id: 1, nombre_fantasia: "Love Is Back", tarifa_id: null }] });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000" }, ctx);
  assert.equal(r.status, PRICING_STATUS.NO_TARIFF);
  assert.equal(r.finalPrice, null);
});

test("errores - cliente no mapeado -> UNMAPPED_STORE, nunca $0", () => {
  const ctx = fixtureContext();
  const r = priceDelivery({ nombre_fantasia: "UN CLIENTE CUALQUIERA", cp: "1000" }, ctx);
  assert.equal(r.status, PRICING_STATUS.UNMAPPED_STORE);
  assert.equal(r.finalPrice, null);
});

test("errores - CP vacío o inválido -> UNKNOWN_POSTAL_CODE, no NO_TIER", () => {
  const ctx = fixtureContext();
  const vacio = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "" }, ctx);
  const invalido = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "12A4" }, ctx);
  assert.equal(vacio.status, PRICING_STATUS.UNKNOWN_POSTAL_CODE);
  assert.equal(invalido.status, PRICING_STATUS.UNKNOWN_POSTAL_CODE);
});

test("errores - zonas_costos de Lightdata nunca participa del cálculo de precio", () => {
  const postalCodes = [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }];
  const ctx = fixtureContext({ postalCodes });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000", zonas_costos: "ESTO NO DEBERIA IMPORTAR" }, ctx);
  assert.equal(r.status, PRICING_STATUS.PRICED);
  assert.equal(r.finalPrice, 3600);
});

// --- CORRECCIÓN OPERATIVA DEL DELIVERY (ver informe "LYNX — Corrección --
// Operativa del Delivery + Auditoría Premio Elite", Parte 1): UNA sola fila
// por lightdata_id (operationalCorrectionRows), compartida por Store y
// Driver — nunca una copia por entidad. mergeOverrideMaps(operational,
// financial) es lo que junta esa fila con manual_price/cobranza (que SÍ
// siguen siendo polimórficos, un valor legítimamente distinto por Store y
// por Driver del mismo envío).

test("Corrección Operativa - dirección corregida se usa en vez de la original, que se preserva para auditoría", () => {
  const postalCodes = [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }];
  const ctx = fixtureContext({
    postalCodes,
    storeMap: [{ legacy_nombre_fantasia: "LOVE IS BACK", store_id: 1 }],
  });
  ctx.overrideByLightdataId.set("500", { direccion_override: "Av. Corregida 123" });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000", direccion: "Calle Vieja 1", lightdata_id: 500 }, ctx);
  assert.equal(r.originalDireccion, "Calle Vieja 1");
  assert.equal(r.direccion, "Av. Corregida 123");
  assert.equal(r.hasDireccionOverride, true);
});

test("Corrección Operativa - sin corrección, direccion === originalDireccion, hasDireccionOverride false", () => {
  const ctx = fixtureContext({ postalCodes: [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }] });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000", direccion: "Calle Real 1", lightdata_id: 501 }, ctx);
  assert.equal(r.originalDireccion, "Calle Real 1");
  assert.equal(r.direccion, "Calle Real 1");
  assert.equal(r.hasDireccionOverride, false);
});

test("Corrección Operativa - tier_override bypasea el lookup por CP y usa el precio de esa zona directamente", () => {
  const ctx = fixtureContext({ postalCodes: [] }); // sin ningún CP cargado -> sin override sería NO_TIER
  ctx.overrideByLightdataId.set("502", { tier_override: "GBA2" });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "9999", lightdata_id: 502 }, ctx);
  assert.equal(r.status, PRICING_STATUS.PRICED);
  assert.equal(r.tier, "GBA2");
  assert.equal(r.finalPrice, 6850, "ST/GBA2 = 6850, tomado directo de tariff.price_gba2");
  assert.equal(r.hasTierOverride, true);
});

test("mergeOverrideMaps (vía buildPricingContext) - operational (CP/dirección/zona) y financial (manual_price) del mismo envío se combinan en una sola fila, sin que uno pise al otro", () => {
  const ctx = buildPricingContext({
    storeMapRows: [{ legacy_nombre_fantasia: "LOVE IS BACK", store_id: 1 }],
    storeRows: [STORE_LOVE],
    tariffRows: [TARIFF_ST],
    postalCodeRows: [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }],
    financialConfigRows: [{ store_id: 1, descuento: 0 }],
    overrideRows: [{ lightdata_id: "503", store_id: 1, manual_price: 9999 }],
    operationalCorrectionRows: [{ lightdata_id: "503", postal_code_override: "1600", direccion_override: "Corregida 55" }],
  });
  const r = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000", direccion: "Original 1", lightdata_id: 503 }, ctx);
  assert.equal(r.cp, "1600", "el CP operativo corregido se aplicó");
  assert.equal(r.direccion, "Corregida 55", "la dirección operativa corregida se aplicó");
  assert.equal(r.manualPrice, 9999, "el precio manual (financiero, propio del Store) se aplicó igual, sin que la fila operativa lo pise");
  assert.equal(r.finalPrice, 9999);
});

test("Corrección Operativa - la MISMA fila (operationalCorrectionRows) es visible tanto desde el pricing Store como desde el pricing Driver del mismo envío (única fuente de verdad)", () => {
  const operationalCorrectionRows = [{ lightdata_id: "504", postal_code_override: "1600", direccion_override: "Compartida 99" }];

  const storeCtx = buildPricingContext({
    storeMapRows: [{ legacy_nombre_fantasia: "LOVE IS BACK", store_id: 1 }],
    storeRows: [STORE_LOVE],
    tariffRows: [TARIFF_ST],
    postalCodeRows: [{ tariff_id: 4, postal_code: "1000", tier: "CABA" }],
    financialConfigRows: [],
    overrideRows: [],
    operationalCorrectionRows,
  });
  const storeResult = priceDelivery({ nombre_fantasia: "LOVE IS BACK", cp: "1000", direccion: "Original", lightdata_id: 504 }, storeCtx);

  const driverTariff = { id: 7, name: "Moto", type: "DRIVER", price_caba: 1000, price_gba1: 1200, price_gba2: 1400, price_gba3: 1600 };
  const driverCtx = buildDriverPricingContext({
    driverRows: [{ id: 9, lightdata_username: "pedro123", tarifa_id: 7, first_name: "Pedro", last_name: "Test" }],
    tariffRows: [driverTariff],
    postalCodeRows: [{ tariff_id: 7, postal_code: "1000", tier: "CABA" }],
    overrideRows: [],
    aliasRows: [],
    operationalCorrectionRows,
  });
  const driverResult = priceDeliveryForDriver({ cadete: "pedro123", cp: "1000", direccion: "Original", lightdata_id: 504 }, driverCtx);

  assert.equal(storeResult.cp, "1600");
  assert.equal(driverResult.cp, "1600");
  assert.equal(storeResult.direccion, "Compartida 99");
  assert.equal(driverResult.direccion, "Compartida 99");
});
