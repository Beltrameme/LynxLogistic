// Poller de Mercado Libre. index.js llama a startPoller cada 5 minutos.
//
//   import: órdenes nuevas de cada cuenta con auto_entry -> saveDelivery
//   update: estado (y datos de ML) de los envíos que siguen abiertos
//
// El import y el update no se esperan entre sí (el update recorre un envío
// por vez y puede durar más que el intervalo), y cada uno tiene su guarda
// contra solaparse consigo mismo.

const { pool } = require("../config/database");
const ml = require("./mercadolibre");

const TERMINAL_STATES = ["Entregado", "Cancelado", "No entregado"];
const ORIGEN_ML = "Mercadolibre"; // deliveries.origen de lo que entra por OAuth

// Un envío que falla se reintenta en los ciclos siguientes (el cursor no pasa
// de él), pero no para siempre: una falla permanente (cuenta sin tienda, dato
// que nunca va a entrar) no puede hacer que se relea la ventana cada 5 min.
const RETRY_MAX_MS = (Number(process.env.ML_POLL_RETRY_MAX_HOURS) || 12) * 60 * 60 * 1000;

const running = { import: false, update: false };

// Corre un ciclo sin solaparse consigo mismo y sin dejar promesas rechazadas.
async function runCycle(name, fn) {
  if (running[name]) { console.log(`[poller] el ${name} anterior sigue en curso, se omite este ciclo`); return; }
  running[name] = true;
  try {
    console.log(`CICLO ${name.toUpperCase()} PEDIDOS`, new Date());
    await fn();
    console.log(`FINALIZA CICLO ${name.toUpperCase()} PEDIDOS`, new Date());
  } catch (error) {
    console.error(`[poller] el ciclo de ${name} falló:`, error);
  } finally {
    running[name] = false;
  }
}

/* ------------------------------ import ------------------------------ */

// Importa las órdenes nuevas de UNA cuenta y mueve SU cursor, solo hasta donde
// todo salió bien. Si algo falló, el cursor queda justo antes de la orden
// fallada más vieja para que el próximo ciclo la vuelva a pedir.
async function importAccount(userId) {
  const { data, accountId, polledUntil, truncated } = await ml.syncClient(userId);
  const stats = { orders: data.length, saved: [], skipped: 0, already: 0, failed: 0, abandoned: 0 };
  const retryFloor = Date.now() - RETRY_MAX_MS;
  let cursorMs = polledUntil.getTime();

  for (const order of data) {
    const shippingId = order?.shipping?.id;
    if (!shippingId) continue; // orden sin envío
    try {
      const r = await ml.saveDelivery(userId, shippingId, "poller");
      if (r?.skipped) stats.skipped++;
      else stats.saved.push(r?.delivery);
    } catch (error) {
      if (ml.isBenignSaveError(error)) { stats.already++; continue; }
      const t = Date.parse(order.date_created);
      const at = Number.isFinite(t) ? t : polledUntil.getTime();
      if (at < retryFloor) {
        stats.abandoned++;
        console.error(`[poller] ABANDONADO envío ${shippingId} (usuario ML ${userId}): ${error.message}`);
      } else {
        stats.failed++;
        cursorMs = Math.min(cursorMs, at - 1);
        console.error(`[poller] falló el envío ${shippingId} (usuario ML ${userId}), se reintenta: ${error.message}`);
      }
    }
  }

  await ml.commitPollCursor(accountId, new Date(cursorMs));
  if (truncated) console.warn(`[poller] cuenta ${accountId}: demasiadas órdenes en una pasada, sigue en el próximo ciclo`);
  return stats;
}

async function importDelivery() {
  let accounts;
  try {
    ({ rows: accounts } = await pool.query(
      `SELECT DISTINCT mt.user_id
         FROM public.mercado_token mt
         JOIN public.account_data ad ON ad.id = mt.account_id
        WHERE ad.auto_entry = TRUE
        ORDER BY mt.user_id`
    ));
  } catch (error) {
    console.log("Error when importing accounts:", error);
    return { success: "false", Error: error };
  }

  // Cada cuenta en lo suyo: una que falla (token vencido, ML caído, un envío
  // raro) no corta a las siguientes ni mueve su propio cursor.
  const summary = { accounts: accounts.length, failedAccounts: 0, orders: 0, saved: 0, skipped: 0, already: 0, failed: 0, abandoned: 0 };
  const deliveryIds = [];
  for (const { user_id } of accounts) {
    try {
      const s = await importAccount(user_id);
      for (const k of ["orders", "skipped", "already", "failed", "abandoned"]) summary[k] += s[k];
      summary.saved += s.saved.length;
      deliveryIds.push(...s.saved);
    } catch (error) {
      summary.failedAccounts++;
      console.error(`[poller] cuenta de ML ${user_id}: no se pudo sincronizar, el cursor no avanza:`, error.message, error.body ? JSON.stringify(error.body) : "");
    }
  }
  if (summary.orders || summary.failedAccounts) console.log("[poller] import:", JSON.stringify(summary));
  const ok = summary.failedAccounts === 0 && summary.failed === 0;
  return { success: ok ? "true" : "false", DeliveryIds: deliveryIds, summary };
}

/* ------------------------------ update ------------------------------ */

async function updateDelivery() {
  let active;
  try {
    ({ rows: active } = await pool.query(
      `SELECT d.tracking, d.usuario_ml_id
         FROM public.deliveries d
         JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE d.tracking IS NOT NULL
          AND d.usuario_ml_id IS NOT NULL
          AND d.origen = $2
          AND (ds.status IS NULL OR ds.status <> ALL($1::text[]))`,
      [TERMINAL_STATES, ORIGEN_ML]
    ));
  } catch (error) {
    console.log("Error when getting deliveries for update:", error);
    return;
  }

  // Un envío que falla no corta el ciclo. Si lo que falla es el token de un
  // usuario, se deja de insistir con ese usuario hasta el próximo ciclo.
  const badUsers = new Set();
  let updated = 0, failed = 0;
  for (const { tracking, usuario_ml_id } of active) {
    const user = String(usuario_ml_id);
    if (badUsers.has(user)) continue;
    try {
      await ml.updateDeliveryMLStatus(usuario_ml_id, tracking);
      updated++;
    } catch (error) {
      failed++;
      if (error?.statusCode === 404 || /refresh token/i.test(error?.message ?? "")) badUsers.add(user);
      console.error(`[poller] estado del envío ${tracking} (usuario ML ${usuario_ml_id}):`, error.message);
    }
  }
  if (failed) console.log(`[poller] update: ${updated} actualizados, ${failed} con error`);
}

/* ------------------------------- loop ------------------------------- */

async function startPoller() {
  console.log("COMIENZA CICLO DE POLLING", new Date());
  await runCycle("import", importDelivery);
  void runCycle("update", updateDelivery);
}

module.exports = { startPoller, importDelivery, updateDelivery };