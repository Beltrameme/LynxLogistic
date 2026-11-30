// B2: logística inversa. Solicitud de coordinación (deliveries.reverse_*), con
// historial que no se pisa, idempotente y cerrada una vez recibida; «a
// verificar» cuando se entregó sin declararla; la recepción ITEM la reutiliza.
// Postgres simulado: el SQL contra una base real está en
// reverse-logistics-db.integration.test.js.
//
//   node --test tests/reverse-logistics.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const reverse = require("../current/delivery/reverseService");
const baul = require("../current/baul/baulService");

function fakeDb({ delivery = { reverse_kind: null, reverse_note: null }, delivered = null, received = null, log = [] } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: q, params });
      if (/FROM public\.deliveries WHERE id = \$1 FOR UPDATE/.test(q)) return { rows: delivery ? [delivery] : [] };
      if (/SELECT id::int AS delivery_id, reverse_kind/.test(q)) return { rows: delivery ? [{ delivery_id: params[0], ...delivery }] : [] };
      if (/rsd\.outcome = 'DELIVERED' ORDER BY/.test(q)) return { rows: delivered ? [delivered] : [] };
      if (/FROM public\.baul_movements WHERE delivery_id = \$1 AND kind = 'ITEM'/.test(q)) return { rows: received ? [received] : [] };
      if (/FROM public\.delivery_reverse_log WHERE/.test(q)) return { rows: log };
      if (/^UPDATE public\.deliveries SET reverse_kind/.test(q)) { Object.assign(delivery, { reverse_kind: params[1], reverse_note: params[2] }); return { rows: [] }; }
      return { rows: [] };
    },
  };
}
const writes = (db) => db.calls.filter((c) => /^(INSERT|UPDATE|DELETE)/.test(c.sql));

test("normalize: tipos válidos (también OTRO), vacío quita, observación con tipo y con tope", () => {
  assert.deepEqual(reverse.normalize({ kind: "cambio", note: "  talle M " }), { kind: "CAMBIO", note: "talle M" });
  assert.deepEqual(reverse.normalize({ kind: "OTRO" }), { kind: "OTRO", note: null });
  assert.deepEqual(reverse.normalize({ kind: null }), { kind: null, note: null });
  assert.deepEqual(reverse.normalize({ kind: "" , note: " " }), { kind: null, note: null });
  assert.throws(() => reverse.normalize({ kind: "REENTREGA" }), (e) => e.statusCode === 400);
  assert.throws(() => reverse.normalize({ kind: null, note: "algo" }), (e) => e.statusCode === 400);
  assert.throws(() => reverse.normalize({ kind: "CAMBIO", note: "x".repeat(reverse.NOTE_MAX + 1) }), (e) => e.statusCode === 400);
});

test("marcar: bloquea la fila, registra el cambio (con lo anterior) y después actualiza el envío", async () => {
  const db = fakeDb();
  const r = await reverse.setReverse(db, 10, { kind: "CAMBIO", note: "talle M" }, { actor: "coord1" });
  assert.equal(r.changed, true);
  assert.match(db.calls[0].sql, /FOR UPDATE/, "lo primero es tomar la fila (dos coordinadores se ordenan)");
  const w = writes(db);
  assert.equal(w.length, 2);
  assert.match(w[0].sql, /^INSERT INTO public\.delivery_reverse_log/);
  assert.deepEqual(w[0].params, [10, null, null, "CAMBIO", "talle M", "coord1"]);
  assert.match(w[1].sql, /^UPDATE public\.deliveries SET reverse_kind = \$2, reverse_note = \$3, reverse_by = \$4, reverse_at = NOW\(\)/);
  assert.deepEqual(r.reverse.kind, "CAMBIO");
});

test("idempotente: repetir lo mismo no escribe ni suma historial", async () => {
  const db = fakeDb({ delivery: { reverse_kind: "CAMBIO", reverse_note: "talle M" } });
  const r = await reverse.setReverse(db, 10, { kind: "CAMBIO", note: "talle M" }, { actor: "coord2" });
  assert.equal(r.changed, false);
  assert.equal(writes(db).length, 0);
});

test("cambiar o quitar: el historial guarda el valor anterior; nunca se borra ni se edita", async () => {
  const db = fakeDb({ delivery: { reverse_kind: "CAMBIO", reverse_note: "talle M" } });
  await reverse.setReverse(db, 10, { kind: null }, { actor: "coord1" });
  const w = writes(db);
  assert.deepEqual(w[0].params, [10, "CAMBIO", "talle M", null, null, "coord1"]);
  assert.ok(!db.calls.some((c) => /(UPDATE|DELETE FROM) public\.delivery_reverse_log/.test(c.sql)), "el historial es solo INSERT");
});

test("recibido en el Baúl: la solicitud no se cambia ni se reabre (409, sin escribir)", async () => {
  const db = fakeDb({ delivery: { reverse_kind: "CAMBIO", reverse_note: null }, received: { movement_id: 5 } });
  await assert.rejects(reverse.setReverse(db, 10, { kind: "RECUPERO" }, { actor: "c" }), (e) => e.statusCode === 409 && e.code === "REVERSE_ALREADY_RECEIVED");
  await assert.rejects(reverse.setReverse(db, 10, { kind: null }, { actor: "c" }), (e) => e.statusCode === 409);
  assert.equal(writes(db).length, 0);
});

test("envío inexistente → 404", async () => {
  await assert.rejects(reverse.setReverse(fakeDb({ delivery: null }), 99, { kind: "CAMBIO" }, { actor: "c" }), (e) => e.statusCode === 404);
});

test("detalle: tres etapas separadas y «a verificar» solo si se entregó sin declarar ni recibir", async () => {
  const pedido = { reverse_kind: "VA_Y_VUELVE", reverse_note: "caja", reverse_by: "coord1", reverse_at: new Date() };
  const sinEntregar = await reverse.detail(fakeDb({ delivery: { ...pedido } }), 1);
  assert.deepEqual([sinEntregar.declared, sinEntregar.received, sinEntregar.to_verify], [null, null, false], "pedido, sin entregar: todavía no hay nada que verificar");
  const sinDeclarar = await reverse.detail(fakeDb({ delivery: { ...pedido }, delivered: { rsd_id: 3, closure: null } }), 1);
  assert.equal(sinDeclarar.to_verify, true);
  const declarado = await reverse.detail(fakeDb({ delivery: { ...pedido }, delivered: { rsd_id: 3, closure: "VA_Y_VUELVE", return_item: "caja" } }), 1);
  assert.deepEqual([declarado.declared?.rsd_id, declarado.to_verify], [3, false]);
  const recibido = await reverse.detail(fakeDb({ delivery: { ...pedido }, delivered: { rsd_id: 3, closure: null }, received: { movement_id: 9 } }), 1);
  assert.deepEqual([recibido.received?.movement_id, recibido.to_verify], [9, false]);
});

test("el chofer puede declarar OTRO al entregar (con qué trae); closure y return_item siguen igual", () => {
  const decl = (o, x) => { const d = baul.normalizeDeclaration(o, x); return [d.closure, d.return_item]; };
  assert.deepEqual(decl("DELIVERED", { closure: "otro", return_item: "un control remoto" }), ["OTRO", "un control remoto"]);
  assert.throws(() => baul.normalizeDeclaration("DELIVERED", { closure: "OTRO" }), (e) => e.statusCode === 400);
  assert.deepEqual(decl("DELIVERED", { closure: "CAMBIO", return_item: "remera" }), ["CAMBIO", "remera"]);
  assert.throws(() => baul.normalizeDeclaration("NOT_DELIVERED", { closure: "OTRO" }), (e) => e.statusCode === 400);
});

// ---------- Baúl ----------

function baulDb({ verify = [], items = [], rsd = null, dup = false } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: q, params });
      if (/FROM public\.baul_config/.test(q)) return { rows: [{ start_at: new Date(0), start_at_day: "1970-01-01" }] };
      if (/d\.reverse_kind IS NOT NULL/.test(q)) return { rows: verify.filter((r) => params[1] == null || r.driver_id === params[1]) };
      if (/rsd\.closure IN \(/.test(q) && /AS rsd_id/.test(q)) return { rows: items };
      if (/WHERE rsd\.id = \$1 FOR UPDATE OF rsd/.test(q)) return { rows: rsd ? [rsd] : [] };
      if (/SELECT 1 FROM public\.baul_movements WHERE \(route_stop_delivery_id = \$1/.test(q)) return { rows: dup ? [{}] : [] };
      if (/INSERT INTO public\.baul_movements/.test(q)) return { rows: [{ id: 70, created_at: new Date() }] };
      if (/FROM public\.driver_data d JOIN public\.users u/.test(q)) return { rows: [{ id: 7, username: "chofer" }] };
      return { rows: [] };
    },
  };
}
const VERIFY = { rsd_id: 31, delivery_id: 300, driver_id: 7, reverse_kind: "CAMBIO", reverse_note: "talle M" };

test("«a verificar»: pedido + entregado + sin declarar + sin ITEM; incluye OTRO como declaración válida", async () => {
  const db = baulDb();
  await baul.reverseToVerify(db, { startAt: new Date(0) });
  const q = db.calls.find((c) => /d\.reverse_kind IS NOT NULL/.test(c.sql)).sql;
  for (const part of [
    "x.outcome = 'DELIVERED'", "ORDER BY x.outcome_at DESC NULLS LAST, x.id DESC LIMIT 1",
    "rsd.closure IS NULL OR rsd.closure NOT IN ('CAMBIO','RECUPERO','VA_Y_VUELVE','OTRO')",
    "m.delivery_id = d.id AND m.kind = 'ITEM' AND m.voided_at IS NULL",
  ]) assert.ok(q.includes(part), part);
  const items = db.calls.find((c) => /rsd\.closure IN \(/.test(c.sql));
  assert.equal(items, undefined, "reverseToVerify no consulta lo declarado");
  await baul.itemsPending(db, { startAt: new Date(0) });
  assert.ok(db.calls.some((c) => c.sql.includes("rsd.closure IN ('CAMBIO','RECUPERO','VA_Y_VUELVE','OTRO')")));
});

test("sin custodia ficticia: «a verificar» va aparte y no suma a los totales del Baúl", async () => {
  const db = baulDb({ verify: [VERIFY] });
  const d = await baul.driverDetail(db, 7, {});
  assert.equal(d.to_verify.length, 1);
  assert.equal(d.totals.items, 0);
  assert.deepEqual(d.items, []);
  const s = await baul.summary(baulDb({ verify: [VERIFY] }));
  assert.deepEqual(s.drivers.map((x) => [x.id, x.to_verify, x.items]), [[7, 1, 0]]);
});

test("recibir un retorno a verificar: tipo y descripción salen de la solicitud; ITEM con su rsd", async () => {
  const db = baulDb({ rsd: { rsd_id: 31, delivery_id: 300, outcome: "DELIVERED", closure: null, return_item: null, driver_id: 7, warehouse_id: 3, reverse_kind: "CAMBIO", reverse_note: "talle M" } });
  const r = await baul.receiveItem(db, 7, 31, { actor: "picker", warehouseId: 3 });
  assert.deepEqual([r.movement.closure, r.movement.notes], ["CAMBIO", "talle M"]);
  const dup = db.calls.find((c) => /SELECT 1 FROM public\.baul_movements WHERE \(route_stop_delivery_id/.test(c.sql));
  assert.deepEqual(dup.params, [31, 300, true], "sin declaración: un solo ITEM por envío");
});

test("recibir lo declarado: manda la declaración del chofer, no la solicitud", async () => {
  const db = baulDb({ rsd: { rsd_id: 31, delivery_id: 300, outcome: "DELIVERED", closure: "RECUPERO", return_item: "notebook", driver_id: 7, warehouse_id: 3, reverse_kind: "CAMBIO", reverse_note: "talle M" } });
  const r = await baul.receiveItem(db, 7, 31, { actor: "picker", warehouseId: 3 });
  assert.deepEqual([r.movement.closure, r.movement.notes], ["RECUPERO", "notebook"]);
  assert.equal(db.calls.find((c) => /SELECT 1 FROM public\.baul_movements WHERE \(route_stop/.test(c.sql)).params[2], false);
});

test("sin reaperturas: un retorno ya recibido no se recibe otra vez (409, sin INSERT)", async () => {
  const db = baulDb({ dup: true, rsd: { rsd_id: 31, delivery_id: 300, outcome: "DELIVERED", closure: null, driver_id: 7, warehouse_id: 3, reverse_kind: "CAMBIO", reverse_note: "x" } });
  await assert.rejects(baul.receiveItem(db, 7, 31, { actor: "p", warehouseId: 3 }), (e) => e.statusCode === 409);
  assert.ok(!db.calls.some((c) => /^INSERT/.test(c.sql)));
});
