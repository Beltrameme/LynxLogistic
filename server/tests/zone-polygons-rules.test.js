// Geometría de los polígonos de zona (sin base).

const test = require("node:test");
const assert = require("node:assert/strict");
const g = require("../current/zones/polygon");

// Un rectángulo [lat, lng] de esquina a esquina.
const rect = (lat0, lng0, lat1, lng1) => [[lat0, lng0], [lat0, lng1], [lat1, lng1], [lat1, lng0]];

test("normalizeRing: limpia el cierre y los repetidos, acepta {lat,lng} y rechaza lo que no es un polígono", () => {
  assert.deepEqual(g.normalizeRing([[0, 0], [0, 1], [0, 1], [1, 1], [0, 0]]), [[0, 0], [0, 1], [1, 1]]);
  assert.deepEqual(g.normalizeRing([{ lat: -41, lng: -71 }, { lat: -41, lng: -70 }, { lat: -40, lng: -70 }]), [[-41, -71], [-41, -70], [-40, -70]]);
  assert.throws(() => g.normalizeRing([[0, 0], [1, 1]]), /al menos 3/);
  assert.throws(() => g.normalizeRing([[0, 0], [1, 1], [2, 2]]), /no encierra/);
  assert.throws(() => g.normalizeRing([[0, 0], [1, 1], [0, 1], [1, 0]]), /se cruza consigo mismo/);
  assert.throws(() => g.normalizeRing([[0, 0], [95, 1], [1, 1]]), /punto inválido/);
  assert.throws(() => g.normalizeRing([[0, 0], ["1", 1], [1, 1]]), /punto inválido/);
  assert.throws(() => g.normalizeRing("hola"), /lista de puntos/);
  assert.throws(() => g.normalizeRing(Array.from({ length: g.MAX_VERTICES + 1 }, (_, i) => [Math.cos(i), Math.sin(i)])), /demasiados/);
});

test("containsPoint: adentro, en el borde (cuenta) y afuera; también polígonos cóncavos", () => {
  const A = rect(0, 0, 2, 2);
  assert.equal(g.containsPoint(A, 1, 1), true);
  assert.equal(g.containsPoint(A, 2, 1), true, "en el borde cuenta como adentro");
  assert.equal(g.containsPoint(A, 0, 0), true, "en un vértice también");
  assert.equal(g.containsPoint(A, 3, 1), false);
  const L = [[0, 0], [0, 3], [1, 3], [1, 1], [3, 1], [3, 0]]; // forma de L
  assert.equal(g.containsPoint(L, 0.5, 2.5), true);
  assert.equal(g.containsPoint(L, 2, 2), false, "el hueco de la L queda afuera");
});

test("ringsOverlap: se pisan si comparten área; pegados por el borde o una esquina, no", () => {
  const A = rect(0, 0, 2, 2);
  assert.equal(g.ringsOverlap(A, rect(1, 1, 3, 3)), true, "cruzados");
  assert.equal(g.ringsOverlap(A, rect(0.5, 0.5, 1, 1)), true, "uno adentro del otro");
  assert.equal(g.ringsOverlap(A, rect(0, 0, 2, 2)), true, "el mismo contorno");
  assert.equal(g.ringsOverlap(A, rect(0, 0, 1, 1)), true, "adentro, tocando el borde");
  assert.equal(g.ringsOverlap(A, rect(1, 0, 3, 2)), true, "lados pegados con franja común");
  assert.equal(g.ringsOverlap(A, rect(2, 0, 4, 2)), false, "lado con lado");
  assert.equal(g.ringsOverlap(A, rect(2, 0.5, 4, 1.5)), false, "parte de un lado");
  assert.equal(g.ringsOverlap(A, rect(2, 2, 3, 3)), false, "una esquina");
  assert.equal(g.ringsOverlap(A, rect(5, 5, 6, 6)), false, "lejos");
  // un vértice pegado sobre el lado del vecino (como deja el imán del mapa)
  const B = [[2, 0], [2, 0.7 + 1e-15], [2, 2], [4, 1]];
  assert.equal(g.ringsOverlap(A, B), false);
});

test("validPoint: descarta lo vacío, el 0 y lo que está fuera de rango", () => {
  assert.equal(g.validPoint(-41.1, -71.3), true);
  assert.equal(g.validPoint("-41.1", "-71.3"), true, "numeric de Postgres llega como texto");
  assert.equal(g.validPoint(null, -71.3), false);
  assert.equal(g.validPoint(0, 0), false);
  assert.equal(g.validPoint(-41.1, 0), false);
  assert.equal(g.validPoint(-91, -71), false);
  assert.equal(g.validPoint("x", -71), false);
});

test("ringsOverlap: polígonos dibujados con lados cortos (muchos puntos) también se detectan", () => {
  const ngon = (n, r, c = [-34.6, -58.4]) => Array.from({ length: n }, (_, i) => [c[0] + r * Math.sin((2 * Math.PI * i) / n), c[1] + r * Math.cos((2 * Math.PI * i) / n)]);
  for (const [n, r] of [[40, 0.003], [500, 0.045], [8, 0.0005]]) {
    const a = ngon(n, r);
    assert.equal(g.ringsOverlap(a, a), true, `${n}-gono duplicado`);
    assert.equal(g.ringsOverlap(a, ngon(n, r / 2)), true, `${n}-gono con otro adentro`);
  }
  // Vecinos que comparten un borde en zigzag de lados cortos: no se pisan.
  const zig = Array.from({ length: 30 }, (_, i) => [-34.6 + i * 0.0002, -58.4 + (i % 2) * 0.00005]);
  const left = [...zig, [zig[zig.length - 1][0], -58.41], [zig[0][0], -58.41]];
  const right = [...zig, [zig[zig.length - 1][0], -58.39], [zig[0][0], -58.39]];
  assert.equal(g.ringsOverlap(left, right), false);
});

test("toPoint/toCoord: coma decimal y espacios de LightData; 0 y vacío son sin dato", () => {
  assert.deepEqual(g.toPoint("-34,59", " -58,42 "), [-34.59, -58.42]);
  assert.deepEqual(g.toPoint(-34.59, -58.42), [-34.59, -58.42]);
  assert.equal(g.toPoint("", "-58.4"), null);
  assert.equal(g.toPoint("0", "-58.4"), null);
  assert.equal(g.toPoint("abc", "-58.4"), null);
  assert.equal(g.toPoint(-95, -58.4), null);
});
