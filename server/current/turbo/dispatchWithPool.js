// Puerta para quien no tiene una transacción abierta (el poller de
// Mercado Libre): despacha un turbo en su propia transacción con los avisos
// reales. Va en un módulo aparte para que utils/mercadolibre.js no tenga
// que conocer el resto del servicio.

const svc = require("./turboDispatchService");
const rules = require("./turboRules");
const { NotifyUser, NotifyAdminsByProfile } = require("../../utils/notify");
const { outbox } = require("../utils/outbox");

const notifyAdmins = (message) => NotifyAdminsByProfile(["COORDINADOR", "ADMIN_TOTAL"], message, { permissions: ["turbo.despachar"] });

async function dispatchWithPool(pool, { deliveryId }, deps = {}) {
  const client = await pool.connect();
  // Los avisos salen después del COMMIT, nunca con la transacción abierta.
  const box = outbox({ notify: deps.notify ?? NotifyUser, notifyAdmins: deps.notifyAdmins ?? notifyAdmins });
  try {
    await client.query("BEGIN");
    const out = await svc.dispatchTurbo(client, { deliveryId }, { ...deps, notify: box.notify, notifyAdmins: box.notifyAdmins });
    await client.query("COMMIT");
    await box.flush();
    return paraElAviso(out, deps);
  } catch (err) {
    box.discard();
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

// El aviso «Nuevo Turbo ingresado» lo arma el poller (notifyTurbo) con
// `dispatched`, `offers` y `skipped`. Un programado no se ofrece hoy: para que
// el aviso no diga «ofrecido a 0 choferes», sale como no despachado ahora y el
// motivo dice para cuándo quedó.
function paraElAviso(out, deps = {}) {
  if (!out?.scheduled) return out;
  const d = out.scheduled_for;
  const franja = out.dispatch?.window_start_at && out.dispatch?.deadline_at
    ? ` de ${hhmm(out.dispatch.window_start_at, deps.tz)} a ${hhmm(out.dispatch.deadline_at, deps.tz)}` : "";
  const sale = out.offer_at ? `, sale a ofrecerse a las ${hhmm(out.offer_at, deps.tz)}` : "";
  return { ...out, dispatched: false, skipped: `programado para el ${d.slice(8, 10)}/${d.slice(5, 7)}${franja}${sale}` };
}

const hhmm = (v, tz) => { const p = rules.localParts(new Date(v), tz); return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`; };

// Fase 3 de "LYNX — Master Plan: External API 2.0" (Turbo por External
// API): dispatchTurbo() ya chequea "no hay despacho vivo previo" a nivel
// de aplicación, pero bajo concurrencia real eso no alcanza por sí solo
// (ver idx_turbo_dispatches_delivery_live en `sql`/`migration` -- el
// respaldo real). Si dos llamadas pasan ambas el chequeo de aplicación, la
// segunda en llegar a COMMIT choca contra ese índice y dispatchWithPool
// hace ROLLBACK de su transacción completa (deshaciendo también la ruta
// que había creado) -- este wrapper atrapa justo ESE choque y lo trata
// como el resultado correcto que es ("ya lo despachó la otra llamada"),
// no como un error real a loguear o reintentar.
async function safeDispatchWithPool(pool, { deliveryId }, deps = {}) {
  try {
    return await dispatchWithPool(pool, { deliveryId }, deps);
  } catch (err) {
    if (err?.code === "23505" && err?.constraint === "idx_turbo_dispatches_delivery_live") {
      console.warn(`⚠️ Turbo delivery ${deliveryId}: ya fue despachado por una llamada concurrente (índice único), nada que hacer.`);
      return { dispatched: false, skipped: "ALREADY_DISPATCHED_CONCURRENT" };
    }
    // El mismo choque, pero atrapado ANTES en la práctica: routeService.
    // attachDelivery toma `FOR UPDATE` sobre delivery_status antes de
    // chequear si el envío ya está en otro recorrido, así que dos
    // dispatchTurbo concurrentes para el mismo delivery_id casi siempre se
    // serializan y chocan ACÁ (createRoute), nunca llegan a pelear por el
    // índice único de turbo_dispatches (ese queda como respaldo extra).
    // Se atrapa solo ESTE mensaje específico -- cualquier otro RouteError
    // 409 ("marcado para devolver a la tienda", estado incompatible con el
    // tipo de recorrido) es un problema real, no una carrera, y debe
    // seguir propagándose sin que nada lo silencie.
    if (err?.name === "RouteError" && err?.deliveryId === deliveryId && /ya está en el recorrido/.test(err?.message ?? "")) {
      console.warn(`⚠️ Turbo delivery ${deliveryId}: ya fue despachado por una llamada concurrente (attachDelivery), nada que hacer.`);
      return { dispatched: false, skipped: "ALREADY_DISPATCHED_CONCURRENT" };
    }
    throw err;
  }
}

// Recuperación (ajuste del usuario, Fase 3): si el proceso se cae o la
// activación post-commit del alta falla entre el COMMIT del Delivery y que
// dispatchWithPool termine, un Delivery is_turbo=true puede quedar sin
// ningún turbo_dispatches -- sin esto, nada lo retoma nunca. Se llama desde
// el mismo ciclo del cron de Turbo que ya corre cada 15s (turboJob.js), no
// se crea un scheduler nuevo. El margen de 30s evita pisarse con el camino
// rápido mientras todavía tiene chance de completar solo.
//
// `NOT EXISTS (cualquier fila en turbo_dispatches)` a propósito, no solo
// "sin una fila VIVA": un Turbo que ya se intentó y se canceló
// deliberadamente nunca se tiene que revivir solo -- la recuperación es
// estrictamente para "nunca se intentó", no para "se intentó y se cerró".
//
// Integración con el MVP operativo (B1/B2): `delivery.js` (alta manual
// Admin/Seller) acepta `is_turbo` en el body y lo persiste SIN llamar a
// dispatchWithPool/dispatchTurbo -- a propósito: ese Turbo lo despacha a
// mano un coordinador (POST /turbo/dispatches, panel), cuando decide que
// corresponde, no en el momento del alta. method='manual' es la única
// marca real de ese camino (nunca 'external' ni 'Automatico'/'Manual' de
// ML, que sí llaman dispatchWithPool/dispatchTurbo sincrónicamente al
// crear) -- excluirlo es obligatorio, sin esto la recuperación le
// arrebataría a coordinación el control de un despacho que dejó así a
// propósito.
//
// Tope superior (nunca "envíos antiguos"): más allá de la ventana real de
// un reintento post-crash, un is_turbo=true sin despacho ya no es "se cayó
// el proceso" -- es un dato raro que necesita que lo mire un humano, no un
// despacho automático y silencioso de algo que lleva horas así por un
// motivo que esta función no puede conocer.
const RECOVERY_MAX_AGE = "10 minutes";

// Envíos Turbo viejos de los que ya se avisó (ver recoverPendingDispatches).
const avisadosViejos = new Set();
const MAX_AVISOS_SUELTOS = 3;

// Hasta MAX_AVISOS_SUELTOS envíos, un aviso por cada uno; si son más, uno
// solo que los resume, para no mandar decenas de avisos de golpe.
function avisosDeViejos(filas) {
  const base = { type: "ALERTA", recipient: "ADMIN", title: "Turbo sin despachar" };
  const cuerpo = `sin despachar hace más de ${RECOVERY_MAX_AGE}. No se despacha solo: revisalo a mano.`;
  if (filas.length <= MAX_AVISOS_SUELTOS) {
    return filas.map((r) => ({
      ...base,
      body: `${r.nombre_fantasia || "Turbo"}: envío ${r.delivery_id} ${cuerpo}`,
      data: { deliveryId: r.delivery_id, reason: "STALE_UNDISPATCHED" },
    }));
  }
  const ids = filas.map((r) => r.delivery_id);
  return [{
    ...base,
    title: `${filas.length} Turbos sin despachar`,
    body: `${filas.length} envíos Turbo ${cuerpo}`,
    data: { deliveryIds: ids, reason: "STALE_UNDISPATCHED" },
  }];
}

async function recoverPendingDispatches(pool, deps = {}) {
  const { rows } = await pool.query(
    `SELECT d.id::int AS delivery_id
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.is_turbo = TRUE
        AND (d.method IS NULL OR d.method <> 'manual')
        AND ds.created_at < NOW() - INTERVAL '30 seconds'
        AND ds.created_at >= NOW() - INTERVAL '${RECOVERY_MAX_AGE}'
        AND ds.ops_status NOT IN ('CANCELLED', 'DELIVERED')
        AND NOT EXISTS (SELECT 1 FROM public.turbo_dispatches td WHERE td.delivery_id = d.id)`
  );
  for (const row of rows) {
    try {
      await safeDispatchWithPool(pool, { deliveryId: row.delivery_id }, deps);
    } catch (err) {
      console.error(`❌ Error recuperando despacho Turbo pendiente (delivery ${row.delivery_id}):`, err?.message ?? err);
    }
  }

  // Los viejos (fuera del tope) no se tocan solos, pero tampoco quedan
  // invisibles: se avisa a coordinación UNA vez por envío, la primera vuelta
  // en que aparece. Antes se avisaba en cada vuelta (cada 15 s) por cada
  // envío, y un puñado de envíos colgados llenaba de avisos a todos los
  // coordinadores. `avisados` vive en memoria: tras reiniciar la API se
  // vuelve a avisar una vez de los que sigan colgados, lo que está bien.
  const stale = await pool.query(
    `SELECT d.id::int AS delivery_id, d.nombre_fantasia
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.is_turbo = TRUE
        AND (d.method IS NULL OR d.method <> 'manual')
        AND ds.created_at < NOW() - INTERVAL '${RECOVERY_MAX_AGE}'
        AND ds.ops_status NOT IN ('CANCELLED', 'DELIVERED')
        AND NOT EXISTS (SELECT 1 FROM public.turbo_dispatches td WHERE td.delivery_id = d.id)
      ORDER BY d.id`
  );
  const avisados = deps.avisados ?? avisadosViejos;
  const vigentes = new Set(stale.rows.map((r) => r.delivery_id));
  // Si un envío se resolvió (se despachó a mano, se canceló), sale del
  // registro: si vuelve a quedar colgado, se avisa de nuevo.
  for (const id of avisados) if (!vigentes.has(id)) avisados.delete(id);
  const nuevos = stale.rows.filter((r) => !avisados.has(r.delivery_id));
  if (nuevos.length) {
    const notifyAdminsFn = deps.notifyAdmins ?? notifyAdmins;
    for (const msg of avisosDeViejos(nuevos)) {
      try {
        await notifyAdminsFn(msg);
      } catch (err) {
        console.error("❌ Error avisando sobre Turbos pendientes viejos:", err?.message ?? err);
      }
    }
    for (const r of nuevos) avisados.add(r.delivery_id);
  }

  return rows.length;
}

module.exports = { dispatchWithPool, safeDispatchWithPool, recoverPendingDispatches, notifyAdmins, paraElAviso };
