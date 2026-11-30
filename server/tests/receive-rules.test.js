// Reglas puras de la recepción en planta (sin base de datos): leer el QR de
// Mercado Libre y entender el estado que informa.

const test = require("node:test");
const assert = require("node:assert/strict");

const recv = require("../current/warehouse/receiveService");
const ops = require("../current/delivery/opsService");

test("parseMlQr: JSON de la etiqueta, query-string y número largo; lo demás no", () => {
  const p = recv.parseMlQr;
  assert.deepEqual(p('{"id":43127654321,"sender_id":123456,"hash_code":"abc","security_digit":"7"}'),
    { tracking: "43127654321", sender_id: "123456", hash_code: "abc" });
  assert.deepEqual(p('{"id":"43127654321"}'), { tracking: "43127654321", sender_id: null, hash_code: null });
  assert.deepEqual(p("id=43127654321&sender_id=123456"), { tracking: "43127654321", sender_id: "123456", hash_code: null });
  assert.deepEqual(p("https://x/y?shipment_id=43127654321"), { tracking: "43127654321", sender_id: null, hash_code: null });
  assert.deepEqual(p(" 43127654321 "), { tracking: "43127654321", sender_id: null, hash_code: null });

  assert.equal(p(""), null);
  assert.equal(p(null), null);
  assert.equal(p("{no es json"), null);
  assert.equal(p('{"sender_id":1}'), null, "sin id no hay envío");
  assert.equal(p("LYNX:SHELF:5f9f7b1e-3d5a-4c6b-9a2f-1e2d3c4b5a69"), null, "el QR de una estantería no es un envío");
  assert.equal(p("1234"), null, "un CP no es un tracking");
});

test("mlShipped / mlClosed: las dos formas del estado de Mercado Libre", () => {
  assert.equal(ops.mlShipped("shipped"), true);
  assert.equal(ops.mlShipped("En camino"), true);
  assert.equal(ops.mlShipped("ready_to_ship"), false);
  assert.equal(ops.mlShipped("Listo para enviar"), false);
  assert.equal(ops.mlShipped(null), false);
  assert.equal(ops.mlClosed("delivered"), true);
  assert.equal(ops.mlClosed("Entregado"), true);
  assert.equal(ops.mlClosed("cancelled"), true);
  assert.equal(ops.mlClosed("shipped"), false);
});

test("el escáner sabe desde qué estados registra el ingreso", () => {
  for (const s of ["ENTERED", "COLLECTED", "ARRIVED_WAREHOUSE", "OUT_FOR_DELIVERY", "NOT_DELIVERED"]) assert.ok(recv.RECEIVABLE.has(s), s);
  for (const s of ["SHELVED", "ASSIGNED_TO_ROUTE", "DELIVERED", "CANCELLED"]) assert.ok(!recv.RECEIVABLE.has(s), s);
  assert.ok(recv.ALERT_TEXT.GEO_PENDING && recv.ALERT_TEXT.FLEX_NOT_SHIPPED && recv.ALERT_TEXT.POSTAL_CODE_UNKNOWN);
});
