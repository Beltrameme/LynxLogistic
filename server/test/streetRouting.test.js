// Ruteo por calles contra un Valhalla falso: la forma de lo que se le pide,
// el header de la clave, los tramos de a 50 y los errores (validación, 400
// de Valhalla, caída, gateway saturado, respuesta incompleta y sin configurar).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const calls = [];
let mode = "ok";
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    calls.push({ path: req.url, key: req.headers["x-api-key"], body });
    if (mode === "down") { res.writeHead(502); return res.end("bad gateway"); }
    if (mode === "busy") { res.writeHead(429, { "Content-Type": "text/html" }); return res.end("<html>429 Too Many Requests</html>"); }
    if (mode === "toobig") { res.writeHead(413); return res.end(); }
    if (mode === "nosummary") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ trip: { legs: [{ shape: "x" }] } })); }
    if (mode === "unroutable") { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "No suitable edges near location" })); }
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/sources_to_targets") {
      const n = body.sources.length;
      return res.end(JSON.stringify({ sources_to_targets: body.sources.map((_, i) => body.targets.map((__, j) => (i === 1 && j === 2 ? { time: null, distance: null } : { time: (i + 1) * 10 + j + 0.4, distance: (i + j) * 1.23456 }))), n }));
    }
    if (req.url === "/route") {
      const legs = body.locations.slice(1).map((_, i) => ({ shape: `tramo${i}` }));
      return res.end(JSON.stringify({ trip: { legs, summary: { length: legs.length * 2, time: legs.length * 60 } } }));
    }
    res.writeHead(404); res.end();
  });
});

const svc = () => require("../current/routes/streetRoutingService");
const pts = (n) => Array.from({ length: n }, (_, i) => ({ lat: -34.6 + i * 0.001, lng: -58.4 }));

test.before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.VALHALLA_URL = `http://127.0.0.1:${server.address().port}/`;
  process.env.VALHALLA_API_KEY = "clave-de-prueba";
});
test.after(() => { server.close(); delete process.env.VALHALLA_URL; delete process.env.VALHALLA_API_KEY; });
test.beforeEach(() => { calls.length = 0; mode = "ok"; });

test("matriz: segundos enteros, km redondeados, null donde no hay camino, con la clave", async () => {
  const m = await svc().streetMatrix(pts(3));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/sources_to_targets");
  assert.equal(calls[0].key, "clave-de-prueba");
  assert.deepEqual(calls[0].body.sources[0], { lat: -34.6, lon: -58.4 });
  assert.equal(calls[0].body.costing, "auto");
  assert.deepEqual(m.seconds[0], [10, 11, 12]);
  assert.equal(m.seconds[1][2], null);
  assert.equal(m.km[1][2], null);
  assert.equal(m.km[2][2], 4.938);
});

test("trazado: 120 puntos van en 3 tramos de hasta 50 que comparten la unión", async () => {
  const r = await svc().streetShape(pts(120));
  const sizes = calls.map((c) => c.body.locations.length);
  assert.deepEqual(sizes, [50, 50, 22]);
  assert.deepEqual(calls[1].body.locations[0], { lat: calls[0].body.locations[49].lat, lon: -58.4, type: "break" });
  assert.equal(r.shapes.length, 119);
  assert.equal(r.km, 238);
  assert.equal(r.seconds, 119 * 60);
  assert.equal(calls[0].body.directions_type, "none");
});

test("valida los puntos antes de llamar a Valhalla", async () => {
  await assert.rejects(svc().streetMatrix([{ lat: -34.6, lng: -58.4 }]), { statusCode: 400 });
  await assert.rejects(svc().streetMatrix(pts(203)), { statusCode: 400, message: /200 paradas/ });
  await assert.rejects(svc().streetMatrix([{ lat: -34.6, lng: -58.4 }, { lat: 40.4, lng: -3.7 }]), { statusCode: 400, message: /punto 2/ });
  await assert.rejects(svc().streetShape("nada"), { statusCode: 400 });
  assert.equal(calls.length, 0);
});

test("un punto sin calle cerca es 422; Valhalla caído es 503", async () => {
  mode = "unroutable";
  await assert.rejects(svc().streetMatrix(pts(2)), { statusCode: 422, message: /No suitable edges/ });
  mode = "down";
  await assert.rejects(svc().streetShape(pts(2)), { statusCode: 503 });
});

test("sin VALHALLA_URL responde 503 y no sale a la red", async () => {
  const url = process.env.VALHALLA_URL;
  delete process.env.VALHALLA_URL;
  try {
    await assert.rejects(svc().streetMatrix(pts(2)), { statusCode: 503, message: /no está configurado/ });
  } finally { process.env.VALHALLA_URL = url; }
  assert.equal(calls.length, 0);
});

test("gateway saturado (429): 503 con un mensaje para reintentar, no «respondió 429»", async () => {
  mode = "busy";
  await assert.rejects(svc().streetMatrix(pts(2)), (err) => {
    assert.ok(err instanceof svc().StreetRoutingError);
    assert.equal(err.statusCode, 503);
    assert.match(err.message, /saturado, probá en unos segundos/);
    return true;
  });
});

test("cuerpo demasiado grande para el gateway (413): 422, demasiadas paradas", async () => {
  mode = "toobig";
  await assert.rejects(svc().streetShape(pts(3)), { statusCode: 422, message: /Demasiadas paradas/ });
});

test("un 200 sin trip.summary es un error del ruteo (503), no un TypeError (500)", async () => {
  mode = "nosummary";
  await assert.rejects(svc().streetShape(pts(2)), (err) => {
    assert.ok(err instanceof svc().StreetRoutingError, `llegó ${err?.name}: ${err?.message}`);
    assert.equal(err.statusCode, 503);
    return true;
  });
});

test("el recuadro de la Argentina es el mismo para el ruteo y el domicilio", () => {
  const { AR_BOUNDS } = require("../current/utils/argentina");
  const home = require("../current/driver/homeService");
  const corner = { lat: AR_BOUNDS.latMin, lng: AR_BOUNDS.lngMin };
  // Antes el domicilio cortaba en -55.5 y el ruteo en -56.
  assert.doesNotThrow(() => home.parseHome({ address: "Ushuaia sur", latitude: -55.8, longitude: -68 }));
  return svc().streetMatrix([corner, { lat: -55.8, lng: -68 }]).then(() => assert.equal(calls.length, 1));
});
