// Orden sugerido de las paradas de un reparto: el mismo algoritmo que usa la
// web en src/lib/routeOrder.ts (planOrder), acá para el ruteador del chofer.
// Vecino más cercano desde el inicio y después mejoras locales (2-opt y
// mover tramos de 1 a 3 paradas) hasta que ninguna acorta el total. El costo
// es asimétrico (manos únicas): las mejoras cuentan lo que cambia al
// recorrer un tramo al revés. Mismo resultado que la web para los mismos
// datos: si se cambia uno, cambiar los dos (tests/route-plan.test.js repite
// los casos de src/lib/routeOrder.test.ts).
//
// Inicio y fin son opcionales: sin fin, termina donde le quede más corto.
// Las paradas sin coordenadas van al final, en su orden, y se informan aparte.

const { inArgentina } = require("../utils/argentina");

const R_KM = 6371;
const rad = (x) => (x * Math.PI) / 180;

function haversineKm(a, b) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Un 0 es «el geocodificador no lo encontró»; fuera de la Argentina, un dato roto.
const hasCoords = (p) => !!p && p.lat !== 0 && p.lng !== 0 && inArgentina(p.lat, p.lng);

// cost(from, to): from/to son índices de `items`, o "start" / "end".
// Sin cost, distancia en línea recta.
function planOrder(items, start = null, end = null, cost = null) {
  const located = [];
  const missing = [];
  items.forEach((p, i) => (hasCoords(p) ? located : missing).push(i));
  const pts = located.map((i) => items[i]);
  const n = pts.length;
  if (n === 0) return { order: missing, missing, total: 0 };

  // Nodos 0..n-1 las paradas, n el inicio, n+1 el fin.
  const S = n, E = n + 1;
  const nodes = [...pts, start, end];
  const nodeId = (k) => (k === S ? "start" : k === E ? "end" : located[k]);
  const D = nodes.map((a, i) => nodes.map((b, j) => (!a || !b || i === j ? 0 : cost ? cost(nodeId(i), nodeId(j)) : haversineKm(a, b))));
  const d = (a, b) => D[a][b];

  // Sin inicio, arranca por la parada más lejana al fin (si lo hay).
  const seq = [];
  const used = new Array(n).fill(false);
  let cur = start ? S : -1;
  if (cur === -1) {
    let first = 0;
    if (end) for (let i = 1; i < n; i++) if (d(i, E) > d(first, E)) first = i;
    seq.push(first); used[first] = true; cur = first;
  }
  while (seq.length < n) {
    let best = -1;
    for (let i = 0; i < n; i++) if (!used[i] && (best === -1 || d(cur, i) < d(cur, best))) best = i;
    seq.push(best); used[best] = true; cur = best;
  }

  const prev = (k) => (k === 0 ? (start ? S : -1) : seq[k - 1]);
  const next = (k) => (k === n - 1 ? (end ? E : -1) : seq[k + 1]);
  const dd = (a, b) => (a === -1 || b === -1 ? 0 : d(a, b));
  const EPS = 1e-9;

  for (let round = 0; round < 50; round++) {
    let improved = false;

    // 2-opt: dar vuelta seq[i..j]; inner = lo que cambia recorrerlo al revés.
    for (let i = 0; i < n - 1; i++) {
      let inner = 0;
      for (let j = i + 1; j < n; j++) {
        inner += d(seq[j], seq[j - 1]) - d(seq[j - 1], seq[j]);
        const a = prev(i), b = seq[i], c = seq[j], e = next(j);
        const delta = dd(a, c) + dd(b, e) - dd(a, b) - dd(c, e) + inner;
        if (delta < -EPS) {
          for (let x = i, y = j; x < y; x++, y--) [seq[x], seq[y]] = [seq[y], seq[x]];
          improved = true;
          inner = 0;
          for (let x = i + 1; x <= j; x++) inner += d(seq[x], seq[x - 1]) - d(seq[x - 1], seq[x]);
        }
      }
    }

    // Or-opt: mover un tramo de 1 a 3 paradas (derecho o al revés).
    for (let len = 1; len <= 3; len++) {
      for (let i = 0; i + len <= n; i++) {
        const segFirst = seq[i], segLast = seq[i + len - 1];
        const a = prev(i), e = next(i + len - 1);
        const removeGain = dd(a, segFirst) + dd(segLast, e) - dd(a, e);
        let revInner = 0;
        for (let x = i + 1; x < i + len; x++) revInner += d(seq[x], seq[x - 1]) - d(seq[x - 1], seq[x]);
        const rest = [...seq.slice(0, i), ...seq.slice(i + len)];
        const restPrev = (k) => (k === 0 ? (start ? S : -1) : rest[k - 1]);
        let bestDelta = -EPS, bestPos = -1, bestRev = false;
        for (let k = 0; k <= rest.length; k++) {
          if (k === i) continue;
          const p = restPrev(k), q = k === rest.length ? (end ? E : -1) : rest[k];
          const base = dd(p, q);
          const fwd = dd(p, segFirst) + dd(segLast, q) - base - removeGain;
          const rev = dd(p, segLast) + dd(segFirst, q) - base - removeGain + revInner;
          if (fwd < bestDelta) { bestDelta = fwd; bestPos = k; bestRev = false; }
          if (len > 1 && rev < bestDelta) { bestDelta = rev; bestPos = k; bestRev = true; }
        }
        if (bestPos !== -1) {
          const seg = seq.slice(i, i + len);
          if (bestRev) seg.reverse();
          const nuevo = [...rest.slice(0, bestPos), ...seg, ...rest.slice(bestPos)];
          for (let k = 0; k < n; k++) seq[k] = nuevo[k];
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  const path = [...(start ? [S] : []), ...seq, ...(end ? [E] : [])];
  let total = 0;
  for (let k = 1; k < path.length; k++) total += d(path[k - 1], path[k]);
  return { order: [...seq.map((k) => located[k]), ...missing], missing, total };
}

module.exports = { planOrder, haversineKm, hasCoords };
