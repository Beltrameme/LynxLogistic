// El reloj del Turbo automático: cada pocos segundos hace avanzar los
// despachos en oferta (anillo vencido → siguiente anillo o escalado) y
// cierra los que se resolvieron por otro lado. Corre en el mismo proceso
// que la API, como el poller y las rondas fijas. TURBO_DISPATCH_JOB=false
// lo apaga.

const svc = require("./turboDispatchService");
const { outbox } = require("../utils/outbox");
const { recoverPendingDispatches } = require("./dispatchWithPool");

function startTurboJob({ pool, notify = null, notifyAdmins = null, intervalMs = 15_000, log = console } = {}) {
  let running = false;

  async function run(now = new Date()) {
    if (running) return null;
    running = true;
    // Los avisos (ofertas nuevas, escalados) salen después del COMMIT.
    const box = outbox({ notify, notifyAdmins });
    // El connect va adentro del try: si la base no responde, el finally baja
    // la marca y el próximo tick reintenta (antes quedaba `running` para siempre).
    let client = null;
    let broken = false;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const out = await svc.tick(client, { notify: box.notify, notifyAdmins: box.notifyAdmins, now });
      await client.query("COMMIT");
      await box.flush();
      if (out.advanced || out.closed || out.errors) log.log(`[turbo] ${out.checked} despachos: ${out.advanced} avanzados, ${out.closed} cerrados, ${out.errors} con error`);

      // Fase 3: recupera Deliveries is_turbo=true que nunca llegaron a
      // activarse (ver dispatchWithPool.recoverPendingDispatches). Reusa
      // este mismo ciclo en vez de un scheduler nuevo; corre SIEMPRE
      // contra `pool` directamente, nunca dentro de la transacción de
      // arriba (dispatchWithPool/safeDispatchWithPool abren la suya
      // propia por cada Delivery). Un fallo acá no debe perder el
      // resultado del tick ya confirmado.
      try {
        const recovered = await recoverPendingDispatches(pool, { notify, notifyAdmins });
        if (recovered > 0) log.log(`[turbo] recuperados ${recovered} despacho(s) pendiente(s)`);
      } catch (err) {
        log.error("[turbo] recuperación de despachos pendientes:", err?.message ?? err);
      }

      return out;
    } catch (err) {
      box.discard();
      try { await client?.query("ROLLBACK"); } catch { broken = true; }
      log.error("[turbo] ciclo:", err?.message ?? err);
      return null;
    } finally {
      client?.release(broken); // true = conexión rota: se descarta en vez de volver al pool
      running = false;
    }
  }

  const timer = setInterval(() => run().catch(() => {}), intervalMs);
  timer.unref?.();
  run().catch(() => {});
  return { stop: () => clearInterval(timer), run };
}

module.exports = { startTurboJob };
