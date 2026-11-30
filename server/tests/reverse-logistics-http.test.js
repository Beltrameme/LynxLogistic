// B2: PUT/GET /v2/deliveries/:id/reverse-logistics por HTTP, con el
// requireProfile real (Coordinador o Admin Total) y un Postgres simulado.
// Push y la base se reemplazan antes de cargar el router (sin .env ni red).
//
//   node --test tests/reverse-logistics-http.test.js

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const express = require("express");

const PROFILE_BY_USER = { 1: "COORDINADOR", 2: "ADMIN_TOTAL", 3: "PICKER", 4: "LIQUIDACIONES", 5: null };
const state = { delivery: { reverse_kind: null, reverse_note: null }, received: null, writes: [] };

function query(sql, params = []) {
  const q = sql.replace(/\s+/g, " ").trim();
  if (/^(INSERT|UPDATE|DELETE)/.test(q)) state.writes.push({ sql: q, params });
  if (/FROM public\.admin_data WHERE user_id = \$1/.test(q)) {
    const p = PROFILE_BY_USER[params[0]];
    return { rows: p ? [{ profile: p }] : [] };
  }
  if (/FROM public\.deliveries WHERE id = \$1 FOR UPDATE/.test(q) || /SELECT id::int AS delivery_id, reverse_kind/.test(q)) {
    return { rows: params[0] === 404 ? [] : [{ delivery_id: params[0], ...state.delivery }] };
  }
  if (/FROM public\.baul_movements WHERE delivery_id = \$1 AND kind = 'ITEM'/.test(q)) return { rows: state.received ? [state.received] : [] };
  if (/^UPDATE public\.deliveries SET reverse_kind/.test(q)) Object.assign(state.delivery, { reverse_kind: params[1], reverse_note: params[2] });
  return { rows: [] };
}
const client = { query: async (s, p) => query(s, p), release() {} };
const pool = { query: async (s, p) => query(s, p), connect: async () => client, on() {} };

const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, "..", rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub("config/database.js", { pool });
stub("utils/push.js", new Proxy({}, { get: () => async () => {} }));

const router = require("../current/delivery/delivery");

let server, base;
test.before(() => {
  const app = express();
  app.use(express.json());
  app.use("/v2/deliveries", (req, _res, next) => {
    const id = Number(req.headers["x-user"]);
    req.user = { id, username: `u${id}`, rol: req.headers["x-rol"] ?? "ADMIN" };
    next();
  }, router);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server?.close());
test.beforeEach(() => { state.delivery = { reverse_kind: null, reverse_note: null }; state.received = null; state.writes = []; });

const call = async (method, id, user, body, rol) => {
  const res = await fetch(`${base}/v2/deliveries/${id}/reverse-logistics`, {
    method, headers: { "content-type": "application/json", "x-user": String(user), ...(rol ? { "x-rol": rol } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
};

test("Coordinador marca: 200, queda auditado con su usuario", async () => {
  const r = await call("PUT", 10, 1, { kind: "CAMBIO", note: "talle M" });
  assert.equal(r.status, 200);
  assert.equal(r.body.changed, true);
  const log = state.writes.find((w) => /delivery_reverse_log/.test(w.sql));
  assert.deepEqual(log.params, [10, null, null, "CAMBIO", "talle M", "u1"]);
});

test("Admin Total modifica y consulta el detalle", async () => {
  state.delivery = { reverse_kind: "CAMBIO", reverse_note: null };
  assert.equal((await call("PUT", 10, 2, { kind: "RECUPERO" })).status, 200);
  const g = await call("GET", 10, 2);
  assert.equal(g.status, 200);
  assert.equal(g.body.reverse.kind, "RECUPERO");
});

test("sin permiso: Picker, Liquidaciones, admin sin perfil, chofer o tienda → 403 y nada escrito", async () => {
  for (const [user, rol] of [[3], [4], [5], [1, "DRIVER"], [1, "SELLER"]]) {
    const r = await call("PUT", 10, user, { kind: "CAMBIO" }, rol);
    assert.equal(r.status, 403, `${user} ${rol ?? "ADMIN"}`);
    assert.equal((await call("GET", 10, user, null, rol)).status, 403);
  }
  assert.equal(state.writes.length, 0);
});

test("errores: tipo inválido 400, id inválido 400, inexistente 404, ya recibido 409 con code", async () => {
  assert.equal((await call("PUT", 10, 1, { kind: "REENTREGA" })).status, 400);
  assert.equal((await call("PUT", "abc", 1, { kind: "CAMBIO" })).status, 400);
  assert.equal((await call("PUT", 404, 1, { kind: "CAMBIO" })).status, 404);
  state.delivery = { reverse_kind: "CAMBIO", reverse_note: null };
  state.received = { movement_id: 1 };
  const r = await call("PUT", 10, 1, { kind: null });
  assert.deepEqual([r.status, r.body.code], [409, "REVERSE_ALREADY_RECEIVED"]);
  assert.equal(state.writes.length, 0);
});

test("reintento del mismo PUT (doble toque, red inestable): un solo registro", async () => {
  await call("PUT", 10, 1, { kind: "OTRO", note: "un control" });
  await call("PUT", 10, 1, { kind: "OTRO", note: "un control" });
  assert.equal(state.writes.filter((w) => /delivery_reverse_log/.test(w.sql)).length, 1);
});
