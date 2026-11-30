// LocationIQ colgado: la búsqueda corta a los LOCATIONIQ_TIMEOUT_MS con un
// LocationIqError (502), en vez de dejar el pedido esperando para siempre.
// Archivo aparte: el tope se lee al cargar el módulo.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.LOCATIONIQ_TIMEOUT_MS = "50";
process.env.LOCATIONIQ_API_KEY = "test-key";
const client = require("../current/delivery/geocoding/locationIqClient");

test("searchStructured: corta por tiempo y lo informa como error del geocoder", { timeout: 5000 }, async () => {
  const original = global.fetch;
  let signal = null;
  // Un proveedor que nunca contesta: solo termina si lo abortan.
  global.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
    signal = init.signal;
    if (!signal) return; // sin signal se queda colgado: vence el timeout del test
    signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")));
  });
  // El timer de AbortSignal.timeout no mantiene vivo el proceso (en el
  // servidor lo hace el puerto abierto): acá lo sostiene este, que vence solo
  // (sin el arreglo el pedido queda colgado y vence el timeout del test).
  const keepAlive = setTimeout(() => {}, 3000);
  try {
    const started = Date.now();
    await assert.rejects(client.searchStructured({ street: "Mitre 100" }), (err) => {
      assert.ok(err instanceof client.LocationIqError);
      assert.equal(err.statusCode, 502);
      assert.match(err.message, /No se pudo contactar al geocoder/);
      return true;
    });
    assert.ok(signal, "el pedido lleva un AbortSignal");
    assert.ok(Date.now() - started < 2000);
  } finally {
    clearTimeout(keepAlive);
    global.fetch = original;
  }
});
