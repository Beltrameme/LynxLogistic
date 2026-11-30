// Fechas de un envío: UNA sola definición de cada una, para filtrar en el
// backend (Envíos → Lista de envíos) sin otra regla en el navegador.
// Todas son TIMESTAMP locales de Argentina (la base corre en hora AR).
//
//   sistema     cuándo entró a Lynx/Current: delivery_status.fecha_wynflex
//               (alta de las tres fuentes). Respaldo created_at para filas
//               viejas sin fecha_wynflex. Nunca updated_at (se mueve con cada
//               cambio de estado).
//   colecta     fecha efectiva de colecta: delivery_status.collected_at
//               (collectionService). Sin colecta registrada, el envío no
//               aparece al filtrar por colecta.
//   asignacion  asignación a un chofer de reparto: el envío entra a un
//               recorrido DELIVERY/TURBO (evento ASSIGNED_TO_ROUTE, o
//               OUT_FOR_DELIVERY en «Asignarme», ofertas y Turbo). Con
//               reasignaciones, el filtro incluye el envío en CADA día en que
//               tuvo una asignación (no esconde ni la primera ni la vigente);
//               la columna muestra la última y cuántas hubo.
//               Límite conocido: es la hora de entrada al reparto; si el
//               recorrido recibe su chofer después, ese momento no se guarda.
//
// `d` = deliveries, `ds` = delivery_status en la consulta que lo usa.

const DATE_TYPES = Object.freeze(["sistema", "colecta", "asignacion"]);

const SISTEMA_SQL = "COALESCE(ds.fecha_wynflex, ds.created_at)";
const COLECTA_SQL = "ds.collected_at";

// Eventos de asignación a un reparto (una sola definición: filtro y columna).
const ASSIGNMENT_EVENTS_SQL = `
  FROM public.delivery_ops_events ae
  JOIN public.routes ar ON ar.id = ae.route_id AND ar.type IN ('DELIVERY','TURBO')
 WHERE ae.delivery_id = d.id AND ae.to_status IN ('ASSIGNED_TO_ROUTE','OUT_FOR_DELIVERY')`;

// Columnas de asignación para la lista: una subconsulta lateral por fila con
// el índice (delivery_id, at) — una sola consulta para toda la lista.
const ASSIGNMENT_JOIN = `
       LEFT JOIN LATERAL (SELECT max(ae.at) AS ultima_asignacion_at, count(*)::int AS asignaciones
                         ${ASSIGNMENT_EVENTS_SQL}) asg ON TRUE`;
const ASSIGNMENT_COLUMNS = "asg.ultima_asignacion_at, asg.asignaciones";

// WHERE del rango [desde, hasta] (días completos, YYYY-MM-DD) para el tipo
// elegido. Empuja los parámetros en `params` y devuelve las condiciones.
function dateRangeConditions(type, { from = null, to = null } = {}, params) {
  if (!DATE_TYPES.includes(type)) throw new Error(`tipo de fecha inválido: ${type}`);
  const conds = [];
  if (type === "asignacion") {
    if (!from && !to) return conds;
    const range = [];
    if (from) { params.push(from); range.push(`ae.at >= $${params.length}::date`); }
    if (to) { params.push(to); range.push(`ae.at < $${params.length}::date + 1`); }
    conds.push(`EXISTS (SELECT 1 ${ASSIGNMENT_EVENTS_SQL} AND ${range.join(" AND ")})`);
    return conds;
  }
  const col = type === "colecta" ? COLECTA_SQL : SISTEMA_SQL;
  if (from) { params.push(from); conds.push(`${col} >= $${params.length}::date`); }
  if (to) { params.push(to); conds.push(`${col} < $${params.length}::date + 1`); }
  return conds;
}

module.exports = { DATE_TYPES, SISTEMA_SQL, COLECTA_SQL, ASSIGNMENT_JOIN, ASSIGNMENT_COLUMNS, dateRangeConditions };
