// Semana operativa WYN (viernes->jueves) de Envíos > Lista Legacy — ver
// auditoría "LYNX — Correcciones finales antes de cerrar FASE B", sección
// 2: "Esta semana"/"Semana anterior" deben representar SIEMPRE la semana
// operativa completa viernes->jueves, nunca "últimos 7 días" ni semana
// calendario lunes-domingo. Puro, sin render — solo las funciones de
// fecha exportadas por EnviosLegacy.tsx.
import { addDaysToDateKey, fridayOfOperationalWeek, resolveOperationalWeek } from "./EnviosLegacy";

describe("addDaysToDateKey", () => {
  it("suma/resta días calendario sin corrimiento de huso", () => {
    expect(addDaysToDateKey("2026-10-02", 1)).toBe("2026-10-03");
    expect(addDaysToDateKey("2026-10-02", -1)).toBe("2026-10-01");
    expect(addDaysToDateKey("2026-10-02", 6)).toBe("2026-10-08");
  });
});

describe("fridayOfOperationalWeek", () => {
  it("un viernes es su propio inicio de semana", () => {
    expect(fridayOfOperationalWeek("2026-10-02")).toBe("2026-10-02");
  });

  it("un jueves pertenece al viernes de la semana que recién termina", () => {
    expect(fridayOfOperationalWeek("2026-10-08")).toBe("2026-10-02");
  });

  it("el jueves 01/10 y el viernes 02/10 (cambio jueves->viernes) caen en semanas operativas distintas", () => {
    expect(fridayOfOperationalWeek("2026-10-01")).toBe("2026-09-25"); // jueves: semana anterior
    expect(fridayOfOperationalWeek("2026-10-02")).toBe("2026-10-02"); // viernes: semana nueva, empieza hoy
  });

  it("resuelve correctamente para cada día de una semana completa (sábado a miércoles)", () => {
    expect(fridayOfOperationalWeek("2026-10-03")).toBe("2026-10-02"); // sábado
    expect(fridayOfOperationalWeek("2026-10-04")).toBe("2026-10-02"); // domingo
    expect(fridayOfOperationalWeek("2026-10-05")).toBe("2026-10-02"); // lunes
    expect(fridayOfOperationalWeek("2026-10-06")).toBe("2026-10-02"); // martes
    expect(fridayOfOperationalWeek("2026-10-07")).toBe("2026-10-02"); // miércoles
  });
});

describe("resolveOperationalWeek", () => {
  it("semana actual desde un viernes: viernes->jueves siguiente", () => {
    expect(resolveOperationalWeek("2026-10-02")).toEqual({ from: "2026-10-02", to: "2026-10-08" });
  });

  it("semana actual desde cualquier día de esa misma semana da el mismo rango", () => {
    expect(resolveOperationalWeek("2026-10-05")).toEqual({ from: "2026-10-02", to: "2026-10-08" }); // lunes
    expect(resolveOperationalWeek("2026-10-08")).toEqual({ from: "2026-10-02", to: "2026-10-08" }); // jueves
  });

  it("semana anterior: el viernes/jueves inmediatamente previos", () => {
    expect(resolveOperationalWeek("2026-10-02", 1)).toEqual({ from: "2026-09-25", to: "2026-10-01" });
  });

  it("ejemplo exacto del pedido: parado en la semana 02/10->08/10, la anterior es 25/09->01/10", () => {
    const today = "2026-10-05"; // lunes, dentro de la semana 02/10-08/10
    expect(resolveOperationalWeek(today, 0)).toEqual({ from: "2026-10-02", to: "2026-10-08" });
    expect(resolveOperationalWeek(today, 1)).toEqual({ from: "2026-09-25", to: "2026-10-01" });
  });

  it("cruce de mes: la semana que empieza el último viernes de septiembre termina en octubre", () => {
    // Viernes 25/09/2026 -> jueves 01/10/2026 (cruza de septiembre a octubre).
    expect(resolveOperationalWeek("2026-09-28", 0)).toEqual({ from: "2026-09-25", to: "2026-10-01" });
  });

  it("cruce de año: la semana que empieza el último viernes de diciembre termina en enero", () => {
    // Viernes 25/12/2026. 2026-12-25 es viernes (confirmado: mismo patrón
    // que 2026-10-02, que también es viernes, 84 días = 12 semanas antes).
    expect(resolveOperationalWeek("2026-12-28", 0)).toEqual({ from: "2026-12-25", to: "2026-12-31" });
    // Una semana más tarde: viernes 01/01/2027 -> jueves 07/01/2027, cruza a 2027.
    expect(resolveOperationalWeek("2027-01-04", 0)).toEqual({ from: "2027-01-01", to: "2027-01-07" });
    // Y la "semana anterior" desde ahí cruza el año hacia atrás.
    expect(resolveOperationalWeek("2027-01-04", 1)).toEqual({ from: "2026-12-25", to: "2026-12-31" });
  });
});
