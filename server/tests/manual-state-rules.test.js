// Etapa B (manualStateService): reglas puras de qué se puede cambiar a mano
// y por qué camino.

const test = require("node:test");
const assert = require("node:assert/strict");
const ms = require("../current/delivery/manualStateService");

const row = (o = {}) => ({ native: true, is_turbo: false, has_route: false, shelf_id: null, linked: false, cobranza: 0, ops_status: "ENTERED", ...o });

test("camino: en cadena hasta Entregado, nunca para atrás ni desde un terminal", () => {
  assert.deepEqual(ms.pathTo("ENTERED", "DELIVERED"), ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.deepEqual(ms.pathTo("ENTERED", "COLLECTED"), ["COLLECTED"]);
  assert.deepEqual(ms.pathTo("COLLECTED", "OUT_FOR_DELIVERY"), ["OUT_FOR_DELIVERY"]);
  assert.deepEqual(ms.pathTo("OUT_FOR_DELIVERY", "DELIVERED"), ["DELIVERED"]);
  assert.deepEqual(ms.pathTo("OUT_FOR_DELIVERY", "CANCELLED"), ["CANCELLED"]);
  assert.equal(ms.pathTo("OUT_FOR_DELIVERY", "COLLECTED"), null);
  assert.equal(ms.pathTo("COLLECTED", "COLLECTED"), null);
  assert.equal(ms.pathTo("DELIVERED", "CANCELLED"), null);
  assert.equal(ms.pathTo("CANCELLED", "DELIVERED"), null);
  assert.equal(ms.pathTo("ENTERED", "SHELVED"), null, "solo los cuatro destinos");
});

test("bloqueos: cada caso con su motivo", () => {
  assert.equal(ms.blockReason(row()), null);
  assert.equal(ms.blockReason(undefined), "El envío no existe");
  assert.match(ms.blockReason(row({ native: false })), /nativo/);
  assert.match(ms.blockReason(row({ is_turbo: true })), /Turbo/);
  assert.match(ms.blockReason(row({ has_route: true })), /recorrido/);
  assert.match(ms.blockReason(row({ shelf_id: 3 })), /estantería/);
  assert.match(ms.blockReason(row({ ops_status: "ARRIVED_WAREHOUSE" })), /depósito/);
  assert.match(ms.blockReason(row({ ops_status: "NOT_DELIVERED" })), /chofer/);
  assert.match(ms.blockReason(row({ linked: true })), /LightData/);
  assert.match(ms.blockReason(row({ ops_status: "DELIVERED" })), /entregado/);
  assert.match(ms.blockReason(row({ ops_status: "CANCELLED" })), /cancelado/);
});

test("cobro contra entrega: no se entrega a mano, sí se puede cancelar", () => {
  const cod = row({ cobranza: 15000 });
  assert.match(ms.targetBlockReason(cod, "DELIVERED"), /cobro contra entrega/);
  assert.equal(ms.targetBlockReason(cod, "CANCELLED"), null);
  assert.deepEqual(ms.allowedTargets(cod), ["COLLECTED", "OUT_FOR_DELIVERY", "CANCELLED"]);
  assert.deepEqual(ms.allowedTargets(row({ ops_status: "OUT_FOR_DELIVERY" })), ["DELIVERED", "CANCELLED"]);
});

test("entradas: ids, destino y motivo", () => {
  assert.deepEqual(ms.normalizeIds([3, "3", 4, -1, "x"]), [3, 4]);
  assert.throws(() => ms.normalizeIds([]), /Falta/);
  assert.throws(() => ms.normalizeIds(Array.from({ length: 201 }, (_, i) => i + 1)), /200/);
  assert.equal(ms.normalizeTarget("delivered"), "DELIVERED");
  assert.throws(() => ms.normalizeTarget("SHELVED"), /inválido/);
  assert.equal(ms.normalizeReason("  la tienda   avisó "), "la tienda avisó");
  assert.throws(() => ms.normalizeReason(" "), /obligatorio/);
  assert.throws(() => ms.normalizeReason("x".repeat(501)), /500/);
});
