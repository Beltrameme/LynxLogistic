import { addressKey, fetchAddressWarnings } from "./addressCheck";

const F = { direccion: " Calle 1 ", codigoPostal: "1627", localidad: "Matheu", provincia: "Buenos Aires" };
const reply = (ok: boolean, body: any) => jest.fn(async () => ({ ok, json: async () => body }));

describe("addressKey", () => {
  test("ignora espacios y mayúsculas", () => {
    expect(addressKey(F)).toBe(addressKey({ ...F, direccion: "calle 1", localidad: "MATHEU" }));
  });
  test("cambia si cambia el CP", () => {
    expect(addressKey(F)).not.toBe(addressKey({ ...F, codigoPostal: "1625" }));
  });
});

describe("fetchAddressWarnings", () => {
  test("manda los cuatro campos y devuelve los avisos", async () => {
    const f = reply(true, { ok: true, checked: true, warnings: [{ code: "CP_MISMATCH", text: "El mapa da otro código postal" }] });
    expect(await fetchAddressWarnings(f, F)).toEqual([{ code: "CP_MISMATCH", text: "El mapa da otro código postal" }]);
    expect(f).toHaveBeenCalledWith("/v2/deliveries/geo/check", {
      method: "POST",
      body: JSON.stringify({ direccion: "Calle 1", codigo_postal: "1627", localidad: "Matheu", provincia: "Buenos Aires" }),
    });
  });
  test("sin avisos", async () => {
    expect(await fetchAddressWarnings(reply(true, { ok: true, checked: true, warnings: [] }), F)).toEqual([]);
  });
  test("error del servidor: no frena", async () => {
    expect(await fetchAddressWarnings(reply(false, { ok: false }), F)).toEqual([]);
  });
  test("sin red: no frena", async () => {
    expect(await fetchAddressWarnings(jest.fn(async () => { throw new Error("offline"); }), F)).toEqual([]);
  });
  test("respuesta rara: no frena", async () => {
    expect(await fetchAddressWarnings(reply(true, { ok: true, warnings: "x" }), F)).toEqual([]);
  });
});
