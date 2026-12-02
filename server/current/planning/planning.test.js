// Planificador R1: esquemas, reglas, corrector y armado del formulario.
// Sin base: el armado se prueba con un pool falso.
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const pl = require("./index");

const DEP = { id: "larrazabal", lat: -34.6, lng: -58.5 };
const A = { lat: -34.61, lng: -58.51 };
const B = { lat: -34.62, lng: -58.52 };
const C = { lat: -34.63, lng: -58.53 };

// Matriz chica: depósito, A, B, C. Tiempos en segundos, distancias en metros.
function matriz() {
  const puntos = [[DEP.lat, DEP.lng], [A.lat, A.lng], [B.lat, B.lng], [C.lat, C.lng]];
  const T = [
    [0, 600, 1200, 1800],
    [600, 0, 600, 1200],
    [1200, 600, 0, 600],
    [1800, 1200, 600, 0],
  ];
  const D = T.map((fila) => fila.map((s) => s * 10)); // 10 m por segundo
  return pl.crearMatriz({ puntos, tiempos: T, distancias: D });
}

function problema(over = {}) {
  const reglas = { ...pl.reglasPorDefecto(), ...(over.reglas || {}) };
  return {
    version: "1",
    fecha: "2026-11-25",
    deposito: DEP,
    reglas,
    envios: over.envios || [
      { id: "e1", ...A, zona: null, cp: "1702", bultos: 1 },
      { id: "e2", ...B, zona: null, cp: "1704", bultos: 1 },
      { id: "e3", ...C, zona: "CABA", cp: "1425", bultos: 1 },
      { id: "e4", lat: null, lng: null, zona: null, cp: null, bultos: 1 },
    ],
    choferes: over.choferes || [
      { id: "c1", tipo: "chofer", vehiculo: "auto", deposito_id: "larrazabal", pago_por_envio: 2000 },
      { id: "c2", tipo: "chofer", vehiculo: "moto", deposito_id: "larrazabal", pago_por_envio: 1500 },
    ],
  };
}

function respuesta(recorridos, sinAsignar = [{ envio_id: "e4", motivo: "SIN_COORDENADAS" }]) {
  return { version: "1", fecha: "2026-11-25", motor: { nombre: "prueba" }, recorridos, sin_asignar: sinAsignar };
}

test("reglas por defecto: lo confirmado por Nico el 1-dic", () => {
  const r = pl.reglasPorDefecto();
  assert.equal(r.corte, "21:00");
  assert.deepEqual(r.salidas.map((s) => s.hora), ["15:30", "16:30"]);
  assert.deepEqual(r.carga_objetivo, { min: 25, max: 40 });
  assert.equal(r.objetivo_cumplimiento, 0.95);
  assert.ok(r.supuestos.includes("minutos_por_parada"));
  assert.equal(pl.salidaDeZona(r, null), pl.hhmmASeg("15:30"));
  assert.equal(pl.salidaDeZona(r, "CABA"), pl.hhmmASeg("16:30"));
  assert.equal(pl.salidaDeZona(r, "Oeste"), pl.hhmmASeg("15:30"));
});

test("vehículo cargado a mano -> tipo (sin dato = auto)", () => {
  assert.equal(pl.normalizarVehiculo("Moto 110"), "moto");
  assert.equal(pl.normalizarVehiculo(" UTILITARIO "), "utilitario");
  assert.equal(pl.normalizarVehiculo("Renault Master"), "utilitario++");
  assert.equal(pl.normalizarVehiculo(""), "auto");
  assert.equal(pl.normalizarVehiculo(null), "auto");
  assert.equal(pl.normalizarVehiculo("Fiat Palio"), "auto");
});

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

// --- armado desde la base, con un pool falso
function poolFalso(filas, historial) {
  const sqls = [];
  const client = {
    query: async (sql, params) => {
      sqls.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (sql === pl.SQL_ENVIOS) return { rows: filas };
      if (sql === pl.SQL_HISTORIAL) {
        assert.deepEqual(params.slice(1), ["2026-11-25T03:00:00.000Z", "2026-11-26T03:00:00.000Z"]);
        return { rows: historial };
      }
      return { rows: [] };
    },
    release: () => sqls.push("release"),
  };
  return { sqls, pool: { connect: async () => client } };
}

test("armado del formulario desde el snapshot del día (solo lectura)", async () => {
  const fila = (envio, chofer, extra = {}) => ({
    envio_id: envio, chofer_id: chofer, cuenta: "c" + chofer, vehiculo: "Moto", final_price: "1800.00",
    estado_snapshot: "Entregado", latitud: "-34,61", longitud: "-58,51", cp: "1702", estado_envio: "Entregado",
    fecha_estado: "2026-11-25T22:00:00.000Z", ...extra,
  });
  const { pool, sqls } = poolFalso([
    fila("1", "7"),
    fila("2", "7", { final_price: "2200.00", latitud: "", longitud: "", cp: "C1425ABC", estado_snapshot: "Nadie", fecha_estado: "2026-11-26T13:00:00.000Z" }),
    fila("2", "8"), // repetido: queda el primero
    fila("3", "9", { cuenta: "enviosenespera" }), // no es un chofer
    fila("4", "8", { vehiculo: null, estado_snapshot: "En camino", fecha_estado: null }),
  ], [
    { envio_id: "2", estado: "En camino", fecha_estado: "2026-11-25T19:00:00.000Z" },
    { envio_id: "2", estado: "Nadie", fecha_estado: "2026-11-25T23:30:00.000Z" },
  ]);
  const { problem, baseline, avisos } = await pl.buildFromSnapshot(pool, "2026-11-25");
  assert.equal(sqls[0], "BEGIN READ ONLY");
  assert.ok(sqls.includes("ROLLBACK") && sqls.at(-1) === "release");
  assert.deepEqual(pl.validateProblem(problem).errors, []);
  assert.deepEqual(pl.validateSolution(baseline).errors, []);
  assert.deepEqual(avisos, { cuentas_excluidas: 1, envios_repetidos: 1 });
  assert.deepEqual(problem.envios.map((e) => e.id), ["1", "2", "4"]);
  assert.deepEqual(problem.envios[0], { id: "1", lat: -34.61, lng: -58.51, zona: null, cp: "1702", bultos: 1, valor: null, volumen_cm3: null, ingreso: null });
  assert.equal(problem.envios[1].lat, null);
  assert.equal(problem.envios[1].zona, "CABA");
  assert.deepEqual(problem.choferes.map((c) => [c.id, c.vehiculo, c.pago_por_envio]), [["7", "moto", 2000], ["8", "auto", 1800]]);
  // Hechos: el historial gana (Nadie a las 20:30 local), si no, el último estado.
  const r7 = baseline.recorridos.find((r) => r.chofer_id === "7");
  assert.deepEqual(r7.paradas.map((p) => [p.envio_id, p.hecho.estado, p.hecho.hora]), [
    ["2", "NADIE", "2026-11-25T20:30:00"],
    ["1", "ENTREGADO", "2026-11-25T19:00:00"],
  ].sort((a, b) => (a[2] < b[2] ? -1 : 1)));
  const r8 = baseline.recorridos.find((r) => r.chofer_id === "8");
  assert.deepEqual(r8.paradas[0].hecho, { estado: "PENDIENTE", hora: null });
  const ev = pl.evaluate(problem, baseline);
  assert.equal(ev.real.cumplimiento, 2);
  assert.equal(ev.real.sin_resolver, 1);
});

test("estado de LightData -> hecho", () => {
  assert.equal(pl.estadoHecho("Entregado 2DA visita"), "ENTREGADO");
  assert.equal(pl.estadoHecho("Nadie 2DA visita"), "NADIE");
  assert.equal(pl.estadoHecho("reprogramado por comprador"), "REPROGRAMADO");
  assert.equal(pl.estadoHecho("En camino reprogramado"), "PENDIENTE");
  assert.equal(pl.estadoHecho("Direccion incorrecta"), "NO_ENTREGADO");
  assert.equal(pl.estadoHecho("Cancelado"), "OTRO");
  assert.equal(pl.horaLocal("2026-11-24T23:15:50.000Z"), "2026-11-24T20:15:50");
});

test("sublogísticas: cuentas de LightData, sin tope diario y fuera de la carga objetivo", async () => {
  assert.deepEqual(Object.keys(pl.SUBLOGISTICAS).sort(), [
    "auraflex", "cbmlogistica", "laplata", "logisticaexterna4716", "marianelavillarreal", "motoflex",
  ]);
  // Armado: la cuenta decide el tipo.
  const fila = (envio, chofer, cuenta) => ({
    envio_id: envio, chofer_id: chofer, cuenta, vehiculo: "Utilitario ++", final_price: "4000",
    estado_snapshot: "Entregado", latitud: "-34,61", longitud: "-58,51", cp: "1702", estado_envio: "Entregado",
    fecha_estado: "2026-11-25T20:00:00.000Z",
  });
  const { pool } = poolFalso([fila("1", "5", "auraflex"), fila("2", "6", "laplata"), fila("3", "7", "nataliabermudez")], []);
  const { problem } = await pl.buildFromSnapshot(pool, "2026-11-25");
  assert.deepEqual(problem.choferes.map((c) => [c.id, c.tipo]), [["5", "sublogistica"], ["6", "sublogistica"], ["7", "chofer"]]);
  // Tarifa de config.json (Shipment $3.850); sin tarifa, lo que cobró en LightData.
  assert.deepEqual(problem.choferes.map((c) => c.pago_por_envio), [4000, 3850, 4000]);

  // Corrector: con tope 1, la sublogística no rompe SOBRE_CAPACIDAD y no entra en la carga.
  const p = problema({
    reglas: { capacidad: { moto: 1, auto: 1, utilitario: 1, "utilitario++": 1 } },
    choferes: [
      { id: "s1", tipo: "sublogistica", vehiculo: "auto", deposito_id: "larrazabal", pago_por_envio: 4000 },
      { id: "c2", tipo: "chofer", vehiculo: "moto", deposito_id: "larrazabal", pago_por_envio: 1500 },
    ],
  });
  const ev = pl.evaluate(p, respuesta([
    { chofer_id: "s1", paradas: [{ envio_id: "e1" }, { envio_id: "e2" }] },
    { chofer_id: "c2", paradas: [{ envio_id: "e3" }] },
  ]), { matriz: matriz() });
  assert.deepEqual(ev.reglas_rotas, []);
  assert.equal(ev.carga.debajo, 1);
  assert.equal(ev.carga.mediana, 1);
  assert.equal(ev.recorridos[0].tipo, "sublogistica");
});

test("config.json: reglas válidas, modo del motor y cuentas por tipo", () => {
  const r = pl.reglasPorDefecto();
  assert.deepEqual(r.motor, { modo: "eficiente", matriz: "C", minutos_por_cruce_de_grupo: 3 });
  const cruceMal = problema({ reglas: { motor: { modo: "eficiente", matriz: "C", minutos_por_cruce_de_grupo: -1 } } });
  assert.ok(pl.validateProblem(cruceMal).errors.some((e) => e.includes("minutos_por_cruce_de_grupo")));
  assert.deepEqual(pl.validateProblem(problema()).errors, []);
  const mal = problema({ reglas: { motor: { modo: "rapido", matriz: "C" } } });
  assert.ok(pl.validateProblem(mal).errors.some((e) => e.includes("modo")));
  for (const [cuenta, c] of Object.entries(pl.CONFIG.cuentas)) {
    assert.ok(pl.TIPOS_CUENTA.includes(c.tipo), cuenta);
    assert.equal(cuenta, cuenta.toLowerCase(), "las cuentas van en minúscula");
  }
  assert.ok(pl.CUENTAS_NO_CHOFER.includes("enviosenespera"));
  // Cada día se puede pisar: otra lista de cuentas sin tocar el archivo.
  assert.deepEqual(pl.cuentasDe("sublogistica", { x: { tipo: "sublogistica" }, y: { tipo: "chofer" } }), ["x"]);
});
