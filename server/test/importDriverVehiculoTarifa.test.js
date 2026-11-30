// Mapeo Vehículo -> Tarifa inicial (ver informe "Sprint Operativo", Parte
// 1.4): puro, sin DB — guarda la regla EXACTA confirmada por el negocio
// para detectar cualquier cambio accidental.
const test = require("node:test");
const assert = require("node:assert/strict");

const { VEHICULO_TO_TARIFF } = require("../legacy/driverLiquidaciones/importDriverVehiculoTarifa");

test("VEHICULO_TO_TARIFF - regla exacta confirmada por el negocio", () => {
  assert.deepEqual(VEHICULO_TO_TARIFF, {
    MOTO: "Moto",
    AUTO: "Auto",
    UTILITARIO: "Utilitario",
    BICI: "Moto",
    LOGISTICA: null,
    DEPOSITO: null,
    "SIN VEHICULO": null,
    NO: null,
  });
});

test("VEHICULO_TO_TARIFF - un valor de vehículo no contemplado (ej. typo futuro) da undefined, nunca se asume 'sin tarifa' en silencio", () => {
  assert.equal(VEHICULO_TO_TARIFF["CAMION"], undefined);
});
