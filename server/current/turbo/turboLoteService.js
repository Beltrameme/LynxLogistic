// Lotes de los Turbos programados (etapa 3): a la hora de salida, los
// programados que nadie aceptó antes se juntan por tienda en lotes que entran
// en su franja (turboPlan.buildLotes) y se ofrecen enteros, primero al chofer
// de la tienda y después por anillos. Un lote se acepta completo o no se
// acepta. Si nadie lo toma en lote_split_minutes, se parte y cada Turbo se
// ofrece solo, con los anillos de siempre.
//
// Un lote es un grupo (turbo_groups.kind = 'LOTE') sin chofer, en OFFERING;
// cada Turbo tiene su oferta (route_offers.group_id = el lote). Mientras se
// ofrece entero, el tick no avanza sus Turbos uno por uno: lo hace advanceLotes.
// Candados: lote → recorridos (en orden de id) → despachos → chofer.

const rules = require("./turboRules");
const plan = require("./turboPlan");
const cfgSvc = require("./turboConfigService");
const groups = require("./turboGroupService");
const offerSvc = require("../routes/offerService");
const locations = require("../driver/locationService");

const { TurboError } = cfgSvc;
// Lo que tarda un chofer en llegar a la tienda desde que sale la oferta: el
// plan del lote arranca ahí.
const LOTE_LEAD_MINUTES = 15;

// turboDispatchService también usa este módulo: se pide al usarlo.
const svc = () => require("./turboDispatchService");
const nowOf = (deps) => (deps?.now instanceof Date ? deps.now : deps?.now ? new Date(deps.now) : new Date());
const hhmm = (d, tz) => { const p = rules.localParts(d, tz); return rules.fromMinutes(p.hour * 60 + p.minute); };
const noop = async () => {};
async function safeNotify(fn, ...args) {
  try { await (fn ?? noop)(...args); } catch (err) { console.error("[turbo] aviso falló:", err?.message ?? err); }
}

/* =========================
   Armar los lotes
   ========================= */

// Los programados de una tienda que salen ahora (`turbos`, de turbosWhere):
// lotes de 2 o más por turno, con el tope general del turno como tamaño
// máximo. Devuelve [{ route_ids, stops }] (los de 1 van sueltos).
async function formLotes(db, turbos, cfg, deps = {}) {
  const now = nowOf(deps);
  const out = [];
  const byShift = new Map();
  for (const t of turbos) {
    const s = rules.shiftOf(t.deadline_at, cfg.morning_until, deps.tz);
    if (!byShift.has(s)) byShift.set(s, []);
    byShift.get(s).push(t);
  }
  for (const [shift, list] of byShift) {
    if (list.length < 2) continue;
    const store = { lat: Number(list[0].store_lat), lng: Number(list[0].store_lng) };
    const points = [store, store, ...list.map((t) => (rules.hasCoords({ latitude: t.drop_lat, longitude: t.drop_lng }) ? { lat: Number(t.drop_lat), lng: Number(t.drop_lng) } : store))];
    const m = await groups.travel(points, cfg, { deps });
    const pickup = { kind: "PICKUP", key: `P:${list[0].store_id}`, group: "lote", store_id: list[0].store_id, p: 1, route_ids: [] };
    const dropoffs = list.map((t, i) => ({ kind: "DROPOFF", key: `D:${t.route_id}`, group: "lote", store_id: t.store_id, route_id: t.route_id, p: i + 2, deadline: t.deadline_at, window_start: t.window_start_at }));
    const start = { at: new Date(now.getTime() + LOTE_LEAD_MINUTES * 60_000) };
    const maxSize = shift === "morning" ? cfg.max_turbos_morning : cfg.max_turbos_other;
    for (const l of plan.buildLotes(start, pickup, dropoffs, m.seconds, groups.planCfg(cfg), maxSize)) {
      if (l.stops.length - 1 >= 2) out.push({ route_ids: l.stops[0].route_ids, stops: l.stops, estimated: m.estimated, shift });
    }
  }
  return out;
}

// Crea el lote (grupo sin chofer), le pasa sus Turbos y lo ofrece. Los
// despachos ya están en OFFERING y los recorridos trabados (activateScheduled).
async function createLote(db, lote, { storeId, day }, deps = {}) {
  const now = nowOf(deps);
  const { rows } = await db.query(
    `INSERT INTO public.turbo_groups (driver_id, scheduled_date, store_id, kind, status, plan, plan_at, created_at, updated_at)
     VALUES (NULL, $1, $2, 'LOTE', 'OFFERING', $3::jsonb, $4, $4, $4) RETURNING id::int AS id`,
    [day, storeId, JSON.stringify({ order: lote.stops.map((s) => s.key), estimated: !!lote.estimated, at: now, stops: lote.stops.map((s) => ({ kind: s.kind, key: s.key, store_id: s.store_id ?? null, route_id: s.route_id ?? null, route_ids: s.route_ids ?? null, eta: s.eta ?? null, deadline: s.deadline ?? null, slack_minutes: s.slack_minutes ?? null })) }), now]
  );
  const groupId = rows[0].id;
  await db.query(`UPDATE public.routes SET turbo_group_id = $2, updated_at = NOW() WHERE id = ANY($1::bigint[])`, [lote.route_ids, groupId]);
  await offerLote(db, groupId, deps);
  return groupId;
}

/* =========================
   Ofrecer el lote
   ========================= */

async function loteOf(db, groupId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, driver_id::int AS driver_id, store_id::int AS store_id, to_char(scheduled_date, 'YYYY-MM-DD') AS day,
            kind, status, offered_at, lote_ring, plan
       FROM public.turbo_groups WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [groupId]
  );
  return rows[0] ?? null;
}
// Los Turbos que siguen en el lote: recorrido sin chofer y despacho en oferta.
async function loteRoutes(db, groupId, { lock = false } = {}) {
  const { rows } = await db.query(
    `SELECT r.id::int AS route_id, r.status AS route_status, td.status AS dispatch_status, td.delivery_id::int AS delivery_id, td.deadline_at, td.ring
       FROM public.routes r JOIN public.turbo_dispatches td ON td.route_id = r.id
      WHERE r.turbo_group_id = $1 ORDER BY r.id ${lock ? "FOR UPDATE OF r" : ""}`,
    [groupId]
  );
  return rows;
}

// Un anillo más del lote: el chofer de la tienda (de a uno, como siempre) y
// después los anillos de búsqueda. Solo choferes sin Turbos abiertos hoy y
// con lugar para el lote entero en su turno. Sin nadie, se parte.
async function offerLote(db, groupId, deps = {}) {
  const now = nowOf(deps);
  const cfg = await cfgSvc.getConfig(db);
  const lote = await loteOf(db, groupId);
  const routes = await loteRoutes(db, groupId);
  if (routes.length < 2) return splitLote(db, groupId, deps, "quedó un solo Turbo");
  const shift = rules.shiftOf(routes[0].deadline_at, cfg.morning_until, deps.tz);
  const today = rules.localDateString(now, deps.tz);
  const target = await svc().pickupTarget(db, routes[0].route_id);
  const already = new Set((await db.query(`SELECT DISTINCT driver_id::int AS d FROM public.route_offers WHERE group_id = $1`, [groupId])).rows.map((r) => r.d));
  const eligible = (await svc().eligibleDrivers(db, { today }))
    .filter((e) => !(e.open_deadlines ?? []).length && rules.capFor(e, cfg, shift) >= routes.length);
  const byDriver = new Map(eligible.map((e) => [e.driver_id, e]));
  const positions = await locations.lastPositions(db, { activeMinutes: cfg.position_max_age_minutes });
  const candidates = positions.filter((p) => byDriver.has(p.driver_id));

  let ring = lote.lote_ring;
  let ranked = [];
  let source = "LOTE";
  // Anillo 0: el chofer asignado a la tienda.
  if (ring === 0 && target) {
    const pick = rules.pickStoreDriver(await svc().storeDriversOf(db, target.store_id), candidates, target, { radiusKm: cfg.store_driver_radius_km, exclude: already });
    if (pick) ranked = [pick];
    ring = 1;
  }
  while (!ranked.length && target && ring <= cfg.rings.length) {
    const r = cfg.rings[ring - 1];
    ranked = rules.rankCandidates(candidates, target, { ringSize: r.ring_size, exclude: already, maxKm: r.radius_km });
    ring++;
  }
  if (!ranked.length) return splitLote(db, groupId, deps, "nadie disponible para el lote entero");

  const seconds = ring <= 1 ? cfgSvc.offerTimeoutSeconds(cfg, "STORE") : cfgSvc.offerTimeoutSeconds(cfg, "NEAREST", Math.max(0, ring - 2));
  const expiresAt = new Date(now.getTime() + seconds * 1000);
  for (const c of ranked) {
    for (const r of routes) {
      await db.query(
        `INSERT INTO public.route_offers (route_id, driver_id, ring, distance_km, offered_at, expires_at, source, search_ring, group_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8)
         ON CONFLICT (route_id, driver_id) DO UPDATE
            SET ring = EXCLUDED.ring, distance_km = EXCLUDED.distance_km, offered_at = EXCLUDED.offered_at, expires_at = EXCLUDED.expires_at,
                response = NULL, responded_at = NULL, source = EXCLUDED.source, search_ring = NULL, group_id = EXCLUDED.group_id`,
        [r.route_id, c.driver_id, r.ring + 1, c.distance_km, now, expiresAt, source, groupId]
      );
    }
  }
  await db.query(`UPDATE public.turbo_dispatches SET ring = ring + 1, updated_at = $2 WHERE route_id = ANY($1::bigint[])`, [routes.map((r) => r.route_id), now]);
  await db.query(
    `UPDATE public.turbo_groups SET status = 'OFFERING', lote_ring = $2, offered_at = COALESCE(offered_at, $3), updated_at = $3 WHERE id = $1`,
    [groupId, ring, now]
  );
  const primera = routes.reduce((a, r) => (new Date(r.deadline_at) < new Date(a.deadline_at) ? r : a), routes[0]);
  for (const c of ranked) {
    await safeNotify(deps.notify, byDriver.get(c.driver_id).user_id, {
      type: "TURBO_OFFER", recipient: "DRIVER", title: `Lote de ${routes.length} Turbos`,
      body: `${target?.store_name ?? "Tienda"}: ${routes.length} entregas, un solo retiro, ${c.distance_km} km. La primera antes de ${hhmm(primera.deadline_at, deps.tz)}. Se acepta entero.`,
      data: { groupId, routeId: routes[0].route_id, lote: true, turbos: routes.length, storeName: target?.store_name ?? null, distance_km: c.distance_km, expires_at: expiresAt },
    });
  }
  return { group_id: groupId, offered: ranked.map((c) => c.driver_id), expires_at: expiresAt };
}

// Parte el lote: cada Turbo que sigue en oferta vuelve a empezar solo, con
// los anillos de siempre (offerNextRing). El lote queda SPLIT, como historia.
async function splitLote(db, groupId, deps = {}, motivo = "nadie lo tomó") {
  const now = nowOf(deps);
  const routes = await loteRoutes(db, groupId);
  await db.query(`UPDATE public.turbo_groups SET status = 'SPLIT', updated_at = $2 WHERE id = $1`, [groupId, now]);
  await db.query(`UPDATE public.routes SET turbo_group_id = NULL, updated_at = NOW() WHERE turbo_group_id = $1`, [groupId]);
  // Un ciclo de ofertas nuevo: el que no quiso el lote entero puede querer uno.
  await db.query(`DELETE FROM public.route_offers WHERE group_id = $1`, [groupId]);
  const offered = [];
  for (const r of routes) {
    if (r.route_status !== "PLANNED" || r.dispatch_status !== "OFFERING") continue;
    await db.query(`UPDATE public.turbo_dispatches SET ring = 0, nearest_ring = 0, updated_at = $2 WHERE route_id = $1`, [r.route_id, now]);
    const o = await svc().offerNextRing(db, r.route_id, deps);
    offered.push({ route_id: r.route_id, offers: o.offers?.length ?? 0 });
  }
  return { group_id: groupId, split: true, motivo, routes: offered };
}

/* =========================
   El chofer contesta
   ========================= */

// Acepta el lote entero o nada: con el lote trabado, cada Turbo con su oferta
// viva para este chofer, y el tope de su turno con lugar para todos.
async function acceptLote(db, groupId, driverId, deps = {}) {
  const now = nowOf(deps);
  const lote = await loteOf(db, groupId, { lock: true });
  if (!lote || lote.kind !== "LOTE") throw new TurboError("ese lote no existe", 404, "NOT_FOUND");
  if (lote.driver_id === Number(driverId)) return { group: await groups.groupDetail(db, groupId), already: true };
  if (lote.driver_id) throw new TurboError("ya lo tomó otro chofer", 409, "TAKEN");
  if (lote.status !== "OFFERING") throw new TurboError("el lote ya no está en oferta: sus Turbos se ofrecen de a uno", 409, "NOT_OFFERING");
  const routes = await loteRoutes(db, groupId, { lock: true });
  const offers = (await db.query(
    `SELECT route_id::int AS route_id, response, expires_at FROM public.route_offers WHERE group_id = $1 AND driver_id = $2`,
    [groupId, driverId]
  )).rows;
  const mine = new Map(offers.map((o) => [o.route_id, o]));
  for (const r of routes) {
    const o = mine.get(r.route_id);
    if (!o) throw new TurboError("este lote no te fue ofrecido", 409, "NOT_OFFERED");
    if (o.response === "SUPERSEDED") throw new TurboError("ya lo tomó otro chofer", 409, "TAKEN");
    if (o.response || new Date(o.expires_at) < now) throw new TurboError("la oferta del lote venció", 409, "EXPIRED");
    if (r.route_status !== "PLANNED" || r.dispatch_status !== "OFFERING") throw new TurboError("el lote cambió mientras lo mirabas: volvé a las ofertas", 409, "CHANGED");
    const closed = svc().notDispatchable(await svc().deliveryState(db, r.delivery_id));
    if (closed) throw new TurboError(`un Turbo del lote ya no está para retirar (${closed}): volvé a las ofertas`, 409, "CHANGED");
  }
  const cfg = await cfgSvc.getConfig(db);
  const driver = await groups.lockDriver(db, driverId);
  const shift = rules.shiftOf(routes[0].deadline_at, cfg.morning_until, deps.tz);
  const mineToday = await groups.openTurbosOf(db, driverId, rules.localDateString(now, deps.tz));
  const load = groups.loadIn(mineToday, shift, cfg, deps.tz);
  const cap = rules.capFor(driver, cfg, shift);
  if (load + routes.length > cap) throw new TurboError(`el lote tiene ${routes.length} Turbos y ya llevás ${load} (el tope es ${cap})`, 409, "CAP_REACHED");
  for (const r of routes) {
    await offerSvc.takeOffer(db, r.route_id, driverId, {
      now, actor: deps.actor ?? "turbo-auto", notOfferedText: "este lote no te fue ofrecido",
      makeError: (message, status, code) => new TurboError(message, status, code),
    });
    await db.query(`UPDATE public.turbo_dispatches SET status = 'ASSIGNED', updated_at = $2 WHERE route_id = $1`, [r.route_id, now]);
  }
  await db.query(`UPDATE public.turbo_groups SET driver_id = $2, status = 'OPEN', updated_at = $3 WHERE id = $1`, [groupId, driverId, now]);
  // El plan del lote, ahora desde donde está el chofer.
  const p = await groups.currentPlan(db, driverId, { ...deps, cfg });
  await groups.savePlans(db, p.stops, { estimated: p.estimated, now });
  return { group: await groups.groupDetail(db, groupId) };
}

async function declineLote(db, groupId, driverId, deps = {}) {
  const now = nowOf(deps);
  const lote = await loteOf(db, groupId, { lock: true });
  if (!lote || lote.kind !== "LOTE") throw new TurboError("ese lote no existe", 404, "NOT_FOUND");
  const upd = await db.query(
    `UPDATE public.route_offers SET response = 'DECLINED', responded_at = $3 WHERE group_id = $1 AND driver_id = $2 AND response IS NULL RETURNING route_id`,
    [groupId, driverId, now]
  );
  if (!upd.rows.length) throw new TurboError("no tenés una oferta pendiente de este lote", 409, "NOT_OFFERED");
  if (lote.status !== "OFFERING" || lote.driver_id) return { group_id: groupId, advanced: false };
  return advanceLote(db, lote, deps);
}

/* =========================
   Ciclo periódico
   ========================= */

// Un lote en oferta: saca los Turbos que ya no se pueden ofrecer (los cierra
// el barrido de siempre), lo parte si pasó lote_split_minutes o si quedó uno,
// y si el anillo se vació sin respuesta, ofrece al siguiente.
async function advanceLote(db, lote, deps = {}) {
  const now = nowOf(deps);
  const cfg = await cfgSvc.getConfig(db);
  const routes = await loteRoutes(db, lote.id, { lock: true });
  const out = [];
  for (const r of routes) {
    const closed = r.route_status !== "PLANNED" || r.dispatch_status !== "OFFERING" || svc().notDispatchable(await svc().deliveryState(db, r.delivery_id));
    if (closed) {
      await db.query(`UPDATE public.routes SET turbo_group_id = NULL, updated_at = NOW() WHERE id = $1`, [r.route_id]);
      await db.query(`UPDATE public.route_offers SET response = 'SUPERSEDED', responded_at = $2 WHERE route_id = $1 AND group_id = $3 AND response IS NULL`, [r.route_id, now, lote.id]);
    } else out.push(r);
  }
  if (out.length < 2) return splitLote(db, lote.id, deps, "quedó un solo Turbo");
  if (lote.offered_at && now - new Date(lote.offered_at) >= (Number(cfg.lote_split_minutes) || 10) * 60_000) {
    return splitLote(db, lote.id, deps, "nadie lo tomó a tiempo");
  }
  await db.query(
    `UPDATE public.route_offers SET response = 'EXPIRED', responded_at = $2 WHERE group_id = $1 AND response IS NULL AND expires_at < $2`,
    [lote.id, now]
  );
  const live = await db.query(`SELECT 1 FROM public.route_offers WHERE group_id = $1 AND response IS NULL LIMIT 1`, [lote.id]);
  if (live.rows.length) return { group_id: lote.id, advanced: false };
  return { ...(await offerLote(db, lote.id, deps)), advanced: true };
}

async function advanceLotes(db, deps = {}) {
  const out = { lotes: 0, split: 0, errors: 0 };
  const scope = Array.isArray(deps.onlyRouteIds) ? deps.onlyRouteIds.map(Number) : null;
  const { rows } = await db.query(
    `SELECT g.id::int AS id FROM public.turbo_groups g
      WHERE g.kind = 'LOTE' AND g.status = 'OFFERING' AND g.driver_id IS NULL
        AND ($1::bigint[] IS NULL OR EXISTS (SELECT 1 FROM public.routes r WHERE r.turbo_group_id = g.id AND r.id = ANY($1::bigint[])))
      ORDER BY g.id`,
    [scope]
  );
  for (const { id } of rows) {
    const sp = `turbol_${id}`;
    await db.query(`SAVEPOINT ${sp}`);
    try {
      const lote = (await db.query(
        `SELECT id::int AS id, driver_id::int AS driver_id, status, offered_at, lote_ring FROM public.turbo_groups WHERE id = $1 FOR UPDATE SKIP LOCKED`, [id]
      )).rows[0];
      if (lote && lote.status === "OFFERING" && !lote.driver_id) {
        const r = await advanceLote(db, lote, deps);
        out.lotes++;
        if (r?.split) out.split++;
      }
      await db.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      out.errors++;
      try { await db.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch {}
      console.error(`[turbo] lote ${id}:`, err?.message ?? err);
    }
  }
  return out;
}

module.exports = { formLotes, createLote, offerLote, splitLote, acceptLote, declineLote, advanceLote, advanceLotes, LOTE_LEAD_MINUTES };
