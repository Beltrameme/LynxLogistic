// Motor de pricing de Liquidaciones -> Choferes: puro, sin DB — mismo
// motor que Clientes (priceAgainstTariff), distinta resolución de entidad
// (cadete -> driver_data.lightdata_username en vez de nombre_fantasia ->
// legacy_store_map). Mismo espíritu que liquidacionesPricing.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const { PRICING_STATUS, buildDriverPricingContext, priceDeliveryForDriver } = require("../legacy/liquidaciones/pricing.service");
const { TARIFFS_DRIVER } = require("../legacy/driverLiquidaciones/seedDriverTariffs");

const TARIFF_MOTO = { id: 101, name: "Moto", type: "DRIVER", price_caba: 1500, price_gba1: 1900, price_gba2: 2300, price_gba3: 2500, premio_elite: 200 };
const TARIFF_AUTO = { id: 102, name: "Auto", type: "DRIVER", price_caba: 1800, price_gba1: 2100, price_gba2: 2600, price_gba3: 3100, premio_elite: 300 };

const DRIVER_JUAN = { id: 1, lightdata_username: "juanperez", tarifa_id: 101, first_name: "Juan", last_name: "Perez" };
const DRIVER_MARIA = { id: 2, lightdata_username: "mariagomez", tarifa_id: 102, first_name: "Maria", last_name: "Gomez" };

function fixtureContext({ tariffs = [TARIFF_MOTO, TARIFF_AUTO], drivers = [DRIVER_JUAN, DRIVER_MARIA], postalCodes = [], overrides } = {}) {
  return buildDriverPricingContext({
    driverRows: drivers,
    tariffRows: tariffs,
    postalCodeRows: postalCodes,
    overrideRows: overrides ?? [],
  });
}

test("tarifas DRIVER - Moto/Auto/Utilitario traen exactamente los valores confirmados por el negocio", () => {
  const byName = Object.fromEntries(TARIFFS_DRIVER.map((t) => [t.name, t]));
  assert.deepEqual(byName.Moto, { name: "Moto", type: "DRIVER", price_caba: 1500, price_gba1: 1900, price_gba2: 2300, price_gba3: 2500, premio_elite: 200 });
  assert.deepEqual(byName.Auto, { name: "Auto", type: "DRIVER", price_caba: 1800, price_gba1: 2100, price_gba2: 2600, price_gba3: 3100, premio_elite: 300 });
  assert.deepEqual(byName.Utilitario, { name: "Utilitario", type: "DRIVER", price_caba: 1900, price_gba1: 2200, price_gba2: 2700, price_gba3: 3200, premio_elite: 300 });
});

// --- MATCHING: cadete -> lightdata_username, TRIM + case-insensitive -----

test("matching - cadete exacto resuelve al Driver", () => {
  const ctx = fixtureContext();
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "1000" }, ctx);
  assert.equal(r.driverId, 1);
  assert.equal(r.driverName, "Juan Perez");
});

test("matching - cadete con distinto CASE matchea igual (case-insensitive)", () => {
  const ctx = fixtureContext();
  const r = priceDeliveryForDriver({ cadete: "JUANPEREZ", cp: "1000" }, ctx);
  assert.equal(r.driverId, 1);
});

test("matching - cadete con espacios alrededor matchea igual (TRIM)", () => {
  const ctx = fixtureContext();
  const r = priceDeliveryForDriver({ cadete: "  juanperez  ", cp: "1000" }, ctx);
  assert.equal(r.driverId, 1);
});

test("matching - cadete que no matchea ningún Driver -> UNMAPPED_DRIVER, nunca se infiere", () => {
  const ctx = fixtureContext();
  const r = priceDeliveryForDriver({ cadete: "nadieconocido", cp: "1000" }, ctx);
  assert.equal(r.status, PRICING_STATUS.UNMAPPED_DRIVER);
  assert.equal(r.driverId, null);
  assert.equal(r.finalPrice, null);
});

test("matching - cadete NULL o vacío -> UNMAPPED_DRIVER, nunca $0", () => {
  const ctx = fixtureContext();
  const vacio = priceDeliveryForDriver({ cadete: "", cp: "1000" }, ctx);
  const nulo = priceDeliveryForDriver({ cadete: null, cp: "1000" }, ctx);
  assert.equal(vacio.status, PRICING_STATUS.UNMAPPED_DRIVER);
  assert.equal(nulo.status, PRICING_STATUS.UNMAPPED_DRIVER);
  assert.notEqual(vacio.finalPrice, 0);
});

// --- PRICING: Moto, CABA/GBA1/GBA2/GBA3 ------------------------------------

test("pricing - Juan Perez (Moto): CABA/GBA1/GBA2/GBA3 con los valores confirmados", () => {
  const postalCodes = [
    { tariff_id: 101, postal_code: "1000", tier: "CABA" },
    { tariff_id: 101, postal_code: "1600", tier: "GBA1" },
    { tariff_id: 101, postal_code: "1700", tier: "GBA2" },
    { tariff_id: 101, postal_code: "1900", tier: "GBA3" },
  ];
  const ctx = fixtureContext({ postalCodes });
  const caba = priceDeliveryForDriver({ cadete: "juanperez", cp: "1000" }, ctx);
  const gba1 = priceDeliveryForDriver({ cadete: "juanperez", cp: "1600" }, ctx);
  const gba2 = priceDeliveryForDriver({ cadete: "juanperez", cp: "1700" }, ctx);
  const gba3 = priceDeliveryForDriver({ cadete: "juanperez", cp: "1900" }, ctx);

  assert.equal(caba.status, PRICING_STATUS.PRICED);
  assert.equal(caba.finalPrice, 1500);
  assert.equal(gba1.finalPrice, 1900);
  assert.equal(gba2.finalPrice, 2300);
  assert.equal(gba3.finalPrice, 2500);
});

test("pricing - Maria Gomez (Auto): valores distintos a Moto, cada Driver usa SU tarifa", () => {
  const postalCodes = [{ tariff_id: 102, postal_code: "1000", tier: "CABA" }];
  const ctx = fixtureContext({ postalCodes });
  const r = priceDeliveryForDriver({ cadete: "mariagomez", cp: "1000" }, ctx);
  assert.equal(r.finalPrice, 1800);
});

// --- Sin descuento: a diferencia de Store, acá no existe el concepto -----

test("sin descuento - el resultado nunca trae un campo discount (no es un concepto de Driver)", () => {
  const postalCodes = [{ tariff_id: 101, postal_code: "1000", tier: "CABA" }];
  const ctx = fixtureContext({ postalCodes });
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "1000" }, ctx);
  assert.equal(r.discount, undefined);
  assert.equal(r.finalPrice, 1500, "la fila muestra el precio COMERCIAL completo, no hay nada que restarle");
});

// --- Overrides: mismo motor que Store (Turbo/×2/manual/CP) ----------------

test("override - manual_price gana sobre el cálculo normal", () => {
  const postalCodes = [{ tariff_id: 101, postal_code: "1000", tier: "CABA" }];
  const overrides = [{ lightdata_id: 1, driver_id: 1, manual_price: 999, force_turbo: false, double_price: false }];
  const ctx = fixtureContext({ postalCodes, overrides });
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "1000", lightdata_id: 1 }, ctx);
  assert.equal(r.status, PRICING_STATUS.PRICED);
  assert.equal(r.manualPrice, 999);
  assert.equal(r.finalPrice, 999);
});

test("override - ×2 Doble duplica el precio COMERCIAL de la tarifa DRIVER", () => {
  const postalCodes = [{ tariff_id: 101, postal_code: "1000", tier: "CABA" }];
  const overrides = [{ lightdata_id: 1, driver_id: 1, manual_price: null, force_turbo: false, double_price: true }];
  const ctx = fixtureContext({ postalCodes, overrides });
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "1000", lightdata_id: 1 }, ctx);
  assert.equal(r.calculatedBasePrice, 1500);
  assert.equal(r.calculatedFinalPrice, 3000);
  assert.equal(r.finalPrice, 3000);
});

test("override - CP faltante se corrige con postal_code_override, sin tocar el cp original", () => {
  const postalCodes = [{ tariff_id: 101, postal_code: "1708", tier: "GBA2" }];
  const overrides = [{ lightdata_id: 1, driver_id: 1, manual_price: null, force_turbo: false, double_price: false, postal_code_override: "1708" }];
  const ctx = fixtureContext({ postalCodes, overrides });
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: null, lightdata_id: 1 }, ctx);
  assert.equal(r.originalPostalCode, null);
  assert.equal(r.cp, "1708");
  assert.equal(r.hasPostalCodeOverride, true);
  assert.equal(r.finalPrice, 2300);
});

// --- ERRORES: nunca $0, siempre un estado explícito -------------------------

test("errores - Driver sin tarifa asignada -> NO_TARIFF, nunca $0", () => {
  const ctx = fixtureContext({ drivers: [{ id: 1, lightdata_username: "juanperez", tarifa_id: null }] });
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "1000" }, ctx);
  assert.equal(r.status, PRICING_STATUS.NO_TARIFF);
  assert.equal(r.finalPrice, null);
});

test("errores - CP sin tier cargado para esa tarifa -> NO_TIER", () => {
  const ctx = fixtureContext({ postalCodes: [] });
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "9999" }, ctx);
  assert.equal(r.status, PRICING_STATUS.NO_TIER);
  assert.equal(r.finalPrice, null);
});

test("errores - CP vacío o inválido -> UNKNOWN_POSTAL_CODE", () => {
  const ctx = fixtureContext();
  const r = priceDeliveryForDriver({ cadete: "juanperez", cp: "" }, ctx);
  assert.equal(r.status, PRICING_STATUS.UNKNOWN_POSTAL_CODE);
});
