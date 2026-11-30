// Fechas en hora argentina y protección del rango de la consulta.
import { checkDateRange, formatDate, formatDayKey, getArgentinaDateKey } from "./deliveryDates";

test("«Hoy» es el día argentino, no el UTC ni el del navegador", () => {
  // 02:30 UTC del 18/11 = 23:30 del 17/11 en Argentina.
  expect(getArgentinaDateKey(new Date("2026-11-18T02:30:00Z"))).toBe("2026-11-17");
  expect(getArgentinaDateKey(new Date("2026-11-18T03:30:00Z"))).toBe("2026-11-18");
});

test("un instante UTC se muestra en hora argentina (y en su día)", () => {
  expect(formatDate("2026-11-18T01:30:00.000Z")).toBe("17/11/2026 22:30");
  expect(formatDate("2026-11-17 10:05:00")).toBe("17/11/2026 10:05");
  expect(formatDate("")).toBe("—");
  expect(formatDayKey("2026-11-17")).toBe("17/11/2026");
});

describe("checkDateRange", () => {
  test("rango acotado: ok, aunque sea largo (no hay límite de días)", () => {
    expect(checkDateRange("2026-11-17", "2026-11-17").kind).toBe("ok");
    expect(checkDateRange("2024-01-01", "2026-11-17").kind).toBe("ok");
  });

  test("sin Hasta: incompleto, pide confirmación (no se aplica solo)", () => {
    const r = checkDateRange("2026-11-01", "");
    expect(r.kind).toBe("confirm");
    expect(r.kind === "confirm" && r.message).toContain("01/11/2026 hasta hoy");
  });

  test("Desde posterior a Hasta: inválido", () => {
    expect(checkDateRange("2026-11-18", "2026-11-17").kind).toBe("invalid");
  });

  test("sin Desde: todo el historial, pide confirmación", () => {
    const sinFechas = checkDateRange("", "");
    expect(sinFechas.kind).toBe("confirm");
    const soloHasta = checkDateRange("", "2026-11-17");
    expect(soloHasta.kind).toBe("confirm");
    expect(soloHasta.kind === "confirm" && soloHasta.message).toContain("17/11/2026");
  });
});
