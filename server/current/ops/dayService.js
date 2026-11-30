// La operación de un día, en números: cuánto entró, cuánto se retiró, cuánto
// se estanteó, cuánto salió y cuánto se entregó; qué avisos quedaron abiertos;
// cómo van los recorridos y los choferes; y qué hay en cada estantería.
//
// Todo sale de lo que el sistema ya registra (delivery_ops_events, routes,
// driver_positions, delivery_status): esta pantalla no inventa datos, los
// junta. Las fechas son las del depósito (la zona horaria del servidor).
// received_at (con zona) se corta por el día de Buenos Aires, explícito: con
// `::date` dependía de la zona de la sesión de Postgres.

const shelves = require("../warehouse/shelfService");
const ops = require("../delivery/opsService");
const { AR_TZ } = require("../utils/argentina");

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

// Los pasos del embudo, en el orden en que un bulto los cruza.
const EMBUDO = ["COLLECTED", "ARRIVED_WAREHOUSE", "SHELVED", "ASSIGNED_TO_ROUTE", "OUT_FOR_DELIVERY", "DELIVERED"];

async function resumenDelDia(db, fecha) {
  if (!FECHA_RE.test(String(fecha))) throw new Error("fecha inválida: se espera AAAA-MM-DD");

  const [altas, eventos, recorridos, avisos, choferes, porHora, stock] = await Promise.all([
    // La fecha de alta es `fecha_wynflex` en delivery_status: la ponen las tres
    // puertas de alta (Mercado Libre, tienda externa, panel). `deliveries` no
    // tiene created_at en la base real, aunque server/sql lo declare.
    // Los días van como rango (>= el día y < el siguiente): `col::date = $1`
    // no puede usar índice y recorría la tabla entera en cada refresco.
    db.query(`SELECT count(*)::int AS n FROM public.delivery_status WHERE fecha_wynflex >= $1::date AND fecha_wynflex < $1::date + 1`, [fecha]),
    db.query(
      `SELECT to_status, count(DISTINCT delivery_id)::int AS n
         FROM public.delivery_ops_events WHERE at >= $1::date AND at < $1::date + 1 GROUP BY to_status`, [fecha]),
    db.query(
      `SELECT type, status, count(*)::int AS n FROM public.routes WHERE scheduled_date = $1::date GROUP BY type, status`, [fecha]),
    db.query(
      `SELECT
         (SELECT count(*)::int FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
           WHERE d.tipo_envio = 'flex'
             AND ds.ops_status IN ('COLLECTED','ARRIVED_WAREHOUSE','SHELVED','ASSIGNED_TO_ROUTE','OUT_FOR_DELIVERY','NOT_DELIVERED')
             AND (ds.status_ml IS NULL OR NOT (ds.status_ml = ANY($1::text[])))) AS flex_sin_en_camino,
         (SELECT count(*)::int FROM public.delivery_status ds
           WHERE ds.geo_status = 'pending' AND ds.ops_status NOT IN ('DELIVERED','CANCELLED')) AS geo_pendientes,
         (SELECT count(*)::int FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id
           WHERE d.postal_code_norm IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM public.postal_codes p WHERE p.code = d.postal_code_norm)
             AND ds.ops_status NOT IN ('DELIVERED','CANCELLED')) AS cp_no_catalogado`,
      [[...ops.ML_SHIPPED_VALUES, ...ops.ML_CLOSED_VALUES]]),
    db.query(
      `SELECT
         (SELECT count(DISTINCT driver_id)::int FROM public.driver_positions
           WHERE received_at >= ($1::date::timestamp AT TIME ZONE '${AR_TZ}')
             AND received_at <  (($1::date + 1)::timestamp AT TIME ZONE '${AR_TZ}')) AS activos,
         -- Por received_at, que tiene índice: antes se agrupaba TODA la tabla
         -- de posiciones para quedarse con la última de cada chofer.
         (SELECT count(DISTINCT driver_id)::int FROM public.driver_positions
           WHERE received_at >= NOW() - INTERVAL '5 minutes' AND recorded_at >= NOW() - INTERVAL '5 minutes') AS reportando,
         (SELECT count(DISTINCT driver_id)::int FROM public.routes WHERE scheduled_date = $1::date AND status = 'IN_PROGRESS') AS en_recorrido`,
      [fecha]),
    db.query(
      `SELECT extract(hour FROM at)::int AS hora, to_status, count(DISTINCT delivery_id)::int AS n
         FROM public.delivery_ops_events
        WHERE at >= $1::date AND at < $1::date + 1 AND to_status IN ('COLLECTED','SHELVED','OUT_FOR_DELIVERY','DELIVERED')
        GROUP BY 1, 2 ORDER BY 1`, [fecha]),
    db.query(
      `SELECT s.code, s.unclassified, count(*)::int AS n
         FROM public.delivery_status ds JOIN public.warehouse_shelves s ON s.id = ds.shelf_id
        WHERE ds.ops_status = 'SHELVED' GROUP BY s.code, s.unclassified ORDER BY n DESC`),
  ]);

  const porEstado = Object.fromEntries(eventos.rows.map((r) => [r.to_status, r.n]));
  const noEntregados = await notDeliveredSplit(db, fecha);
  const wid = await shelves.defaultWarehouseId(db);
  const fueraDeLugar = wid ? (await shelves.misplacedTray(db, wid, { limit: 1000 })).length : 0;

  const horas = Array.from({ length: 24 }, (_, h) => ({ hora: h, COLLECTED: 0, SHELVED: 0, OUT_FOR_DELIVERY: 0, DELIVERED: 0 }));
  for (const r of porHora.rows) horas[r.hora][r.to_status] = r.n;

  return {
    fecha,
    embudo: [{ paso: "ENTERED", n: altas.rows[0].n }, ...EMBUDO.map((paso) => ({ paso, n: porEstado[paso] ?? 0 }))],
    // NOT_DELIVERED: intentos fallidos del día. EN_CUSTODIA: quedaron con el
    // chofer sin intento (cierre o cancelación del recorrido con la carga).
    otros: { NOT_DELIVERED: noEntregados.con_intento, EN_CUSTODIA: noEntregados.sin_intento, CANCELLED: porEstado.CANCELLED ?? 0 },
    recorridos: recorridos.rows,
    avisos: { ...avisos.rows[0], fuera_de_lugar: fueraDeLugar },
    choferes: choferes.rows[0],
    por_hora: horas,
    stock: stock.rows,
  };
}

// Los NOT_DELIVERED del día no son todos intentos (D6: el estado dice
// custodia). Es intento el que escribió recordOutcome junto con el resultado
// NOT_DELIVERED o RETURNED de esa misma parada (misma transacción: outcome_at
// = hora del evento). Cerrar o cancelar el recorrido con la carga
// (ops.leaveRoute) o devolverlo al Baúl de quien lo tenía, no.
async function notDeliveredSplit(db, fecha) {
  const { rows } = await db.query(
    `SELECT count(DISTINCT e.delivery_id) FILTER (WHERE x.attempt)::int AS con_intento,
            count(DISTINCT e.delivery_id) FILTER (WHERE NOT x.attempt)::int AS sin_intento
       FROM public.delivery_ops_events e
       LEFT JOIN LATERAL (
         SELECT COALESCE(bool_or(r.outcome IN ('NOT_DELIVERED','RETURNED') AND r.outcome_at = e.at), false) AS attempt
           FROM public.route_stop_deliveries r
          WHERE r.route_stop_id = e.route_stop_id AND r.delivery_id = e.delivery_id) x ON TRUE
      WHERE e.at >= $1::date AND e.at < $1::date + 1 AND e.to_status = 'NOT_DELIVERED'`,
    [fecha]
  );
  return { con_intento: rows[0]?.con_intento ?? 0, sin_intento: rows[0]?.sin_intento ?? 0 };
}

module.exports = { resumenDelDia, notDeliveredSplit, EMBUDO };
