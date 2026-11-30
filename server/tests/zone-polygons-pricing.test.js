// Polígonos en tarifas y choferes, sin base: el tier por polígono, cómo entra
// al motor de liquidaciones (sin pisar nada manual), qué pide cada opción de
// la configuración y cómo se arma el ranking / reparto de choferes.

const test = require("node:test");
const assert = require("node:assert/strict");

const tp = require("../current/zones/tariffPolygons");
const settings = require("../current/zones/settingsService");
const pricing = require("../legacy/liquidaciones/pricing.service");
const sugg = require("../current/routes/driverSuggestion");

const rect = (lat0, lng0, lat1, lng1) => [[lat0, lng0], [lat0, lng1], [lat1, lng1], [lat1, lng0]];
const OESTE = rect(-41.15, -71.35, -41.10, -71.30);
const ESTE = rect(-41.15, -71.30, -41.10, -71.25);
const EN_OESTE = { latitud: "-41.12", longitud: "-71.32" }; // LightData manda texto
const EN_ESTE = { latitud: "-41.12", longitud: "-71.27" };

const TARIFF = { id: 5, name: "Tienda", price_caba: 1000, price_gba1: 2000, price_gba2: 3000, price_gba3: 4000, price_turbo: 9000 };
const POLYGON_ROWS = [
  { tariff_id: 5, tier: "GBA2", zone_id: 1, zone_name: "Oeste", ring: OESTE },
  { tariff_id: 5, tier: "GBA3", zone_id: 2, zone_name: "Este", ring: ESTE },
];

test("tierAt: el polígono que contiene el punto, por tarifa; nada si no hay coordenadas útiles", () => {
  const idx = tp.indexByTariff(POLYGON_ROWS);
  assert.deepEqual(tp.tierAt(idx.get("5"), -41.12, -71.32), { tier: "GBA2", zone_id: 1, zone_name: "Oeste" });
  assert.equal(tp.tierAt(idx.get("5"), "-41.12", "-71.27").tier, "GBA3");
  assert.equal(tp.tierAt(idx.get("5"), -41.5, -71.32), null);
  assert.equal(tp.tierAt(idx.get("5"), 0, 0), null);
  assert.equal(tp.tierAt(idx.get("5"), null, null), null);
  assert.equal(tp.tierAt(idx.get("99"), -41.12, -71.32), null);
  assert.equal(tp.indexByTariff().size, 0);
});

function storeCtx(polygonRows) {
  return pricing.buildPricingContext({
    storeMapRows: [{ legacy_nombre_fantasia: "Tienda", store_id: 1 }],
    storeRows: [{ id: 1, nombre_fantasia: "Tienda", tarifa_id: 5 }],
    tariffRows: [TARIFF],
    postalCodeRows: [{ tariff_id: 5, postal_code: "8400", tier: "CABA" }],
    financialConfigRows: [],
    polygonRows,
  });
}
const row = (extra = {}) => ({ lightdata_id: 1, nombre_fantasia: "Tienda", cp: "8400", turbo: "No", ...extra });

test("liquidación: sin polígonos cargados es exactamente lo de antes (CP → tier)", () => {
  const before = pricing.priceDelivery(row(EN_ESTE), storeCtx(undefined));
  assert.equal(before.tier, "CABA");
  assert.equal(before.finalPrice, 1000);
  assert.equal("tierZone" in before, false);
  assert.deepEqual(pricing.priceDelivery(row(EN_ESTE), storeCtx([])), before);
});

test("liquidación: con polígonos gana el polígono; afuera o sin coordenadas decide el CP", () => {
  const ctx = storeCtx(POLYGON_ROWS);
  const oeste = pricing.priceDelivery(row(EN_OESTE), ctx);
  assert.equal(oeste.tier, "GBA2");
  assert.equal(oeste.finalPrice, 3000);
  assert.equal(oeste.tierZone, "Oeste");
  assert.equal(pricing.priceDelivery(row(EN_ESTE), ctx).finalPrice, 4000);
  assert.equal(pricing.priceDelivery(row({ latitud: "-41.5", longitud: "-71.32" }), ctx).tier, "CABA");
  assert.equal(pricing.priceDelivery(row(), ctx).tier, "CABA");
  // el polígono también da cobertura a un CP que la tarifa no tiene
  const sinCp = pricing.priceDelivery(row({ cp: "9999", ...EN_OESTE }), ctx);
  assert.equal(sinCp.status, pricing.PRICING_STATUS.PRICED);
  assert.equal(sinCp.tier, "GBA2");
  assert.equal(pricing.priceDelivery(row({ cp: "9999" }), ctx).status, pricing.PRICING_STATUS.NO_TIER);
});

test("liquidación: lo manual sigue mandando sobre el polígono", () => {
  const ctxWith = (override) => {
    const c = storeCtx(POLYGON_ROWS);
    c.overrideByLightdataId.set("1", override);
    return c;
  };
  assert.equal(pricing.priceDelivery(row(EN_OESTE), ctxWith({ postal_code_override: "8400" })).tier, "CABA");
  assert.equal(pricing.priceDelivery(row(EN_OESTE), ctxWith({ direccion_override: "Otra 1" })).tier, "CABA");
  assert.equal(pricing.priceDelivery(row(EN_OESTE), ctxWith({ tier_override: "GBA1" })).tier, "GBA1");
  assert.equal(pricing.priceDelivery(row(EN_OESTE), ctxWith({ double_price: true })).finalPrice, 6000);
  assert.equal(pricing.priceDelivery(row({ ...EN_OESTE, turbo: "Si" }), storeCtx(POLYGON_ROWS)).finalPrice, 9000);
  assert.equal(pricing.priceDelivery(row(EN_OESTE), ctxWith({ manual_price: 123 })).finalPrice, 123);
});

test("liquidación de choferes: mismo motor, sus propias tarifas", () => {
  const ctx = pricing.buildDriverPricingContext({
    driverRows: [{ id: 7, lightdata_username: "juan", tarifa_id: 5, first_name: "Juan" }],
    tariffRows: [TARIFF],
    postalCodeRows: [{ tariff_id: 5, postal_code: "8400", tier: "CABA" }],
    polygonRows: POLYGON_ROWS,
  });
  const r = pricing.priceDeliveryForDriver({ lightdata_id: 2, cadete: "Juan", cp: "8400", turbo: "No", ...EN_ESTE }, ctx);
  assert.equal(r.tier, "GBA3");
  assert.equal(r.finalPrice, 4000);
});

test("configuración: qué pide cada opción", () => {
  const s = (o) => ({ ...settings.DEFAULTS, ...o });
  assert.equal(settings.intakeUsesPolygons(settings.DEFAULTS), false);
  assert.equal(settings.intakeUsesPolygons(s({ intake_pricing: "polygon" })), false, "sin tarifas de tienda prendidas no aplica");
  assert.equal(settings.intakeUsesPolygons(s({ store_tariffs: true, intake_pricing: "polygon" })), true);
  assert.equal(settings.intakeUsesPolygons(s({ store_tariffs: true })), false);
  assert.equal(settings.settlementUsesPolygons(settings.DEFAULTS, "STORE"), false);
  const liq = s({ settlement_pricing: "polygon", store_tariffs: true });
  assert.equal(settings.settlementUsesPolygons(liq, "STORE"), true);
  assert.equal(settings.settlementUsesPolygons(liq, "DRIVER"), false);
  assert.equal(settings.settlementUsesPolygons({ ...liq, driver_tariffs: true }, "DRIVER"), true);
});

test("choferes: ranking por cantidad de envíos y reparto sin partir un barrio compartido", () => {
  const ana = { driver_id: 1, first_name: "Ana", username: "ana" };
  const beto = { driver_id: 2, first_name: "Beto", username: "beto" };
  const cands = new Map([
    [10, [{ driver: ana, via: "zona Oeste" }]],
    [11, [{ driver: ana, via: "zona Oeste" }, { driver: beto, via: "zona Oeste" }]],
    [12, [{ driver: beto, via: "zona Este" }]],
    [13, [{ driver: ana, via: "zona Oeste" }]],
    [14, []],
  ]);
  const ranking = sugg.rank(cands);
  assert.deepEqual(ranking.map((r) => [r.name, r.count]), [["Ana", 3], ["Beto", 2]]);
  assert.deepEqual(ranking[1].via, ["zona Oeste", "zona Este"]);
  const { groups, without } = sugg.groupByDriver([10, 11, 12, 13, 14].map((id) => ({ id })), cands);
  assert.deepEqual(groups.map((g) => [g.driver.name, g.deliveries.map((d) => d.id)]), [["Ana", [10, 11, 13]], ["Beto", [12]]]);
  assert.deepEqual(without, [14]);
});
