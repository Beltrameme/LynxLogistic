// Ubicar choferes: quién hizo un lugar y quién estuvo cerca de un envío.
import {
  driversForPlace,
  driversNear,
  findShipments,
  flexInTransitList,
  listedShipments,
  openUnassigned,
  searchListed,
} from "./locateDrivers";
import { makeDriverDetail, makeShipment } from "./testFixtures";
import type { TowerDriverDetail, TowerShipment, TowerStatus, TowerZoneName } from "../../../types/controlTower";

function s(
  id: string,
  locality: string,
  zone: TowerZoneName,
  status: TowerStatus = "delivered",
  latitude: number | null = null,
  longitude: number | null = null,
  stateDate: string | null = "2026-10-09 15:00",
): TowerShipment {
  return makeShipment({
    id,
    tracking: `TRK-${id}000`,
    address: `Calle ${id}`,
    locality,
    zone,
    rawStatus: status,
    status,
    statusLabel: status,
    operationalDate: "2026-10-09 08:00",
    stateDate,
    latitude,
    longitude,
  });
}

function driver(id: string, shipments: TowerShipment[], kind: TowerDriverDetail["kind"] = "driver"): TowerDriverDetail {
  return makeDriverDetail({ id, name: id, kind, shipments });
}

const fabricio = driver("fabricio", [
  s("1", "San Martín", "OESTE", "delivered", -34.575, -58.537, "2026-10-09 14:10"),
  s("2", "Villa Ballester", "OESTE", "inTransit", -34.55, -58.55),
]);
const guido = driver("guido", [
  s("3", "San Martín", "OESTE", "delivered", -34.58, -58.53, "2026-10-09 16:40"),
  s("4", "San Martín", "OESTE", "inTransit", -34.57, -58.54),
  s("5", "Tigre", "NORTE"),
]);
const lejos = driver("lejos", [s("6", "La Plata", "SUR", "delivered", -34.92, -57.95)]);
const sinAsignar = driver(
  "__unassigned__",
  [s("7", "San Martín", "Sin clasificar", "inTransit", -34.576, -58.538)],
  "unassigned",
);
const all = [fabricio, guido, lejos, sinAsignar];

test("por lugar: localidad sin tildes ni mayúsculas, ordenado por cantidad; solo choferes reales", () => {
  const matches = driversForPlace(all, "san martin");
  expect(matches.map((m) => [m.driver.id, m.shipments.length, m.delivered, m.inTransit, m.lastVisit])).toEqual([
    ["guido", 2, 1, 1, "2026-10-09 16:40"],
    ["fabricio", 1, 1, 0, "2026-10-09 14:10"],
  ]);
});

test("por lugar: una zona trae a todos los que repartieron en ella", () => {
  expect(driversForPlace(all, "Zona Oeste").map((m) => m.driver.id)).toEqual(["fabricio", "guido"]);
  expect(driversForPlace(all, "sa")).toEqual([]);
});

test("por envío: sugiere por cercanía (hasta 8 km) o misma localidad y marca a su chofer actual", () => {
  const listed = listedShipments(all);
  const [target] = findShipments(listed, "trk-7000");
  expect(target.assignedTo).toBe("__unassigned__");
  // La calle no cuenta: "Calle 7" no trae envíos.
  expect(findShipments(listed, "Calle 7")).toEqual([]);
  const near = driversNear(all, target);
  expect(near.map((n) => n.driver.id)).toEqual(["fabricio", "guido"]);
  expect(near[0].nearestKm).toBeLessThan(1);
  expect(near.every((n) => !n.isCurrentDriver)).toBe(true);
  const deGuido = listed.find((x) => x.id === "4")!;
  expect(driversNear(all, deGuido).find((n) => n.driver.id === "guido")?.isCurrentDriver).toBe(true);
});

test("sin asignar: solo los abiertos, del más reciente al más viejo", () => {
  const sinChofer = driver(
    "__unassigned__",
    [
      { ...s("a", "Lanús", "SUR", "pending"), operationalDate: "2026-10-09 09:00" },
      { ...s("b", "Lanús", "SUR", "delivered"), operationalDate: "2026-10-09 10:00" },
      { ...s("c", "Lanús", "SUR", "inTransit"), operationalDate: "2026-10-09 11:00" },
      { ...s("d", "Lanús", "SUR", "other"), rawStatus: "Devuelto al cliente", operationalDate: "2026-10-09 12:00" },
    ],
    "unassigned",
  );
  expect(openUnassigned([fabricio, sinChofer]).map((x) => x.id)).toEqual(["c", "a"]);
  expect(openUnassigned([fabricio])).toEqual([]);
});

test("En reparto Flex: solo Flex en camino, con su chofer; filtra por vendedor, dirección o chofer", () => {
  const hoy = { ...s("h", "Flores", "CABA", "inTransit"), operationalDate: "2026-10-09 08:00", client: "PITBULL" };
  const ayer = { ...s("y", "Flores", "CABA", "inTransit"), operationalDate: "2026-10-08 08:00" };
  const particular: TowerShipment = { ...s("p", "Flores", "CABA", "inTransit"), shippingUniverse: "NON_FLEX" };
  const entregado = s("e", "Flores", "CABA", "delivered");
  const drivers = [driver("guido", [hoy, ayer, particular, entregado])];
  expect(flexInTransitList(drivers).map((x) => x.id)).toEqual(["h", "y"]);
  expect(flexInTransitList(drivers, [], "2026-10-09").map((x) => x.id)).toEqual(["h"]);
  const list = flexInTransitList(drivers);
  expect(searchListed(list, "pitbull").map((x) => x.id)).toEqual(["h"]);
  expect(searchListed(list, "guido").length).toBe(2);
  expect(searchListed(list, "calle y").map((x) => x.id)).toEqual(["y"]);
});
