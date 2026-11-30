// Etapa 1 de colectas (ver informe "LYNX — auditoría final colectas"):
// asignar o reasignar una colecta (PICKUP) a mano avisa al chofer nuevo y,
// si había otro, le avisa que la perdió — después del COMMIT, nunca si la
// transacción falla, y nunca dos veces si se "reasigna" al mismo chofer.
// Reparto y Turbo no cambian de comportamiento en esta asignación directa.
//
// Sin base real: el permiso se reemplaza antes de cargar el router, y
// loadRoute/assignDriver van con dobles — igual que routeStopRemovalNotify.test.js,
// que es el precedente exacto de este patrón. driverUserId() sí corre real
// contra el fakePool, porque es la función nueva que más vale ejercitar.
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

// driver 3 → user 42 ("el chofer de antes"), driver 5 → user 99 ("el nuevo").
function fakePool(log) {
  return {
    async connect() {
      return {
        async query(sql, params) {
          log.push(/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) ? sql : "query");
          if (/FROM public\.driver_data WHERE id = \$1/.test(sql)) {
            if (params[0] === 3) return { rows: [{ user_id: 42 }] };
            if (params[0] === 5) return { rows: [{ user_id: 99 }] };
            return { rows: [] };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

async function withRouter({ before, after }, fn) {
  const log = [];
  const sent = [];
  const orig = { loadRoute: svc.loadRoute, assignDriver: svc.assignDriver };
  svc.loadRoute = async () => before;
  svc.assignDriver = async () => after;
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

test("asignar una colecta nueva (sin chofer antes) avisa solo al chofer nuevo, después del COMMIT", async () => {
  await withRouter(
    { before: { id: 7, type: "PICKUP", driver_id: null }, after: { id: 7, type: "PICKUP", driver_id: 5 } },
    async (base, { sent }) => {
      const res = await fetch(`${base}/7/driver`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: 5 }) });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.route.id, 7);
      assert.equal(body.notifications, undefined, "la lista de avisos no viaja en la respuesta");
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].userId, 99);
      assert.equal(sent[0].message.type, "PICKUP_ASSIGNED");
      assert.deepEqual(sent[0].message.data, { routeId: 7 });
      assert.equal(sent[0].after.at(-1), "COMMIT", "el aviso sale después del COMMIT");
    }
  );
});

test("reasignar al mismo chofer que ya tenía la colecta no genera ningún aviso", async () => {
  await withRouter(
    { before: { id: 7, type: "PICKUP", driver_id: 3 }, after: { id: 7, type: "PICKUP", driver_id: 3 } },
    async (base, { sent }) => {
      const res = await fetch(`${base}/7/driver`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: 3 }) });
      assert.equal(res.status, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 0);
    }
  );
});

test("reasignar de A a B avisa a los dos: a B que se la asignaron, a A que la perdió", async () => {
  await withRouter(
    { before: { id: 7, type: "PICKUP", driver_id: 3 }, after: { id: 7, type: "PICKUP", driver_id: 5 } },
    async (base, { sent }) => {
      const res = await fetch(`${base}/7/driver`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: 5 }) });
      assert.equal(res.status, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 2);
      const toB = sent.find((s) => s.userId === 99);
      const toA = sent.find((s) => s.userId === 42);
      assert.equal(toB.message.type, "PICKUP_ASSIGNED");
      assert.equal(toA.message.type, "PICKUP_REASSIGNED");
      assert.match(toA.message.body, /Ya no tenés esta colecta|se reasignó/i);
    }
  );
});

test("desasignar (driver_id: null) solo avisa al chofer que la tenía, que la perdió", async () => {
  await withRouter(
    { before: { id: 7, type: "PICKUP", driver_id: 3 }, after: { id: 7, type: "PICKUP", driver_id: null } },
    async (base, { sent }) => {
      const res = await fetch(`${base}/7/driver`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: null }) });
      assert.equal(res.status, 200);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 1);
      assert.equal(sent[0].userId, 42);
      assert.equal(sent[0].message.type, "PICKUP_REASSIGNED");
    }
  );
});

test("reparto (DELIVERY) y turbo (TURBO) no generan aviso en esta asignación directa", async () => {
  for (const type of ["DELIVERY", "TURBO"]) {
    await withRouter(
      { before: { id: 7, type, driver_id: 3 }, after: { id: 7, type, driver_id: 5 } },
      async (base, { sent }) => {
        const res = await fetch(`${base}/7/driver`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: 5 }) });
        assert.equal(res.status, 200, type);
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(sent.length, 0, type);
      }
    );
  }
});

test("si assignDriver falla (ROLLBACK), no se avisa nada", async () => {
  const log = [];
  const sent = [];
  const orig = { loadRoute: svc.loadRoute, assignDriver: svc.assignDriver };
  svc.loadRoute = async () => ({ id: 7, type: "PICKUP", driver_id: null });
  svc.assignDriver = async () => { throw new Error("driver_id inexistente o inactivo"); };
  const origErr = console.error;
  console.error = () => {};
  const app = express();
  app.use(express.json());
  app.use("/r", createRouter({ adminGuard, pool: fakePool(log), notify: async (...a) => sent.push(a) }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/r/7/driver`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ driver_id: 5 }) });
    assert.equal(res.status, 500, "un error inesperado (no RouteError) cae en el 500 genérico, igual que en routeStopRemovalNotify.test.js");
    assert.ok(log.includes("ROLLBACK"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 0);
  } finally {
    server.close();
    Object.assign(svc, orig);
    console.error = origErr;
  }
});

// Prueba funcional de colectas (Etapa 2, verificación de punta a punta):
// GET /v2/routes y /mine ya decoraban confirmation_state (ver decorate() en
// routes.js); GET /:id no lo hacía — la pantalla de detalle (web y, sobre
// todo, mobile: su RouteDetail ya trae el campo tipado) no veía si el chofer
// había aceptado la colecta. Se detectó probando el circuito real contra la
// base local, no por auditoría.
test("GET /:id devuelve confirmation_state, igual que la lista y /mine", async () => {
  const orig = { getRoute: svc.getRoute };
  svc.getRoute = async () => ({
    id: 7, type: "PICKUP", status: "ASSIGNED", driver_id: 5, template_id: 3,
    driver_confirmation: null, scheduled_date: "2026-01-01", departure_time: "09:00:00",
  });
  const app = express();
  app.use(express.json());
  app.use("/r", createRouter({ adminGuard, pool: fakePool([]), notify: async () => {} }));
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/r/7`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok("confirmation_state" in body.route, "GET /:id debe traer confirmation_state como la lista");
  } finally {
    server.close();
    Object.assign(svc, orig);
  }
});
