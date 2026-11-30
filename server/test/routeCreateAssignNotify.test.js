// Crear una colecta (POST /v2/routes) ya asignada a un chofer también lo avisa:
// antes la asignación al crear no mandaba nada y el chofer se enteraba al abrir
// la app. Mismo criterio que PUT /:id/driver (ver routeDriverAssignNotify.test.js):
// aviso después del COMMIT, solo colectas, solo si hay chofer.
//
// Sin base real: el permiso se reemplaza antes de cargar el router, y
// createRoute/assignDriver van con dobles, igual que en routeDriverAssignNotify.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const roles = require("../auth/roles");
roles.requireAdminPermit = () => (req, _res, next) => { req.user = { id: 1, username: "admin", rol: "ADMIN" }; next(); };
roles.allowRoles = () => (req, _res, next) => { req.user = { id: 1, username: "admin", rol: "ADMIN" }; next(); };
// Las rutas de administración ya no usan requireAdminPermit sino permisos por
// tipo de recorrido: en estas pruebas sin base se reemplazan con adminGuard.
const adminGuard = (req, _res, next) => { req.user = { id: 1, username: "admin", rol: "ADMIN" }; next(); };
const svc = require("../current/routes/routeService");
const { createRouter } = require("../current/routes/routes");

// driver 5 → user 99.
function fakePool(log) {
  return {
    async connect() {
      return {
        async query(sql, params) {
          log.push(/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? sql : "query");
          if (/FROM public\.driver_data WHERE id = \$1/.test(sql)) return { rows: params[0] === 5 ? [{ user_id: 99 }] : [] };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

async function withRouter({ created, assigned }, fn) {
  const log = [], sent = [];
  const orig = { createRoute: svc.createRoute, assignDriver: svc.assignDriver };
  svc.createRoute = async () => created;
  svc.assignDriver = async () => assigned;
  const app = express();
  app.use(express.json());
  app.use("/r", createRouter({ adminGuard, pool: fakePool(log), notify: async (userId, message) => { sent.push({ userId, message, after: [...log] }); } }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/r`, { sent });
  } finally {
    server.close();
    Object.assign(svc, orig);
  }
}
const post = (base, body) => fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const esperar = () => new Promise((r) => setTimeout(r, 20));

test("crear una colecta con chofer avisa al chofer, después del COMMIT, sin mandar los avisos en la respuesta", async () => {
  await withRouter(
    { created: { id: 7, type: "PICKUP", driver_id: null }, assigned: { id: 7, type: "PICKUP", driver_id: 5 } },
    async (base, { sent }) => {
      const res = await post(base, { type: "PICKUP", scheduled_date: "2026-11-20", driver_id: 5 });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.route.id, 7);
      assert.equal(body.notifications, undefined);
      await esperar();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].userId, 99);
      assert.equal(sent[0].message.type, "PICKUP_ASSIGNED");
      assert.deepEqual(sent[0].message.data, { routeId: 7 });
      assert.equal(sent[0].after.at(-1), "COMMIT");
    }
  );
});

test("crear una colecta sin chofer, o con driver_id null, no avisa a nadie", async () => {
  await withRouter(
    { created: { id: 7, type: "PICKUP", driver_id: null }, assigned: null },
    async (base, { sent }) => {
      assert.equal((await post(base, { type: "PICKUP", scheduled_date: "2026-11-20" })).status, 201);
      assert.equal((await post(base, { type: "PICKUP", scheduled_date: "2026-11-20", driver_id: null })).status, 201);
      await esperar();
      assert.equal(sent.length, 0);
    }
  );
});

test("crear un reparto (DELIVERY) con chofer no genera este aviso", async () => {
  await withRouter(
    { created: { id: 8, type: "DELIVERY", driver_id: null }, assigned: { id: 8, type: "DELIVERY", driver_id: 5 } },
    async (base, { sent }) => {
      assert.equal((await post(base, { type: "DELIVERY", scheduled_date: "2026-11-20", driver_id: 5 })).status, 201);
      await esperar();
      assert.equal(sent.length, 0);
    }
  );
});

test("un driver_id inválido falla con 400 y no avisa", async () => {
  await withRouter(
    { created: { id: 7, type: "PICKUP", driver_id: null }, assigned: null },
    async (base, { sent }) => {
      assert.equal((await post(base, { type: "PICKUP", scheduled_date: "2026-11-20", driver_id: "abc" })).status, 400);
      await esperar();
      assert.equal(sent.length, 0);
    }
  );
});
