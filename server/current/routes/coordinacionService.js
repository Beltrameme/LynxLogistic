// Colectas en vivo · herramientas de coordinación (etapa 1).
//
// Nada de esto agrega reglas de negocio nuevas: el detalle de tienda solo LEE
// (reutiliza enVivoSummary y los historiales existentes) y la corrección
// guiada COMPONE, en una transacción, los casos de uso que ya existen
// (anular la conciliación, reabrir la recepción, declarar, aprobar). Cada paso
// deja su propio registro en su historial; ninguno se reescribe.
//
// Store es la unidad: el detalle se arma por store_id (nunca por Seller ni
// Account). Consolidar para ver NO fusiona colectas ni compensa diferencias.

const svc = require("./routeService");
const conc = require("./conciliacionService");
const recep = require("./receptionService");
const pasadasSvc = require("./pasadasService");

const { RouteError } = svc;
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

// ---------------------------------------------------------------------------
// Detalle consolidado de una tienda en una fecha operativa.
// Devuelve hechos crudos de la tienda (Current, recibidos, sin atribuir: una
// sola vez, nunca por parada), sus colectas con la forma de En vivo filtrada a
// sus paradas, y una línea de tiempo de los tres controles. Los totales los
// calcula el cliente con la misma función de agrupación que la vista Tiendas
// (una sola regla de suma).
// ---------------------------------------------------------------------------
async function storeDay(db, storeId, fecha) {
  const store = await db.query(`SELECT id::int AS id, nombre_fantasia FROM public.store_data WHERE id = $1`, [storeId]);
  if (!store.rows.length) throw new RouteError("la tienda no existe", 404);

  // Mismo resumen que En vivo, filtrado en SQL a las paradas de la tienda.
  const routes = await svc.enVivoSummary(db, fecha, { storeId });
  const stopIds = routes.flatMap((r) => r.stops.map((s) => s.stop_id));

  // Hechos de la tienda aunque no tenga colectas ese día.
  const currentTotal = await conc.currentTotal(db, storeId, fecha);
  const conciliadoTienda = (await conc.aprobadoByStore(db, [storeId], fecha)).get(storeId) ?? 0;
  const fisico = (await recep.receptionByStore(db, [storeId], fecha)).get(storeId) ?? { recibidos: 0, sin_atribuir: 0 };

  const timeline = stopIds.length ? (await db.query(
    `SELECT * FROM (
       SELECT 'DECLARACION'::text AS control, d.route_stop_id::int AS route_stop_id, d.declared_at AS at,
              CASE WHEN d.previous_count IS NULL THEN 'DECLARADA' ELSE 'CORREGIDA' END::text AS decision,
              d.declared_count::int AS valor, d.previous_count::int AS anterior, NULL::int AS observado,
              (d.declared_count - d.previous_count)::int AS ajuste, NULL::text AS causa,
              COALESCE(d.source, CASE WHEN d.driver_id IS NOT NULL THEN 'MOBILE' END)::text AS origen,
              d.motivo::text AS observacion,
              COALESCE(NULLIF(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), d.actor)::text AS actor,
              1 AS n
         FROM public.route_stop_pickup_declarations d
         LEFT JOIN public.users u ON u.id = d.user_id
        WHERE d.route_stop_id = ANY($1::bigint[])
       UNION ALL
       SELECT 'CONCILIACION', h.route_stop_id::int, h.created_at, h.decision::text,
              h.cantidad_aprobada::int, NULL::int, h.current_total_observado::int, NULL::int, (${conc.causaSql("h")})::text,
              NULL::text, h.observacion::text, h.actor::text, 1
         FROM public.route_stop_pickup_reconciliation_history h
        WHERE h.route_stop_id = ANY($1::bigint[])
       UNION ALL
       -- La atribución deja un registro por paquete: en la línea de tiempo se
       -- agrupan por decisión, motivo, actor y minuto (n = cuántos).
       SELECT 'RECEPCION', h.route_stop_id::int, min(h.created_at), h.decision::text,
              max(h.recibido_observado)::int, NULL::int, max(h.declared_count_observado)::int, NULL::int, NULL::text,
              NULL::text, h.observacion::text, h.actor::text,
              count(*)::int
         FROM public.route_stop_pickup_reception_history h
        WHERE h.route_stop_id = ANY($1::bigint[])
        GROUP BY h.route_stop_id, h.decision, h.observacion, h.actor, date_trunc('minute', h.created_at)
     ) t
     ORDER BY at DESC
     LIMIT 300`,
    [stopIds]
  )).rows : [];

  return {
    store_id: storeId, store_name: store.rows[0].nombre_fantasia, fecha,
    current_total: currentTotal, recibidos_tienda: fisico.recibidos, sin_atribuir_tienda: fisico.sin_atribuir,
    // Remanente POR CANTIDAD de la tienda (misma regla que En vivo): Current −
    // todo lo aprobado de la tienda en la fecha. No es diferencia de una colecta.
    conciliado_tienda: conciliadoTienda, remanente: currentTotal - conciliadoTienda,
    // Pasadas esperadas del cliente ese día y si quedó completo (pasadasService).
    pasadas: (await pasadasSvc.tiendasDelDia(db, fecha, routes, { storeId })).find((t) => t.store_id === storeId) ?? null,
    routes, timeline,
  };
}

// ---------------------------------------------------------------------------
// Corrección guiada de una declaración (coordinación).
//
// La regla de protección NO cambia: con la conciliación decidida o la
// recepción cerrada, la cantidad no se toca sin deshacer antes esa decisión.
// Lo nuevo es que esos pasos se piden explícitamente (anularConciliacion,
// reabrirRecepcion) y se ejecutan en una sola transacción:
//   1. bloquear la parada (mismo orden de candados que aprobar(): fila y
//      después tienda+fecha, así no se generan bloqueos mutuos);
//   2. anular la conciliación (si se pidió y estaba decidida);
//   3. reabrir la recepción (si se pidió y estaba cerrada);
//   4. declarar la nueva cantidad (WEB, con expected_count y motivo);
//   5. volver a aprobar (si se pidió): con el saldo recalculado; si no
//      alcanza, falla TODO y nada queda a medias.
// Cada paso queda en su historial con el motivo, prefijado. La aprobación
// anterior no se reescribe: queda APROBADA → ANULADA → (nueva).
// Current nunca se toca.
// ---------------------------------------------------------------------------
async function corregirDeclaracion(db, stopId, {
  routeId = null, count, expectedCount, motivo, anularConciliacion = false, reabrirRecepcion = false, reaprobar = false, actor, userId = null,
}) {
  if (!actor) throw new RouteError("actor requerido", 400);
  const why = text(motivo);
  if (!why) throw new RouteError("motivo requerido para corregir una declaración", 400, { code: "MOTIVO_REQUIRED" });
  if (!(Number.isInteger(count) && count >= 0)) throw new RouteError("count debe ser un entero >= 0", 400);
  if (expectedCount === undefined) throw new RouteError("expected_count requerido: la cantidad que se estaba viendo", 400);

  const { rows } = await db.query(
    `SELECT p.route_stop_id::int AS route_stop_id, rs.route_id::int AS route_id, p.store_id::int AS store_id,
            p.declared_count, p.declared_source, p.reconciliation_status, p.reception_status
       FROM public.route_stop_pickups p JOIN public.route_stops rs ON rs.id = p.route_stop_id
      WHERE p.route_stop_id = $1
      FOR UPDATE OF p`,
    [stopId]
  );
  if (!rows.length) throw new RouteError("la parada no es una colecta de tienda", 404);
  const cur = rows[0];
  if (routeId !== null && cur.route_id !== routeId) throw new RouteError("la parada no pertenece a este recorrido", 404);
  if (cur.store_id === null) throw new RouteError("una parada de depósito no tiene declaración de tienda", 400);
  if (cur.declared_count === null) throw new RouteError("todavía no hay una declaración para corregir: usá Declarar", 409, { code: "SIN_DECLARACION" });
  if (cur.declared_count !== expectedCount) {
    throw new RouteError(
      `la cantidad declarada cambió mientras tanto (ahora es ${cur.declared_count}): revisala antes de corregirla`,
      409, { code: "DECLARATION_CHANGED", current: cur.declared_count }
    );
  }
  if (count === cur.declared_count) throw new RouteError("la cantidad nueva es igual a la vigente", 400, { code: "SIN_CAMBIOS" });

  const decided = ["APROBADA", "DIFERENCIA"].includes(cur.reconciliation_status);
  const closed = cur.reception_status !== "PENDIENTE";
  if (decided && !anularConciliacion) {
    throw new RouteError("la conciliación de esta parada ya se decidió: para corregir hay que anularla (queda en el historial)", 409, { code: "RECONCILED" });
  }
  if (closed && !reabrirRecepcion) {
    throw new RouteError("la recepción de esta parada está finalizada: para corregir hay que reabrirla (queda en el historial)", 409, { code: "RECEPTION_CLOSED" });
  }

  const pasos = [];
  const prefixed = `Corrección de declaración ${cur.declared_count} → ${count}: ${why}`;
  if (decided) {
    await conc.anular(db, stopId, { actor, motivo: prefixed });
    pasos.push({ paso: "CONCILIACION_ANULADA", antes: cur.reconciliation_status });
  }
  if (closed) {
    await recep.reopenReception(db, stopId, { actor, motivo: prefixed });
    pasos.push({ paso: "RECEPCION_REABIERTA", antes: cur.reception_status });
  }
  const stop = await svc.declareStopCount(db, stopId, count, {
    routeId: cur.route_id, source: "WEB", actor, userId, expectedCount: cur.declared_count, motivo: why,
  });
  pasos.push({ paso: "DECLARACION_CORREGIDA", antes: cur.declared_count, ahora: count });
  if (reaprobar) {
    await conc.aprobar(db, stopId, { actor });
    pasos.push({ paso: "CONCILIACION_APROBADA", cantidad: count });
  }
  return { stop: await svc.getStop(db, stopId), pasos, declaracion: { antes: cur.declared_count, ahora: stop.declared_count } };
}

module.exports = { storeDay, corregirDeclaracion };
