// geoCheck.js: POST /v2/deliveries/geo/check (aviso de dirección antes del alta manual).
// Se prueba el cableado: permisos del alta, campos que pasan y que un error
// inesperado no se filtra. addressCheck va simulado.
const { describe, test, expect, beforeAll, afterAll, beforeEach, jest: j } = require("@jest/globals");
const express = require("express");

j.mock("../../config/database", () => ({ pool: { query: j.fn(), connect: j.fn() } }));
j.mock("../../utils/push", () => ({}));
j.mock("../../utils/notify", () => ({ NotifyUser: j.fn(), NotifyAllAdmins: j.fn(), NotifyStoreSellers: j.fn() }));
j.mock("../../utils/mercadolibre", () => ({ saveDelivery: j.fn(), updateDeliveryMLStatus: j.fn() }));
j.mock("../../integrations/lightdata", () => ({}));
j.mock("../../auth/roles", () => ({
  ...j.requireActual("../../auth/roles"),
  allowRoles: (...roles) => (req, res, next) => (roles.includes(req.user.rol) ? next() : res.status(403).json({ ok: false })),
}));
j.mock("../../auth/permissions", () => ({
  ...j.requireActual("../../auth/permissions"),
  canIfAdmin: (perm) => (req, res, next) =>
    req.user.rol !== "ADMIN" || req.user.perms.includes(perm) ? next() : res.status(403).json({ ok: false }),
}));
j.mock("./addressCheck", () => ({ checkAddress: j.fn() }));
j.mock("./publicTrackingRateLimit", () => ({ checkAndConsume: j.fn() }));

const { pool } = require("../../config/database");
const addressCheck = require("./addressCheck");
const limiter = require("./publicTrackingRateLimit");
const router = require("./geoCheck");

let server;
let base;
let user;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = user; next(); });
  app.use("/geo/check", router);
  await new Promise((ok) => { server = app.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((ok) => server.close(ok)));
beforeEach(() => {
  j.clearAllMocks();
  user = { id: 77, username: "carga1", rol: "ADMIN", perms: ["envios.cargar"] };
  limiter.checkAndConsume.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  addressCheck.checkAddress.mockResolvedValue({ checked: true, warnings: [{ code: "CP_MISMATCH", text: "x" }] });
});

const check = (body) => fetch(`${base}/geo/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const BODY = { direccion: "Calle 1", codigo_postal: "1627", localidad: "Matheu", provincia: "Buenos Aires", otro: "no pasa" };

describe("POST /geo/check", () => {
  test("devuelve los avisos y pasa solo los campos de la dirección", async () => {
    const res = await check(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, checked: true, warnings: [{ code: "CP_MISMATCH", text: "x" }] });
    expect(addressCheck.checkAddress).toHaveBeenCalledWith(pool, { direccion: "Calle 1", codigo_postal: "1627", localidad: "Matheu", provincia: "Buenos Aires" }, { includeZones: true });
    expect(limiter.checkAndConsume).toHaveBeenCalledWith("geo-check:77", { limit: 30, windowSeconds: 60 });
  });

  test("el Seller también puede (es parte de su alta), pero sin el cruce de zonas", async () => {
    user = { id: 5, username: "tienda", rol: "SELLER", perms: [] };
    expect((await check(BODY)).status).toBe(200);
    expect(addressCheck.checkAddress.mock.calls[0][2]).toEqual({ includeZones: false });
  });

  test("pasado el límite por minuto: 429 con Retry-After y sin buscar", async () => {
    limiter.checkAndConsume.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    const res = await check(BODY);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("42");
    expect(addressCheck.checkAddress).not.toHaveBeenCalled();
  });

  test("si el límite falla, la revisión sigue", async () => {
    limiter.checkAndConsume.mockRejectedValue(new Error("tabla caída"));
    const err = j.spyOn(console, "error").mockImplementation(() => {});
    expect((await check(BODY)).status).toBe(200);
    err.mockRestore();
  });

  test("un admin sin envios.cargar no puede", async () => {
    user = { username: "x", rol: "ADMIN", perms: [] };
    expect((await check(BODY)).status).toBe(403);
    expect(addressCheck.checkAddress).not.toHaveBeenCalled();
  });

  test("un chofer no puede", async () => {
    user = { username: "x", rol: "DRIVER", perms: ["envios.cargar"] };
    expect((await check(BODY)).status).toBe(403);
  });

  test("un error inesperado responde 500 sin detalles", async () => {
    addressCheck.checkAddress.mockRejectedValue(new Error("secreto interno"));
    const err = j.spyOn(console, "error").mockImplementation(() => {});
    const res = await check(BODY);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: "No se pudo revisar la dirección" });
    err.mockRestore();
  });
});
