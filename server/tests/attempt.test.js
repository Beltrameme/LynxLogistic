// D6: NOT_DELIVERED es custodia; el intento lo dice el resultado (último paso
// por un reparto) o Mercado Libre. Y el resumen del día separa intentos de
// paquetes que solo quedaron con el chofer.
//
//   node --test tests/attempt.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const { attemptedSql, isAttempted, lastDeliveryOutcomeSql } = require("../current/delivery/attempt");
const day = require("../current/ops/dayService");

test("attempted: resultado NOT_DELIVERED/RETURNED del último paso, o ML not_delivered (crudo o traducido)", () => {
  assert.equal(isAttempted({ lastOutcome: "NOT_DELIVERED" }), true);
  assert.equal(isAttempted({ lastOutcome: "RETURNED" }), true);
  assert.equal(isAttempted({ statusMl: "not_delivered" }), true);
  assert.equal(isAttempted({ statusMl: "No entregado" }), true);
  assert.equal(isAttempted({}), false, "sin resultado ni ML: custodia sin intento");
  assert.equal(isAttempted({ lastOutcome: "DELIVERED" }), false);
  assert.equal(isAttempted({ lastOutcome: null, statusMl: "shipped" }), false);
});

test("varios recorridos o choferes: manda el ÚLTIMO paso (un intento de ayer no hace intento el cierre de hoy)", () => {
  // Chofer A intentó ayer (NOT_DELIVERED); hoy lo reescaneó y el recorrido se
  // cerró sin resultado: la última fila tiene outcome NULL.
  assert.equal(isAttempted({ lastOutcome: null }), false);
  // Lo tomó el chofer B y registró «no pude entregar»: la última fila es la de B.
  assert.equal(isAttempted({ lastOutcome: "NOT_DELIVERED" }), true);
  const sql = lastDeliveryOutcomeSql("ds.delivery_id");
  assert.match(sql, /xs\.type = 'DELIVERY'/, "solo paradas de reparto (no el retiro de un Turbo ni una colecta)");
  assert.match(sql, /ORDER BY x\.id DESC LIMIT 1/, "la fila más reciente, sin importar el chofer");
  assert.doesNotMatch(sql, /driver_id/, "no filtra por chofer");
});

test("attemptedSql combina ML y el último resultado", () => {
  const sql = attemptedSql("ds.delivery_id", "ds.status_ml");
  assert.match(sql, /COALESCE\(ds\.status_ml, ''\) IN \('not_delivered','No entregado'\)/);
  assert.match(sql, /IN \('NOT_DELIVERED','RETURNED'\)/);
});

test("resumen del día: los NOT_DELIVERED se separan en con intento (recordOutcome) y sin intento (custodia)", async () => {
  const calls = [];
  const db = { async query(sql, params) { calls.push({ sql, params }); return { rows: [{ con_intento: 2, sin_intento: 5 }] }; } };
  assert.deepEqual(await day.notDeliveredSplit(db, "2026-11-05"), { con_intento: 2, sin_intento: 5 });
  const q = calls[0].sql.replace(/\s+/g, " ");
  assert.match(q, /e\.to_status = 'NOT_DELIVERED'/);
  assert.match(q, /r\.outcome IN \('NOT_DELIVERED','RETURNED'\) AND r\.outcome_at = e\.at/, "intento = el evento que escribió recordOutcome en la misma transacción");
  assert.deepEqual(await day.notDeliveredSplit({ query: async () => ({ rows: [] }) }, "2026-11-05"), { con_intento: 0, sin_intento: 0 });
});
