// API externa (external.js): lo que suma el seguimiento a las respuestas.
// Sin base: la base, el límite de pedidos y los tokens van simulados; el
// armado de la respuesta y deliveryTrace.js corren de verdad.
const { describe, test, expect, beforeAll, afterAll, beforeEach, jest: j } = require("@jest/globals");
const express = require("express");

j.mock("../../config/database", () => ({ pool: { query: j.fn(), connect: j.fn() } }));
// El aviso por push exige sus claves al cargarse y estas rutas no avisan nada.
j.mock("../../utils/push", () => ({}));
j.mock("../delivery/rateLimitService", () => ({
  rateLimitMiddlewareForExternalIdentity: () => (req, res, next) => next(),
}));
j.mock("../delivery/trackingToken", () => ({
  ensureTrackingToken: j.fn(async () => "tok"),
  activeTrackingTokensBulk: j.fn(async () => new Map()),
  buildTrackingUrl: () => null,
  regenerateTrackingToken: j.fn(),
}));
j.mock("../delivery/promiseService", () => ({
  ...j.requireActual("../delivery/promiseService"),
  getPersistedPromise: j.fn(async () => null),
  getPersistedPromisesBulk: j.fn(async () => new Map()),
}));

const { pool } = require("../../config/database");
const router = require("./external");

const STORE = { store_id: 17, nombre_fantasia: "Tienda de prueba" };
const fila = (extra = {}) => ({
  id: 860736, lynx_code: "LP000000745", account_id: 310, ops_status: "OUT_FOR_DELIVERY", label_printed_at: null,
  status_ml: null, last_delivery_outcome: null, driver_first_name: null, twin_driver_first_name: "SEBASTIAN ARIEL",
  assigned_at: "2026-12-01T20:28:24.000Z", pickup_at: "2026-12-01T17:26:31.000Z", completed_at: null,
  created_at: "2026-12-01T12:00:00.000Z", updated_at: "2026-12-01T20:28:24.000Z", ...extra,
});

let server;
let base;
let consultas; // SQL de cada consulta que llegó a la base simulada
let envios;
let eventos;

function responder(sql, params) {
  consultas.push({ sql, params });
  if (sql.includes("public.webhook_events")) return { rows: eventos };
  if (sql.includes("FROM public.deliveries d")) return { rows: envios };
  return { rows: [] };
}

beforeAll(async () => {
  const app = express();
  app.use((req, res, next) => { req.store = STORE; next(); });
  app.use(router);
  await new Promise((ok) => { server = app.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  consultas = [];
  envios = [fila()];
  eventos = [];
  pool.query.mockImplementation(async (sql, params) => responder(sql, params));
  pool.connect.mockImplementation(async () => ({ query: async (sql, params) => responder(sql, params), release: () => {} }));
});

const pedir = async (ruta) => {
  const r = await fetch(base + ruta);
  return { status: r.status, body: await r.json() };
};

describe("GET /deliveries/:id", () => {
  test("en reparto: nombre de pila del chofer y recorrido con sus horarios", async () => {
    eventos = [
      { event_type: "delivery.picked_up", public_status: "PICKED_UP", occurred_at: "2026-12-01T17:26:31.000Z", id: 1, payload: {} },
      { event_type: "delivery.out_for_delivery", public_status: "OUT_FOR_DELIVERY", occurred_at: "2026-12-01T20:28:24.000Z", id: 2, payload: {} },
    ];
    const { status, body } = await pedir("/deliveries/860736");
    expect(status).toBe(200);
    expect(body.delivery.driver_name).toBe("Sebastian");
    expect(body.delivery.pickup_at).toBe("2026-12-01T17:26:31.000Z");
    expect(body.delivery.assigned_at).toBe("2026-12-01T20:28:24.000Z");
    expect(body.delivery.timeline).toEqual([
      { public_status: "PICKED_UP", event_type: "delivery.picked_up", occurred_at: "2026-12-01T17:26:31.000Z" },
      { public_status: "OUT_FOR_DELIVERY", event_type: "delivery.out_for_delivery", occurred_at: "2026-12-01T20:28:24.000Z" },
    ]);
  });

  test("la consulta del envío trae al chofer y sigue aislada por tienda", async () => {
    await pedir("/deliveries/860736");
    const { sql, params } = consultas.find((c) => c.sql.includes("FROM public.deliveries d"));
    expect(sql).toContain("driver_first_name");
    expect(sql).toContain("public.native_lightdata_links");
    expect(sql).toContain("d.store_id = $2");
    expect(params).toEqual([860736, 17, null]);
  });

  test("antes de salir a reparto no se informa chofer; sin historial, solo el estado actual", async () => {
    envios = [fila({ ops_status: "COLLECTED", assigned_at: null, updated_at: "2026-12-01T17:26:31.000Z" })];
    const { body } = await pedir("/deliveries/860736");
    expect(body.delivery.driver_name).toBeNull();
    expect(body.delivery.timeline).toEqual([
      { public_status: "PICKED_UP", event_type: null, occurred_at: "2026-12-01T17:26:31.000Z" },
    ]);
  });

  test("envío de otra tienda: 404 y no se consulta su recorrido", async () => {
    envios = [];
    const { status, body } = await pedir("/deliveries/860736");
    expect(status).toBe(404);
    expect(body.delivery).toBeUndefined();
    expect(consultas.some((c) => c.sql.includes("public.webhook_events"))).toBe(false);
  });
});

describe("GET /deliveries", () => {
  test("cada envío trae driver_name; el recorrido no va en el listado", async () => {
    envios = [fila(), fila({ id: 860737, ops_status: "ENTERED", twin_driver_first_name: null })];
    const { status, body } = await pedir("/deliveries");
    expect(status).toBe(200);
    expect(body.deliveries.map((d) => d.driver_name)).toEqual(["Sebastian", null]);
    expect(body.deliveries.every((d) => !("timeline" in d))).toBe(true);
    expect(consultas.some((c) => c.sql.includes("public.webhook_events"))).toBe(false);
    expect(consultas.find((c) => c.sql.includes("FROM public.deliveries d")).sql).toContain("public.native_lightdata_links");
  });
});
