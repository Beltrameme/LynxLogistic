// Consultas de planes (planningRoutes.js). Sin base: el perfil y los planes van simulados.
// Lo que llega por fetch o por los simulados de jest se compara con expect().toEqual
// (assert.deepEqual lo da por distinto dentro de jest).
const { test, expect, beforeAll, afterAll, beforeEach, jest: j } = require("@jest/globals");
const assert = require("node:assert/strict");
const express = require("express");

j.mock("../../config/database", () => ({ pool: { connect: j.fn() } }));

const { pool } = require("../../config/database");
const { createRouter } = require("./planningRoutes");

let server;
let base;
let usuario;
let perfil;
const guardado = { listar: j.fn(), leer: j.fn() };

beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => { req.user = usuario; next(); }); // hace de verifyToken
  app.use("/v2/planning", createRouter({ pool: "pool", guardado }));
  await new Promise((ok) => { server = app.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}/v2/planning`;
});
afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  usuario = { id: 1, rol: "ADMIN" };
  perfil = "ADMIN_TOTAL";
  pool.connect.mockImplementation(async () => ({ query: async () => ({ rows: perfil ? [{ profile: perfil }] : [] }), release: () => {} }));
  guardado.listar.mockReset().mockResolvedValue([{ fecha: "2026-11-25", status: "DONE" }]);
  guardado.leer.mockReset().mockResolvedValue({ fecha: "2026-11-25", status: "DONE", solution: { recorridos: [] } });
});

const pedir = async (ruta) => {
  const r = await fetch(base + ruta);
  return { status: r.status, body: await r.json() };
};

test("solo Admin Total: sin sesión, otro rol u otro perfil no entran", async () => {
  usuario = undefined;
  assert.equal((await pedir("/plans")).status, 401);
  usuario = { id: 2, rol: "DRIVER" };
  assert.equal((await pedir("/plans")).status, 403);
  usuario = { id: 1, rol: "ADMIN" };
  perfil = "COORDINADOR";
  assert.equal((await pedir("/plans")).status, 403);
  assert.equal((await pedir("/plans/2026-11-25")).status, 403);
  assert.equal(guardado.listar.mock.calls.length + guardado.leer.mock.calls.length, 0);
});

test("lista de días, con el límite acotado", async () => {
  expect(await pedir("/plans")).toEqual({ status: 200, body: { ok: true, plans: [{ fecha: "2026-11-25", status: "DONE" }] } });
  await pedir("/plans?limit=7");
  await pedir("/plans?limit=5000");
  await pedir("/plans?limit=abc");
  expect(guardado.listar.mock.calls.map((c) => c[1])).toEqual([30, 7, 90, 30]);
});

test("un día: el plan, 404 si no hay y 400 si la fecha está mal", async () => {
  const ok = await pedir("/plans/2026-11-25");
  assert.equal(ok.status, 200);
  expect(ok.body.plan).toEqual({ fecha: "2026-11-25", status: "DONE", solution: { recorridos: [] } });
  expect(guardado.leer.mock.calls[0]).toEqual(["pool", "2026-11-25"]);
  guardado.leer.mockResolvedValue(null);
  assert.equal((await pedir("/plans/2026-11-24")).status, 404);
  assert.equal((await pedir("/plans/ayer")).status, 400);
  assert.equal((await pedir("/plans/2026-13-45")).status, 400);
});

test("si falla la base responde 500 sin el detalle interno", async () => {
  const consola = j.spyOn(console, "error").mockImplementation(() => {});
  guardado.listar.mockRejectedValue(new Error("relation planning_plans does not exist"));
  const r = await pedir("/plans");
  consola.mockRestore();
  expect(r).toEqual({ status: 500, body: { ok: false, error: "No se pudieron leer los planes" } });
});
