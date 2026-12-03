// Cliente del motor del planificador (servicio aparte, ver motor/README.md):
// le manda el formulario del día y retira la respuesta. El motor calcula en
// segundo plano, así que se pide el plan y después se pregunta cada tanto.

const POR_DEFECTO = { segundos: 300, cadaMs: 15_000, esperaMaxMs: 90 * 60_000, pedidoMs: 30_000, fallosSeguidos: 3 };

// PLANNING_MOTOR_URL, PLANNING_MOTOR_TOKEN y PLANNING_MOTOR_SECONDS. Sin URL no hay motor.
function configDesdeEntorno(env = process.env) {
  const url = String(env.PLANNING_MOTOR_URL || "").trim().replace(/\/+$/, "");
  if (!url) return null;
  return { url, token: String(env.PLANNING_MOTOR_TOKEN || ""), segundos: Number(env.PLANNING_MOTOR_SECONDS) || POR_DEFECTO.segundos };
}

async function pedir(fetchFn, url, opciones, pedidoMs) {
  let r;
  try {
    r = await fetchFn(url, { ...opciones, signal: AbortSignal.timeout(pedidoMs) });
  } catch (e) {
    throw new Error(`El motor no responde (${e.message})`);
  }
  let cuerpo = null;
  try {
    cuerpo = await r.json();
  } catch {
    // Respuesta sin JSON (un 502 del proxy, por ejemplo): alcanza con el código.
  }
  return { status: r.status, cuerpo };
}

const detalle = (cuerpo) => (cuerpo ? JSON.stringify(cuerpo.detalle || cuerpo.error || cuerpo).slice(0, 300) : "sin detalle");

// Devuelve la respuesta del motor (PlanningSolution) o lanza un error con el motivo.
async function planificar(problem, opciones = {}) {
  const { url, token = "", segundos, cadaMs, esperaMaxMs, pedidoMs, fallosSeguidos } = { ...POR_DEFECTO, ...opciones };
  const fetchFn = opciones.fetch || fetch;
  const dormir = opciones.dormir || ((ms) => new Promise((ok) => setTimeout(ok, ms)));
  if (!url) throw new Error("Falta la dirección del motor (PLANNING_MOTOR_URL)");
  const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };

  const alta = await pedir(fetchFn, `${url}/planes`, { method: "POST", headers, body: JSON.stringify({ problem, segundos }) }, pedidoMs);
  if (alta.status !== 202 || !alta.cuerpo?.id) throw new Error(`El motor no aceptó el formulario (HTTP ${alta.status}): ${detalle(alta.cuerpo)}`);

  const id = alta.cuerpo.id;
  let fallos = 0;
  for (let esperado = 0; esperado < esperaMaxMs; esperado += cadaMs) {
    await dormir(cadaMs);
    let r;
    try {
      r = await pedir(fetchFn, `${url}/planes/${id}`, { headers }, pedidoMs);
    } catch (e) {
      // Un corte suelto no tira el plan: el motor sigue calculando.
      fallos += 1;
      if (fallos >= fallosSeguidos) throw e;
      continue;
    }
    if (r.status === 404) throw new Error("El motor ya no tiene ese plan (¿se reinició?)");
    if (r.status !== 200 || !r.cuerpo) {
      fallos += 1;
      if (fallos >= fallosSeguidos) throw new Error(`El motor respondió HTTP ${r.status} al consultar el plan`);
      continue;
    }
    fallos = 0;
    if (r.cuerpo.estado === "listo") {
      if (!r.cuerpo.solution) throw new Error("El motor dio el plan por listo pero sin respuesta");
      return r.cuerpo.solution;
    }
    if (r.cuerpo.estado === "error") throw new Error(`El motor falló: ${String(r.cuerpo.error || "sin detalle").slice(0, 300)}`);
  }
  throw new Error(`El motor no terminó en ${Math.round(esperaMaxMs / 60_000)} minutos`);
}

module.exports = { planificar, configDesdeEntorno };
