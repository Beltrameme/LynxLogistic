// Reglas y configuración del planificador (rules.js + config.json).
const { test } = require("@jest/globals");
const assert = require("node:assert/strict");

const pl = require("./index");
const { problema } = require("./fixtures");

test("reglas por defecto: lo confirmado por Nico el 1-dic", () => {
  const r = pl.reglasPorDefecto();
  assert.equal(r.corte, "21:00");
  assert.deepEqual(r.salidas.map((s) => s.hora), ["09:30", "12:30", "15:30", "16:30"]);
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

test("estantería del depósito -> grupo (partido) y zona", () => {
  assert.equal(pl.grupoDeEstanteria("LOMAS DE ZAMORA - Temperley"), "LOMAS DE ZAMORA");
  assert.equal(pl.grupoDeEstanteria("Morón - El Palomar"), "MORON");
  assert.equal(pl.grupoDeEstanteria("Comuna 4"), "CABA");
  assert.equal(pl.grupoDeEstanteria("GBA - Partido Tres De Febrero"), "TRES DE FEBRERO");
  assert.equal(pl.grupoDeEstanteria("NORTE EXTERIOR (AGRUPADA: PILAR, ESCOBAR, CAMPANA, ZÁRATE) - Zárate"), "NORTE EXTERIOR");
  assert.equal(pl.grupoDeEstanteria("Sin clasificar"), null);
  assert.equal(pl.grupoDeEstanteria("Estantería 115"), null);
  assert.equal(pl.zonaDeGrupo("NORTE EXTERIOR"), "Norte lejano");
  assert.equal(pl.zonaDeGrupo("OTRO"), null);
  // Todo grupo con territorio en config.json pertenece a alguna zona.
  for (const c of Object.values(pl.CONFIG.cuentas)) for (const g of Object.keys(c.territorio || {})) assert.ok(pl.zonaDeGrupo(g), g);
});

test("salidas anticipadas: no mueven la hora general y solo llevan lo ya ingresado", () => {
  const r = pl.reglasPorDefecto();
  assert.deepEqual(pl.salidasAnticipadas(r).map(pl.segAHhmm), ["09:30", "12:30"]);
  assert.equal(pl.salidaDeZona(r, null), pl.hhmmASeg("15:30"));
  // Una «anticipada» que no es anterior a la general no cuenta.
  assert.deepEqual(pl.salidasAnticipadas({ salidas: [{ ola: "g", hora: "15:30" }, { ola: "x", hora: "17:00", anticipada: true }] }), []);
  const doce = pl.hhmmASeg("12:30");
  const ingresado = (ingreso, reglas = r) => pl.ingresadoPara({ ingreso }, "2026-11-25", doce, reglas);
  assert.equal(ingresado("2026-11-25T12:20:00"), true); // justo 10 minutos antes
  assert.equal(ingresado("2026-11-25T12:21:00"), false);
  assert.equal(ingresado("2026-11-24T19:00:00"), true); // quedó del día anterior
  assert.equal(ingresado("2026-11-26T08:00:00"), false);
  assert.equal(ingresado(null), false);
  assert.equal(ingresado("2026-11-25T12:21:00", { ...r, minutos_cierre_de_salida: 0 }), true);
  const cierreMal = problema({ reglas: { minutos_cierre_de_salida: -5 } });
  assert.ok(pl.validateProblem(cierreMal).errors.some((e) => e.includes("minutos_cierre_de_salida")));
});
