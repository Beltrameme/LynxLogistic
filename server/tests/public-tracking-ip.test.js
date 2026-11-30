// Límite del seguimiento público: la IP sale de la DERECHA de
// X-Forwarded-For (lo que agregó nuestro proxy), no de la izquierda, que la
// pone el cliente (auditoría 28-nov-2026).

const test = require("node:test");
const assert = require("node:assert/strict");
const { clientIpFor } = require("../current/delivery/publicTrackingRateLimit");

const req = (xff, socket = "127.0.0.1") => ({ headers: xff == null ? {} : { "x-forwarded-for": xff }, socket: { remoteAddress: socket } });

test("un proxy (por defecto): la última dirección; lo que inventa el cliente a la izquierda no cuenta", () => {
  assert.equal(clientIpFor(req("200.1.1.1"), {}), "200.1.1.1");
  assert.equal(clientIpFor(req("6.6.6.6, 200.1.1.1"), {}), "200.1.1.1");
  assert.equal(clientIpFor(req("1.1.1.1, 2.2.2.2, 200.1.1.1"), {}), "200.1.1.1");
});

test("sin X-Forwarded-For o sin proxy: el socket", () => {
  assert.equal(clientIpFor(req(null, "10.0.0.9"), {}), "10.0.0.9");
  assert.equal(clientIpFor(req("6.6.6.6", "10.0.0.9"), { PUBLIC_TRACKING_PROXY_HOPS: "0" }), "10.0.0.9");
});

test("dos proxies: la penúltima", () => {
  assert.equal(clientIpFor(req("6.6.6.6, 200.1.1.1, 172.16.0.2"), { PUBLIC_TRACKING_PROXY_HOPS: "2" }), "200.1.1.1");
  assert.equal(clientIpFor(req("200.1.1.1"), { PUBLIC_TRACKING_PROXY_HOPS: "5" }), "200.1.1.1", "más saltos que direcciones: la más lejana");
});
