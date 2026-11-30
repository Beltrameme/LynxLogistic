// El resumen «[confirmaciones] N aviso(s) fallido(s)» cuenta solo las fallas
// reales del envío: un chofer sin app (no_token) se sigue reintentando pero
// no llena el log de errores en cada tick.
const test = require("node:test");
const assert = require("node:assert/strict");
const tpl = require("../current/routes/templateService");
const { notifyPending } = require("../current/routes/confirmationPrepJob");

function fakeLog() {
  const errors = [];
  return { errors, log() {}, error: (...a) => errors.push(a.join(" ")) };
}

test("notifyPending: si todas las fallas son no_token, no escribe el error", async (t) => {
  t.mock.method(tpl, "notifyDrivers", async (_p, date) => ({ date, sent: 0, failed: [{ id: 1, reason: "no_token" }, { id: 2, reason: "no_token" }] }));
  const log = fakeLog();
  await notifyPending({ pool: {}, notify: async () => ({}), log });
  assert.deepEqual(log.errors, []);
});

test("notifyPending: con fallas reales cuenta solo esas y menciona las sin app", async (t) => {
  t.mock.method(tpl, "notifyDrivers", async (_p, date) => ({ date, sent: 0, failed: [{ id: 1, reason: "no_token" }, { id: 2, reason: "expo_ticket_error" }] }));
  const log = fakeLog();
  await notifyPending({ pool: {}, notify: async () => ({}), log });
  assert.equal(log.errors.length, 2); // hoy y mañana
  assert.match(log.errors[0], /\] 1 aviso\(s\) fallido\(s\) para .*\(además 1 sin app\)$/);
});

test("notifyPending: sin no_token el mensaje queda como antes", async (t) => {
  t.mock.method(tpl, "notifyDrivers", async (_p, date) => ({ date, sent: 0, failed: [{ id: 2, reason: "provider_rejected" }] }));
  const log = fakeLog();
  await notifyPending({ pool: {}, notify: async () => ({}), log });
  assert.match(log.errors[0], /\] 1 aviso\(s\) fallido\(s\) para \S+, se reintenta en el próximo tick$/);
});
