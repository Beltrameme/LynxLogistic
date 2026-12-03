// Conciliación de envíos NATIVOS con su gemelo de LightData.
//
// Un envío nativo (alta por la External API o por el panel, ver
// current/delivery/nativeDelivery.js) se colecta y se entrega por LightData
// mientras la app de Lynx no colecte (LYNX_COLLECT_ENABLED = false). LightData
// no sabe que el paquete ya existía en Lynx: el sincronizador lo importa como
// un envío NUEVO de la misma tienda (el «gemelo»), sin referencia externa ni
// código Lynx. El gemelo avanza y el nativo queda en ENTERED para siempre, y
// con él su seguimiento público y sus webhooks.
//
// Esto los vincula y copia al nativo el estado que informa LightData:
//   1) linkPass: empareja cada nativo abierto con su gemelo por los datos del
//      destinatario (no hay otra clave que los ate). Solo vincula si el
//      candidato es ÚNICO en las dos direcciones; si no, no hace nada y lo
//      informa como ambiguo para revisar.
//   2) mirrorPass: por cada vínculo con el nativo abierto, lleva el nativo al
//      estado que informa la fila de LightData (legacy.envios), paso a paso
//      por opsService.transition (eventos, webhooks y estado público
//      incluidos). Nunca retrocede.
//
// Lo que NO hace: no le pone al nativo la referencia de LightData (dejaría de
// ser nativo, ver nativeDelivery.js), no junta ni borra el gemelo (el gemelo
// sigue siendo el que liquida: liquidaciones y reportes leen legacy.*), no
// crea recorridos, paradas, colectas ni movimientos de Baúl, y no toca un
// nativo que ya se opera en Lynx (con recorrido, estantería o recepción en
// planta).
//
// LIGHTDATA_NATIVE_TWINS=off la apaga. Ausente o cualquier otro valor: prendida.

const ops = require("../../current/delivery/opsService");
const { NATIVE_DELIVERY_SQL } = require("../../current/delivery/nativeDelivery");
const { isSchemaMissing } = require("../../current/integrations/schemaMissing");
const rules = require("./rules");

const DEFAULT_LOOKBACK_DAYS = 15;
// Ventana del gemelo respecto del alta del nativo: LightData lo da de alta al
// colectarlo (horas o días después); un día antes cubre relojes y cargas
// adelantadas.
const BEFORE_MS = 24 * 3600 * 1000;
const AFTER_MS = 10 * 24 * 3600 * 1000;

const ACTOR = "lightdata";

function isEnabled(env = process.env) {
  return String(env.LIGHTDATA_NATIVE_TWINS ?? "").trim().toLowerCase() !== "off";
}

/* ---------- emparejamiento (puro) ---------- */

const digits = (v) => String(v ?? "").replace(/\D/g, "");
// Últimos 8 dígitos: absorbe el 54, el 9 y el 11 de adelante («91121570721» ≡
// «1121570721»). Menos de 8 dígitos no identifica a nadie («0», «-»).
function phoneKey(v) {
  const d = digits(v);
  return d.length >= 8 ? d.slice(-8) : null;
}
function cpKey(norm, raw) {
  const d = digits(norm ?? raw);
  return d.length >= 4 ? d.slice(0, 4) : null;
}
function nameKey(v) {
  const s = String(v ?? "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9ñ ]+/g, " ").replace(/\s+/g, " ").trim();
  return s.length >= 3 ? s : null;
}

function keysOf(r) {
  return { phone: phoneKey(r.tel), cp: cpKey(r.cp, r.codigo_postal), name: nameKey(r.nombre) };
}

// Regla 1: mismo teléfono y mismo CP. Regla 2 (si la 1 no encontró nada):
// mismo nombre y además mismo teléfono o mismo CP (teléfono mal cargado en un
// lado, o un dígito distinto en el CP).
function ruleFor(a, b) {
  if (a.phone && a.phone === b.phone && a.cp && a.cp === b.cp) return "telefono+cp";
  if (a.name && a.name === b.name && ((a.phone && a.phone === b.phone) || (a.cp && a.cp === b.cp))) return "nombre+telefono|cp";
  return null;
}

const toMs = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());

// natives: [{ id, store_id, tel, cp, codigo_postal, nombre, alta }]
// twins:   [{ id, store_id, lightdata_id, tel, cp, codigo_postal, nombre, alta }]
// Devuelve { matches: [{ deliveryId, twinId, lightdataId, rule }],
//            ambiguous: [{ deliveryId, candidates: [twinId…] }], unmatched: [deliveryId…] }.
// competitors: nativos que NO se vinculan (cerrados a mano, sin vínculo) pero
// que pueden ser el dueño real de un gemelo. Si alguno empareja con el gemelo
// que eligió un nativo abierto, ese nativo queda ambiguo: el gemelo puede ser
// del pedido cerrado (mismo cliente, dos pedidos).
function inWindowOf(n, t) {
  const alta = toMs(n.alta);
  return t.store_id === n.store_id && toMs(t.alta) >= alta - BEFORE_MS && toMs(t.alta) <= alta + AFTER_MS;
}

function matchTwins(natives, twins, { competitors = [] } = {}) {
  const twinKeys = new Map(twins.map((t) => [t.id, keysOf(t)]));
  const picked = new Map(); // nativo -> { twin, rule }
  const ambiguous = [];
  const unmatched = [];
  for (const n of natives) {
    const k = keysOf(n);
    const inWindow = twins.filter((t) => inWindowOf(n, t));
    const byRule = { "telefono+cp": [], "nombre+telefono|cp": [] };
    for (const t of inWindow) {
      const r = ruleFor(k, twinKeys.get(t.id));
      if (r) byRule[r].push(t);
    }
    const rule = byRule["telefono+cp"].length ? "telefono+cp" : "nombre+telefono|cp";
    const cands = byRule[rule];
    if (cands.length === 1) picked.set(n.id, { twin: cands[0], rule });
    else if (cands.length > 1) ambiguous.push({ deliveryId: n.id, candidates: cands.map((t) => t.id) });
    else unmatched.push(n.id);
  }
  // Único también al revés: dos nativos que eligen el mismo gemelo (mismo
  // destinatario, dos pedidos) no se vinculan; los dos quedan para revisar.
  const byTwin = new Map();
  for (const [deliveryId, p] of picked) {
    if (!byTwin.has(p.twin.id)) byTwin.set(p.twin.id, []);
    byTwin.get(p.twin.id).push(deliveryId);
  }
  const competitorKeys = competitors.map((c) => ({ c, k: keysOf(c) }));
  const claimedByClosed = (twin) => competitorKeys.some(({ c, k }) => inWindowOf(c, twin) && ruleFor(k, twinKeys.get(twin.id)));
  const matches = [];
  for (const [deliveryId, p] of picked) {
    if (byTwin.get(p.twin.id).length > 1 || claimedByClosed(p.twin)) ambiguous.push({ deliveryId, candidates: [p.twin.id] });
    else matches.push({ deliveryId, twinId: p.twin.id, lightdataId: String(p.twin.lightdata_id), rule: p.rule });
  }
  matches.sort((a, b) => a.deliveryId - b.deliveryId);
  ambiguous.sort((a, b) => a.deliveryId - b.deliveryId);
  return { matches, ambiguous, unmatched: unmatched.sort((a, b) => a - b) };
}

/* ---------- estado a copiar (puro) ---------- */

const OPS = ops.OPS;
const norm = (s) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const blank = (v) => v === null || v === undefined || String(v).trim() === "";
// Fecha ISO con zona de LightData («2026-11-27T20:58:32.000Z») o null.
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
function isoDate(v) {
  const t = String(v ?? "").trim();
  if (!ISO_WITH_ZONE.test(t)) return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

// Estado operativo que corresponde a la fila de LightData, o null si todavía
// no dice nada (sin colectar). Entregado y cancelado salen de la MISMA regla
// que cierra al gemelo (rules.statusDecision). Una visita fallida, un
// reprogramado o un rechazo siguen «en camino»: Lynx no tiene cómo registrar
// el intento sin un recorrido (ver Etapa B2 del traspaso de Nico).
function targetFromLegacy(row) {
  if (!row) return null;
  const d = rules.statusDecision(row);
  if (d.close === "delivered") return OPS.DELIVERED;
  if (d.close === "cancelled") return OPS.CANCELLED;
  const s = norm(row.estado);
  if (["en camino", "nadie", "no entreg", "reprogramado", "demorado", "rechazado"].some((w) => s.includes(w))) {
    return OPS.OUT_FOR_DELIVERY;
  }
  if (!blank(row.fecha_colecta) || s.includes("retirado") || s.includes("a planta") || s.includes("colectado")) {
    return OPS.COLLECTED;
  }
  return null;
}

// Pasos para ir de `from` a `to` sin retroceder, por el grafo de opsService.
// [] = ya está ahí o más adelante. null = el nativo se opera en Lynx (planta,
// estantería, recorrido) y no se toca.
const RANK = { ENTERED: 0, COLLECTED: 1, OUT_FOR_DELIVERY: 2, NOT_DELIVERED: 2, DELIVERED: 3, CANCELLED: 3 };
function pathTo(from, to) {
  if (!(from in RANK)) return null;
  if (from === OPS.DELIVERED || from === OPS.CANCELLED) return [];
  if (to === OPS.CANCELLED) return [OPS.CANCELLED];
  if (RANK[to] <= RANK[from]) return [];
  // NOT_DELIVERED no llega directo a DELIVERED: vuelve a salir primero.
  if (from === OPS.NOT_DELIVERED) return [OPS.OUT_FOR_DELIVERY, OPS.DELIVERED];
  const chain = [OPS.COLLECTED, OPS.OUT_FOR_DELIVERY, OPS.DELIVERED];
  return chain.filter((s) => RANK[s] > RANK[from] && RANK[s] <= RANK[to]);
}

/* ---------- lectura ---------- */

// `links: false` = la tabla de vínculos todavía no existe (ensayo antes de la
// migración): se lee igual, como si no hubiera ningún vínculo.
const notLinked = (links, col, expr) => (links
  ? `AND NOT EXISTS (SELECT 1 FROM public.native_lightdata_links l WHERE l.${col} = ${expr})`
  : "");

async function openNatives(db, { lookbackDays = DEFAULT_LOOKBACK_DAYS, links = true } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, d.telefono_destinatario AS tel,
            d.postal_code_norm AS cp, d.codigo_postal, d.nombre_destinatario AS nombre,
            ds.created_at AS alta, ds.ops_status
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ${NATIVE_DELIVERY_SQL}
        AND d.store_id IS NOT NULL
        AND ds.ops_status NOT IN ('DELIVERED', 'CANCELLED')
        AND ds.created_at >= NOW() - ($1::int * INTERVAL '1 day')
        ${notLinked(links, "delivery_id", "d.id")}
      ORDER BY d.id`,
    [Number(lookbackDays) || DEFAULT_LOOKBACK_DAYS]
  );
  return rows;
}

// Nativos cerrados (entregados o cancelados) sin vínculo, de las mismas
// tiendas: compiten por los gemelos (ver matchTwins).
async function closedNatives(db, { storeIds, since, links = true }) {
  if (!storeIds.length) return [];
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, d.telefono_destinatario AS tel,
            d.postal_code_norm AS cp, d.codigo_postal, d.nombre_destinatario AS nombre,
            ds.created_at AS alta
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE ${NATIVE_DELIVERY_SQL}
        AND d.store_id = ANY($1::bigint[])
        AND ds.ops_status IN ('DELIVERED', 'CANCELLED')
        AND ds.created_at >= $2::timestamptz - INTERVAL '10 days'
        ${notLinked(links, "delivery_id", "d.id")}`,
    [storeIds, since]
  );
  return rows;
}

async function twinCandidates(db, { storeIds, since, links = true }) {
  if (!storeIds.length) return [];
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, r.external_id AS lightdata_id,
            d.telefono_destinatario AS tel, d.postal_code_norm AS cp, d.codigo_postal,
            d.nombre_destinatario AS nombre, ds.created_at AS alta
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
       JOIN public.delivery_external_refs r ON r.delivery_id = d.id AND r.provider = 'lightdata'
      WHERE d.method = 'lightdata'
        AND d.store_id = ANY($1::bigint[])
        AND ds.created_at >= $2
        ${notLinked(links, "twin_delivery_id", "d.id")}
      ORDER BY d.id`,
    [storeIds, since]
  );
  return rows;
}

// Qué vincularía hoy, sin escribir nada.
async function planLinks(db, opts = {}) {
  const natives = await openNatives(db, opts);
  if (!natives.length) return { natives: 0, matches: [], ambiguous: [], unmatched: [] };
  const storeIds = [...new Set(natives.map((n) => n.store_id))];
  const since = new Date(Math.min(...natives.map((n) => toMs(n.alta))) - BEFORE_MS);
  const links = opts.links !== false;
  const twins = await twinCandidates(db, { storeIds, since, links });
  const competitors = await closedNatives(db, { storeIds, since, links });
  return { natives: natives.length, ...matchTwins(natives, twins, { competitors }) };
}

// Vínculos con el nativo abierto, con lo que dice LightData hoy.
async function openLinks(db, { afterId = 0, limit = 500 } = {}) {
  const { rows } = await db.query(
    `SELECT l.delivery_id::int AS delivery_id, l.lightdata_id::text AS lightdata_id,
            ds.ops_status, ds.shelf_id, l.last_estado,
            EXISTS (SELECT 1 FROM public.route_stop_deliveries x WHERE x.delivery_id = l.delivery_id) AS has_route,
            e.lightdata_id AS legacy_id, e.estado, e.estado_ml, e.fecha_colecta, e.fecha_estado
       FROM public.native_lightdata_links l
       JOIN public.delivery_status ds ON ds.delivery_id = l.delivery_id
       LEFT JOIN legacy.envios e ON e.lightdata_id = l.lightdata_id
      WHERE ds.ops_status NOT IN ('DELIVERED', 'CANCELLED')
        AND l.unlinked_at IS NULL
        AND l.delivery_id > $1
      ORDER BY l.delivery_id
      LIMIT $2`,
    [Number(afterId) || 0, Math.min(Number(limit) || 500, 5000)]
  );
  return rows;
}

// Qué haría la copia de estado con un vínculo: { steps, target, reason }.
function mirrorPlan(link) {
  if (link.legacy_id == null) return { steps: [], target: null, reason: "sin fila de LightData" };
  if (link.has_route || link.shelf_id != null) return { steps: [], target: null, reason: "se opera en Lynx (recorrido o estantería)" };
  const target = targetFromLegacy(link);
  if (!target) return { steps: [], target: null, reason: "LightData todavía no informa colecta" };
  const steps = pathTo(link.ops_status, target);
  if (steps === null) return { steps: [], target, reason: `se opera en Lynx (${link.ops_status})` };
  return { steps, target, reason: steps.length ? null : "al día" };
}

/* ---------- escritura ---------- */

async function eachInTx(pool, items, fn, log) {
  const out = { ok: 0, errors: 0 };
  for (const item of items) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const r = await fn(client, item);
      await client.query("COMMIT");
      if (r !== false) out.ok++;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* conexión rota */ }
      out.errors++;
      log.error(`[lightdata→nativos] envío ${item.deliveryId ?? item.delivery_id}: ${err.message}`);
    } finally {
      client.release();
    }
  }
  return out;
}

async function insertLink(db, m, by = ACTOR) {
  const { rowCount } = await db.query(
    `INSERT INTO public.native_lightdata_links (delivery_id, twin_delivery_id, lightdata_id, match_rule, linked_by)
     VALUES ($1, $2, $3::bigint, $4, $5)
     ON CONFLICT DO NOTHING`,
    [m.deliveryId, m.twinId, m.lightdataId, m.rule, by]
  );
  return rowCount > 0;
}

async function linkPass(pool, { log = console, lookbackDays } = {}) {
  const plan = await planLinks(pool, { lookbackDays });
  const res = await eachInTx(pool, plan.matches, (db, m) => insertLink(db, m), log);
  return { natives: plan.natives, linked: res.ok, ambiguous: plan.ambiguous.length, unmatched: plan.unmatched.length, errors: res.errors };
}

// Cuándo salió a reparto según LightData: su primer «En camino» en el
// historial de estados. null si nunca lo informó (pasó directo a entregado, o
// lo primero que se vio fue una visita fallida).
async function outForDeliveryAt(db, lightdataId) {
  const { rows } = await db.query(
    `SELECT fecha_estado FROM legacy.envios_estado_historial
      WHERE lightdata_id = $1::bigint AND lower(btrim(estado)) = 'en camino'
      ORDER BY id ASC LIMIT 1`,
    [lightdataId]
  );
  return isoDate(rows[0]?.fecha_estado);
}

// Fechas que la API expone (pickup_at, assigned_at, completed_at) para los
// pasos recién copiados. Valen las que informa LightData (ISO con zona); si
// no vienen, la de esta pasada. Nunca se pisa una fecha ya cargada.
//   pickup_at    = fecha de colecta.
//   assigned_at  = salida a reparto (primer «En camino»). Sin ese dato y
//                  entregado en la misma pasada, no puede quedar después de
//                  la entrega: se toma la de entrega.
//   completed_at = fecha del estado «Entregado».
async function stampDates(db, deliveryId, steps, link) {
  const delivered = steps.includes(OPS.DELIVERED) ? isoDate(link.fecha_estado) : null;
  if (steps.includes(OPS.COLLECTED)) {
    await db.query(
      `UPDATE public.delivery_status SET pickup_at = COALESCE(pickup_at, $2::timestamptz, NOW()) WHERE delivery_id = $1`,
      [deliveryId, isoDate(link.fecha_colecta)]
    );
  }
  if (steps.includes(OPS.OUT_FOR_DELIVERY)) {
    await db.query(
      `UPDATE public.delivery_status
          SET assigned_at = COALESCE(assigned_at, $2::timestamptz, LEAST(NOW(), $3::timestamptz))
        WHERE delivery_id = $1`,
      [deliveryId, await outForDeliveryAt(db, link.lightdata_id), delivered]
    );
  }
  if (steps.includes(OPS.DELIVERED)) {
    await db.query(
      `UPDATE public.delivery_status SET completed_at = COALESCE(completed_at, $2::timestamptz, NOW()) WHERE delivery_id = $1`,
      [deliveryId, delivered]
    );
  }
}

// Aplica la copia de estado de UN vínculo en la transacción `db`. Relee con
// FOR UPDATE: el plan pudo envejecer entre la lectura y acá.
async function applyMirror(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT l.delivery_id::int AS delivery_id, l.lightdata_id::text AS lightdata_id,
            ds.ops_status, ds.shelf_id, l.last_estado,
            EXISTS (SELECT 1 FROM public.route_stop_deliveries x WHERE x.delivery_id = l.delivery_id) AS has_route,
            e.lightdata_id AS legacy_id, e.estado, e.estado_ml, e.fecha_colecta, e.fecha_estado
       FROM public.native_lightdata_links l
       JOIN public.delivery_status ds ON ds.delivery_id = l.delivery_id
       LEFT JOIN legacy.envios e ON e.lightdata_id = l.lightdata_id
      WHERE l.delivery_id = $1
        AND l.unlinked_at IS NULL
        FOR UPDATE OF ds`,
    [deliveryId]
  );
  const link = rows[0];
  if (!link) return { steps: [] };
  const plan = mirrorPlan(link);
  const notes = `Conciliado con LightData ${link.lightdata_id}: «${String(link.estado ?? "").slice(0, 80)}»`;
  for (const to of plan.steps) {
    await ops.transition(db, deliveryId, to, { source: "system", actor: ACTOR, notes });
  }
  // delivery_status.status NO se toca: la API lo expone como `status` y en un
  // nativo no lleva texto del proveedor. Lo que dice LightData queda en el
  // vínculo (last_estado).
  await stampDates(db, deliveryId, plan.steps, link);
  await db.query(
    `UPDATE public.native_lightdata_links SET last_estado = $2, last_mirrored_at = NOW() WHERE delivery_id = $1`,
    [deliveryId, link.estado ?? null]
  );
  return { steps: plan.steps, target: plan.target };
}

async function mirrorPass(pool, { log = console, pageSize = 500 } = {}) {
  const out = { seen: 0, moved: 0, steps: 0, errors: 0 };
  let afterId = 0;
  for (;;) {
    const links = await openLinks(pool, { afterId, limit: pageSize });
    if (!links.length) break;
    out.seen += links.length;
    const due = links.filter((l) => mirrorPlan(l).steps.length || (l.legacy_id != null && !blank(l.estado) && l.last_estado !== l.estado));
    const res = await eachInTx(pool, due, async (db, l) => {
      const r = await applyMirror(db, l.delivery_id);
      if (r.steps.length) { out.moved++; out.steps += r.steps.length; }
    }, log);
    out.errors += res.errors;
    afterId = links[links.length - 1].delivery_id;
    if (links.length < pageSize) break;
  }
  return out;
}

// ¿LightData ya tiene este paquete? Vínculo activo, o un gemelo posible
// aunque la conciliación todavía no haya pasado (el gemelo nace cuando
// LightData lo colecta). Lo usa la cancelación por API (cancelService): un
// paquete que LightData ya retiró no se cancela por la API.
async function lightdataHas(db, deliveryId) {
  const hasTable = (await db.query(`SELECT to_regclass('public.native_lightdata_links') IS NOT NULL AS ok`)).rows[0].ok;
  if (hasTable) {
    const { rows } = await db.query(
      `SELECT lightdata_id::text AS lightdata_id FROM public.native_lightdata_links WHERE delivery_id = $1 AND unlinked_at IS NULL`,
      [deliveryId]
    );
    if (rows.length) return { linked: true, lightdataId: rows[0].lightdata_id };
  }
  const { rows: nat } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, d.telefono_destinatario AS tel,
            d.postal_code_norm AS cp, d.codigo_postal, d.nombre_destinatario AS nombre, ds.created_at AS alta
       FROM public.deliveries d
       JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1 AND ${NATIVE_DELIVERY_SQL} AND d.store_id IS NOT NULL`,
    [deliveryId]
  );
  if (!nat.length) return null;
  const since = new Date(toMs(nat[0].alta) - BEFORE_MS);
  const twins = await twinCandidates(db, { storeIds: [nat[0].store_id], since, links: hasTable });
  const r = matchTwins(nat, twins);
  if (r.matches.length) return { linked: false, lightdataId: r.matches[0].lightdataId };
  if (r.ambiguous.length) return { linked: false, lightdataId: null };
  return null;
}

// Desvincular a mano (Estado de envíos): el vínculo queda marcado y no se
// borra, así el par no se vuelve a armar solo y el gemelo no se vincula con
// otro. El nativo deja de copiar estado y se puede mover a mano.
async function unlink(db, deliveryId, { by, reason }) {
  const { rowCount } = await db.query(
    `UPDATE public.native_lightdata_links
        SET unlinked_at = NOW(), unlinked_by = $2, unlink_reason = $3
      WHERE delivery_id = $1 AND unlinked_at IS NULL`,
    [deliveryId, by, reason]
  );
  return rowCount > 0;
}

// Una pasada completa (la llama la pasada de estados de LightData, dentro de
// su lock). Sin la tabla (falta la migración) calla y sigue.
async function twinsPass(pool, { log = console, env = process.env } = {}) {
  if (!isEnabled(env)) return { disabled: true };
  try {
    const link = await linkPass(pool, { log });
    const mirror = await mirrorPass(pool, { log });
    return { link, mirror };
  } catch (err) {
    if (isSchemaMissing(err)) return { schemaMissing: true };
    throw err;
  }
}

module.exports = {
  isEnabled, phoneKey, cpKey, nameKey, matchTwins, targetFromLegacy, pathTo, mirrorPlan,
  planLinks, openLinks, linkPass, mirrorPass, applyMirror, twinsPass, insertLink, lightdataHas, unlink,
  stampDates, outForDeliveryAt,
  DEFAULT_LOOKBACK_DAYS,
};
