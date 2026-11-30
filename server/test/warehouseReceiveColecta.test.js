// POST /v2/warehouse/receive con la atribución a colecta (Colectas en vivo,
// Control 3): la recepción es la de siempre y la atribución nunca la bloquea.
// Sin base real: permisos, resolvedor de escaneo, receive() y la atribución
// van con dobles; el pool de la app se reemplaza por uno que anota las
// sentencias de la transacción.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const roles = require("../auth/roles");
roles.requirePickerWarehouse = () => (req, _res, next) => { req.user = { id: 8, username: "picker", rol: "ADMIN" }; req.pickerWarehouseId = 1; next(); };
const database = require("../config/database");
const log = [];
database.pool.connect = async () => ({
  async query(sql) { log.push(String(sql).trim().split(/\s+/).slice(0, 4).join(" ")); return { rows: [] }; },
  release() {},
});
database.pool.query = async (sql, params) => {
  if (/FROM public\.routes WHERE id = \$1 AND type = 'PICKUP'/.test(sql)) {
    if (params[0] === 587) return { rows: [{ warehouse_id: null }] };
    if (params[0] === 588) return { rows: [{ warehouse_id: 2 }] }; // va a otro depósito
    return { rows: [] };
  }
  // El picker de estas pruebas opera el depósito 1.
  if (/FROM public\.admin_data ad/.test(sql)) return { rows: [{ profile: "PICKER", warehouse_id: 1, warehouse_active: true, warehouse_name: "Uno" }] };
  return { rows: [] };
};
const scan = require("../current/scan/resolveScan");
const recv = require("../current/warehouse/receiveService");
const recep = require("../current/routes/receptionService");
scan.resolveScan = async () => ({ deliveryId: 77, ml: {} });
recv.prefetchGeo = async () => null;
recv.receive = async () => ({ delivery: { id: 77 }, shelf: { id: 1, code: "A1" }, ops: { from: "COLLECTED", to: "SHELVED", transitions: ["ARRIVED_WAREHOUSE", "SHELVED"], already_here: false }, alerts: [] });
const warehouse = require("../current/warehouse/warehouse");

async function withApp(fn) {
  const app = express();
  app.use(express.json());
  app.use("/w", warehouse);
  const server = app.listen(0);
  try { return await fn(`http://127.0.0.1:${server.address().port}/w`); } finally { server.close(); }
}
const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("sin colecta: recibe como siempre y prueba la evidencia de escaneo en tienda", async () => {
  const calls = [];
  recep.attributeFromStoreScan = async (_db, a) => { calls.push(["tienda", a]); return null; };
  recep.attributeScan = async () => { throw new Error("no debería llamarse"); };
  log.length = 0;
  await withApp(async (base) => {
    const res = await post(`${base}/receive`, { qr: "{\"id\":4100002}" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ops.to, "SHELVED", "la recepción no cambia");
    assert.equal(body.colecta, null, "sin evidencia queda sin atribuir, sin bloquear");
    assert.deepEqual(calls[0][1], { deliveryId: 77, actor: "picker", warehouseId: 1 });
    assert.equal(log.at(-1), "COMMIT");
  });
});

test("con colecta_route_id: atribuye a esa colecta; una colecta inexistente se rechaza antes de recibir", async () => {
  const calls = [];
  recep.attributeScan = async (_db, a) => { calls.push(a); return { status: "ATRIBUIDO", recibido: 7, declarado: 11 }; };
  await withApp(async (base) => {
    const ok = await post(`${base}/receive`, { qr: "x", colecta_route_id: "587" });
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).colecta, { status: "ATRIBUIDO", recibido: 7, declarado: 11 });
    assert.equal(calls[0].routeId, 587);
    assert.equal((await post(`${base}/receive`, { qr: "x", colecta_route_id: 999 })).status, 404);
    assert.equal((await post(`${base}/receive`, { qr: "x", colecta_route_id: "abc" })).status, 400);
  });
});

test("si la atribución falla, se deshace solo ella: el paquete queda recibido (COMMIT) y la respuesta lo explica", async () => {
  recep.attributeScan = async () => { throw new Error("falla inesperada"); };
  log.length = 0;
  const origError = console.error; console.error = () => {};
  try {
    await withApp(async (base) => {
      const res = await post(`${base}/receive`, { qr: "x", colecta_route_id: 587 });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ops.to, "SHELVED");
      assert.equal(body.colecta.status, "ERROR");
      assert.deepEqual(log.filter((l) => /SAVEPOINT|COMMIT|ROLLBACK/.test(l)), ["SAVEPOINT colecta_atribucion", "ROLLBACK TO SAVEPOINT colecta_atribucion", "COMMIT"]);
    });
  } finally { console.error = origError; }
});

// Auditoría de permisos 19-nov-2026, RUT-09: el Picker recibe las colectas que
// van a su depósito o que no tienen destino cargado.
test("una colecta que va a otro depósito no se elige ni aparece en la lista", async () => {
  recep.attributeScan = async () => ({ status: "ATRIBUIDO" });
  recep.colectasParaRecepcion = async () => [
    { route_id: 1, warehouse_id: 1, stops: [] },
    { route_id: 2, warehouse_id: 2, stops: [] },
    { route_id: 3, warehouse_id: null, stops: [] },
  ];
  await withApp(async (base) => {
    assert.equal((await post(`${base}/receive`, { qr: "x", colecta_route_id: 588 })).status, 403);
    const list = await (await fetch(`${base}/colectas?date=2026-11-20`)).json();
    assert.deepEqual(list.colectas.map((c) => c.route_id), [1, 3]);
  });
});
