// B1: cancelados que siguen con el chofer (Baúl) y su recepción por el
// picker, sin tocar el estado CANCELLED. Postgres simulado: el SQL de la
// custodia lo ejercita baul-b1-db.integration.test.js contra una base real.
//
//   node --test tests/baul-cancelled.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const baul = require("../current/baul/baulService");

const CANCELLED_ROW = {
  delivery_id: 900, tracking: "T900", lynx_code: null, store: "Tienda", receiver: "Ana", direccion: "Calle 1",
  route_id: 50, driver_id: 7, warehouse_id: 3, since: new Date("2026-11-05T15:00:00Z"), return_destination: null,
  rsd_id: 4500, outcome: null, declared_closure: null, driver_notes: null, kind: "CANCELLED", attempted: false,
  cancelled_at: new Date("2026-11-05T16:00:00Z"),
};
const ND_ROW = { ...CANCELLED_ROW, delivery_id: 901, rsd_id: 4501, kind: "NOT_DELIVERED", since: new Date("2026-11-05T14:00:00Z"), cancelled_at: undefined };

function fakeDb({ notDelivered = [], cancelled = [], shelf = { id: 12, code: "A-01", active: true, warehouse_id: 3 } } = {}) {
  const log = [];
  return {
    log,
    async query(sql, params = []) {
      log.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      if (/FROM public\.baul_config/.test(sql)) return { rows: [{ start_at: new Date("2026-11-01T00:00:00Z"), start_at_day: "2026-11-01" }] };
      if (/'CANCELLED' AS kind/.test(sql)) return { rows: cancelled.filter((r) => params[2] == null || r.delivery_id === params[2]) };
      if (/'NOT_DELIVERED' AS kind/.test(sql)) return { rows: notDelivered.filter((r) => params[2] == null || r.delivery_id === params[2]) };
      if (/FROM public\.warehouse_shelves WHERE id = \$1/.test(sql)) return { rows: shelf && shelf.id === params[0] ? [shelf] : [] };
      if (/INSERT INTO public\.baul_movements/.test(sql)) return { rows: [{ id: 77, created_at: new Date("2026-11-05T17:00:00Z") }] };
      if (/FROM public\.driver_data|FROM public\.users/.test(sql)) return { rows: [{ id: 7, username: "chofer.a" }] };
      return { rows: [] };
    },
  };
}
const writes = (db) => db.log.filter((q) => /^(UPDATE|INSERT|DELETE)/.test(q.sql));
const receive = (db, opts = {}) => baul.receiveParcel(db, opts.driverId ?? 7, opts.deliveryId ?? 900, { actor: "picker1", warehouseId: 3, ...opts });

test("el Baúl de paquetes suma los cancelados que siguen con el chofer, en orden y con kind/attempted", async () => {
  const db = fakeDb({ notDelivered: [ND_ROW], cancelled: [CANCELLED_ROW] });
  const rows = await baul.parcelsPending(db, { startAt: new Date(0) });
  assert.deepEqual(rows.map((r) => [r.delivery_id, r.kind, r.attempted]), [[901, "NOT_DELIVERED", false], [900, "CANCELLED", false]]);
});

test("SQL de custodia de un cancelado: retirado o «no entregado» ANTES de cancelar, sin recepción ni PARCEL después, nunca Turbo", async () => {
  const db = fakeDb();
  await baul.parcelsPending(db, { startAt: new Date(0) });
  const q = db.log.find((x) => /'CANCELLED' AS kind/.test(x.sql)).sql;
  for (const part of [
    "ds.ops_status = 'CANCELLED'", "canc.at > ev.at", "x.loaded_at IS NOT NULL AND x.outcome IS NULL", "xr.type <> 'TURBO'",
    "e.to_status = 'NOT_DELIVERED' AND e.route_id IS NOT NULL", "w.to_status IN ('ARRIVED_WAREHOUSE','SHELVED') AND w.at > ev.at",
    "m.kind = 'PARCEL' AND m.voided_at IS NULL AND m.created_at > ev.at",
  ]) assert.ok(q.includes(part), part);
});

test("recibir un cancelado → TIENDA por defecto: marca devolver a la tienda, PARCEL, sigue CANCELLED (sin transición ni evento)", async () => {
  const db = fakeDb({ cancelled: [CANCELLED_ROW] });
  const r = await receive(db);
  assert.equal(r.destination, "TIENDA");
  assert.equal(r.ops_status, "CANCELLED");
  const w = writes(db);
  assert.ok(w.some((q) => /UPDATE public\.delivery_status SET return_destination = 'TIENDA', shelf_id = NULL/.test(q.sql)));
  const mov = w.find((q) => /INSERT INTO public\.baul_movements/.test(q.sql));
  assert.deepEqual([mov.params[0], mov.params[1], mov.params[2], mov.params[3], mov.params[5], mov.params[6]], [7, 900, 4500, "CANCELACION", 3, "picker1"]);
  assert.ok(!w.some((q) => /delivery_ops_events|ops_status =/.test(q.sql)), "no cambia el estado ni escribe eventos");
});

test("recibir un cancelado → ESTANTERIA: lo guarda en una estantería del depósito del picker y sigue CANCELLED", async () => {
  const db = fakeDb({ cancelled: [CANCELLED_ROW] });
  const r = await receive(db, { destination: "ESTANTERIA", shelfId: 12 });
  assert.deepEqual([r.destination, r.ops_status, r.shelf], ["ESTANTERIA", "CANCELLED", { id: 12, code: "A-01" }]);
  assert.ok(writes(db).some((q) => /SET shelf_id = \$2, shelved_at = NOW\(\), return_destination = NULL/.test(q.sql) && q.params[1] === 12));
  assert.equal(writes(db).find((q) => /baul_movements/.test(q.sql)).params[3], "ESTANTERIA");
});

test("un cancelado no vuelve a reparto: REENTREGA → 409, sin escribir", async () => {
  const db = fakeDb({ cancelled: [CANCELLED_ROW] });
  await assert.rejects(receive(db, { destination: "REENTREGA" }), (e) => e.statusCode === 409 && e.code === "CANCELLED_NOT_REDELIVERABLE");
  assert.equal(writes(db).length, 0);
});

test("estantería: falta, inexistente o de otro depósito → error sin escribir", async () => {
  await assert.rejects(receive(fakeDb({ cancelled: [CANCELLED_ROW] }), { destination: "ESTANTERIA" }), (e) => e.statusCode === 400);
  await assert.rejects(receive(fakeDb({ cancelled: [CANCELLED_ROW] }), { destination: "ESTANTERIA", shelfId: 99 }), (e) => e.statusCode === 404);
  const otro = fakeDb({ cancelled: [CANCELLED_ROW], shelf: { id: 12, code: "B-01", active: true, warehouse_id: 9 } });
  await assert.rejects(receive(otro, { destination: "ESTANTERIA", shelfId: 12 }), (e) => e.statusCode === 409);
  assert.equal(writes(otro).length, 0);
});

test("de otro chofer o de otro depósito → 409 (mismas reglas que un no entregado)", async () => {
  await assert.rejects(receive(fakeDb({ cancelled: [CANCELLED_ROW] }), { driverId: 8 }), (e) => e.statusCode === 409);
  await assert.rejects(receive(fakeDb({ cancelled: [{ ...CANCELLED_ROW, warehouse_id: 9 }] })), (e) => e.statusCode === 409);
});

test("«Para devolver a la tienda» incluye los cancelados devueltos (siguen CANCELLED)", async () => {
  const db = fakeDb();
  await baul.toReturn(db, {});
  assert.ok(db.log.some((q) => q.sql.includes("ds.ops_status IN ('ARRIVED_WAREHOUSE','SHELVED','CANCELLED')")));
});
