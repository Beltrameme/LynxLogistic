// Reglas puras de geolocalización (sin base de datos): normalización del
// código postal y la marca de «pendiente de geolocalización».

const test = require("node:test");
const assert = require("node:assert/strict");

const geo = require("../current/delivery/geoService");

test("normalizePostalCode: cuatro dígitos legibles, o nada", () => {
  const n = geo.normalizePostalCode;
  // lo que llega bien
  assert.equal(n("1704"), "1704");
  assert.equal(n(" 1704 "), "1704");
  assert.equal(n("1704\n"), "1704");
  assert.equal(n(1704), "1704");
  // CPA argentino, con y sin sufijo, en cualquier caja
  assert.equal(n("B1704ABC"), "1704");
  assert.equal(n("b1704abc"), "1704");
  assert.equal(n("C1425"), "1425");
  assert.equal(n("B 1704 ABC"), "1704");
  // store_data.codigo_postal es numeric(4,0): 704 es el CP 0704
  assert.equal(n(704), "0704");
  assert.equal(n("704"), "0704");
  // texto libre con una sola tanda de cuatro dígitos
  assert.equal(n("1704 CABA"), "1704");
  assert.equal(n("CP 1704"), "1704");
  // lo que no se puede leer sin inventar
  assert.equal(n(null), null);
  assert.equal(n(undefined), null);
  assert.equal(n(""), null);
  assert.equal(n("   "), null);
  assert.equal(n("XXXXXXX"), null, "el CP enmascarado de Mercado Libre");
  assert.equal(n("12345"), null, "cinco dígitos: no se recorta a mano");
  assert.equal(n("1704/1705"), null, "dos candidatos: ambiguo");
  assert.equal(n("0000"), null);
  assert.equal(n(0), null);
});

test("evaluateGeo: pendiente es «no sé dónde va», no «falta el CP en el catálogo»", () => {
  const ok = { direccion: "Av. Siempre Viva 742", codigo_postal: "1704", delivery_latitude: -34.65, delivery_longitude: -58.62 };
  assert.equal(geo.evaluateGeo(ok).status, "resolved");
  assert.deepEqual(geo.evaluateGeo(ok).reasons, []);

  // dirección protegida de Mercado Libre: sin coordenadas y con CP enmascarado
  const protegido = { direccion: "", codigo_postal: "XXXXXXX", delivery_latitude: 0, delivery_longitude: 0 };
  const p = geo.evaluateGeo(protegido);
  assert.equal(p.status, "pending");
  assert.deepEqual(p.reasons.sort(), ["address", "coords", "postal"]);

  assert.deepEqual(geo.evaluateGeo({ ...ok, delivery_latitude: null }).reasons, ["coords"]);
  assert.deepEqual(geo.evaluateGeo({ ...ok, delivery_longitude: 0 }).reasons, ["coords"]);
  assert.deepEqual(geo.evaluateGeo({ ...ok, codigo_postal: "XXXXXXX" }).reasons, ["postal"]);
  assert.deepEqual(geo.evaluateGeo({ ...ok, direccion: "   " }).reasons, ["address"]);

  // un CP que no está en el catálogo NO es un pendiente de geolocalización:
  // esta función ni siquiera mira el catálogo, es la otra anomalía.
  assert.equal(geo.evaluateGeo({ ...ok, codigo_postal: "9999" }).status, "resolved");

  // localidad y provincia no cuentan hasta cerrar la investigación con Vale
  assert.equal(geo.evaluateGeo({ ...ok, localidad: null, provincia: null }).status, "resolved");
});

test("geoFieldsFor: lo que se escribe al dar de alta un envío", () => {
  const resuelto = geo.geoFieldsFor(
    { direccion: "Callao 1000", codigo_postal: "B1704ABC", delivery_latitude: -34.6, delivery_longitude: -58.4 },
    { source: "ml", actor: "mercadolibre" }
  );
  assert.equal(resuelto.postal_code_norm, "1704");
  assert.equal(resuelto.geo_status, "resolved");
  assert.equal(resuelto.geo_source, "ml");
  assert.equal(resuelto.geo_resolved_by, "mercadolibre");
  assert.ok(resuelto.geo_resolved_at instanceof Date);

  const pendiente = geo.geoFieldsFor(
    { direccion: "", codigo_postal: "XXXXXXX", delivery_latitude: 0, delivery_longitude: 0 },
    { source: "ml", actor: "mercadolibre" }
  );
  assert.equal(pendiente.postal_code_norm, null);
  assert.equal(pendiente.geo_status, "pending");
  assert.equal(pendiente.geo_source, null, "sin origen mientras no esté resuelto");
  assert.equal(pendiente.geo_resolved_at, null);
  assert.equal(pendiente.geo_resolved_by, null);
});
