// Página pública de seguimiento (publicTracking.js). Sin base: la base, el
// token y el límite de pedidos van simulados. La respuesta no tiene que
// cambiar por compartir el recorrido con la API externa (deliveryTrace.js).
const { describe, test, expect, beforeAll, afterAll, beforeEach, jest: j } = require("@jest/globals");
const express = require("express");

j.mock("../../config/database", () => ({ pool: { query: j.fn() } }));
j.mock("./trackingToken", () => ({ resolveTrackingToken: j.fn() }));
j.mock("./publicTrackingRateLimit", () => ({ publicTrackingRateLimit: () => (req, res, next) => next() }));
j.mock("./promiseService", () => ({ getPersistedPromise: j.fn(async () => null), toPublicPromiseJson: j.fn() }));

const { pool } = require("../../config/database");
const { resolveTrackingToken } = require("./trackingToken");
const router = require("./publicTracking");

const fila = (extra = {}) => ({
  id: 860736, lynx_code: "LP000000745", ops_status: "DELIVERED", label_printed_at: null, status_ml: null,
  last_delivery_outcome: null, service_code: "STANDARD", completed_at: "2026-12-01T22:07:35.000Z",
  created_at: "2026-12-01T12:00:00.000Z", updated_at: "2026-12-01T22:07:35.000Z", ...extra,
});

let server;
let base;
let consultas;
let envio;
let eventos;

beforeAll(async () => {
  const app = express();
  app.use(router);
  await new Promise((ok) => { server = app.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  consultas = [];
  envio = fila();
  eventos = [];
  resolveTrackingToken.mockImplementation(async () => 860736);
  pool.query.mockImplementation(async (sql) => {
    consultas.push(sql);
    if (sql.includes("public.webhook_events")) return { rows: eventos };
    return { rows: envio ? [envio] : [] };
  });
});

const pedir = async (token) => {
  const r = await fetch(`${base}/${token}`);
  return { status: r.status, body: await r.json() };
};

describe("GET /:token", () => {
  test("con historial: cada paso con su horario y solo los campos públicos", async () => {
    eventos = [
      { id: 1, event_type: "delivery.picked_up", public_status: "PICKED_UP", occurred_at: "2026-12-01T17:26:31.000Z", payload: { interno: true } },
      { id: 2, event_type: "delivery.delivered", public_status: "DELIVERED", occurred_at: "2026-12-01T22:07:35.000Z", payload: { interno: true } },
    ];
    const { status, body } = await pedir("tok");
    expect(status).toBe(200);
    expect(body.tracking).toEqual({
      lynx_code: "LP000000745",
      service_code: "STANDARD",
      public_status: "DELIVERED",
      delivered_at: "2026-12-01T22:07:35.000Z",
      last_updated_at: "2026-12-01T22:07:35.000Z",
      timeline: [
        { public_status: "PICKED_UP", event_type: "delivery.picked_up", occurred_at: "2026-12-01T17:26:31.000Z" },
        { public_status: "DELIVERED", event_type: "delivery.delivered", occurred_at: "2026-12-01T22:07:35.000Z" },
      ],
      promise: null,
    });
  });

  test("sin historial: solo el estado actual, con la fecha del último cambio", async () => {
    envio = fila({ ops_status: "OUT_FOR_DELIVERY", completed_at: null, updated_at: "2026-12-01T20:28:24.000Z" });
    const { body } = await pedir("tok");
    expect(body.tracking.timeline).toEqual([
      { public_status: "OUT_FOR_DELIVERY", event_type: null, occurred_at: "2026-12-01T20:28:24.000Z" },
    ]);
    expect(body.tracking.delivered_at).toBeNull();
  });

  test("la página pública no informa al chofer", async () => {
    const { body } = await pedir("tok");
    expect(Object.keys(body.tracking)).not.toContain("driver_name");
    expect(consultas.join("\n")).not.toContain("first_name");
  });

  test("token que no existe: 404 genérico y no se consulta nada del envío", async () => {
    resolveTrackingToken.mockImplementation(async () => null);
    const { status, body } = await pedir("cualquiera");
    expect(status).toBe(404);
    expect(body).toEqual({ ok: false, error: "No encontramos ese seguimiento" });
    expect(consultas).toEqual([]);
  });
});
