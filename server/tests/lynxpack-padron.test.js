// La localidad contra el padrón del transportista (auditoría 31-oct, P6c):
// Andreani rechaza el alta si la localidad no existe en su padrón para el
// CP. Sin base de datos: el simulador de Andreani y adaptadores falsos.

const test = require("node:test");
const assert = require("node:assert/strict");

// Andreani simulado, tenga lo que tenga el .env del ambiente.
process.env.ANDREANI_USER = "";
process.env.ANDREANI_CLIENT_CODE = "";
delete process.env.ANDREANI_LOCALIDADES_PATH;

const padron = require("../current/lynxpack/padron");
const simulado = require("../utils/andreani/simulado");

test.beforeEach(() => padron._limpiarCache());

test("simulado: el padrón de un CP; CABA es una sola; un CP desconocido tiene una de prueba", async () => {
  assert.deepEqual(await simulado.localidades({ postalCode: "2000" }), ["Rosario"]);
  assert.deepEqual(await simulado.localidades({ postalCode: "C1414ABC" }), ["Ciudad Autónoma de Buenos Aires"]);
  assert.deepEqual(await simulado.localidades({ postalCode: "9999" }), ["Localidad de prueba 9999"]);
});

test("la localidad del padrón pasa (sin importar tildes ni mayúsculas) y vuelve como la escribe el padrón; otra no", async () => {
  assert.deepEqual(await padron.verificarLocalidad("andreani", "2000", "  rosario "), { ok: true, localidad: "Rosario" });
  assert.deepEqual(await padron.verificarLocalidad("andreani", "1846", "adrogue"), { ok: true, localidad: "Adrogué" });

  const fuera = await padron.verificarLocalidad("andreani", "2000", "Funes");
  assert.equal(fuera.ok, false);
  assert.deepEqual(fuera.localidades, ["Rosario"]);
});

test("Correo no tiene padrón que consultar: la localidad no se valida", async () => {
  assert.deepEqual(await padron.verificarLocalidad("correo", "2000", "Funes"), { ok: true, localidad: "Funes" });
});

test("con la API real y sin el endpoint del padrón configurado, no se valida (no se traba Andreani)", async () => {
  const andreani = { padronDisponible: () => false, localidades: async () => assert.fail("no se consulta") };
  assert.deepEqual(await padron.verificarLocalidad("andreani", "2000", "Funes", { andreani }), { ok: true, localidad: "Funes" });
});

test("caché por CP: la segunda consulta del mismo CP no sale; si el padrón no responde, el error sube", async () => {
  let consultas = 0;
  const andreani = {
    padronDisponible: () => true,
    localidades: async () => {
      consultas += 1;
      return ["Rosario"];
    },
  };

  await padron.verificarLocalidad("andreani", "2000", "Rosario", { andreani });
  await padron.verificarLocalidad("andreani", "S2000XYZ", "Funes", { andreani });
  assert.equal(consultas, 1);

  const caido = { padronDisponible: () => true, localidades: async () => { throw new Error("No se pudo conectar con Andreani (TimeoutError)"); } };
  await assert.rejects(padron.verificarLocalidad("andreani", "5000", "Córdoba", { andreani: caido }), /No se pudo conectar/);
});
