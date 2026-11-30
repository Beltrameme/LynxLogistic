// Job de las 17:00 (hora Argentina): recordatorio de las colectas de
// mañana -- vuelve a pedir confirmación de los recorridos elegibles que
// todavía no tienen respuesta (desde el 10-nov, uno ya ACCEPTED o DECLINED
// no se toca ni se vuelve a avisar) y, aparte, les avisa a los choferes. Corre en el
// mismo proceso que la API, como templateJob.js: sin cron externo, mira el
// reloj cada minuto.
//
// Separación estricta (pedida en el diseño "LYNX — Colectas WebApp:
// interfaz unificada y confirmaciones diarias"): "preparar" (poner
// PENDING, una vez por fecha) y "avisar" (mandar el push, reintentado en
// CADA tick) son dos pasos independientes -- se reusa
// tpl.requestConfirmationBulk + tpl.notifyDrivers, la MISMA vía que ya usa
// el resto del módulo. No hay un segundo mecanismo de envío.
//
// Recuperación ante fallo de envío (ver informe "LYNX — Colectas: cierre
// de pendientes y preparación de deploy"): preparar() se reclama una
// única vez por fecha (INSERT ... ON CONFLICT DO NOTHING sobre
// route_confirmation_prep_log), pero avisar() NO está atado a ese reclamo
// -- se reintenta en cada tick siguiente, haya preparado algo ese tick o
// no. Si el proceso muere entre preparar (ya comiteado) y avisar, o el
// proveedor de push falla, los recorridos quedan con driver_notified_at
// NULL y el próximo tick los agarra solo, sin volver a tocar
// driver_confirmation. Entre reinicios o varias instancias del backend:
// el INSERT es atómico a nivel de base (nunca se prepara dos veces la
// misma fecha) y notifyDrivers/claimAndNotify usan FOR UPDATE SKIP LOCKED
// por recorrido (nunca se avisa dos veces el mismo), así que correr esto
// en N instancias en paralelo es seguro sin coordinación extra.
//
// Zona horaria: argentinaNowParts()/argentinaTomorrowKey() son
// timezone-aware (Intl.DateTimeFormat con America/Argentina/Buenos_Aires
// explícito) -- nunca dependen de la hora local del proceso ni de la
// variable TZ del host.
//
// Alcance (Etapa A, colectas eventuales): este job pide confirmación con
// `templateOnly: true` -- solo toca colectas habituales (con template_id).
// Una eventual nunca entra a esta preparación automática; solo recibe
// solicitudes manuales (individual o masiva) desde la WebApp.

const tpl = require("./templateService");

// Solo "preparar": reclama la fecha una única vez (ON CONFLICT DO NOTHING,
// a prueba de reinicios y de varias instancias del backend pegándole a la
// misma base) y resetea las confirmaciones elegibles. Deliberadamente NO
// notifica -- eso es responsabilidad de notifyPending(), llamado aparte en
// cada tick (ver abajo), para que un envío fallido se pueda recuperar sin
// volver a tocar driver_confirmation.
async function prepareTomorrow({ pool, actor = "sistema-17h" }) {
  const date = tpl.argentinaTomorrowKey();
  const claim = await pool.query(
    `INSERT INTO public.route_confirmation_prep_log (target_date, actor) VALUES ($1, $2)
     ON CONFLICT (target_date) DO NOTHING RETURNING target_date`,
    [date, actor]
  );
  if (!claim.rows.length) return { date, claimed: false };

  const client = await pool.connect();
  let result;
  try {
    await client.query("BEGIN");
    // Red de seguridad: la generación anticipada (al crear/editar una
    // colecta, o /generate-horizon) ya debería cubrir esta fecha -- esto
    // solo garantiza que exista antes de pedir confirmaciones de algo que
    // no está.
    await tpl.generateForDate(client, date, { actor });
    // templateOnly: esta preparación automática es exclusiva de las
    // colectas habituales (ver informe "LYNX — Colectas: aprobación
    // arquitectónica y plan de implementación", Etapa A, punto 3) -- una
    // eventual solo recibe solicitudes manuales (individual o masiva desde
    // la WebApp), nunca el job de las 17:00.
    // skipAnswered: el recordatorio es solo para quien no contestó todavía.
    result = await tpl.requestConfirmationBulk(client, date, { actor, templateOnly: true, skipAnswered: true });
    await client.query(`UPDATE public.route_confirmation_prep_log SET routes_prepared = $2 WHERE target_date = $1`, [date, result.requested.length]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    throw err;
  }
  client.release();

  return { date, claimed: true, ...result };
}

// Avisa lo que todavía esté pendiente de aviso para `date` -- mañana, y
// como red de seguridad también hoy (por si un tick de ayer preparó hoy y
// el envío falló a mitad de camino). notifyDrivers/claimAndNotify ya son
// idempotentes por recorrido (FOR UPDATE SKIP LOCKED + driver_notified_at
// IS NULL), así que llamarlo de nuevo en cada tick -- haya o no reclamado
// la preparación este tick -- es siempre seguro: nunca duplica un push ya
// entregado, y recupera uno que falló sin volver a resetear nada.
async function notifyPending({ pool, notify, log = console }) {
  if (!notify) return { sent: 0 };
  const today = tpl.argentinaTodayKey();
  const tomorrow = tpl.argentinaTomorrowKey();
  let sent = 0;
  for (const date of [today, tomorrow]) {
    try {
      const r = await tpl.notifyDrivers(pool, date, { notify });
      sent += r.sent;
      // no_token (chofer sin app) no cuenta como falla para el log: se reintenta
      // igual, pero solo se escribe si hay fallas reales del envío.
      const failed = r.failed ?? [];
      const noToken = failed.filter((f) => f.reason === "no_token").length;
      const real = failed.length - noToken;
      if (real) log.error(`[confirmaciones] ${real} aviso(s) fallido(s) para ${date}, se reintenta en el próximo tick${noToken ? ` (además ${noToken} sin app)` : ""}`);
    } catch (err) {
      log.error(`[confirmaciones] notifyPending(${date}):`, err?.message ?? err);
    }
  }
  return { sent };
}

function startConfirmationPrepJob({ pool, notify, hour = 17, intervalMs = 60_000, log = console } = {}) {
  let running = false;

  async function tick() {
    if (running) return null;
    running = true;
    try {
      const { hour: nowHour } = tpl.argentinaNowParts();
      if (nowHour < hour) return null;
      const prep = await prepareTomorrow({ pool });
      if (prep.claimed) {
        log.log(`[confirmaciones] ${prep.date}: ${prep.requested.length} recorridos preparados, ${prep.skipped.length} omitidos, ${prep.withoutDriver.length} sin chofer`);
      }
      const { sent } = await notifyPending({ pool, notify, log });
      if (sent) log.log(`[confirmaciones] ${sent} choferes avisados en este tick`);
      return { ...prep, notified: sent };
    } catch (err) {
      log.error("[confirmaciones] job de las 17:00:", err?.message ?? err);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => tick().catch(() => {}), intervalMs);
  tick().catch(() => {});
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { startConfirmationPrepJob, prepareTomorrow, notifyPending };
