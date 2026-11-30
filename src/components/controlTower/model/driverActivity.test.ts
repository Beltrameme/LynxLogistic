// Alerta de inactividad de la Torre: un chofer con FLEX en camino y sin
// ninguna entrega entre los envíos del día no puede quedar sin alerta.
import { alertBellLevel, driverActivityAlert, driverInactivityAlert, driverStateDisplay } from "./driverActivity";
import { compareTowerDrivers } from "./driverSort";
import { makeCounts as counts, makeDriver } from "./testFixtures";
import type { TowerDriver } from "../../../types/controlTower";

const NOW = Date.parse("2026-10-09T15:00:00-03:00");

function driver(id: string, overrides: Partial<TowerDriver> = {}): TowerDriver {
  return makeDriver({ id, name: id, state: "inTransit", ...overrides });
}

test("umbrales: leve de 1 h a 1 h 45 sin entregar; crítico después de 1 h 45", () => {
  expect(driverActivityAlert(59)).toBeNull();
  expect(driverActivityAlert(60)).toBe("warning");
  expect(driverActivityAlert(105)).toBe("warning");
  expect(driverActivityAlert(106)).toBe("critical");
  expect(driverActivityAlert(null)).toBeNull();
});

test("FLEX en camino sin entregas: distingue si salió hoy o no tuvo movimiento", () => {
  const sinMovimiento = driver("a", { counts: counts({ flexInTransit: 3, inTransit: 3, total: 3 }) });
  expect(driverInactivityAlert(sinMovimiento, sinMovimiento, NOW)).toEqual({
    level: "noDeliveries",
    movedToday: false,
  });
  const salio = { ...sinMovimiento, shipments: [{ stateDate: "2026-10-09 09:30" }] };
  expect(driverInactivityAlert(salio, salio, NOW)).toEqual({ level: "noDeliveries", movedToday: true });
});

test("una entrega de madrugada es del recorrido de la noche anterior: no cuenta como actividad de hoy", () => {
  const d = {
    ...driver("a", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09 00:50" }),
    shipments: [{ stateDate: "2026-10-09 00:50" }],
  };
  expect(driverInactivityAlert(d, d, NOW)).toEqual({ level: "noDeliveries", movedToday: false });
});

test("con entregas, la alerta se mide en minutos desde la última", () => {
  const d = driver("a", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09 13:00" });
  expect(driverInactivityAlert(d, d, NOW)).toEqual({ level: "critical", idleMinutes: 120 });
  const recent = { ...d, lastDelivery: "2026-10-09 14:30" };
  expect(driverInactivityAlert(recent, recent, NOW)).toBeNull();
});

test("sin FLEX en camino, o si no es un chofer, no hay alerta", () => {
  const noFlex = driver("a", { counts: counts({ inTransit: 2 }) });
  expect(driverInactivityAlert(noFlex, noFlex, NOW)).toBeNull();
  const unassigned = driver("u", { kind: "unassigned", counts: counts({ flexInTransit: 2 }) });
  expect(driverInactivityAlert(unassigned, unassigned, NOW)).toBeNull();
});

test("la fila de una zona usa las entregas del chofer completo", () => {
  const zoneRow = driver("a", { counts: counts({ flexInTransit: 1 }) });
  const overall = driver("a", { counts: counts({ flexInTransit: 2, delivered: 4 }), lastDelivery: "2026-10-09 14:40" });
  expect(driverInactivityAlert(zoneRow, overall, NOW)).toBeNull();
});

test("«Por riesgo» sube a quien no tiene entregas por encima de quien no tiene alerta", () => {
  const silent = driver("b-sin-entregas", { counts: counts({ flexInTransit: 1, inTransit: 1 }) });
  const fine = driver("a-ok", {
    counts: counts({ flexInTransit: 5, inTransit: 5, delivered: 3 }),
    lastDelivery: "2026-10-09 14:50",
  });
  const sorted = [fine, silent].sort((x, y) => compareTowerDrivers(x, y, "risk", NOW, true));
  expect(sorted.map((d) => d.id)).toEqual(["b-sin-entregas", "a-ok"]);
  const noAlerts = [silent, fine].sort((x, y) => compareTowerDrivers(x, y, "risk", NOW, false));
  expect(noAlerts.map((d) => d.id)).toEqual(["a-ok", "b-sin-entregas"]);
});

test("campanita: amarilla leve, roja crítica, gris sin entregas hoy y nada sin alerta", () => {
  const sinEntregas = driver("a", { counts: counts({ flexInTransit: 2 }) });
  expect(alertBellLevel(driverInactivityAlert(sinEntregas, sinEntregas, NOW))).toBe("muted");
  const leve = driver("b", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09 14:00" });
  expect(alertBellLevel(driverInactivityAlert(leve, leve, NOW))).toBe("warning");
  const critica = driver("c", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09 13:00" });
  expect(alertBellLevel(driverInactivityAlert(critica, critica, NOW))).toBe("critical");
  const alDia = driver("d", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09 14:50" });
  expect(alertBellLevel(driverInactivityAlert(alDia, alDia, NOW))).toBeNull();
});

// El estado lo calcula el backend (controlTower.test.js prueba sus reglas);
// el front solo lo nombra.
test("estado del chofer: cada código del backend tiene su texto y tono", () => {
  expect(driverStateDisplay("inTransit")).toEqual({ label: "En reparto", tone: "inTransit" });
  expect(driverStateDisplay("pending")).toEqual({ label: "Pendiente de salida", tone: "pending" });
  expect(driverStateDisplay("incident")).toEqual({ label: "Incidencia en envío", tone: "incident" });
  expect(driverStateDisplay("review")).toEqual({ label: "Revisar estados", tone: "other" });
  expect(driverStateDisplay("finished")).toEqual({ label: "Finalizado", tone: "delivered" });
  expect(driverStateDisplay("idle")).toEqual({ label: "Sin envíos activos", tone: "other" });
});

test("una entrega de hoy sin hora no dispara alerta: hubo actividad pero no se puede medir", () => {
  const d = driver("a", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09" });
  expect(driverInactivityAlert(d, d, NOW)).toBeNull();
});

test("entregas con y sin hora mezcladas: no se puede medir la inactividad, no alerta", () => {
  const d = {
    ...driver("a", { counts: counts({ flexInTransit: 2, delivered: 2 }), lastDelivery: "2026-10-09 10:00" }),
    shipments: [
      { status: "delivered" as const, stateDate: "2026-10-09 10:00" },
      { status: "delivered" as const, stateDate: "2026-10-09" },
    ],
  };
  expect(driverInactivityAlert(d, d, NOW)).toBeNull();
});

test("por riesgo: crítica, leve y después «sin entregas», aunque la entrega rechazada sea vieja", () => {
  const madrugada = {
    ...driver("madrugada", { counts: counts({ flexInTransit: 2, delivered: 1 }), lastDelivery: "2026-10-09 00:50" }),
    shipments: [{ status: "delivered" as const, stateDate: "2026-10-09 00:50" }],
  };
  const leve = driver("leve", { counts: counts({ flexInTransit: 1, delivered: 3 }), lastDelivery: "2026-10-09 14:00" });
  const critica = driver("critica", {
    counts: counts({ flexInTransit: 1, delivered: 3 }),
    lastDelivery: "2026-10-09 12:00",
  });
  const ordered = [madrugada, leve, critica].sort((a, b) => compareTowerDrivers(a, b, "risk", NOW));
  expect(ordered.map((d) => d.id)).toEqual(["critica", "leve", "madrugada"]);
});
