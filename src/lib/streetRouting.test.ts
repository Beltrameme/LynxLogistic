import { decodePolyline, fmtDuration, fmtKm } from "./streetRouting";

describe("streetRouting", () => {
  test("decodifica una polyline (ejemplo de la especificación, precisión 5)", () => {
    const pts = decodePolyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@", 5);
    expect(pts).toEqual([[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
  });

  test("precisión 6 (la de Valhalla) y cadena vacía", () => {
    expect(decodePolyline("_p~iF~ps|U", 6)).toEqual([[3.85, -12.02]]);
    expect(decodePolyline("")).toEqual([]);
  });

  test("formatos", () => {
    expect(fmtKm(12.345)).toBe("12,3 km");
    expect(fmtDuration(45 * 60)).toBe("45 min");
    expect(fmtDuration(2 * 3600 + 5 * 60 + 20)).toBe("2 h 05 min");
  });
});
