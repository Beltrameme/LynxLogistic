// Planes guardados del planificador: una fila por día en public.planning_plans
// (ver server/migration). Solo esta tabla; no toca envíos ni recorridos.

const ESTADOS = Object.freeze({ CALCULANDO: "RUNNING", LISTO: "DONE", ERROR: "ERROR", VACIO: "EMPTY" });

// Reserva el día. false = ya había una fila (otro proceso, o ya se hizo).
async function reservar(db, fecha) {
  const r = await db.query(
    `INSERT INTO public.planning_plans (plan_date, status) VALUES ($1::date, $2)
     ON CONFLICT (plan_date) DO NOTHING RETURNING plan_date`,
    [fecha, ESTADOS.CALCULANDO],
  );
  return r.rows.length > 0;
}

const json = (v) => (v == null ? null : JSON.stringify(v));

async function cerrar(db, fecha, { status, error = null, envios = null, choferes = null, solution = null, planEval = null, realEval = null }) {
  await db.query(
    `UPDATE public.planning_plans
        SET status = $2, error = $3, shipments = $4, drivers = $5,
            solution = $6::jsonb, plan_eval = $7::jsonb, real_eval = $8::jsonb, finished_at = NOW()
      WHERE plan_date = $1::date`,
    [fecha, status, error, envios, choferes, json(solution), json(planEval), json(realEval)],
  );
}

// Un cálculo que quedó a medias (el servidor se reinició) se cierra como error.
async function cerrarColgados(db, horas = 3) {
  const r = await db.query(
    `UPDATE public.planning_plans
        SET status = $1, error = 'El cálculo quedó interrumpido', finished_at = NOW()
      WHERE status = $2 AND started_at < NOW() - make_interval(hours => $3)`,
    [ESTADOS.ERROR, ESTADOS.CALCULANDO, horas],
  );
  return r.rowCount;
}

const COLUMNAS = `to_char(plan_date, 'YYYY-MM-DD') AS fecha, status, error, started_at, finished_at, shipments, drivers`;

// Lista de días, del más nuevo al más viejo, sin el detalle de los recorridos.
async function listar(db, limite = 30) {
  const r = await db.query(
    `SELECT ${COLUMNAS},
            plan_eval - 'recorridos' AS plan_eval,
            real_eval - 'recorridos' AS real_eval
       FROM public.planning_plans ORDER BY plan_date DESC LIMIT $1`,
    [limite],
  );
  return r.rows;
}

async function leer(db, fecha) {
  const r = await db.query(
    `SELECT ${COLUMNAS}, solution, plan_eval, real_eval FROM public.planning_plans WHERE plan_date = $1::date`,
    [fecha],
  );
  return r.rows[0] || null;
}

module.exports = { ESTADOS, reservar, cerrar, cerrarColgados, listar, leer };
