// addressCheck.checkAddress: qué avisa el alta manual antes de crear el envío.
// Sin base ni LocationIQ: el buscador se pasa simulado y la regla de
// estanterías (shelfService) también.
const { describe, test, expect, beforeEach, jest: j } = require("@jest/globals");

j.mock("../../config/database", () => ({ pool: { query: j.fn(), connect: j.fn() } }));
j.mock("../warehouse/shelfService", () => ({
  defaultWarehouseId: j.fn(async () => 1),
  shelfForDelivery: j.fn(),
  shelfForPostalCode: j.fn(),
}));

const shelves = require("../warehouse/shelfService");
const geocode = require("./geocoding/geocodeService");
const { checkAddress } = require("./addressCheck");

const AURA = { id: 157, code: "LOG-AURA", unclassified: false };
const CBM = { id: 156, code: "LOG-CBM", unclassified: false };
const INPUT = { direccion: "Av. Siempreviva 742", codigo_postal: "1627", localidad: "Matheu", provincia: "Buenos Aires" };
const cand = (over = {}) => ({
  latitude: -34.38, longitude: -58.84, postalCode: "1627",
  confidence: { level: "high", reasons: ["street matched", "housenumber matched", "postal code matched"] },
  ...over,
});
const search = (list) => j.fn(async () => list);
const codes = (out) => out.warnings.map((w) => w.code);

beforeEach(() => {
  j.clearAllMocks();
  shelves.shelfForDelivery.mockResolvedValue({ ...CBM, matched_by: "polygon" });
  shelves.shelfForPostalCode.mockResolvedValue(CBM);
});

describe("checkAddress", () => {
  test("dirección encontrada, mismo CP y misma zona: sin avisos", async () => {
    const s = search([cand()]);
    const out = await checkAddress({}, INPUT, { search: s });
    expect(out).toEqual({ checked: true, warnings: [] });
    expect(s).toHaveBeenCalledWith({ direccion: INPUT.direccion, codigoPostal: "1627", localidad: "Matheu", provincia: "Buenos Aires" });
    expect(shelves.shelfForDelivery).toHaveBeenCalledWith({}, 1, { postalCodeNorm: "1627", lat: -34.38, lng: -58.84 });
  });

  test("ubicación y CP en zonas distintas: avisa sin nombrar estanterías", async () => {
    shelves.shelfForDelivery.mockResolvedValue({ ...AURA, matched_by: "polygon" });
    const out = await checkAddress({}, INPUT, { search: search([cand()]) });
    expect(codes(out)).toEqual(["ZONE_MISMATCH"]);
    expect(out.warnings[0].text).not.toMatch(/LOG-/);
  });

  test("para una tienda (includeZones: false) no calcula ni avisa el cruce de zonas", async () => {
    shelves.shelfForDelivery.mockResolvedValue({ ...AURA, matched_by: "polygon" });
    const out = await checkAddress({}, INPUT, { search: search([cand()]), includeZones: false });
    expect(codes(out)).toEqual([]);
    expect(shelves.shelfForDelivery).not.toHaveBeenCalled();
    expect(shelves.defaultWarehouseId).not.toHaveBeenCalled();
  });

  test("si falla el cálculo de zonas, quedan los otros avisos", async () => {
    shelves.shelfForPostalCode.mockRejectedValue(new Error("El depósito 1 no tiene «Sin clasificar»"));
    const err = j.spyOn(console, "error").mockImplementation(() => {});
    const out = await checkAddress({}, INPUT, { search: search([cand({ postalCode: "1625", confidence: { level: "medium", reasons: ["postal code mismatch"] } })]) });
    expect(out).toMatchObject({ checked: true });
    expect(codes(out)).toEqual(["CP_MISMATCH"]);
    err.mockRestore();
  });

  test("la zona por CP es «Sin clasificar»: no hay cruce que avisar", async () => {
    shelves.shelfForDelivery.mockResolvedValue({ ...AURA, matched_by: "polygon" });
    shelves.shelfForPostalCode.mockResolvedValue({ id: 1, code: "SIN-CLAS", unclassified: true });
    expect(codes(await checkAddress({}, INPUT, { search: search([cand()]) }))).toEqual([]);
  });

  test("el mapa da otro CP: avisa con el CP del mapa", async () => {
    const out = await checkAddress({}, INPUT, { search: search([cand({ postalCode: "1625", confidence: { level: "medium", reasons: ["street matched", "postal code mismatch"] } })]) });
    expect(codes(out)).toEqual(["CP_MISMATCH"]);
    expect(out.warnings[0].text).toMatch(/\(1625\)/);
  });

  test("poca precisión: avisa", async () => {
    const out = await checkAddress({}, INPUT, { search: search([cand({ confidence: { level: "low", reasons: ["only city-level result"] } })]) });
    expect(codes(out)).toEqual(["LOW_CONFIDENCE"]);
  });

  test("fuera de la Argentina: avisa", async () => {
    const out = await checkAddress({}, INPUT, { search: search([cand({ latitude: 40.41, longitude: -3.70 })]) });
    expect(codes(out)).toContain("OUT_OF_COUNTRY");
  });

  test("no aparece en el mapa: avisa", async () => {
    expect(codes(await checkAddress({}, INPUT, { search: search([]) }))).toEqual(["NOT_FOUND"]);
  });

  test("elige el candidato de mayor confianza", async () => {
    const low = cand({ latitude: 40.41, longitude: -3.70, confidence: { level: "low", reasons: [] } });
    expect(codes(await checkAddress({}, INPUT, { search: search([low, cand()]) }))).toEqual([]);
  });

  test("el buscador falla o faltan datos: no revisa y no avisa", async () => {
    const failing = j.fn(async () => { throw new geocode.GeocodeError("LocationIQ no responde", 502); });
    expect(await checkAddress({}, INPUT, { search: failing })).toEqual({ checked: false, warnings: [] });
  });

  test("un error que no es del buscador se propaga", async () => {
    const boom = j.fn(async () => { throw new Error("bug"); });
    await expect(checkAddress({}, INPUT, { search: boom })).rejects.toThrow("bug");
  });
});
