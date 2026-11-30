// Plan de un chofer con Turbos: en qué orden visita las paradas y a qué hora
// llega a cada una. Sirve para decidir si un Turbo nuevo le entra sin
// atrasar lo que ya aceptó (al ofrecer, al aceptar y en la asignación a mano)
// y para avisar «en riesgo» con el chofer en la calle. Puro, sin base: los
// tiempos de viaje llegan en una matriz (la arma turboGroupService, con
// Valhalla o en línea recta).
//
// Una parada del plan: { kind: "PICKUP" | "DROPOFF", p (índice del punto en
// la matriz), group (de qué grupo es), store_id, route_ids (retiro: los
// Turbos que junta), route_id y deadline (entrega: el fin de la franja) }.
// El punto 0 de la matriz es la partida del chofer.

const MIN = 60_000;

// Hora de llegada a cada parada, en orden: viaje desde la anterior más los
// minutos fijos de cada parada (retiro o entrega).
function arrivals(start, stops, seconds, { pickupMinutes = 10, dropoffMinutes = 5 } = {}) {
  let t = start.at.getTime();
  let prev = 0;
  return stops.map((s) => {
    t += (Number(seconds(prev, s.p)) || 0) * 1000;
    const at = new Date(t);
    t += (s.kind === "PICKUP" ? pickupMinutes : dropoffMinutes) * MIN;
    prev = s.p;
    return at;
  });
}

// Cada parada con su llegada y, las entregas, su holgura en minutos contra el
// fin de la franja menos el margen (negativa = llega tarde). `end`: cuándo
// termina la última.
function evaluate(start, stops, seconds, cfg = {}) {
  const margin = (cfg.marginMinutes ?? 10) * MIN;
  const at = arrivals(start, stops, seconds, cfg);
  const out = stops.map((s, i) => {
    const r = { ...s, eta: at[i] };
    if (s.kind === "DROPOFF" && s.deadline) r.slack_minutes = Math.floor((new Date(s.deadline).getTime() - margin - at[i].getTime()) / MIN);
    return r;
  });
  const last = out.length ? out[out.length - 1] : null;
  const end = last ? new Date(last.eta.getTime() + (last.kind === "PICKUP" ? cfg.pickupMinutes ?? 10 : cfg.dropoffMinutes ?? 5) * MIN) : start.at;
  return { stops: out, end };
}

// La peor holgura del plan (null sin entregas).
function worstSlack(evaluated) {
  const slacks = evaluated.stops.filter((s) => s.slack_minutes != null).map((s) => s.slack_minutes);
  return slacks.length ? Math.min(...slacks) : null;
}

// Un plan nuevo es válido si ninguna entrega llega después del fin de su
// franja menos el margen. Una que ya venía atrasada en el plan de antes
// (`before`, por route_id) puede seguir atrasada, pero no más.
function feasible(evaluated, before = new Map()) {
  for (const s of evaluated.stops) {
    if (s.slack_minutes == null || s.slack_minutes >= 0) continue;
    const prior = before.get(s.route_id);
    if (prior == null || s.slack_minutes < prior) return false;
  }
  return true;
}

// Dónde se puede meter el retiro de un grupo nuevo: entre bloques de grupo
// (en «store», un grupo es su retiro y sus entregas seguidas) o en cualquier
// lugar (en «free», varias tiendas por grupo). Nunca antes de `fixed`: las
// paradas que el chofer ya está haciendo quedan primero.
function pickupPositions(stops, { mode = "store", fixed = 0 } = {}) {
  const out = [];
  for (let i = fixed; i <= stops.length; i++) {
    if (mode === "free" || i === 0 || i === stops.length || stops[i - 1].group !== stops[i].group) out.push(i);
  }
  return out;
}

// Prueba el Turbo nuevo en cada posición posible sin reordenar lo que había y
// devuelve la inserción válida que menos minutos agrega, o null si ninguna
// entra. `pickup`: el retiro nuevo, o null si se reusa uno abierto
// (`reuseIndex`, su lugar en `stops`); `dropoff`: la entrega nueva.
function bestInsertion(start, stops, seconds, { pickup = null, dropoff, reuseIndex = null }, cfg = {}) {
  const mode = cfg.mode ?? "store";
  const fixed = Math.min(cfg.fixed ?? 0, stops.length);
  const base = evaluate(start, stops, seconds, cfg);
  const before = new Map(base.stops.filter((s) => s.slack_minutes != null && s.slack_minutes < 0).map((s) => [s.route_id, s.slack_minutes]));
  const tries = [];
  if (pickup == null) {
    // Retiro abierto de la misma tienda: la entrega va después de él y, en
    // «store», dentro de su grupo.
    const g = stops[reuseIndex]?.group;
    for (let j = Math.max(reuseIndex + 1, fixed); j <= stops.length; j++) {
      if (mode === "store" && j > reuseIndex + 1 && stops[j - 1].group !== g) break;
      tries.push([...stops.slice(0, j), dropoff, ...stops.slice(j)]);
    }
  } else {
    for (const i of pickupPositions(stops, { mode, fixed })) {
      if (mode === "store") {
        tries.push([...stops.slice(0, i), pickup, dropoff, ...stops.slice(i)]);
        continue;
      }
      for (let j = i; j <= stops.length; j++) {
        tries.push([...stops.slice(0, i), pickup, ...stops.slice(i, j), dropoff, ...stops.slice(j)]);
      }
    }
  }
  let best = null;
  for (const seq of tries) {
    const ev = evaluate(start, seq, seconds, cfg);
    if (!feasible(ev, before)) continue;
    const added = Math.round((ev.end - base.end) / 1000);
    if (!best || added < best.added_seconds) best = { stops: ev.stops, end: ev.end, added_seconds: added, worst_slack_minutes: worstSlack(ev) };
  }
  return best;
}

// Mejora local del orden de las entregas (2-opt): da vuelta un tramo si así
// se termina antes y todas siguen llegando a tiempo. Las primeras `fixed`
// paradas (el retiro) no se tocan.
function improve(start, stops, seconds, cfg = {}) {
  let best = stops;
  let bestEv = evaluate(start, best, seconds, cfg);
  const fixed = cfg.fixed ?? 1;
  let changed = true;
  for (let pass = 0; changed && pass < 20; pass++) {
    changed = false;
    for (let i = fixed; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        if (cand.some((s, k) => s.kind === "PICKUP" && k >= fixed)) continue;
        const ev = evaluate(start, cand, seconds, cfg);
        if (ev.end < bestEv.end && feasible(ev)) { best = cand; bestEv = ev; changed = true; }
      }
    }
  }
  return bestEv;
}

// Lotes de una tienda con los Turbos que nadie tomó: arrancan en la tienda
// (`start`, la hora de salida más lo que tarda un chofer en llegar) y suman
// entregas por vencimiento mientras el plan entre y no pase el tope
// (`maxSize`). Una que no entra en el lote abierto empieza otro. Devuelve
// [{ stops, end }] (el retiro primero, con los route_ids del lote).
function buildLotes(start, pickup, dropoffs, seconds, cfg = {}, maxSize = 10) {
  const lotes = [];
  let cur = null;
  const sorted = [...dropoffs].sort((a, b) => new Date(a.deadline) - new Date(b.deadline) || a.route_id - b.route_id);
  for (const d of sorted) {
    if (cur && cur.stops.length - 1 < maxSize) {
      const withPickup = [{ ...cur.stops[0], route_ids: [...cur.stops[0].route_ids, d.route_id] }, ...cur.stops.slice(1)];
      const ins = bestInsertion(start, withPickup, seconds, { pickup: null, dropoff: d, reuseIndex: 0 }, { ...cfg, mode: "store", fixed: 0 });
      if (ins) { cur.stops = ins.stops; continue; }
    }
    cur = { stops: [{ ...pickup, route_ids: [d.route_id] }, d] };
    lotes.push(cur);
  }
  return lotes.map((l) => improve(start, l.stops, seconds, { ...cfg, fixed: 1 }));
}

// Tiempo de viaje en línea recta cuando Valhalla no responde: la distancia
// por 1,4 (las calles no son rectas) a una velocidad media.
function straightSeconds(points, speedKmh = 20) {
  const toRad = (x) => (Number(x) * Math.PI) / 180;
  const km = (a, b) => {
    const dLat = toRad(b.lat) - toRad(a.lat), dLng = toRad(b.lng) - toRad(a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
  };
  const speed = Number(speedKmh) > 0 ? Number(speedKmh) : 20;
  return points.map((a) => points.map((b) => Math.round(((km(a, b) * 1.4) / speed) * 3600)));
}

module.exports = { arrivals, evaluate, worstSlack, feasible, pickupPositions, bestInsertion, improve, buildLotes, straightSeconds };
