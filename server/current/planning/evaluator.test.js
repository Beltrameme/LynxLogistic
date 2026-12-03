// Corrector: mide un plan con la matriz y las reglas.
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const pl = require("./index");
const { matriz, problema, respuesta } = require("./fixtures");

test("corrector: horas, km, a tiempo y ola de CABA", () => {
  // c1: dep -> e1 (10 min) -> e2 (10 min). Sale 15:30 con 4 min por parada.
  // c2: solo e3, de CABA: no llega antes de 16:30 + 30 min de viaje = 17:00.
  const ev = pl.evaluate(problema(), respuesta([
    { chofer_id: "c1", paradas: [{ envio_id: "e1" }, { envio_id: "e2" }] },
    { chofer_id: "c2", paradas: [{ envio_id: "e3" }] },
  ]), { matriz: matriz() });
  assert.deepEqual(ev.reglas_rotas, []);
  assert.equal(ev.envios, 4);
  assert.equal(ev.asignados, 3);
  assert.equal(ev.visitas_a_tiempo, 3);
  assert.equal(ev.visitas_tarde, 0);
  assert.equal(ev.pct_visitas_a_tiempo, 75); // el sin coordenadas cuenta en el total
  assert.deepEqual(ev.sin_asignar, { total: 1, por_motivo: { SIN_COORDENADAS: 1 } });
  const [r1, r2] = ev.recorridos;
  assert.equal(r1.fin, "15:54"); // 15:30 + 10 + 4 + 10
  assert.equal(r1.km, 12); // 6 km + 6 km
  assert.equal(r2.fin, "17:00");
  assert.equal(ev.km, 30);
  assert.equal(ev.choferes.usados, 2);
  assert.equal(ev.ingreso_estimado.total, 2 * 2000 + 1500);
  assert.deepEqual(ev.carga, { objetivo: { min: 25, max: 40 }, debajo: 2, en_rango: 0, arriba: 0, mediana: 1.5 });
});

test("corrector: corte y factor de tránsito", () => {
  const p = problema({ reglas: { corte: "15:45", factor_transito: 1.5 } });
  // ×1,5: e1 a las 15:45 (a tiempo, justo), e2 a 15:45 + 4 + 15 = 16:04 (tarde).
  const ev = pl.evaluate(p, respuesta([
    { chofer_id: "c1", paradas: [{ envio_id: "e1" }, { envio_id: "e2" }] },
  ], [{ envio_id: "e3", motivo: "NO_LLEGA_AL_CORTE" }, { envio_id: "e4", motivo: "SIN_COORDENADAS" }]), { matriz: matriz() });
  assert.equal(ev.visitas_a_tiempo, 1);
  assert.equal(ev.visitas_tarde, 1);
  assert.equal(ev.recorridos[0].fin, "16:04");
});

test("corrector: reglas rotas (cada envío una sola vez, topes, salida)", () => {
  const p = problema({ reglas: { capacidad: { moto: 1, auto: 40, utilitario: 40, "utilitario++": 40 } } });
  const ev = pl.evaluate(p, respuesta([
    { chofer_id: "c1", salida: "14:00", paradas: [{ envio_id: "e1" }, { envio_id: "e1" }, { envio_id: "e4" }] },
    { chofer_id: "c2", paradas: [{ envio_id: "e2" }, { envio_id: "zz" }] },
    { chofer_id: "c9", paradas: [] },
  ], []), { matriz: matriz() });
  const codigos = ev.reglas_rotas.map((r) => r.codigo).sort();
  assert.deepEqual(codigos, [
    "ASIGNADO_SIN_COORDENADAS",
    "CHOFER_DESCONOCIDO",
    "ENVIO_DESCONOCIDO",
    "ENVIO_FALTANTE",
    "ENVIO_REPETIDO",
    "SALIDA_ANTES_DE_HORA",
    "SOBRE_CAPACIDAD",
  ]);
});

test("corrector: lo real se mide con los hechos (Nico: Entregado, Nadie o Reprogramado antes de las 21:00)", () => {
  const ev = pl.evaluate(problema(), respuesta([
    { chofer_id: "c1", paradas: [
      { envio_id: "e1", hecho: { estado: "ENTREGADO", hora: "2026-11-25T20:59:59" } },
      { envio_id: "e2", hecho: { estado: "NADIE", hora: "2026-11-25T21:00:00" } },
      { envio_id: "e4", hecho: { estado: "ENTREGADO", hora: "2026-11-25T21:10:00" } },
    ] },
    { chofer_id: "c2", paradas: [
      { envio_id: "e3", hecho: { estado: "REPROGRAMADO", hora: "2026-11-26T09:00:00" } },
    ] },
  ], []), { matriz: matriz() });
  assert.deepEqual(ev.reglas_rotas, [], "en lo real, llevar un envío sin coordenadas no es una regla rota");
  const tope1 = pl.evaluate(problema({ reglas: { capacidad: { moto: 1, auto: 1, utilitario: 1, "utilitario++": 1 } } }), respuesta([
    { chofer_id: "c1", paradas: ["e1", "e2", "e3", "e4"].map((id) => ({ envio_id: id, hecho: { estado: "ENTREGADO", hora: "2026-11-25T19:00:00" } })) },
  ], []));
  assert.deepEqual(tope1.reglas_rotas, [], "ni pasarse del tope: eso lo muestra la carga");
  assert.equal(tope1.carga.debajo, 1);
  assert.equal(ev.real.cumplimiento, 2);
  assert.equal(ev.real.pct_cumplimiento, 50);
  assert.equal(ev.real.entregados_a_tiempo, 1);
  assert.equal(ev.real.demorados, 2);
  assert.equal(ev.real.sin_resolver, 0);
  assert.equal(ev.real.alcanza_objetivo, false);
});

test("corrector sin matriz: solo lo que no necesita tiempos", () => {
  const ev = pl.evaluate(problema(), respuesta([{ chofer_id: "c1", paradas: [{ envio_id: "e1" }, { envio_id: "e2" }, { envio_id: "e3" }] }]));
  assert.equal(ev.km, null);
  assert.equal(ev.visitas_a_tiempo, null);
  assert.equal(ev.asignados, 3);
});

test("corrector: rechaza un formulario que no cumple el esquema", () => {
  const p = problema();
  p.version = "2";
  assert.throws(() => pl.evaluate(p, respuesta([])), /Formulario inválido/);
});

test("corrector: salida anticipada, solo con envíos ya ingresados y sin esperar la ola de la zona", () => {
  const envios = [
    { id: "e1", lat: -34.61, lng: -58.51, zona: null, cp: "1702", bultos: 1, ingreso: "2026-11-25T10:00:00" },
    { id: "e2", lat: -34.62, lng: -58.52, zona: null, cp: "1704", bultos: 1, ingreso: "2026-11-25T12:25:00" },
    { id: "e3", lat: -34.63, lng: -58.53, zona: "CABA", cp: "1425", bultos: 1, ingreso: "2026-11-25T11:00:00" },
  ];
  // c1 sale 12:30 con e1 y e3 (de CABA: llega 13:04, no espera a las 16:30). c2 sale 15:30 con e2.
  const bien = pl.evaluate(problema({ envios }), respuesta([
    { chofer_id: "c1", salida: "12:30", paradas: [{ envio_id: "e1" }, { envio_id: "e3" }] },
    { chofer_id: "c2", paradas: [{ envio_id: "e2" }] },
  ], []), { matriz: matriz() });
  assert.deepEqual(bien.reglas_rotas, []);
  assert.deepEqual(bien.recorridos.map((r) => [r.salida, r.fin]), [["12:30", "13:04"], [null, "15:50"]]);
  // e2 se colectó 12:25: no está para las 12:30. Y a las 11:00 no hay ninguna salida.
  const mal = pl.evaluate(problema({ envios }), respuesta([
    { chofer_id: "c1", salida: "12:30", paradas: [{ envio_id: "e1" }, { envio_id: "e2" }] },
    { chofer_id: "c2", salida: "11:00", paradas: [{ envio_id: "e3" }] },
  ], []), { matriz: matriz() });
  assert.deepEqual(mal.reglas_rotas.map((x) => [x.codigo, x.detalle]), [
    ["ENVIO_NO_INGRESADO", "e2: c1 sale 12:30"],
    ["SALIDA_ANTES_DE_HORA", "c2 sale 11:00"],
  ]);
});
