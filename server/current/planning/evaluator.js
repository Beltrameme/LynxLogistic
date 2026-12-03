// El corrector (SolutionEvaluator): recibe un formulario y una respuesta y
// devuelve los números con los que se juzga el plan.
//
// No confía en lo que dice el motor: vuelve a recorrer cada recorrido con la
// matriz real (Valhalla, completa) y recalcula a qué hora llega a cada
// parada. Sirve igual para un plan de cualquier motor que para lo que pasó
// de verdad (baseline.js): en ese caso, además, mide el cumplimiento con
// los hechos (estado y hora de cada envío).
//
// Modelo de tiempo (el mismo del laboratorio del 30-nov, para que den los
// mismos números):
//   · el recorrido sale a su hora (o a la de la ola general). Puede salir
//     antes solo en una salida anticipada (09:30, 12:30) y solo con envíos
//     que ya ingresaron al depósito; esos recorridos no esperan a la ola de
//     la zona;
//   · cada tramo dura tiempo(i, j) × factor_transito, truncado a segundos;
//   · un envío de una zona con ola propia (CABA) no se visita antes de que
//     esa ola, saliendo del depósito, pueda llegar: salida_zona + tiempo(depósito, envío);
//   · la visita es «a tiempo» si la llegada es <= corte; después se suman
//     los minutos por parada;
//   · el recorrido es abierto: no se cuenta la vuelta al depósito.

const { validateProblem, validateSolution } = require("./schemaCheck");
const { hhmmASeg, segAHhmm, salidaDeZona, salidasAnticipadas, ingresadoPara } = require("./rules");

const CUMPLE = new Set(["ENTREGADO", "NADIE", "REPROGRAMADO"]);
const MIN_PARADAS_CHOFER_DIA = 5;

// Matriz real de tiempos (s) y distancias (m) entre puntos [lat, lng].
// tiempos/distancias: n×n como arreglo de filas o plano (fila mayor).
function crearMatriz({ puntos, tiempos, distancias }) {
  const n = puntos.length;
  const idx = new Map(puntos.map((p, i) => [clave(p[0], p[1]), i]));
  const leer = (m) => (Array.isArray(m[0]) ? (i, j) => m[i][j] : (i, j) => m[i * n + j]);
  const t = leer(tiempos);
  const d = leer(distancias);
  return {
    n,
    indice: (lat, lng) => {
      const i = idx.get(clave(lat, lng));
      if (i === undefined) throw new Error(`La matriz no tiene el punto ${lat},${lng}`);
      return i;
    },
    tiempo: t,
    distancia: d,
  };
}
const clave = (lat, lng) => `${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`;

const mediana = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);

// ¿El hecho cumple? Estado que cuenta, el mismo día y no después del corte.
function hechoCumple(hecho, fecha, corteSeg) {
  if (!hecho || !CUMPLE.has(hecho.estado) || !hecho.hora) return false;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(hecho.hora);
  if (!m || m[1] !== fecha) return false;
  return Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] || 0) <= corteSeg;
}

function evaluate(problem, solution, { matriz = null, validar = true } = {}) {
  if (validar) {
    const vp = validateProblem(problem);
    if (!vp.valid) throw new Error(`Formulario inválido: ${vp.errors.slice(0, 5).join("; ")}`);
    const vs = validateSolution(solution);
    if (!vs.valid) throw new Error(`Respuesta inválida: ${vs.errors.slice(0, 5).join("; ")}`);
  }
  const reglas = problem.reglas;
  const corte = hhmmASeg(reglas.corte);
  const salidaGeneral = salidaDeZona(reglas, null);
  const anticipadas = salidasAnticipadas(reglas);
  const parada = Math.round(reglas.minutos_por_parada * 60);
  const factor = reglas.factor_transito;
  const envios = new Map(problem.envios.map((e) => [e.id, e]));
  const choferes = new Map(problem.choferes.map((c) => [c.id, c]));
  const rotas = [];
  const rota = (codigo, detalle) => rotas.push({ codigo, detalle });

  // --- cada envío exactamente una vez
  const vistos = new Map();
  const marcar = (id, donde) => {
    if (!envios.has(id)) rota("ENVIO_DESCONOCIDO", `${id} (${donde})`);
    else if (vistos.has(id)) rota("ENVIO_REPETIDO", `${id}: ${vistos.get(id)} y ${donde}`);
    else vistos.set(id, donde);
  };
  solution.recorridos.forEach((r) => r.paradas.forEach((p) => marcar(p.envio_id, `recorrido ${r.chofer_id}`)));
  solution.sin_asignar.forEach((s) => marcar(s.envio_id, "sin asignar"));
  for (const id of envios.keys()) if (!vistos.has(id)) rota("ENVIO_FALTANTE", id);

  // --- recorridos
  const dep = matriz ? matriz.indice(problem.deposito.lat, problem.deposito.lng) : null;
  const choferUsado = new Set();
  const porRecorrido = [];
  let aTiempo = 0;
  let tarde = 0;
  let kmTotal = matriz ? 0 : null;
  for (const r of solution.recorridos) {
    const chofer = choferes.get(r.chofer_id);
    if (!chofer) rota("CHOFER_DESCONOCIDO", r.chofer_id);
    if (choferUsado.has(r.chofer_id)) rota("CHOFER_REPETIDO", r.chofer_id);
    choferUsado.add(r.chofer_id);
    // Las sublogísticas no tienen tope diario (Nico, 1-dic-2026).
    const cap = chofer && chofer.tipo !== "sublogistica" && reglas.capacidad[chofer.vehiculo];
    const bultos = r.paradas.reduce((s, p) => s + ((envios.get(p.envio_id) || {}).bultos || 1), 0);
    // En lo real (con hechos) no es una regla rota: lo muestra la carga por chofer.
    const esReal = r.paradas.some((p) => p.hecho);
    if (cap && bultos > cap && !esReal) rota("SOBRE_CAPACIDAD", `${r.chofer_id}: ${bultos} bultos, tope ${cap}`);
    const salida = r.salida ? hhmmASeg(r.salida) : salidaGeneral;
    const anticipado = salida < salidaGeneral;
    const enOla = anticipado && anticipadas.includes(salida);
    if (anticipado && !enOla) rota("SALIDA_ANTES_DE_HORA", `${r.chofer_id} sale ${r.salida}`);

    let t = salida;
    let prev = dep;
    let ok = 0;
    let visitables = 0;
    let km = matriz ? 0 : null;
    let valor = 0;
    let ingreso = null;
    for (const p of r.paradas) {
      const e = envios.get(p.envio_id);
      if (!e) continue;
      valor += e.valor || 0;
      if (enOla && !p.hecho && !ingresadoPara(e, problem.fecha, salida, reglas)) rota("ENVIO_NO_INGRESADO", `${e.id}: ${r.chofer_id} sale ${r.salida}`);
      if (e.lat === null || e.lng === null) {
        // En lo real (con hecho) pasa: el chofer lo llevó igual. En un plan es un error.
        if (!p.hecho) rota("ASIGNADO_SIN_COORDENADAS", e.id);
        continue;
      }
      visitables += 1;
      if (!matriz) continue;
      const i = matriz.indice(e.lat, e.lng);
      t += Math.trunc(matriz.tiempo(prev, i) * factor);
      km += matriz.distancia(prev, i) / 1000;
      const sz = salidaDeZona(reglas, e.zona);
      if (!anticipado && sz > salidaGeneral) t = Math.max(t, sz + Math.trunc(matriz.tiempo(dep, i) * factor));
      if (t <= corte) ok += 1;
      t += parada;
      prev = i;
    }
    if (chofer && chofer.pago_por_envio != null) ingreso = Math.round(chofer.pago_por_envio * r.paradas.length);
    if (matriz) {
      aTiempo += ok;
      tarde += visitables - ok;
      kmTotal += km;
    }
    porRecorrido.push({
      chofer_id: r.chofer_id,
      vehiculo: chofer ? chofer.vehiculo : null,
      tipo: chofer ? chofer.tipo : null,
      salida: r.salida ?? null,
      paradas: r.paradas.length,
      a_tiempo: matriz ? ok : null,
      km: matriz ? Math.round(km * 10) / 10 : null,
      fin: matriz && r.paradas.length ? segAHhmm(t - parada) : null,
      valor,
      ingreso_estimado: ingreso,
    });
  }

  // --- sin asignar
  const porMotivo = {};
  for (const s of solution.sin_asignar) porMotivo[s.motivo] = (porMotivo[s.motivo] || 0) + 1;

  // --- carga por chofer (objetivo flexible; las sublogísticas no cuentan)
  const { min, max } = reglas.carga_objetivo;
  const cargas = porRecorrido.filter((r) => r.tipo !== "sublogistica").map((r) => r.paradas);
  const conCinco = porRecorrido.filter((r) => r.paradas >= MIN_PARADAS_CHOFER_DIA);

  // --- valor declarado: solo se mide
  const conValor = problem.envios.filter((e) => e.valor != null);
  const valor = conValor.length
    ? {
        envios_con_dato: conValor.length,
        alto_valor: reglas.alto_valor == null ? null : conValor.filter((e) => e.valor > reglas.alto_valor).length,
        max_por_recorrido: Math.max(0, ...porRecorrido.map((r) => r.valor)),
        mediana_por_recorrido: mediana(porRecorrido.map((r) => r.valor)),
        recorridos_sobre_referencia: reglas.valor_max_por_chofer == null ? null : porRecorrido.filter((r) => r.valor > reglas.valor_max_por_chofer).length,
      }
    : null;

  // --- lo real: solo si la respuesta trae hechos (línea base)
  const hechos = solution.recorridos.flatMap((r) => r.paradas.filter((p) => p.hecho).map((p) => p.hecho));
  let real = null;
  if (hechos.length) {
    const cumplen = hechos.filter((h) => hechoCumple(h, problem.fecha, corte));
    const entregadosATiempo = cumplen.filter((h) => h.estado === "ENTREGADO").length;
    const resueltos = hechos.filter((h) => CUMPLE.has(h.estado)).length;
    real = {
      cumplimiento: cumplen.length,
      pct_cumplimiento: pct(cumplen.length, problem.envios.length),
      entregados_a_tiempo: entregadosATiempo,
      pct_entregados_a_tiempo: pct(entregadosATiempo, problem.envios.length),
      demorados: resueltos - cumplen.length,
      sin_resolver: problem.envios.length - resueltos,
      objetivo: reglas.objetivo_cumplimiento,
      alcanza_objetivo: cumplen.length / problem.envios.length >= reglas.objetivo_cumplimiento,
    };
  }

  const ingresos = porRecorrido.map((r) => r.ingreso_estimado).filter((x) => x != null);
  return {
    fecha: problem.fecha,
    motor: solution.motor,
    envios: problem.envios.length,
    asignados: porRecorrido.reduce((s, r) => s + r.paradas, 0),
    sin_asignar: { total: solution.sin_asignar.length, por_motivo: porMotivo },
    visitas_a_tiempo: matriz ? aTiempo : null,
    visitas_tarde: matriz ? tarde : null,
    pct_visitas_a_tiempo: matriz ? pct(aTiempo, problem.envios.length) : null,
    km: kmTotal === null ? null : Math.round(kmTotal),
    choferes: { disponibles: problem.choferes.length, usados: porRecorrido.filter((r) => r.paradas > 0).length },
    chofer_dias_con_5_o_mas: conCinco.length,
    chofer_dias_que_cumplen: matriz ? conCinco.filter((r) => r.a_tiempo === r.paradas).length : null,
    carga: {
      objetivo: { min, max },
      debajo: cargas.filter((c) => c < min).length,
      en_rango: cargas.filter((c) => c >= min && c <= max).length,
      arriba: cargas.filter((c) => c > max).length,
      mediana: mediana(cargas),
    },
    ingreso_estimado: ingresos.length ? { total: ingresos.reduce((a, b) => a + b, 0), mediana_por_chofer: mediana(ingresos), min: Math.min(...ingresos), max: Math.max(...ingresos) } : null,
    valor,
    real,
    reglas_rotas: rotas,
    recorridos: porRecorrido,
  };
}

module.exports = { evaluate, crearMatriz, hechoCumple };
