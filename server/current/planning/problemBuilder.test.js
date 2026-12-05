// Armado del formulario desde la base. Sin base: se prueba con un pool falso.
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const pl = require("./index");
const { matriz, problema, respuesta } = require("./fixtures");

// --- armado desde la base, con un pool falso
function poolFalso(filas, historial, estanterias = []) {
  const sqls = [];
  const client = {
    query: async (sql, params) => {
      sqls.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (sql === pl.SQL_ENVIOS) return { rows: filas };
      if (sql === pl.SQL_ESTANTERIAS) { assert.deepEqual(params, [1]); return { rows: estanterias }; }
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
    fila("1", "7", { fecha_colecta: "2026-11-25T14:05:10.000Z" }),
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
  assert.deepEqual(problem.envios[0], { id: "1", lat: -34.61, lng: -58.51, zona: null, grupo: null, cp: "1702", bultos: 1, valor: null, volumen_cm3: null, ingreso: "2026-11-25T11:05:10" });
  assert.equal(problem.envios[1].ingreso, null); // sin hora de colecta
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

test("una ubicación en 0,0 o lejos del depósito entra al formulario sin ubicación", async () => {
  const fila = (envio, latitud, longitud) => ({
    envio_id: envio, chofer_id: "7", cuenta: "juan", vehiculo: "Auto", final_price: "2000", estado_snapshot: "Entregado",
    latitud, longitud, cp: "1702", estado_envio: "Entregado", fecha_estado: "2026-11-25T20:00:00.000Z",
  });
  const filas = [fila("1", "0", "0"), fila("2", "-31.42", "-64.18"), fila("3", "-34.10", "-59.03"), fila("4", "-34,61", "-58,51")];
  const { problem } = await pl.buildFromSnapshot(poolFalso(filas, []).pool, "2026-11-25");
  assert.deepEqual(pl.validateProblem(problem).errors, []);
  // 1: LightData no la ubicó; 2: Córdoba; 3: Zárate (unos 80 km, se reparte); 4: Ciudadela.
  assert.deepEqual(problem.envios.map((e) => [e.id, e.lat, e.lng]), [["1", null, null], ["2", null, null], ["3", -34.1, -59.03], ["4", -34.61, -58.51]]);
  // El radio se puede pisar por día.
  const corto = await pl.buildFromSnapshot(poolFalso(filas, []).pool, "2026-11-25", { radioKm: 50 });
  assert.deepEqual(corto.problem.envios.map((e) => e.lat), [null, null, null, -34.61]);
});

test("estanterías del depósito: grupo y zona de cada envío, territorio de la sublogística", async () => {
  const fila = (envio, chofer, cuenta, cp) => ({
    envio_id: envio, chofer_id: chofer, cuenta, vehiculo: "Auto", final_price: "2000", estado_snapshot: "Entregado",
    latitud: "-34,61", longitud: "-58,51", cp, estado_envio: "Entregado", fecha_estado: "2026-11-25T20:00:00.000Z",
  });
  const { pool } = poolFalso(
    [fila("1", "7", "juan", "1832"), fila("2", "7", "juan", "B1629XYZ"), fila("3", "8", "auraflex", "9999"), fila("4", "8", "auraflex", "1407")],
    [],
    [{ cp: "1832", estanteria: "LOMAS DE ZAMORA - Temperley" }, { cp: "1832", estanteria: "Otra - que no gana" }, { cp: "1629", estanteria: "PILAR - Centro" }],
  );
  const { problem } = await pl.buildFromSnapshot(pool, "2026-11-25");
  assert.deepEqual(pl.validateProblem(problem).errors, []);
  assert.deepEqual(problem.envios.map((e) => [e.grupo, e.zona]), [["LOMAS DE ZAMORA", "Sur"], ["PILAR", "Norte lejano"], [null, null], [null, "CABA"]]);
  assert.equal(problem.deposito.warehouse_id, 1);
  assert.equal(problem.choferes[0].territorio, undefined);
  assert.deepEqual(problem.choferes[1].territorio, { "NORTE EXTERIOR": 0.75, PILAR: 0.7, "EXALTACION DE LA CRUZ": 1 });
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
