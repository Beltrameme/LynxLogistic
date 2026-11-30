// El proceso que, cada noche, arma los recorridos del día siguiente a partir
// de las rondas fijas y avisa a los choferes. Corre en el mismo proceso que
// la API, como el poller de Mercado Libre: sin cron externo.
//
// Cada minuto mira la hora local. Siempre se asegura de que los recorridos
// de HOY existan (si el servidor estuvo caído a la noche, los genera al
// arrancar) y, a partir de la hora de generación (20:00 por defecto,
// ROUTE_TEMPLATES_GENERATION_HOUR), los de mañana. Después avisa a los
// choferes que todavía no fueron avisados. Todo es idempotente.
//
// Una vez por día (la primera vuelta de cada fecha, también al arrancar)
// cierra las colectas vencidas: ver cancelStalePickups.

const tpl = require("./templateService");
const svc = require("./routeService");

const STALE_PICKUP_NOTE = "cerrado solo: colecta vencida sin iniciar";

// Un aviso que falló se reintenta recién pasado este tiempo (ver notifyDrivers).
const NOTIFY_RETRY_MS = Number(process.env.ROUTE_NOTIFY_RETRY_MS ?? 5 * 60_000);

// Colectas (PICKUP) PLANNED o ASSIGNED de anteayer para atrás, en hora de
// Buenos Aires: ya no van a salir y el panel las marcaba vencidas para
// siempre. Se cancelan por transitionRoute, sin avisar a nadie, con una nota
// en el recorrido. No mueven paquetes: en una colecta se atan recién al
// cargar un resultado. La de ayer todavía puede salir. Lo cargado o en curso
// no se toca, ni los repartos (DELIVERY), que reservan paquetes.
//
// Corre en los dos procesos de la API sin pisarse: cada recorrido en su
// transacción, con su candado y SKIP LOCKED, y volviendo a mirar el estado
// (el que llega segundo lo ve cancelado y lo saltea).
async function cancelStalePickups(pool, { now = new Date(), log = console } = {}) {
  const before = tpl.addDays(tpl.argentinaNowParts(now).dateKey, -1); // ayer: se cierra lo anterior
  const stale = `type = 'PICKUP' AND status IN ('PLANNED','ASSIGNED') AND scheduled_date < $1::date`;
  const { rows } = await pool.query(`SELECT id::int AS id FROM public.routes WHERE ${stale} ORDER BY id`, [before]);
  const cancelled = [];
  for (const { id } of rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const mine = await client.query(`SELECT id FROM public.routes WHERE ${stale} AND id = $2 FOR UPDATE SKIP LOCKED`, [before, id]);
      if (!mine.rows.length) {
        await client.query("ROLLBACK");
        continue;
      }
      await svc.transitionRoute(client, id, "CANCELLED", { actor: "sistema", source: "system", now });
      await client.query(`UPDATE public.routes SET notes = concat_ws(' · ', NULLIF(notes, ''), $2::text) WHERE id = $1`, [id, STALE_PICKUP_NOTE]);
      await client.query("COMMIT");
      cancelled.push(id);
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      log.error(`[rondas] colecta vencida #${id}:`, err?.message ?? err);
    } finally {
      client.release();
    }
  }
  return { before, cancelled };
}

function startTemplateJob({ pool, notify, generationHour = 20, intervalMs = 60_000, log = console } = {}) {
  let running = false;
  let staleDoneFor = null; // fecha (Buenos Aires) de la última pasada de colectas vencidas

  async function generate(date) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await tpl.generateForDate(client, date, { actor: "sistema" });
      await client.query("COMMIT");
      if (r.created.length) log.log(`[rondas] ${date}: ${r.created.length} recorridos generados (${r.skipped} omitidos: ya existían o ya pasó su hora)`);
      return r;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  async function run(now = new Date()) {
    if (running) return null;
    running = true;
    try {
      const today = tpl.todayLocal(now);
      const dates = [today];
      if (tpl.hourLocal(now) >= generationHour) dates.push(tpl.addDays(today, 1));
      const out = [];
      for (const date of dates) {
        try {
          const g = await generate(date);
          const n = notify ? await tpl.notifyDrivers(pool, date, { notify, now, backoffMs: NOTIFY_RETRY_MS }) : { sent: 0 };
          if (n.sent) log.log(`[rondas] ${date}: ${n.sent} choferes avisados`);
          out.push({ date, created: g.created.length, notified: n.sent });
        } catch (err) {
          log.error(`[rondas] ${date}:`, err?.message ?? err);
        }
      }
      const day = tpl.argentinaNowParts(now).dateKey;
      if (staleDoneFor !== day) {
        try {
          const s = await cancelStalePickups(pool, { now, log });
          staleDoneFor = day;
          if (s.cancelled.length) log.log(`[rondas] ${s.cancelled.length} colectas vencidas cerradas (sin iniciar, anteriores al ${s.before})`);
        } catch (err) {
          log.error("[rondas] colectas vencidas:", err?.message ?? err);
        }
      }
      return out;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => run().catch(() => {}), intervalMs);
  run().catch(() => {});
  return { stop: () => clearInterval(timer), run };
}

module.exports = { startTemplateJob, cancelStalePickups, STALE_PICKUP_NOTE };