// Polígonos de zona: la geometría, sin base y sin PostGIS.
//
// Un polígono es un anillo de vértices [lat, lng] (el orden de Leaflet), sin
// repetir el primero al final. Las cuentas se hacen en el plano lat/lng: a la
// escala de una ciudad la deformación no cambia qué punto cae adentro.
//
//   · Un punto en el borde cuenta como adentro.
//   · Dos polígonos que solo comparten borde (los vértices pegados con el
//     imán del mapa) NO se superponen; si una parte del área es común, sí.

const MAX_VERTICES = 500;
const EPS = 1e-9; // ~0,1 mm: absorbe el redondeo de un vértice pegado a un borde

class PolygonError extends Error {
  constructor(message) {
    super(message);
    this.name = "PolygonError";
    this.statusCode = 400;
  }
}

const isNum = (n) => typeof n === "number" && Number.isFinite(n);

// Una coordenada como número. Acepta texto («-34,59» con coma decimal, que es
// como las guarda legacy.envios de LightData, o con espacios). Vacío, 0 o
// basura = sin dato (null).
function toCoord(v) {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(String(v).trim().replace(",", "."));
  return Number.isFinite(n) && n !== 0 && String(v).trim() !== "" ? n : null;
}

// [lat, lng] numéricos si sirven para ubicar un envío (en rango y no el 0,0
// que dejan algunos orígenes cuando no tienen el dato); si no, null. Quien
// necesite los números usa esto, no Number(): así la coma decimal no se pierde.
function toPoint(lat, lng) {
  const a = toCoord(lat);
  const b = toCoord(lng);
  if (a == null || b == null || Math.abs(a) > 90 || Math.abs(b) > 180) return null;
  return [a, b];
}

const validPoint = (lat, lng) => toPoint(lat, lng) !== null;

const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
// Distancia (en grados) de p a la recta a→b, con signo. Las tolerancias se
// comparan contra distancias, no contra el producto cruz: el producto escala
// con el largo del lado y con lados cortos (polígonos dibujados con muchos
// puntos) todo quedaba «sobre el borde» y no se detectaban superposiciones.
function lineDist(a, b, p) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len === 0 ? Math.hypot(p[0] - a[0], p[1] - a[1]) : cross(a, b, p) / len;
}

function area2(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [a, b] = [ring[i], ring[(i + 1) % ring.length]];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s;
}

function onSegment(p, a, b) {
  if (Math.abs(lineDist(a, b, p)) > EPS) return false;
  return p[0] >= Math.min(a[0], b[0]) - EPS && p[0] <= Math.max(a[0], b[0]) + EPS
      && p[1] >= Math.min(a[1], b[1]) - EPS && p[1] <= Math.max(a[1], b[1]) + EPS;
}

// Cruce «de verdad»: cada segmento pasa de un lado al otro del otro. Tocarse
// en un extremo o correr pegados no cuenta.
function properCross(a, b, c, d) {
  const d1 = lineDist(c, d, a);
  const d2 = lineDist(c, d, b);
  const d3 = lineDist(a, b, c);
  const d4 = lineDist(a, b, d);
  return ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS))
      && ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS));
}

function bbox(ring) {
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const [lat, lng] of ring) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  return { minLat, maxLat, minLng, maxLng };
}

// Valida y limpia lo que llega del panel. Devuelve el anillo listo para guardar.
function normalizeRing(input, label = "el polígono") {
  if (!Array.isArray(input)) throw new PolygonError(`${label} tiene que ser una lista de puntos [lat, lng]`);
  const ring = [];
  for (const p of input) {
    const lat = Array.isArray(p) ? p[0] : p?.lat;
    const lng = Array.isArray(p) ? p[1] : p?.lng;
    if (!isNum(lat) || !isNum(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new PolygonError(`${label} tiene un punto inválido`);
    }
    const prev = ring[ring.length - 1];
    if (prev && prev[0] === lat && prev[1] === lng) continue;
    ring.push([lat, lng]);
  }
  if (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) ring.pop();
  if (ring.length < 3) throw new PolygonError(`${label} necesita al menos 3 puntos distintos`);
  if (ring.length > MAX_VERTICES) throw new PolygonError(`${label} tiene demasiados puntos (máximo ${MAX_VERTICES})`);
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // lados vecinos por el cierre
      if (properCross(ring[i], ring[(i + 1) % n], ring[j], ring[(j + 1) % n])) {
        throw new PolygonError(`${label} se cruza consigo mismo: redibujalo sin que los lados se corten`);
      }
    }
  }
  if (Math.abs(area2(ring)) < EPS) throw new PolygonError(`${label} no encierra ninguna superficie`);
  return ring;
}

function onBoundary(lat, lng, ring) {
  const p = [lat, lng];
  for (let i = 0; i < ring.length; i++) if (onSegment(p, ring[i], ring[(i + 1) % ring.length])) return true;
  return false;
}

// Rayo hacia lng creciente: adentro si corta una cantidad impar de lados.
function strictlyInside(lat, lng, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ai, bi] = ring[i];
    const [aj, bj] = ring[j];
    if ((ai > lat) !== (aj > lat) && lng < ((bj - bi) * (lat - ai)) / (aj - ai) + bi) inside = !inside;
  }
  return inside;
}

function containsPoint(ring, lat, lng) {
  const b = bbox(ring);
  if (lat < b.minLat - EPS || lat > b.maxLat + EPS || lng < b.minLng - EPS || lng > b.maxLng + EPS) return false;
  return onBoundary(lat, lng, ring) || strictlyInside(lat, lng, ring);
}

const insideNotOnEdge = (p, ring) => !onBoundary(p[0], p[1], ring) && strictlyInside(p[0], p[1], ring);

// Dónde corta el lado p→q a los lados del otro anillo, como fracción de p→q.
function splits(p, q, other) {
  const ts = [0, 1];
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const len2 = dx * dx + dy * dy;
  for (let j = 0; j < other.length; j++) {
    const c = other[j];
    const d = other[(j + 1) % other.length];
    for (const v of [c, d]) if (onSegment(v, p, q)) ts.push(((v[0] - p[0]) * dx + (v[1] - p[1]) * dy) / len2);
    if (properCross(p, q, c, d)) {
      const ex = d[0] - c[0];
      const ey = d[1] - c[1];
      ts.push(((c[0] - p[0]) * ey - (c[1] - p[1]) * ex) / (dx * ey - dy * ex));
    }
  }
  return [...new Set(ts)].sort((x, y) => x - y);
}

// Si dos áreas se superponen, el borde de la parte común está hecho de
// pedazos de los lados de uno u otro: pegado a alguno de esos pedazos, de un
// lado, hay un punto que está adentro de los dos. Se prueba el medio de cada
// pedazo (los lados cortados donde los corta el otro), corrido un poco a
// cada lado.
function sharedInterior(a, b) {
  for (let i = 0; i < a.length; i++) {
    const p = a[i];
    const q = a[(i + 1) % a.length];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const nx = -(q[1] - p[1]) / len;
    const ny = (q[0] - p[0]) / len;
    const ts = splits(p, q, b);
    for (let k = 0; k + 1 < ts.length; k++) {
      const t = (ts[k] + ts[k + 1]) / 2;
      const delta = Math.min(1e-6, ((ts[k + 1] - ts[k]) * len) / 4);
      const m = [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
      for (const s of [1, -1]) {
        const probe = [m[0] + s * delta * nx, m[1] + s * delta * ny];
        if (insideNotOnEdge(probe, a) && insideNotOnEdge(probe, b)) return true;
      }
    }
  }
  return false;
}

function ringsOverlap(a, b) {
  const ba = bbox(a);
  const bb = bbox(b);
  if (ba.maxLat < bb.minLat - EPS || bb.maxLat < ba.minLat - EPS || ba.maxLng < bb.minLng - EPS || bb.maxLng < ba.minLng - EPS) return false;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (properCross(a[i], a[(i + 1) % a.length], b[j], b[(j + 1) % b.length])) return true;
    }
  }
  if (a.some((p) => insideNotOnEdge(p, b)) || b.some((p) => insideNotOnEdge(p, a))) return true;
  // Sin cruces ni vértices adentro quedan los casos de bordes pegados: se
  // tocan por afuera (no se superponen), o corren juntos con área común.
  return sharedInterior(a, b) || sharedInterior(b, a);
}

module.exports = {
  PolygonError, MAX_VERTICES,
  toCoord, toPoint, validPoint, normalizeRing, bbox, containsPoint, ringsOverlap,
};
