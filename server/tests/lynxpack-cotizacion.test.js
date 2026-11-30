// El valor declarado es un dato de la cotización (auditoría 31-oct, P2): en
// Andreani el seguro es un porcentaje de ese valor y cambia el precio, así
// que el precio congelado tiene que salir con él. Sin base de datos.

const test = require("node:test");
const assert = require("node:assert/strict");

// Andreani simulado, tenga lo que tenga el .env del ambiente.
process.env.ANDREANI_CLIENT_CODE = "";

const { validarCotizacion } = require("../current/lynxpack/quotes");
const transportistas = require("../utils/transportistas");

const BASE = {
  postalCodeOrigin: "1846",
  postalCodeDestination: "2000",
  deliveredType: "D",
  dimensions: { weight: 1000, height: 10, width: 10, length: 10 },
};

async function conEntorno(valores, fn) {
  const previo = Object.fromEntries(Object.keys(valores).map((v) => [v, process.env[v]]));
  Object.assign(process.env, valores);
  try {
    return await fn();
  } finally {
    for (const [v, valor] of Object.entries(previo)) {
      if (valor === undefined) delete process.env[v];
      else process.env[v] = valor;
    }
  }
}

test("cotizar uno a uno exige el valor declarado; la masiva puede no traerlo", () => {
  const sinValor = validarCotizacion({ ...BASE, mode: "single" });
  assert.match(sinValor.errores.join(" "), /valor declarado/);

  const masiva = validarCotizacion({ ...BASE, mode: "batch" });
  assert.deepEqual(masiva.errores, []);
  assert.equal(masiva.valor.declaredValue, null);

  const conValor = validarCotizacion({ ...BASE, declaredValue: "15000.456" });
  assert.deepEqual(conValor.errores, []);
  assert.equal(conValor.valor.declaredValue, 15000.46);
});

test("el valor declarado tiene que ser positivo y no pasar el tope (LYNXPACK_VALOR_DECLARADO_MAX)", () =>
  conEntorno({ LYNXPACK_VALOR_DECLARADO_MAX: "" }, async () => {
    for (const malo of [0, -5, "abc"]) {
      assert.match(validarCotizacion({ ...BASE, declaredValue: malo }).errores.join(" "), /mayor a cero/);
    }

    // El tope por defecto es $ 2.000.000; 10^10 (que reventaba el NUMERIC) no pasa.
    assert.deepEqual(validarCotizacion({ ...BASE, declaredValue: 2_000_000 }).errores, []);
    assert.match(validarCotizacion({ ...BASE, declaredValue: 2_000_001 }).errores.join(" "), /no puede superar/);
    assert.match(validarCotizacion({ ...BASE, declaredValue: 1e10 }).errores.join(" "), /no puede superar/);

    process.env.LYNXPACK_VALOR_DECLARADO_MAX = "500000";
    assert.match(validarCotizacion({ ...BASE, declaredValue: 600_000 }).errores.join(" "), /no puede superar/);
  }));

test("Andreani cotiza con el valor declarado, nunca por debajo del mínimo; Correo, con el que viene", () =>
  conEntorno({ LYNXPACK_ANDREANI_VD_MIN: "" }, async () => {
    const pedidos = { correo: [], andreani: [] };
    const deps = {
      correo: { cotizar: async (v) => { pedidos.correo.push(v); return { rates: [] }; } },
      andreani: { cotizar: async (v) => { pedidos.andreani.push(v); return { rates: [] }; } },
    };

    await transportistas.cotizar({ ...BASE, declaredValue: 120_000 }, deps);
    await transportistas.cotizar({ ...BASE, declaredValue: 10_000 }, deps);
    await transportistas.cotizar({ ...BASE, declaredValue: null }, deps);

    assert.deepEqual(pedidos.andreani.map((v) => v.declaredValue), [120_000, 35_000, 35_000]);
    assert.deepEqual(pedidos.correo.map((v) => v.declaredValue), [120_000, 10_000, null]);
  }));
