// resolveScan.js: el modo de solo lectura que usa «Consultar» (sin alta, sin
// consultar estado y sin guardar el QR). Sin base: el pool va simulado.
const { describe, test, expect, beforeEach, afterEach, jest: j } = require("@jest/globals");

j.mock("../../config/database", () => ({ pool: { query: j.fn(), connect: j.fn() } }));

const { resolveScan, registerScanProvider, _providers } = require("./resolveScan");

const CONOCIDO = "45000000001";
const qrMl = (id) => JSON.stringify({ id, sender_id: 123456, hash_code: "abc", security_digit: "0" });

let pool;
let deps;
beforeEach(() => {
  pool = {
    query: j.fn(async (sql, params) => {
      if (sql.includes("FROM public.deliveries WHERE tracking")) return { rows: params[0] === CONOCIDO ? [{ id: 811916 }] : [] };
      return { rows: [] };
    }),
  };
  deps = { saveLabelQr: j.fn(), saveDelivery: j.fn(), updateDeliveryMLStatus: j.fn(), hasMlToken: j.fn(async () => true) };
});

describe("resolveScan", () => {
  test("por defecto guarda el QR de ML leído", async () => {
    const r = await resolveScan(pool, qrMl(CONOCIDO), { refreshStatus: false, deps });
    expect(r).toMatchObject({ kind: "delivery", deliveryId: 811916, via: "mercadolibre" });
    expect(deps.saveLabelQr).toHaveBeenCalledWith(pool, 811916, qrMl(CONOCIDO));
  });

  test("keepQr: false no guarda el QR", async () => {
    const r = await resolveScan(pool, qrMl(CONOCIDO), { allowImport: false, refreshStatus: false, keepQr: false, deps });
    expect(r.deliveryId).toBe(811916);
    expect(deps.saveLabelQr).not.toHaveBeenCalled();
  });

  test("solo lectura: un envío que Lynx no tiene da 404 y no se da de alta", async () => {
    const opts = { allowImport: false, refreshStatus: false, keepQr: false, deps };
    await expect(resolveScan(pool, qrMl("45000000999"), opts)).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
    expect(deps.saveDelivery).not.toHaveBeenCalled();
    expect(deps.hasMlToken).not.toHaveBeenCalled();
    expect(deps.saveLabelQr).not.toHaveBeenCalled();
  });

  test("solo lectura: no consulta el estado a Mercado Libre", async () => {
    await resolveScan(pool, qrMl(CONOCIDO), { allowImport: false, refreshStatus: false, keepQr: false, deps });
    expect(deps.updateDeliveryMLStatus).not.toHaveBeenCalled();
    const sql = pool.query.mock.calls.map((c) => c[0].trim());
    expect(sql.every((q) => q.startsWith("SELECT"))).toBe(true);
  });

  describe("etiqueta de un proveedor externo que Lynx no tiene", () => {
    let prov;
    beforeEach(() => {
      prov = { name: "falso", label: "Falso", parse: (x) => (x.startsWith("FALSO:") ? { externalId: x.slice(6) } : null), enabled: j.fn(() => true), importForScan: j.fn() };
      registerScanProvider(prov);
    });
    afterEach(() => { _providers.splice(_providers.indexOf(prov), 1); });

    test("solo lectura: «no está en Lynx» (404), sin importar", async () => {
      const opts = { allowImport: false, refreshStatus: false, keepQr: false, deps };
      await expect(resolveScan(pool, "FALSO:123", opts)).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND", message: "Esta etiqueta de Falso no está en Lynx" });
      expect(prov.importForScan).not.toHaveBeenCalled();
    });

    test("con importación y el proveedor apagado: sigue siendo PROVIDER_DISABLED", async () => {
      prov.enabled.mockReturnValue(false);
      await expect(resolveScan(pool, "FALSO:123", { refreshStatus: false, deps })).rejects.toMatchObject({ statusCode: 409, code: "PROVIDER_DISABLED" });
    });
  });
});
