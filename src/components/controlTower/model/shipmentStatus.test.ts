// Tono y texto de un envío: todo lo reprogramado en gris; el rojo para ausencias.
import { statusText, statusTone } from "./shipmentStatus";
import { makeShipment } from "./testFixtures";

test("reprogramados en gris con texto «Reprogramado»; ausencias siguen en rojo como incidencia", () => {
  const reprogramado = makeShipment({ status: "incident", rawStatus: "Reprogramado", statusLabel: "Incidencia" });
  expect(statusTone(reprogramado)).toBe("rescheduled");
  expect(statusText(reprogramado)).toBe("Reprogramado");
  const meli = makeShipment({
    status: "delayed",
    rawStatus: "reprogramado por meli",
    statusLabel: "En camino (por Meli)",
  });
  expect(statusTone(meli)).toBe("rescheduled");
  expect(statusText(meli)).toBe("En camino (por Meli)");
  const nadie = makeShipment({ status: "incident", rawStatus: "Nadie", statusLabel: "Incidencia" });
  expect(statusTone(nadie)).toBe("incident");
  expect(statusText(nadie)).toBe("Incidencia");
  expect(statusTone(makeShipment({ status: "delivered" }))).toBe("delivered");
});
