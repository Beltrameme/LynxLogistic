// Fechas que deja la copia de estado desde LightData (nativeTwin.stampDates):
// pickup_at, assigned_at y completed_at, las que expone la API externa.
// Con una base simulada; el SQL real se prueba en
// tests/lightdata-native-twins-db.integration.test.js.
const { describe, test, expect } = require("@jest/globals");
const tw = require("./nativeTwin");

function fakeDb({ enCamino } = {}) {
  const updates = [];
  return {
    updates,
    query: async (sql, params) => {
      if (sql.includes("envios_estado_historial")) return { rows: enCamino === undefined ? [] : [{ fecha_estado: enCamino }] };
      updates.push({ col: /SET (\w+) =/.exec(sql)[1], sql, params });
      return { rowCount: 1 };
    },
  };
}

const link = { lightdata_id: "1704493", fecha_colecta: "2026-12-01T17:26:31.000Z", fecha_estado: "2026-12-01T22:07:35.000Z" };
const iso = (d) => (d instanceof Date ? d.toISOString() : d);

describe("stampDates", () => {
  test("colectado: pickup_at es la fecha de colecta de LightData", async () => {
    const db = fakeDb();
    await tw.stampDates(db, 860736, ["COLLECTED"], link);
    expect(db.updates.map((u) => u.col)).toEqual(["pickup_at"]);
    expect(db.updates[0].params[0]).toBe(860736);
    expect(iso(db.updates[0].params[1])).toBe("2026-12-01T17:26:31.000Z");
    expect(db.updates[0].sql).toContain("COALESCE(pickup_at,");
  });

  test("fecha de colecta ilegible: va null y la base usa la de la pasada", async () => {
    const db = fakeDb();
    await tw.stampDates(db, 1, ["COLLECTED"], { ...link, fecha_colecta: "01/12/2026 14:26" });
    expect(db.updates[0].params[1]).toBeNull();
    expect(db.updates[0].sql).toContain("NOW()");
  });

  test("en reparto: assigned_at es el primer «En camino» del historial de LightData", async () => {
    const db = fakeDb({ enCamino: "2026-12-01T20:28:24.000Z" });
    await tw.stampDates(db, 860736, ["OUT_FOR_DELIVERY"], { ...link, fecha_estado: "2026-12-01T20:28:24.000Z" });
    expect(db.updates.map((u) => u.col)).toEqual(["assigned_at"]);
    expect(iso(db.updates[0].params[1])).toBe("2026-12-01T20:28:24.000Z");
    expect(db.updates[0].params[2]).toBeNull();
    expect(db.updates[0].sql).toContain("COALESCE(assigned_at,");
  });

  test("todo en una pasada y sin «En camino»: assigned_at no puede quedar después de la entrega", async () => {
    const db = fakeDb();
    await tw.stampDates(db, 860736, ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED"], link);
    expect(db.updates.map((u) => u.col)).toEqual(["pickup_at", "assigned_at", "completed_at"]);
    const assigned = db.updates[1];
    expect(assigned.params[1]).toBeNull();
    expect(iso(assigned.params[2])).toBe("2026-12-01T22:07:35.000Z");
    expect(assigned.sql).toContain("LEAST(NOW(), $3::timestamptz)");
    expect(iso(db.updates[2].params[1])).toBe("2026-12-01T22:07:35.000Z");
  });

  test("sin pasos nuevos no escribe nada", async () => {
    const db = fakeDb();
    await tw.stampDates(db, 1, [], link);
    expect(db.updates).toEqual([]);
  });
});

describe("outForDeliveryAt", () => {
  test("devuelve la fecha del primer «En camino», o null si no hay o no es una fecha", async () => {
    expect(iso(await tw.outForDeliveryAt(fakeDb({ enCamino: "2026-12-01T20:28:24.000Z" }), "1"))).toBe("2026-12-01T20:28:24.000Z");
    expect(await tw.outForDeliveryAt(fakeDb(), "1")).toBeNull();
    expect(await tw.outForDeliveryAt(fakeDb({ enCamino: "ayer" }), "1")).toBeNull();
  });
});
