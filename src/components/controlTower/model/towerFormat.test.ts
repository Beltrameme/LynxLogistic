// Formatos y utilidades compartidas de la Torre.
import { formatKm, formatMinutes, searchKey, universeClass, universeLabel } from "./towerFormat";
import { activateOnKey, argentinaDateKey, hasCoordinates } from "./towerShared";

test("búsqueda sin acentos ni signos, igual para la consulta y el texto", () => {
  expect(searchKey("San Martín, Bs. As.")).toBe("SAN MARTIN BS AS");
  expect(searchKey("nube rd #10141")).toBe("NUBE RD 10141");
  expect(searchKey(null)).toBe("");
});

test("minutos y distancias legibles", () => {
  expect(formatMinutes(45)).toBe("45 min");
  expect(formatMinutes(125)).toBe("2 h 5 min");
  expect(formatKm(0.42)).toBe("420 m");
  expect(formatKm(3.26)).toBe("3.3 km");
  expect(formatKm(null)).toBe("Sin coordenadas");
});

test("tipo de envío en tres casos: Flex, Particular o sin clasificar", () => {
  expect([universeLabel("FLEX"), universeClass("FLEX")]).toEqual(["Flex", "flex"]);
  expect([universeLabel("NON_FLEX"), universeClass("NON_FLEX")]).toEqual(["Particular", "particular"]);
  expect([universeLabel("UNKNOWN"), universeClass("UNKNOWN")]).toEqual(["Sin clasificar", ""]);
});

test("fecha argentina y coordenadas utilizables", () => {
  // 02:30 UTC del 15/10 todavía es 14/10 en Argentina.
  expect(argentinaDateKey(Date.parse("2026-10-15T02:30:00Z"))).toBe("2026-10-14");
  const base = { latitude: -34.6, longitude: -58.4 } as any;
  expect(hasCoordinates(base)).toBe(true);
  expect(hasCoordinates({ ...base, latitude: null })).toBe(false);
  expect(hasCoordinates(null)).toBe(false);
});

test("teclado: Enter sobre la fila la activa; sobre un botón de adentro, no", () => {
  const action = jest.fn();
  const row = {};
  const handler = activateOnKey(action);
  handler({ key: "Enter", target: row, currentTarget: row, preventDefault: () => {} } as any);
  handler({ key: "Enter", target: {}, currentTarget: row, preventDefault: () => {} } as any);
  expect(action).toHaveBeenCalledTimes(1);
});
