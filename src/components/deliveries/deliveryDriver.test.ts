// Columna «Chofer» de Lista de envíos (recorrido #351: «Sin asignar» con el envío en la calle).
import { deliveryDriverLabel } from "./deliveryDriver";

const drivers = [{ id: 49, displayName: "Chofer Uno" }, { id: 7, displayName: "Manual Siete" }];

test("en un recorrido: el chofer efectivo, aunque driver_id esté vacío", () => {
  expect(deliveryDriverLabel({ driver_id: null, effective_driver_id: 49, effective_driver_source: "ROUTE" }, drivers)).toBe("Chofer Uno");
});

test("el chofer efectivo manda sobre la asignación manual", () => {
  expect(deliveryDriverLabel({ driver_id: 7, effective_driver_id: 49, effective_driver_source: "ROUTE" }, drivers)).toBe("Chofer Uno");
});

test("fuera de la lista de choferes: el nombre que manda el backend, o el número", () => {
  const d = { effective_driver_id: 99, effective_driver_source: "BAUL", effective_driver_first_name: "Ana", effective_driver_last_name: "Gómez" };
  expect(deliveryDriverLabel(d, drivers)).toBe("Ana Gómez");
  expect(deliveryDriverLabel({ effective_driver_id: 99, effective_driver_source: "ROUTE_DELIVERED" }, drivers)).toBe("Chofer #99");
});

test("reservado en un recorrido sin chofer: sin asignar, aunque haya una asignación manual vieja", () => {
  expect(deliveryDriverLabel({ driver_id: 7, effective_driver_id: null, effective_driver_source: "ROUTE" }, drivers)).toBe("—");
  expect(deliveryDriverLabel({ driver_id: null, effective_driver_id: null, effective_driver_source: null }, drivers)).toBe("—");
});

test("la asignación manual (LEGACY) se ve como antes", () => {
  expect(deliveryDriverLabel({ driver_id: 7, effective_driver_id: 7, effective_driver_source: "LEGACY" }, drivers)).toBe("Manual Siete");
});

test("backend anterior (sin effective_*): lo de siempre", () => {
  expect(deliveryDriverLabel({ driver_id: 7 }, drivers)).toBe("Manual Siete");
  expect(deliveryDriverLabel({ driver_id: null, assigned_driver_first_name: "Juan", assigned_driver_last_name: "Pérez" }, drivers)).toBe("Juan Pérez");
  expect(deliveryDriverLabel({ driver_id: null, cadete: "cadete1" }, drivers)).toBe("cadete1");
  expect(deliveryDriverLabel({}, drivers)).toBe("—");
});
