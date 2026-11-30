// Alertas de la campanita: inactividad por chofer y depósito.
import { alertZone, driverAlertRows, isToday, topLocalities } from "./monitorAlerts";
import { makeCounts, makeDriverDetail, makeShipment } from "./testFixtures";
import type {
  ShippingUniverse,
  TowerCounts,
  TowerDriverDetail,
  TowerShipment,
  TowerStatus,
  TowerZoneName,
} from "../../../types/controlTower";

const NOW = Date.parse("2026-10-09T15:00:00-03:00");

function shipment(id: string, locality: string, status: TowerStatus = "inTransit"): TowerShipment {
  return makeShipment({ id, tracking: id, locality, rawStatus: status, status, statusLabel: status });
}

function driver(
  id: string,
  c: Partial<TowerCounts>,
  lastDelivery: string | null,
  shipments: TowerShipment[] = [],
): TowerDriverDetail {
  return makeDriverDetail({ id, name: id, counts: makeCounts(c), lastDelivery, zones: ["CABA"], shipments });
}

test("ordena críticas, leves y sin entregas; los que están al día no aparecen", () => {
  const rows = driverAlertRows(
    [
      driver("sin-entregas", { flexInTransit: 2 }, null, [shipment("a1", "Flores"), shipment("a2", "Flores")]),
      driver("leve", { flexInTransit: 1, delivered: 2 }, "2026-10-09 14:00", [shipment("b1", "Flores")]),
      driver("critica", { flexInTransit: 3, delivered: 1 }, "2026-10-09 12:00", [shipment("c1", "Flores")]),
      driver("al-dia", { flexInTransit: 3, delivered: 1 }, "2026-10-09 14:50", [shipment("d1", "Flores")]),
    ],
    NOW,
  );
  expect(rows.map((r) => [r.driver.id, r.alert.level])).toEqual([
    ["critica", "critical"],
    ["leve", "warning"],
    ["sin-entregas", "noDeliveries"],
  ]);
});

test("localidades principales y envíos del depósito que quedaron en camino", () => {
  const d = driver("x", {}, null, [
    shipment("1", "Flores"),
    shipment("2", "Flores"),
    shipment("3", "Floresta"),
    shipment("4", " "),
  ]);
  expect(topLocalities(d)).toEqual([
    { name: "Flores", count: 2 },
    { name: "Floresta", count: 1 },
  ]);
});

test("lo de hoy: la alerta usa los Flex en camino de hoy del backend; lo arrastrado no alerta", () => {
  const arrastrado = { ...shipment("a", "Flores"), carryover: true };
  // Solo arrastra un Flex de días anteriores: sus conteos de hoy están en cero.
  const soloArrastre = driver("arrastre", {}, null, [arrastrado]);
  expect(driverAlertRows([soloArrastre], NOW)).toEqual([]);
  const conHoy = driver("hoy", { flexInTransit: 2 }, null, [
    arrastrado,
    shipment("h", "Flores"),
    shipment("m", "Flores"),
  ]);
  expect(driverAlertRows([conHoy], NOW).map((r) => r.flexInTransit)).toEqual([2]);
  expect(isToday(arrastrado)).toBe(false);
});

test("la alerta va a la zona donde el chofer tiene más Flex en camino; si no, donde tiene más envíos", () => {
  const at = (
    id: string,
    zone: TowerZoneName,
    status: TowerStatus = "inTransit",
    universe: ShippingUniverse = "FLEX",
  ) => ({
    ...shipment(id, "X", status),
    zone,
    shippingUniverse: universe,
  });
  // Más envíos en CABA, pero el Flex en camino está en SUR.
  expect(
    alertZone(driver("a", {}, null, [at("1", "CABA", "delivered"), at("2", "CABA", "delivered"), at("3", "SUR")])),
  ).toBe("SUR");
  // Sin Flex en camino: la zona con más envíos.
  expect(alertZone(driver("b", {}, null, [at("1", "OESTE", "delivered"), at("2", "OESTE", "delivered")]))).toBe(
    "OESTE",
  );
  expect(alertZone(driver("c", {}, null, [at("1", "Sin clasificar")]))).toBe("Sin zona");
});

test("la zona de la alerta de hoy no la deciden los Flex de días anteriores", () => {
  const at = (id: string, zone: TowerZoneName, carryover: boolean) => ({ ...shipment(id, "X"), zone, carryover });
  const d = driver("a", {}, null, [at("1", "CABA", true), at("2", "CABA", true), at("3", "SUR", false)]);
  expect(alertZone(d)).toBe("SUR");
});
