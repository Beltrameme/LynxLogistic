// El reloj de las ofertas de recorridos (no Turbo): cada 30 s vence las
// ofertas pasadas de plazo, avisa a los coordinadores si nadie tomó un
// recorrido, y cierra los despachos que se resolvieron por otro lado.
// ROUTE_OFFER_JOB=false lo apaga.

const svc = require("./offerService");
const { outbox } = require("../utils/outbox");

function startOfferJob({ pool, notify = null, notifyAdmins = null, intervalMs = 30_000, log = console } = {}) {
  let running = false;

  async function run(now = new Date()) {
    if (running) return null;
    running = true;
    const box = outbox({ notify, notifyAdmins });
    // El connect va adentro del try: si la base no responde, el finally baja
    // la marca y el próximo tick reintenta (antes quedaba `running` para siempre).
    let client = null;
    let broken = false;
    try {
      client = await pool.connect();
      await client.query("BEGIN");
      const out = await svc.tick(client, { now });
      await client.query("COMMIT");
      box.add(out.notifications);
      await box.flush();
      if (out.expired || out.closed || out.errors) log.log(`[ofertas] ${out.checked} en oferta: ${out.expired} vencidas, ${out.closed} cerradas, ${out.errors} con error`);
      return out;
    } catch (err) {
      box.discard();
      try { await client?.query("ROLLBACK"); } catch { broken = true; }
      // Sin la tabla (migración sin correr): no es un error del ciclo.
      if (err?.code === "42P01") return null;
      log.error("[ofertas] ciclo:", err?.message ?? err);
      return null;
    } finally {
      client?.release(broken); // true = conexión rota: se descarta en vez de volver al pool
      running = false;
    }
  }

  const timer = setInterval(() => run().catch(() => {}), intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), run };
}

module.exports = { startOfferJob };
