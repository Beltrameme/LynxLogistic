// warehouse.js: la ruta de «Consultar» (POST /lookup). Sin base: permisos,
// depósito, resolvedor de escaneo y lookupService van simulados; se prueba
// el cableado (permiso, opciones de solo lectura, depósito y errores).
const { describe, test, expect, beforeAll, afterAll, beforeEach, jest: j } = require("@jest/globals");
const express = require("express");

j.mock("../../config/database", () => ({ pool: { query: j.fn(), connect: j.fn() } }));
// El aviso por push exige sus claves al cargarse y esta ruta no avisa nada.
j.mock("../../utils/push", () => ({}));
j.mock("../../utils/mercadolibre", () => ({ saveDelivery: j.fn(), updateDeliveryMLStatus: j.fn() }));
j.mock("../../integrations/lightdata", () => ({}));
// Permiso simulado: el pedido trae los suyos en req.user.perms.
j.mock("../../auth/permissions", () => ({
  ...j.requireActual("../../auth/permissions"),
  can: (...perms) => (req, res, next) =>
    perms.some((p) => req.user.perms.includes(p)) ? next() : res.status(403).json({ ok: false, error: "sin permiso" }),
}));
j.mock("../../auth/roles", () => ({
  ...j.requireActual("../../auth/roles"),
  requirePickerWarehouse: () => (req, res, next) => next(),
  resolvePickerWarehouseId: j.fn(async () => null),
  assignedWarehouseId: j.fn(async () => null),
}));
j.mock("./shelfService", () => ({ ...j.requireActual("./shelfService"), defaultWarehouseId: j.fn(async () => 1) }));
j.mock("./lookupService", () => ({ lookupDelivery: j.fn() }));
j.mock("../scan/resolveScan", () => ({ ...j.requireActual("../scan/resolveScan"), resolveScan: j.fn() }));

const { pool } = require("../../config/database");
const roles = require("../../auth/roles");
const lookup = require("./lookupService");
const scan = require("../scan/resolveScan");
const router = require("./warehouse");

let server;
let base;
let user;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = user; next(); });
  app.use(router);
  await new Promise((ok) => { server = app.listen(0, "127.0.0.1", ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((ok) => server.close(ok)));

beforeEach(() => {
  j.clearAllMocks();
  user = { username: "picker1", rol: "ADMIN", perms: ["deposito.ver"] };
  scan.resolveScan.mockResolvedValue({ kind: "delivery", deliveryId: 811916, via: "mercadolibre", ml: {} });
  lookup.lookupDelivery.mockResolvedValue({ expected_shelf: { code: "LOG-CBM" }, current_shelf: null, warnings: [] });
});

const consultar = (body, query = "") =>
  fetch(`${base}/lookup${query}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("POST /lookup", () => {
  test("resuelve el QR en modo solo lectura y devuelve la consulta", async () => {
    const res = await consultar({ qr: "{\"id\":45000000001}" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, expected_shelf: { code: "LOG-CBM" }, current_shelf: null, warnings: [] });
    expect(scan.resolveScan).toHaveBeenCalledWith(pool, "{\"id\":45000000001}", { allowImport: false, refreshStatus: false, keepQr: false });
    expect(lookup.lookupDelivery).toHaveBeenCalledWith(pool, { deliveryId: 811916, warehouseId: 1 });
  });

  test("el picker consulta con su depósito", async () => {
    roles.resolvePickerWarehouseId.mockResolvedValue(7);
    await consultar({ qr: "LP000000001" });
    expect(lookup.lookupDelivery).toHaveBeenCalledWith(pool, { deliveryId: 811916, warehouseId: 7 });
  });

  test("el picker no puede consultar otro depósito", async () => {
    roles.resolvePickerWarehouseId.mockResolvedValue(7);
    const res = await consultar({ qr: "LP000000001" }, "?warehouse_id=8");
    expect(res.status).toBe(403);
    expect(lookup.lookupDelivery).not.toHaveBeenCalled();
  });

  test("sin permiso de ver el depósito: 403", async () => {
    user = { ...user, perms: [] };
    const res = await consultar({ qr: "LP000000001" });
    expect(res.status).toBe(403);
    expect(scan.resolveScan).not.toHaveBeenCalled();
  });

  test("un envío que Lynx no tiene: el error del escaneo tal cual", async () => {
    scan.resolveScan.mockRejectedValue(new scan.ScanError("El envío 45000000999 no está en Lynx", 404, "NOT_FOUND"));
    const res = await consultar({ qr: "45000000999" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: "El envío 45000000999 no está en Lynx", code: "NOT_FOUND" });
  });

  test("un error inesperado no expone el detalle", async () => {
    lookup.lookupDelivery.mockRejectedValue(new Error("se cayó la base"));
    const err = j.spyOn(console, "error").mockImplementation(() => {});
    const res = await consultar({ qr: "LP000000001" });
    err.mockRestore();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: "Error en el depósito" });
  });
});
