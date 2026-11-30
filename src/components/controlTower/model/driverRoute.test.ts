// Recorrido real del chofer: visitas del día en el orden en que se registraron.
import { buildDriverRoute } from "./driverRoute";
import { makeShipment } from "./testFixtures";
import type { TowerShipment, TowerStatus } from "../../../types/controlTower";

const DAY = "2026-10-09";

function shipment(id: string, status: TowerStatus, stateDate: string | null, rawStatus = "Entregado"): TowerShipment {
  return makeShipment({
    id,
    tracking: id,
    postalCode: "1425",
    rawStatus,
    status,
    statusLabel: status,
    operationalDate: `${DAY} 08:00`,
    stateDate,
  });
}

test("ordena las visitas por hora, numera y calcula el tiempo desde la parada anterior", () => {
  const route = buildDriverRoute(
    [
      shipment("c", "delivered", `${DAY} 15:40`),
      shipment("a", "delivered", `${DAY} 14:05`),
      shipment("b", "incident", `${DAY} 14:20`, "Nadie"),
    ],
    DAY,
  );
  expect(route.stops.map((s) => [s.order, s.shipment.id, s.time, s.gapMinutes])).toEqual([
    [1, "a", "14:05", null],
    [2, "b", "14:20", 15],
    [3, "c", "15:40", 80],
  ]);
});

test("solo entran visitas del día: no lo que sigue en camino, ni Meli, ni otros días; sin hora se cuenta aparte", () => {
  const route = buildDriverRoute(
    [
      shipment("en-camino", "inTransit", `${DAY} 17:00`, "En camino"),
      shipment("meli", "delayed", `${DAY} 23:05`, "reprogramado por meli"),
      shipment("rechazo", "other", `${DAY} 16:10`, "Rechazado por el comprador"),
      shipment("ayer", "delivered", "2026-10-08 19:00"),
      shipment("sin-hora", "delivered", DAY),
      shipment("igual-hora-b", "delivered", `${DAY} 16:30`),
      shipment("igual-hora-a", "delivered", `${DAY} 16:30`),
    ],
    DAY,
  );
  expect(route.stops.map((s) => s.shipment.id)).toEqual(["rechazo", "igual-hora-a", "igual-hora-b"]);
  expect(route.withoutTime).toBe(1);
});

test("una visita de madrugada es del recorrido anterior: no entra ni genera un hueco falso", () => {
  const madrugada = shipment("m", "delivered", "2026-10-09 00:50");
  const tarde = shipment("t", "delivered", "2026-10-09 14:00");
  const route = buildDriverRoute([madrugada, tarde], "2026-10-09");
  expect(route.stops.map((s) => [s.shipment.id, s.gapMinutes])).toEqual([["t", null]]);
});
