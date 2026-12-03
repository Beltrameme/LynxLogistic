// Plan diario (planningJob.js). Sin base ni motor: los dos van simulados.
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const { planificarDia, startPlanningJob, segunMotor } = require("./planningJob");
const { ESTADOS } = require("./planStore");
const { problema, respuesta } = require("./fixtures");

const callado = { log: () => {}, error: () => {} };

// Guardado falso: anota lo que se reserva y cómo se cierra cada día.
function guardadoFalso({ libre = true } = {}) {
  const cierres = [];
  let colgados = 0;
  return {
    ESTADOS, cierres,
    get colgados() { return colgados; },
    reservar: async () => libre,
    cerrar: async (db, fecha, datos) => { cierres.push({ fecha, ...datos }); },
    cerrarColgados: async () => { colgados += 1; },
  };
}

// Plan del motor para el formulario de ejemplo: c1 lleva e1 y e2, c2 lleva e3.
const plan = () => respuesta([
  { chofer_id: "c1", salida: "15:30", paradas: [{ envio_id: "e1", llegada: "15:40", km: 6 }, { envio_id: "e2", llegada: "21:10", km: 6.4 }] },
  { chofer_id: "c2", salida: "15:30", paradas: [{ envio_id: "e3", llegada: "16:55", km: 18 }] },
]);
// Lo que pasó de verdad: los mismos recorridos, con el hecho de cada envío.
const real = () => respuesta([
  { chofer_id: "c1", paradas: [{ envio_id: "e1", hecho: { estado: "ENTREGADO", hora: "2026-11-25T17:00:00" } }, { envio_id: "e2", hecho: { estado: "NADIE", hora: "2026-11-25T22:00:00" } }] },
  { chofer_id: "c2", paradas: [{ envio_id: "e3", hecho: { estado: "ENTREGADO", hora: "2026-11-25T18:00:00" } }, { envio_id: "e4", hecho: { estado: "PENDIENTE", hora: null } }] },
], []);

test("según el motor: visitas a tiempo, tarde y km de lo que informa cada parada", () => {
  const sol = plan();
  sol.recorridos[1].paradas.push({ envio_id: "e4" });
  assert.deepEqual(segunMotor(problema(), sol), { visitas_a_tiempo: 2, visitas_tarde: 1, visitas_sin_hora: 1, km: 30 });
});

test("un día completo: guarda la respuesta del motor y las dos mediciones", async () => {
  const g = guardadoFalso();
  const formularios = [];
  const r = await planificarDia("pool", "2026-11-25", {
    guardado: g, log: callado,
    construir: async (pool, fecha) => { assert.deepEqual([pool, fecha], ["pool", "2026-11-25"]); return { problem: problema(), baseline: real() }; },
    motor: async (p) => { formularios.push(p); return plan(); },
  });
  assert.deepEqual(r, { fecha: "2026-11-25", status: "DONE" });
  assert.equal(formularios.length, 1);
  const [c] = g.cierres;
  assert.deepEqual([c.fecha, c.status, c.envios, c.choferes], ["2026-11-25", "DONE", 4, 2]);
  assert.deepEqual(c.solution, plan());
  assert.deepEqual(c.planEval.reglas_rotas, []);
  assert.equal(c.planEval.asignados, 3);
  assert.equal(c.planEval.visitas_a_tiempo, null); // el corrector no recalcula horarios sin tiempos de viaje
  assert.deepEqual(c.planEval.segun_motor, { visitas_a_tiempo: 2, visitas_tarde: 1, visitas_sin_hora: 0, km: 30 });
  assert.equal(c.realEval.real.cumplimiento, 2);
  assert.equal(c.realEval.real.demorados, 1);
});

test("el corrector marca las reglas que rompe el plan del motor", async () => {
  const g = guardadoFalso();
  const malo = respuesta([{ chofer_id: "c1", paradas: [{ envio_id: "e1" }, { envio_id: "e1" }] }]);
  await planificarDia("pool", "2026-11-25", { guardado: g, log: callado, construir: async () => ({ problem: problema(), baseline: real() }), motor: async () => malo });
  assert.equal(g.cierres[0].status, "DONE");
  assert.deepEqual(g.cierres[0].planEval.reglas_rotas.map((x) => x.codigo).sort(), ["ENVIO_FALTANTE", "ENVIO_FALTANTE", "ENVIO_REPETIDO"]);
});

test("motor caído, día sin envíos y día ya hecho", async () => {
  const construir = async () => ({ problem: problema(), baseline: real() });
  const caido = guardadoFalso();
  const r = await planificarDia("pool", "2026-11-25", { guardado: caido, log: callado, construir, motor: async () => { throw new Error("El motor no responde (ECONNREFUSED)"); } });
  assert.deepEqual(r, { fecha: "2026-11-25", status: "ERROR", error: "El motor no responde (ECONNREFUSED)" });
  assert.deepEqual(caido.cierres, [{ fecha: "2026-11-25", status: "ERROR", error: "El motor no responde (ECONNREFUSED)", envios: 4, choferes: 2 }]);

  const vacio = guardadoFalso();
  let llamadas = 0;
  const motor = async () => { llamadas += 1; return plan(); };
  await planificarDia("pool", "2026-11-22", { guardado: vacio, log: callado, construir: async () => ({ problem: { ...problema(), envios: [] }, baseline: respuesta([], []) }), motor });
  assert.deepEqual(vacio.cierres, [{ fecha: "2026-11-22", status: "EMPTY", envios: 0, choferes: 2 }]);

  // Pedido a mano: el día ya viene reservado, no se vuelve a reservar.
  const aMano = guardadoFalso({ libre: false });
  const m = await planificarDia("pool", "2026-11-25", { guardado: aMano, log: callado, construir, motor: async () => plan(), reservado: true });
  assert.deepEqual([m.status, aMano.cierres.length], ["DONE", 1]);

  const hecho = guardadoFalso({ libre: false });
  assert.deepEqual(await planificarDia("pool", "2026-11-25", { guardado: hecho, log: callado, construir, motor }), { fecha: "2026-11-25", salteado: true });
  assert.deepEqual(hecho.cierres, []);
  assert.equal(llamadas, 0);
});

test("el trabajo: plan de ayer, una sola vez y solo dentro de la ventana de la mañana", async () => {
  const g = guardadoFalso();
  const pedidos = [];
  const job = startPlanningJob({
    pool: "pool", motor: "motor", guardado: g, log: callado, intervalMs: 3_600_000,
    planificar: async (pool, fecha, o) => { pedidos.push([pool, fecha, o.motor]); return { fecha, status: "DONE" }; },
  });
  try {
    assert.equal(await job.run(new Date("2026-11-26T10:59:00Z")), null); // 07:59 en Buenos Aires
    assert.equal(await job.run(new Date("2026-11-26T15:00:00Z")), null); // 12:00: ya pasó la ventana
    assert.deepEqual(await job.run(new Date("2026-11-26T11:00:00Z")), { fecha: "2026-11-25", status: "DONE" }); // 08:00
    assert.equal(await job.run(new Date("2026-11-26T11:05:00Z")), null); // ya hecho
    assert.deepEqual(pedidos, [["pool", "2026-11-25", "motor"]]);
    assert.equal(g.colgados, 1);
    assert.deepEqual(await job.run(new Date("2026-11-27T11:00:00Z")), { fecha: "2026-11-26", status: "DONE" }); // al día siguiente
  } finally {
    job.stop();
  }
});

test("el trabajo: si falla la base no se cae y lo vuelve a intentar", async () => {
  let veces = 0;
  const job = startPlanningJob({
    pool: "pool", guardado: guardadoFalso(), log: callado, intervalMs: 3_600_000,
    planificar: async (pool, fecha) => { veces += 1; if (veces === 1) throw new Error("sin conexión"); return { fecha, status: "DONE" }; },
  });
  try {
    assert.equal(await job.run(new Date("2026-11-26T11:00:00Z")), null);
    assert.deepEqual(await job.run(new Date("2026-11-26T11:05:00Z")), { fecha: "2026-11-25", status: "DONE" });
  } finally {
    job.stop();
  }
});
