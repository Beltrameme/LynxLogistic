// Cada 5 minutos baja de Mercado Libre el QR de las etiquetas que las tiendas
// ya imprimieron y que todavía no salieron (ver labelQrService.js). Corre en
// el mismo proceso que la API, como el poller. ML_LABEL_QR_JOB=false lo apaga.

const svc = require("./labelQrService");

function startLabelQrJob({ pool, intervalMs = 300_000, log = console } = {}) {
  let running = false;

  async function run() {
    if (running) return null;
    running = true;
    try {
      const out = await svc.tick(pool, { log });
      if (out.saved || out.failed) log.log(`[label-qr] ${out.checked} etiquetas impresas: ${out.saved} QR guardados, ${out.failed} sin poder traer`);
      return out;
    } catch (err) {
      log.error("[label-qr] ciclo:", err?.message ?? err);
      return null;
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => run().catch(() => {}), intervalMs);
  timer.unref?.();
  run().catch(() => {});
  return { stop: () => clearInterval(timer), run };
}

module.exports = { startLabelQrJob };
