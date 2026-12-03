// Plan diario del planificador: cada mañana arma el formulario del día
// anterior (ya cerrado), se lo manda al motor, pasa la respuesta y lo que
// pasó de verdad por el corrector, y guarda todo en public.planning_plans.
//
// Es una medición: no asigna envíos ni toca recorridos. Viene apagado; se
// prende con PLANNING_JOB=true y PLANNING_MOTOR_URL (ver .env.example).
// Mismo patrón que los otros trabajos: corre dentro del servidor y pregunta
// cada pocos minutos. Si el motor falla, el día queda guardado como error
// con el motivo y no se reintenta solo.

const { buildFromSnapshot } = require("./problemBuilder");
const { evaluate } = require("./evaluator");
const { hhmmASeg } = require("./rules");
const store = require("./planStore");
const { argentinaNowParts, addDaysToKey } = require("../../legacy/performance/performance.periods");

// Horarios y km tal como los informa el motor en cada parada. El corrector
// de este lado no los recalcula (no tiene los tiempos de viaje): revisa las
// reglas, y estos números se guardan aparte, como «según el motor».
function segunMotor(problem, solution) {
  const corte = hhmmASeg(problem.reglas.corte);
  let aTiempo = 0;
  let tarde = 0;
  let sinHora = 0;
  let km = 0;
  for (const r of solution.recorridos) {
    for (const p of r.paradas) {
      km += p.km || 0;
      if (!/^\d{2}:\d{2}$/.test(String(p.llegada || ""))) sinHora += 1;
      else if (hhmmASeg(p.llegada) <= corte) aTiempo += 1;
      else tarde += 1;
    }
  }
  return { visitas_a_tiempo: aTiempo, visitas_tarde: tarde, visitas_sin_hora: sinHora, km: Math.round(km) };
}

// Hace el plan de un día. `motor` es una función (formulario) -> respuesta.
// `reservado`: el día ya fue reservado por quien llama (cálculo pedido a mano).
async function planificarDia(pool, fecha, { motor, construir = buildFromSnapshot, guardado = store, log = console, reservado = false } = {}) {
  if (!reservado && !(await guardado.reservar(pool, fecha))) return { fecha, salteado: true };
  let envios = null;
  let choferes = null;
  try {
    const { problem, baseline } = await construir(pool, fecha);
    envios = problem.envios.length;
    choferes = problem.choferes.length;
    if (!envios || !choferes) {
      await guardado.cerrar(pool, fecha, { status: guardado.ESTADOS.VACIO, envios, choferes });
      return { fecha, status: guardado.ESTADOS.VACIO };
    }
    const solution = await motor(problem);
    const planEval = { ...evaluate(problem, solution), segun_motor: segunMotor(problem, solution) };
    const realEval = evaluate(problem, baseline);
    await guardado.cerrar(pool, fecha, { status: guardado.ESTADOS.LISTO, envios, choferes, solution, planEval, realEval });
    log.log(`[planificador] ${fecha}: plan guardado (${envios} envíos, ${solution.recorridos.length} recorridos, ${planEval.reglas_rotas.length} reglas rotas)`);
    return { fecha, status: guardado.ESTADOS.LISTO };
  } catch (err) {
    const motivo = String(err?.message ?? err).slice(0, 500);
    log.error(`[planificador] ${fecha}: ${motivo}`);
    await guardado.cerrar(pool, fecha, { status: guardado.ESTADOS.ERROR, error: motivo, envios, choferes });
    return { fecha, status: guardado.ESTADOS.ERROR, error: motivo };
  }
}

// Entre `hour` y `untilHour` (hora de Buenos Aires) hace el plan de ayer, una
// sola vez. Fuera de esa ventana no arranca: el cálculo no debe caer en el
// horario de la operación.
function startPlanningJob({ pool, motor, hour = 8, untilHour = 12, intervalMs = 300_000, guardado = store, log = console, planificar = planificarDia } = {}) {
  let running = false;
  let hechoPara = null; // último día ya resuelto por este proceso (evita ir a la base en cada vuelta)

  async function run(now = new Date()) {
    if (running) return null;
    const { dateKey, hour: h } = argentinaNowParts(now);
    if (h < hour || h >= untilHour) return null;
    const fecha = addDaysToKey(dateKey, -1);
    if (hechoPara === fecha) return null;
    running = true;
    try {
      await guardado.cerrarColgados(pool);
      const r = await planificar(pool, fecha, { motor, guardado, log });
      hechoPara = fecha;
      return r;
    } catch (err) {
      // Un fallo de la base no puede tirar el servidor; se vuelve a intentar en la próxima vuelta.
      log.error("[planificador] error inesperado:", err?.message ?? err);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => run().catch(() => {}), intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return { stop: () => clearInterval(timer), run };
}

module.exports = { startPlanningJob, planificarDia, segunMotor };
