// Reglas puras de las estanterías (sin base de datos): código de estantería,
// lista de códigos postales pegada de una planilla y el QR de la etiqueta.

const test = require("node:test");
const assert = require("node:assert/strict");

const svc = require("../current/warehouse/shelfService");

test("normalizeShelfCode: lo que se imprime en la etiqueta", () => {
  const n = svc.normalizeShelfCode;
  assert.equal(n("NORTE-2"), "NORTE-2");
  assert.equal(n(" norte-2 "), "NORTE-2");
  assert.equal(n("norte 2"), "NORTE-2", "el espacio pasa a guion: el código no lleva espacios");
  assert.equal(n("A1"), "A1");
  assert.equal(n(""), null);
  assert.equal(n(null), null);
  assert.equal(n("-NORTE"), null, "no empieza con guion");
  assert.equal(n("NORTE_2"), null, "solo letras, números y guiones");
  assert.equal(n("ESTANTERIA-DEL-NORTE"), null, "hasta 12 caracteres: tiene que entrar en la etiqueta");
});

test("parsePostalCodeList: pegar una columna de planilla y que avise qué no se pudo leer", () => {
  const { codes, invalid } = svc.parsePostalCodeList("1704, 1706\n B1708ABC ;1704\n\nXXXX 704");
  assert.deepEqual(codes, ["1704", "1706", "1708", "0704"], "normaliza, y no repite");
  assert.deepEqual(invalid, ["XXXX"]);

  assert.deepEqual(svc.parsePostalCodeList(["1704", 1706]).codes, ["1704", "1706"], "también acepta un arreglo");
  assert.deepEqual(svc.parsePostalCodeList("").codes, []);
  assert.deepEqual(svc.parsePostalCodeList(null).codes, []);
});

test("QR de la estantería: prefijo propio para no confundirlo con una etiqueta de Mercado Libre", () => {
  const token = "5f9f7b1e-3d5a-4c6b-9a2f-1e2d3c4b5a69";
  const payload = svc.shelfQrPayload(token);
  assert.equal(payload, "LYNX:SHELF:" + token);
  assert.equal(svc.parseShelfQr(payload), token);
  assert.equal(svc.parseShelfQr(" " + payload + " "), token);
  assert.equal(svc.parseShelfQr("LYNX:SHELF:no-es-un-uuid"), null);
  assert.equal(svc.parseShelfQr('{"id":123,"sender_id":456}'), null, "una etiqueta de Mercado Libre no es una estantería");
  assert.equal(svc.parseShelfQr(""), null);
});

test("labelSvg: la etiqueta trae el código en grande y el QR dibujado", () => {
  const svg = svc.labelSvg({ id: 3, warehouse_id: 1, code: "NORTE-2", name: "Norte 2", qr_token: "5f9f7b1e-3d5a-4c6b-9a2f-1e2d3c4b5a69" });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /NORTE-2/);
  assert.match(svg, /Norte 2/);
  assert.match(svg, /<path/, "el QR se dibuja, no es un texto");
  assert.ok(svg.length > 800);
});
