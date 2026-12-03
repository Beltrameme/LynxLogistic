// Cliente del motor (motorClient.js). Sin red: el motor va simulado.
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const { planificar, configDesdeEntorno } = require("./motorClient");

// Motor falso: contesta en orden lo que se le carga y anota cada pedido.
function motorFalso(respuestas) {
  const pedidos = [];
  const fetchFalso = async (url, opciones = {}) => {
    pedidos.push({ url, method: opciones.method || "GET", headers: opciones.headers, body: opciones.body ? JSON.parse(opciones.body) : null });
    const r = respuestas.shift();
    if (r instanceof Error) throw r;
    return { status: r.status, json: async () => { if (r.cuerpo === undefined) throw new Error("sin JSON"); return r.cuerpo; } };
  };
  return { pedidos, fetch: fetchFalso, dormir: async () => {} };
}
const base = { url: "http://motor", token: "secreto", segundos: 120 };
const SOL = { version: "1", recorridos: [], sin_asignar: [] };

test("manda el formulario, espera y devuelve la respuesta", async () => {
  const m = motorFalso([
    { status: 202, cuerpo: { id: "abc", estado: "en_cola" } },
    { status: 200, cuerpo: { estado: "matriz" } },
    { status: 200, cuerpo: { estado: "calculando" } },
    { status: 200, cuerpo: { estado: "listo", solution: SOL } },
  ]);
  assert.deepEqual(await planificar({ fecha: "2026-11-25" }, { ...base, ...m }), SOL);
  assert.deepEqual(m.pedidos.map((p) => [p.method, p.url]), [["POST", "http://motor/planes"], ["GET", "http://motor/planes/abc"], ["GET", "http://motor/planes/abc"], ["GET", "http://motor/planes/abc"]]);
  assert.deepEqual(m.pedidos[0].body, { problem: { fecha: "2026-11-25" }, segundos: 120 });
  assert.equal(m.pedidos[0].headers.Authorization, "Bearer secreto");
  assert.equal(m.pedidos[1].headers.Authorization, "Bearer secreto");
});

test("formulario rechazado, motor caído o sin dirección: error con el motivo", async () => {
  const rechazo = motorFalso([{ status: 422, cuerpo: { error: "El formulario no cumple el esquema", detalle: ["envios: falta"] } }]);
  await assert.rejects(planificar({}, { ...base, ...rechazo }), /no aceptó el formulario \(HTTP 422\).*envios: falta/);
  const proxy = motorFalso([{ status: 502 }]);
  await assert.rejects(planificar({}, { ...base, ...proxy }), /HTTP 502/);
  const caido = motorFalso([new Error("ECONNREFUSED")]);
  await assert.rejects(planificar({}, { ...base, ...caido }), /no responde \(ECONNREFUSED\)/);
  await assert.rejects(planificar({}, {}), /PLANNING_MOTOR_URL/);
});

test("mientras calcula: el error del motor, el plan olvidado y el tiempo máximo", async () => {
  const alta = { status: 202, cuerpo: { id: "abc" } };
  const falla = motorFalso([alta, { status: 200, cuerpo: { estado: "error", error: "sin memoria" } }]);
  await assert.rejects(planificar({}, { ...base, ...falla }), /El motor falló: sin memoria/);
  const olvidado = motorFalso([alta, { status: 404, cuerpo: { error: "No existe" } }]);
  await assert.rejects(planificar({}, { ...base, ...olvidado }), /ya no tiene ese plan/);
  const lento = motorFalso([alta, { status: 200, cuerpo: { estado: "calculando" } }, { status: 200, cuerpo: { estado: "calculando" } }]);
  await assert.rejects(planificar({}, { ...base, ...lento, cadaMs: 60_000, esperaMaxMs: 120_000 }), /no terminó en 2 minutos/);
  assert.equal(lento.pedidos.length, 3);
});

test("un corte suelto al consultar no tira el plan; tres seguidos sí", async () => {
  const alta = { status: 202, cuerpo: { id: "abc" } };
  const corte = new Error("timeout");
  const uno = motorFalso([alta, corte, { status: 502 }, { status: 200, cuerpo: { estado: "listo", solution: SOL } }]);
  assert.deepEqual(await planificar({}, { ...base, ...uno }), SOL);
  const tres = motorFalso([alta, corte, corte, corte]);
  await assert.rejects(planificar({}, { ...base, ...tres }), /no responde \(timeout\)/);
});

test("configuración desde las variables de entorno", () => {
  assert.equal(configDesdeEntorno({}), null);
  assert.deepEqual(configDesdeEntorno({ PLANNING_MOTOR_URL: " https://motor.ejemplo/ ", PLANNING_MOTOR_TOKEN: "t", PLANNING_MOTOR_SECONDS: "600" }), { url: "https://motor.ejemplo", token: "t", segundos: 600 });
  assert.equal(configDesdeEntorno({ PLANNING_MOTOR_URL: "http://m" }).segundos, 300);
});
