// Abstracción de geocodificación (locationIqClient + geocodeService), sin
// base de datos y sin salir a internet: fetch queda mockeado. Cubre el
// contrato propio de Lynx (nunca la respuesta cruda del proveedor) y que
// falta de API key / errores del proveedor no rompan silenciosamente.

const test = require("node:test");
const assert = require("node:assert/strict");

const locationIqClient = require("../current/delivery/geocoding/locationIqClient");
const geocodeService = require("../current/delivery/geocoding/geocodeService");

const fakeResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

async function withFetch(impl, fn) {
  const original = global.fetch;
  global.fetch = impl;
  try {
    return await fn();
  } finally {
    global.fetch = original;
  }
}

/* ---------- locationIqClient (HTTP mockeado) ---------- */

test("searchStructured: sin LOCATIONIQ_API_KEY no llega a llamar al proveedor", async () => {
  const prevKey = process.env.LOCATIONIQ_API_KEY;
  delete process.env.LOCATIONIQ_API_KEY;
  let called = false;
  try {
    await withFetch(
      async () => { called = true; return fakeResponse(200, []); },
      () => assert.rejects(() => locationIqClient.searchStructured({ street: "x" }), /LOCATIONIQ_API_KEY/)
    );
  } finally {
    if (prevKey !== undefined) process.env.LOCATIONIQ_API_KEY = prevKey; else delete process.env.LOCATIONIQ_API_KEY;
  }
  assert.equal(called, false);
});

test("searchStructured: arma parámetros estructurados (calle/CP/localidad/provincia por separado, no una sola cadena)", async () => {
  process.env.LOCATIONIQ_API_KEY = "test-key";
  let capturedUrl = null;
  await withFetch(
    async (url) => { capturedUrl = String(url); return fakeResponse(200, []); },
    () => locationIqClient.searchStructured({
      street: "San Martín 1250", postalcode: "1706", city: "Haedo", state: "Buenos Aires", country: "Argentina",
    })
  );
  assert.match(capturedUrl, /\/search\/structured\?/);
  const params = new URLSearchParams(capturedUrl.split("?")[1]);
  assert.equal(params.get("street"), "San Martín 1250");
  assert.equal(params.get("postalcode"), "1706");
  assert.equal(params.get("city"), "Haedo");
  assert.equal(params.get("state"), "Buenos Aires");
  assert.equal(params.get("country"), "Argentina");
  assert.equal(params.get("format"), "json");
  assert.equal(params.get("key"), "test-key");
});

test("searchStructured: 404 del proveedor (sin resultados) es lista vacía, no un error", async () => {
  process.env.LOCATIONIQ_API_KEY = "test-key";
  const out = await withFetch(
    async () => fakeResponse(404, { error: "Unable to geocode" }),
    () => locationIqClient.searchStructured({ street: "nada" })
  );
  assert.deepEqual(out, []);
});

test("searchStructured: un error real del proveedor se propaga como LocationIqError", async () => {
  process.env.LOCATIONIQ_API_KEY = "test-key";
  await withFetch(
    async () => fakeResponse(500, { error: "boom" }),
    () => assert.rejects(
      () => locationIqClient.searchStructured({ street: "x" }),
      (err) => {
        assert.ok(err instanceof locationIqClient.LocationIqError);
        assert.equal(err.statusCode, 502);
        return true;
      }
    )
  );
});

/* ---------- geocodeService (locationIqClient mockeado a nivel función) ---------- */

function withLocationIq(impl, fn) {
  const original = locationIqClient.searchStructured;
  locationIqClient.searchStructured = impl;
  return Promise.resolve(fn()).finally(() => { locationIqClient.searchStructured = original; });
}

test("searchAddress: sin dirección, CP ni localidad, error claro sin llamar al proveedor", async () => {
  let called = false;
  await withLocationIq(
    async () => { called = true; return []; },
    () => assert.rejects(() => geocodeService.searchAddress({}), /suficiente información/)
  );
  assert.equal(called, false);
});

test("searchAddress: normaliza un resultado crudo de LocationIQ al contrato propio de Lynx", async () => {
  const rawResult = {
    lat: "-34.6037",
    lon: "-58.3816",
    display_name: "San Martín 1250, Haedo, Buenos Aires, Argentina",
    place_id: 12345,
    importance: 0.62,
    class: "building",
    type: "house",
    osm_type: "way",
    osm_id: 999,
    matchquality: { matchcode: "exact", matchtype: "point", matchlevel: "building" },
    boundingbox: ["-34.61", "-34.60", "-58.39", "-58.38"],
    address: { house_number: "1250", road: "San Martín", city: "Haedo", postcode: "1706", state: "Buenos Aires" },
  };

  const out = await withLocationIq(
    async () => [rawResult],
    () => geocodeService.searchAddress({ direccion: "San Martín 1250", codigoPostal: "1706", localidad: "Haedo", provincia: "Buenos Aires" })
  );

  assert.equal(out.length, 1);
  const c = out[0];
  assert.equal(c.latitude, -34.6037);
  assert.equal(c.longitude, -58.3816);
  assert.equal(c.displayName, "San Martín 1250, Haedo, Buenos Aires, Argentina");
  assert.equal(c.address, "San Martín 1250");
  assert.equal(c.postalCode, "1706");
  assert.equal(c.locality, "Haedo");
  assert.equal(c.province, "Buenos Aires");

  // providerMetadata: solo lo que puede servir más adelante para confidence,
  // nunca la respuesta cruda completa del proveedor.
  assert.equal(c.providerMetadata.provider, "locationiq");
  assert.equal(c.providerMetadata.placeId, 12345);
  assert.equal(c.providerMetadata.importance, 0.62);
  assert.equal(c.providerMetadata.class, "building");
  assert.deepEqual(c.providerMetadata.matchQuality, { matchcode: "exact", matchtype: "point", matchlevel: "building" });
  assert.ok(!("lat" in c), "no filtra los nombres de campo crudos del proveedor");
  assert.ok(!("display_name" in c));

  // confidence ya viene calculada: la UI no recalcula nada, solo pinta.
  assert.equal(c.confidence.level, "high");
  assert.ok(Array.isArray(c.confidence.reasons) && c.confidence.reasons.length > 0);
});

test("searchAddress: sin resultados del proveedor, lista vacía (no error)", async () => {
  const out = await withLocationIq(async () => [], () => geocodeService.searchAddress({ direccion: "algo raro" }));
  assert.deepEqual(out, []);
});

test("searchAddress: un LocationIqError se traduce a GeocodeError con el mismo status", async () => {
  await withLocationIq(
    async () => { throw new locationIqClient.LocationIqError("el proveedor explotó", 502); },
    () => assert.rejects(
      () => geocodeService.searchAddress({ direccion: "algo" }),
      (err) => {
        assert.ok(err instanceof geocodeService.GeocodeError);
        assert.equal(err.statusCode, 502);
        assert.match(err.message, /explotó/);
        return true;
      }
    )
  );
});
