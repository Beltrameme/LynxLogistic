// Reglas puras de las zonas de CP (sin base).

const test = require("node:test");
const assert = require("node:assert/strict");
const z = require("../current/zones/zoneService");

test("parseZoneCodes: sueltos, CPA, rangos y lo que no se puede leer", () => {
  const r = z.parseZoneCodes("1602, 1603\nB1604ABC  1602; 1605-1609 1610-1601 hola");
  assert.deepEqual(r.codes, ["1602", "1603", "1604"], "sin repetidos; el CPA se normaliza");
  assert.deepEqual(r.ranges, [["1605", "1609"]]);
  assert.deepEqual(r.invalid, ["1610-1601", "hola"], "un rango al revés no se da vuelta solo");
  assert.deepEqual(z.parseZoneCodes(["1704", " ", 1706]).codes, ["1704", "1706"], "también acepta una lista");
  assert.deepEqual(z.parseZoneCodes("").codes, []);
});
