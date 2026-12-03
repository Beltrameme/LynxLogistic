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
const guardado = { ESTADOS: { CALCULANDO: "RUNNING" }, listar: j.fn(), leer: j.fn(), reservar: j.fn(), cerrarColgados: j.fn() };
const calcular = j.fn();
const motor = async () => ({});
let sinMotor;

beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => { req.user = usuario; next(); }); // hace de verifyToken
  const ahora = () => new Date("2026-11-26T15:00:00Z"); // 26-nov, 12:00 en Buenos Aires
  app.use("/v2/planning", createRouter({ pool: "pool", guardado, motor, calcular, ahora }));
  app.use("/sin-motor", createRouter({ pool: "pool", guardado, calcular, ahora }));
  await new Promise((ok) => { server = app.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}/v2/planning`;
  sinMotor = `http://127.0.0.1:${server.address().port}/sin-motor`;
});
afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  usuario = { id: 1, rol: "ADMIN" };
  perfil = "ADMIN_TOTAL";
  pool.connect.mockImplementation(async () => ({ query: async () => ({ rows: perfil ? [{ profile: perfil }] : [] }), release: () => {} }));
  guardado.listar.mockReset().mockResolvedValue([{ fecha: "2026-11-25", status: "DONE" }]);
  guardado.leer.mockReset().mockResolvedValue({ fecha: "2026-11-25", status: "DONE", solution: { recorridos: [] } });
  guardado.reservar.mockReset().mockResolvedValue(true);
  guardado.cerrarColgados.mockReset().mockResolvedValue(0);
  calcular.mockReset().mockResolvedValue({ status: "DONE" });
});

const pedir = async (ruta, opciones = {}) => {
  const r = await fetch((opciones.base || base) + ruta, { method: opciones.method || "GET" });
  return { status: r.status, body: await r.json() };
};
const correr = (fecha, opciones = {}) => pedir(`/plans/${fecha}/run`, { method: "POST", ...opciones });

test("solo Admin Total: sin sesión, otro rol u otro perfil no entran", async () => {
  usuario = undefined;
  assert.equal((await pedir("/plans")).status, 401);
  usuario = { id: 2, rol: "DRIVER" };
  assert.equal((await pedir("/plans")).status, 403);
  usuario = { id: 1, rol: "ADMIN" };
  perfil = "COORDINADOR";
  assert.equal((await pedir("/plans")).status, 403);
  assert.equal((await pedir("/plans/2026-11-25")).status, 403);
  assert.equal((await correr("2026-11-25")).status, 403);
  assert.equal(guardado.listar.mock.calls.length + guardado.leer.mock.calls.length + guardado.reservar.mock.calls.length, 0);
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

test("calcular un día a mano: lo reserva (aunque ya estuviera hecho), responde 202 y sigue en segundo plano", async () => {
  expect(await correr("2026-11-25")).toEqual({ status: 202, body: { ok: true, fecha: "2026-11-25", status: "RUNNING" } });
  expect(guardado.reservar.mock.calls).toEqual([["pool", "2026-11-25", { rehacer: true }]]);
  assert.equal(guardado.cerrarColgados.mock.calls.length, 1);
  assert.equal(calcular.mock.calls.length, 1);
  const [pool, fecha, opciones] = calcular.mock.calls[0];
  assert.equal(pool, "pool");
  assert.equal(fecha, "2026-11-25");
  assert.equal(opciones.reservado, true);
  assert.equal(opciones.motor, motor);
});

test("calcular un día a mano: no arranca si ya se está calculando, si es hoy o futuro, o si no hay motor", async () => {
  guardado.reservar.mockResolvedValue(false);
  assert.equal((await correr("2026-11-25")).status, 409);
  guardado.reservar.mockResolvedValue(true);
  assert.equal((await correr("2026-11-26")).status, 400); // hoy: el día no cerró
  assert.equal((await correr("2026-12-01")).status, 400);
  assert.equal((await correr("ayer")).status, 400);
  const r = await correr("2026-11-25", { base: sinMotor });
  assert.equal(r.status, 503);
  assert.match(r.body.error, /PLANNING_MOTOR_URL/);
  assert.equal(calcular.mock.calls.length, 0);
});
