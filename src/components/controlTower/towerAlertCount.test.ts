// Campanita: suma lo mismo que los grupos del panel (choferes con alerta, cada
// envío sin asignar y cada alerta geográfica principal o leve).
import { towerAlertCount } from "./TowerAlertsPanel";
import { makeDriverDetail, makeShipment } from "./model/testFixtures";
import type { TowerGeoAlert, TowerGeoAlerts } from "../../types/controlTower";

const NOW = new Date("2026-10-23T15:00:00-03:00").getTime();

test("cada envío sin asignar abierto suma una alerta; los entregados no", () => {
  const unassigned = (...statuses: ("inTransit" | "delivered")[]) =>
    makeDriverDetail({
      id: "__unassigned__",
      kind: "unassigned",
      shipments: statuses.map((status, i) => makeShipment({ id: `s${i}`, status })),
    });
  expect(towerAlertCount([unassigned("inTransit", "inTransit", "delivered")], undefined, NOW)).toBe(2);
  expect(towerAlertCount([unassigned("delivered")], undefined, NOW)).toBe(0);
  expect(towerAlertCount([], undefined, NOW)).toBe(0);
});

test("las alertas geográficas principales y leves suman; las de ubicación dudosa no", () => {
  const alert = (id: string, severity: TowerGeoAlert["severity"]) =>
    ({ id, driverId: "d1", driverName: "Chofer", severity, shipment: makeShipment({ id }) }) as TowerGeoAlert;
  const geo = {
    items: [alert("a", "main"), alert("b", "light"), alert("c", "doubtfulLocation")],
  } as TowerGeoAlerts;
  expect(towerAlertCount([], geo, NOW)).toBe(2);
});
