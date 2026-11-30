// Quitar una parada o un paquete de un recorrido con chofer le avisa al
// chofer («Recorrido actualizado»), igual que sumar paquetes o reordenar, y
// el aviso sale después del COMMIT. Sin base: el permiso se reemplaza antes
// de cargar el router y el servicio va con dobles.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const roles = require("../auth/roles");
roles.requireAdminPermit = () => (req, _res, next) => { req.user = { id: 1, username: "admin", rol: "ADMIN" }; next(); };
// Las rutas de administración ya no usan requireAdminPermit sino permisos por
// tipo de recorrido: en estas pruebas sin base se reemplazan con adminGuard.
const adminGuard = (req, _res, next) => { req.user = { id: 1, username: "admin", rol: "ADMIN" }; next(); };
const svc = require("../current/routes/routeService");
const { createRouter } = require("../current/routes/routes");

function fakePool(log) {
  return {
    async connect() {
      return {
        async query(sql, params) {
          log.push(/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? sql : "query");
          if (/FROM public\.driver_data WHERE id = \$1/.test(sql)) return { rows: params[0] === 3 ? [{ user_id: 42 }] : [] };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

async function withRouter({ driverId }, fn) {
  const log = [];
  const sent = [];
  const route = { id: 7, status: "ASSIGNED", driver_id: driverId, stops: [] };
  const orig = { removeStop: svc.removeStop, detachDelivery: svc.detachDelivery };
  svc.removeStop = async () => route;
  svc.detachDelivery = async () => route;
  const app = express();
  app.use(express.json());
  app.use("/r", createRouter({ adminGuard, pool: fakePool(log), notify: async (userId, message) => { sent.push({ userId, message, after: [...log] }); } }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/r`, { sent, log });
  } finally {
    server.close();
    Object.assign(svc, orig);
  }
}

test("quitar una parada entera le avisa al chofer asignado, después del COMMIT", async () => {
  await withRouter({ driverId: 3 }, async (base, { sent }) => {
    const res = await fetch(`${base}/7/stops/55`, { method: "DELETE" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.route.id, 7);
    assert.equal(body.notifications, undefined, "la lista de avisos no viaja en la respuesta");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].userId, 42);
    assert.equal(sent[0].message.type, "ROUTE_UPDATED");
    assert.deepEqual(sent[0].message.data, { routeId: 7, removed_stop_id: 55 });
    assert.equal(sent[0].after.at(-1), "COMMIT");
  });
});

test("sacar un paquete de una parada también le avisa", async () => {
  await withRouter({ driverId: 3 }, async (base, { sent }) => {
    assert.equal((await fetch(`${base}/7/stops/55/deliveries/900`, { method: "DELETE" })).status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].message.data, { routeId: 7, removed: [900] });
    assert.match(sent[0].message.body, /Se quitó 1 paquete de tu recorrido #7/);
  });
});

test("sin chofer asignado no hay a quién avisar", async () => {
  await withRouter({ driverId: null }, async (base, { sent }) => {
    assert.equal((await fetch(`${base}/7/stops/55`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${base}/7/stops/55/deliveries/900`, { method: "DELETE" })).status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 0);
  });
});

test("si falla, no se avisa nada y el error inesperado no muestra su texto", async () => {
  const log = [];
  const sent = [];
  const orig = svc.removeStop;
  svc.removeStop = async () => { throw new Error('duplicate key value violates unique constraint "x"'); };
  const origErr = console.error;
  console.error = () => {};
  const app = express();
  app.use("/r", createRouter({ adminGuard, pool: fakePool(log), notify: async (...a) => sent.push(a) }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/r/7/stops/55`, { method: "DELETE" });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { ok: false, error: "Error en el recorrido" });
    assert.ok(log.includes("ROLLBACK"));
    assert.equal(sent.length, 0);
  } finally {
    server.close();
    svc.removeStop = orig;
    console.error = origErr;
  }
});

// Auditoría de permisos 19-nov-2026, RUT-02: la parada del pedido tiene que
// ser del recorrido del pedido; si no, no se toca nada.
test("quitar un paquete con la parada de otro recorrido se rechaza sin tocar nada", async () => {
  const sqls = [];
  const db = {
    async query(sql, params) {
      sqls.push(sql);
      if (/FROM public\.routes WHERE id = \$1/.test(sql)) return { rows: [{ id: 7, type: "DELIVERY", status: "PLANNED" }] };
      if (/FROM public\.route_stops WHERE id = \$1 AND route_id = \$2/.test(sql)) return { rows: params[0] === 55 && params[1] === 7 ? [{}] : [] };
      return { rows: [] };
    },
  };
  await assert.rejects(svc.detachDelivery(db, 7, 99, 900), (e) => e instanceof svc.RouteError && e.statusCode === 404);
  assert.equal(sqls.some((q) => /^\s*(DELETE|UPDATE|INSERT)/.test(q)), false, "no se escribió nada");
});
