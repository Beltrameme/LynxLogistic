// Vencimiento de los mensajes del chat interno: cada 6 horas archiva lo que
// pasó el plazo de su tipo de charla (chat_settings 'retention_days'). Corre en el mismo
// proceso que la API, como el resto de los jobs. CHAT_RETENTION_JOB=false lo apaga.

const { archiveExpired } = require("./chatAdminService");

function startChatRetentionJob({ pool, intervalMs = 6 * 60 * 60 * 1000, log = console } = {}) {
  let running = false;
  async function tick() {
    if (running) return null;
    running = true;
    try {
      const r = await archiveExpired(pool);
      if (r.archived) log.log(`[chat] ${r.archived} mensajes archivados por vencimiento`);
      return r;
    } catch (err) {
      log.error("[chat] vencimiento:", err?.message ?? err);
      return null;
    } finally {
      running = false;
    }
  }
  const timer = setInterval(() => tick().catch(() => {}), intervalMs);
  tick().catch(() => {});
  return { stop: () => clearInterval(timer), tick };
}

module.exports = { startChatRetentionJob };
