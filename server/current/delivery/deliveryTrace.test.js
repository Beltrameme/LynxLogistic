// Seguimiento para la API externa (deliveryTrace.js): nombre de pila del
// chofer y recorrido con horarios. Reglas puras, sin base.
const { describe, test, expect } = require("@jest/globals");
const { firstName, driverName, loadTimeline, timelineJson, TRACE_DRIVER_JOIN } = require("./deliveryTrace");

describe("firstName", () => {
  test("deja solo la primera palabra, con mayúscula inicial", () => {
    expect(firstName("SEBASTIAN")).toBe("Sebastian");
    expect(firstName("  juan carlos ")).toBe("Juan");
    expect(firstName("Ángel")).toBe("Ángel");
    expect(firstName("ÁNGEL")).toBe("Ángel");
  });

  test("sin nombre devuelve null", () => {
    expect(firstName(null)).toBeNull();
    expect(firstName(undefined)).toBeNull();
    expect(firstName("   ")).toBeNull();
  });
});

describe("driverName", () => {
  test("solo se informa desde que el envío salió a reparto", () => {
    const row = { driver_first_name: "Guido", twin_driver_first_name: null };
    for (const ops_status of ["ENTERED", "COLLECTED", "IN_WAREHOUSE", "CANCELLED", null]) {
      expect(driverName({ ...row, ops_status })).toBeNull();
    }
    for (const ops_status of ["OUT_FOR_DELIVERY", "NOT_DELIVERED", "DELIVERED"]) {
      expect(driverName({ ...row, ops_status })).toBe("Guido");
    }
  });

  test("manda el chofer de Lynx; si no hay, el que se resolvió por LightData", () => {
    expect(driverName({ ops_status: "DELIVERED", driver_first_name: "MARIANO", twin_driver_first_name: "juan" })).toBe("Mariano");
    expect(driverName({ ops_status: "DELIVERED", driver_first_name: " ", twin_driver_first_name: "juan perez" })).toBe("Juan");
  });

  test("sin chofer conocido devuelve null, nunca el usuario de LightData", () => {
    expect(driverName({ ops_status: "DELIVERED", driver_first_name: null, twin_driver_first_name: null })).toBeNull();
    expect(driverName(null)).toBeNull();
  });

  test("la consulta nunca trae el apellido ni el usuario de LightData del gemelo", () => {
    const lateral = TRACE_DRIVER_JOIN.slice(TRACE_DRIVER_JOIN.lastIndexOf("LEFT JOIN LATERAL"));
    expect(lateral).toMatch(/SELECT tu\.first_name\s+FROM/);
    expect(lateral).toContain("nl.unlinked_at IS NULL");
  });
});

describe("timeline", () => {
  const eventos = [
    { event_type: "delivery.created", public_status: "READY_TO_PRINT", occurred_at: "2026-12-01T15:21:08.402Z", payload: { secreto: 1 } },
    { event_type: "delivery.delivered", public_status: "DELIVERED", occurred_at: "2026-12-01T22:12:12.426Z" },
  ];

  test("con historial: cada paso con su horario y solo los tres campos públicos", () => {
    expect(timelineJson(eventos, { public_status: "DELIVERED", at: "x" })).toEqual([
      { public_status: "READY_TO_PRINT", event_type: "delivery.created", occurred_at: "2026-12-01T15:21:08.402Z" },
      { public_status: "DELIVERED", event_type: "delivery.delivered", occurred_at: "2026-12-01T22:12:12.426Z" },
    ]);
  });

  test("sin historial: solo el estado actual", () => {
    expect(timelineJson([], { public_status: "TO_PICKUP", at: "2026-12-01T15:21:12.000Z" })).toEqual([
      { public_status: "TO_PICKUP", event_type: null, occurred_at: "2026-12-01T15:21:12.000Z" },
    ]);
  });

  test("loadTimeline lee los eventos del envío en orden", async () => {
    const calls = [];
    const db = { query: async (sql, params) => { calls.push({ sql, params }); return { rows: eventos }; } };
    expect(await loadTimeline(db, 860736)).toBe(eventos);
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual([860736]);
    expect(calls[0].sql).toMatch(/FROM public\.webhook_events\s+WHERE delivery_id = \$1\s+ORDER BY id ASC/);
  });
});
