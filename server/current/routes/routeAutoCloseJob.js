// Cierre automático de repartos de días anteriores (10-nov). Un reparto
// (DELIVERY) que sigue abierto después de su fecha operativa —en hora de
// Buenos Aires— se cierra una vez por día, al pasar ROUTE_AUTO_CLOSE_HOUR
// (00:00 por defecto). Corre en el mismo proceso que la API, como
// templateJob.js. PRENDIDO por defecto desde el 10-nov (en la operación no
// se entrega después de las 00:00); ROUTE_AUTO_CLOSE_ENABLED=false lo apaga
// (ver index.js).
//
// Qué hace, siempre por transitionRoute (las mismas reglas que un cierre a mano):
//  - IN_PROGRESS: las paradas que todavía tienen algo sin resolver (o están
//    vacías) pasan a SKIPPED con la nota de abajo; las resueltas las cierra
//    transitionRoute como DONE; el recorrido queda COMPLETED.
//  - PLANNED, ASSIGNED o LOADED: el recorrido queda CANCELLED.
// En los dos casos, cada envío sin resultado va a donde está físicamente
// (ops.leaveRoute): en la calle o retirado → NOT_DELIVERED en el Baúl de su
// chofer; sin retirar → a su estantería o su depósito. Nunca se marca un
// envío como entregado ni se le escribe un resultado (el intento sale solo
// del resultado o del proveedor: delivery/attempt.js). Lo entregado y lo
// declarado (cobranzas, cambios) queda como está, y el Baúl lo sigue
// mostrando. Una entrega que Mercado Libre o LightData informen después del
// cierre entra igual (reconcileFromProvider toca recorridos COMPLETED).
//
// No toca colectas (PICKUP: cancelStalePickups), Turbo (su despacho los
// cierra) ni nada de hoy o de días futuros.
//
// Pasada la hora, el recorrido de ayer está cerrado (un resultado cargado
// sobre él da 409) y lo que el chofer no entregó está en su Baúl. Si sigue
// repartiendo, escanea el paquete y lo retoma: va a un reparto suyo de hoy sin
// pasar por el depósito (claimService.claimDelivery, result 'resumed').
//
// Concurrencia: cada recorrido en su transacción, trabado con FOR UPDATE SKIP
// LOCKED y vuelto a mirar (el que llega segundo lo ve cerrado y lo saltea).
// Un resultado o un escaneo traban el mismo recorrido, así que entran antes
// del cierre o después, nunca a medias. Un recorrido que estaba trabado en
// ese momento se reintenta en la vuelta siguiente (un minuto después).

const svc = require("./routeService");
const { todayAr, hourAr } = require("../utils/argentina");

const AUTO_CLOSE_NOTE = "cerrada automáticamente (fin del día)";
const STALE = `type = 'DELIVERY' AND status IN ('PLANNED','ASSIGNED','LOADED','IN_PROGRESS') AND scheduled_date < $1::date`;

async function closeStaleDeliveryRoutes(pool, { now = new Date(), log = console } = {}) {
  const today = todayAr(now);
  const { rows } = await pool.query(`SELECT id::int AS id FROM public.routes WHERE ${STALE} ORDER BY scheduled_date, id`, [today]);
  const completed = [], cancelled = [], failed = [], skipped = [];
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const mine = await client.query(`SELECT status FROM public.routes WHERE ${STALE} AND id = $2 FOR UPDATE SKIP LOCKED`, [today, id]);
      if (!mine.rows.length) {
        // Trabado por otra transacción (un escaneo, un resultado) y todavía
        // vencido: se reintenta en la vuelta siguiente. Si ya se cerró, nada.
        const still = await client.query(`SELECT 1 FROM public.routes WHERE ${STALE} AND id = $2`, [today, id]);
        if (still.rows.length) skipped.push(id);
        await client.query("ROLLBACK");
        continue;
      }
      if (mine.rows[0].status === "IN_PROGRESS") {
        // Lo que no se resolvió (o una parada vacía) queda salteado; lo
        // resuelto lo cierra transitionRoute (closeResolvedDeliveryStops).
        await client.query(
          `UPDATE public.route_stops rs
              SET status = 'SKIPPED', completed_at = NOW(), notes = COALESCE(rs.notes || ' · ', '') || $2::text
            WHERE rs.route_id = $1 AND rs.status IN ('PENDING','ARRIVED')
              AND (NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries x WHERE x.route_stop_id = rs.id AND x.released_at IS NULL)
                   OR EXISTS (SELECT 1 FROM public.route_stop_deliveries x
                                LEFT JOIN public.delivery_status ds ON ds.delivery_id = x.delivery_id
                               WHERE x.route_stop_id = rs.id AND x.released_at IS NULL
                                 AND x.outcome IS NULL AND ds.ops_status IS DISTINCT FROM 'DELIVERED'))`,
          [id, AUTO_CLOSE_NOTE]
        );
        await svc.transitionRoute(client, id, "COMPLETED", { actor: "sistema", source: "system", now });
        completed.push(id);
      } else {
        await svc.transitionRoute(client, id, "CANCELLED", { actor: "sistema", source: "system", now });
        cancelled.push(id);
      }
      await client.query(`UPDATE public.routes SET notes = concat_ws(' · ', NULLIF(notes, ''), $2::text) WHERE id = $1`, [id, `recorrido ${AUTO_CLOSE_NOTE}`]);
      await client.query("COMMIT");
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      failed.push(id);
      log.error(`[cierre diario] reparto #${id}:`, err?.message ?? err);
    } finally {
      client.release();
    }
  }
  return { before: today, completed, cancelled, failed, skipped };
}

// Mira el reloj cada minuto; la primera vuelta de cada fecha (Buenos Aires)
// desde `hour` cierra lo vencido. Un recorrido que falla queda en el log y se
// reintenta en la pasada del día siguiente (no cada minuto). Uno que estaba
// trabado, o la consulta entera si falló, se reintenta en la vuelta siguiente.
function startRouteAutoCloseJob({ pool, hour = 0, intervalMs = 60_000, log = console } = {}) {
  let running = false;
  let doneFor = null;
  async function tick(now = new Date()) {
    if (running) return null;
    const day = todayAr(now);
    if (doneFor === day || hourAr(now) < hour) return null;
    running = true;
    try {
      const r = await closeStaleDeliveryRoutes(pool, { now, log });
      if (!r.skipped.length) doneFor = day;
      if (r.completed.length || r.cancelled.length) {
        log.log(`[cierre diario] repartos anteriores al ${r.before}: ${r.completed.length} completados, ${r.cancelled.length} cancelados`);
      }
      return r;
    } catch (err) {
      log.error("[cierre diario]:", err?.message ?? err);
      return null;
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => tick().catch(() => {}), intervalMs);
  tick().catch(() => {});
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { closeStaleDeliveryRoutes, startRouteAutoCloseJob, AUTO_CLOSE_NOTE };
