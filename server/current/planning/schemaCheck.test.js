// Validación del formulario y de la respuesta contra sus esquemas.
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const pl = require("./index");
const { problema, respuesta } = require("./fixtures");

test("esquema del formulario: válido y errores con su lugar", () => {
  assert.deepEqual(pl.validateProblem(problema()).errors, []);
  const p = problema();
  delete p.reglas.corte;
  p.envios[0].bultos = 0;
  p.envios[1].direccion = "Calle 123";
  p.choferes[0].vehiculo = "bici";
  const { valid, errors } = pl.validateProblem(p);
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.startsWith("$.reglas.corte: falta")));
  assert.ok(errors.some((e) => e.startsWith("$.envios[0].bultos")));
  assert.ok(errors.some((e) => e === "$.envios[1].direccion: campo no permitido"), "el formulario no admite direcciones");
  assert.ok(errors.some((e) => e.startsWith("$.choferes[0].vehiculo")));
});

test("esquema de la respuesta: motivo desconocido y hora mal escrita", () => {
  const s = respuesta([{ chofer_id: "c1", salida: "3:30", paradas: [{ envio_id: "e1" }] }], [{ envio_id: "e4", motivo: "PORQUE_SI" }]);
  const { valid, errors } = pl.validateSolution(s);
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("salida")));
  assert.ok(errors.some((e) => e.includes("motivo")));
});
