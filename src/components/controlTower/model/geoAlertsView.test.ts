// Alertas geográficas: qué se lista, búsqueda y agrupado.
import { filterGeoAlerts, groupByDriver, mapsUrl, geoStatusText } from "./geoAlertsView";
import { makeShipment } from "./testFixtures";
import type { TowerGeoAlert } from "../../../types/controlTower";

function alert(
  id: string,
  driverId: string,
  overrides: Partial<TowerGeoAlert> = {},
  shipment: Partial<TowerGeoAlert["shipment"]> = {},
): TowerGeoAlert {
  return {
    id,
    driverId,
    driverName: driverId,
    logistics: false,
    severity: "light",
    distanceKm: 20,
    usualRadiusKm: 2,
    thresholdKm: 30,
    groupSize: 1,
    center: { latitude: -34.6, longitude: -58.4 },
    reason: "",
    shipment: makeShipment({
      id,
      tracking: `T${id}`,
      locality: "La Matanza",
      zone: "OESTE",
      latitude: -34.79,
      longitude: -58.62,
      ...shipment,
    }),
    ...overrides,
  };
}

const items = [
  alert("1", "julio"),
  alert(
    "2",
    "julio",
    {},
    { status: "delivered", statusLabel: "Entregado", stateDate: "2026-10-12 18:42", locality: "Merlo" },
  ),
  alert("3", "aura", { logistics: true, severity: "main" }),
  alert("4", "gustavo", { severity: "doubtfulLocation" }),
  alert("5", "sinGeo", { severity: "noLocation" }),
];

test("lista repartos y logísticas juntos; ubicación dudosa y sin coordenadas no se listan", () => {
  expect(filterGeoAlerts(items, "").map((a) => a.id)).toEqual(["1", "2", "3"]);
});

test("búsqueda general y agrupado por chofer", () => {
  expect(filterGeoAlerts(items, "merlo").map((a) => a.id)).toEqual(["2"]);
  expect(groupByDriver(filterGeoAlerts(items, "")).map((g) => [g.driverId, g.alerts.length])).toEqual([
    ["julio", 2],
    ["aura", 1],
  ]);
});

test("el estado muestra la hora si ya está entregado; Maps por coordenadas", () => {
  expect(geoStatusText(items[1])).toBe("Entregado 18:42");
  expect(geoStatusText(items[0])).toBe("En camino");
  expect(mapsUrl(items[0])).toBe("https://www.google.com/maps?q=-34.79%2C-58.62");
});
