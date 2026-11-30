// Selección por zona dibujada en el mapa.
import { addressesText, pointInPolygon, shipmentsInside } from "./mapSelection";
import { makeShipment } from "./testFixtures";
import type { TowerShipment } from "../../../types/controlTower";

const square: [number, number][] = [
  [-34.6, -58.45],
  [-34.6, -58.4],
  [-34.65, -58.4],
  [-34.65, -58.45],
];

function s(id: string, latitude: number | null, longitude: number | null, address = `Calle ${id}`): TowerShipment {
  return makeShipment({ id, tracking: `T${id}`, address, latitude, longitude });
}

test("un punto dentro y otro fuera del trazo", () => {
  expect(pointInPolygon([-34.62, -58.42], square)).toBe(true);
  expect(pointInPolygon([-34.7, -58.42], square)).toBe(false);
});

test("selecciona solo envíos con coordenadas dentro; con menos de 3 puntos no hay zona", () => {
  const all = [s("1", -34.62, -58.42), s("2", -34.7, -58.42), s("3", null, null)];
  expect(shipmentsInside(all, square).map((x) => x.id)).toEqual(["1"]);
  expect(shipmentsInside(all, square.slice(0, 2))).toEqual([]);
});

test("copia cada dirección con 📍 y su localidad; debajo, quién recibe y el teléfono si los hay", () => {
  // Una línea en blanco entre envíos.
  expect(addressesText([s("1", 0, 0), s("2", 0, 0, "")])).toBe("📍 Calle 1, Palermo\n\n📍 Palermo");
  const withContact = { ...s("3", 0, 0), recipient: "Juan Pérez", recipientPhone: "1155" };
  expect(addressesText([withContact])).toBe("📍 Calle 3, Palermo\n👤 Juan Pérez · Tel: 1155");
  // El teléfono oculto por Lightdata ("XXXXXXX") no se copia.
  const hidden = { ...s("4", 0, 0), recipient: "Ana", recipientPhone: "XXXXXXX" };
  expect(addressesText([hidden])).toBe("📍 Calle 4, Palermo\n👤 Ana");
});
