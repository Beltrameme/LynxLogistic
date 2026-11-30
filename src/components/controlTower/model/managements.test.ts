// Cambios y cobros: qué entra, filtros, grupos por chofer y el aviso para WhatsApp.
import { filterManagements, groupManagements, managementItems, managementMessage } from "./managements";
import { makeDriverDetail, makeShipment } from "./testFixtures";

const ana = makeDriverDetail({
  id: "d1",
  name: "Ana",
  shipments: [
    makeShipment({ id: "a", collection: 15000, management: "exchange", recipient: "Laura", recipientPhone: "1155" }),
    makeShipment({ id: "b", management: "pickup", status: "delivered" }),
    makeShipment({ id: "c", collection: 9000, carryover: true }),
    makeShipment({ id: "d" }),
  ],
});
const internal = makeDriverDetail({
  id: "i",
  kind: "internal",
  shipments: [makeShipment({ id: "e", collection: 1000 })],
});
const unassigned = makeDriverDetail({
  id: "__unassigned__",
  kind: "unassigned",
  shipments: [makeShipment({ id: "f", management: "exchange", status: "incident" })],
});

test("entran cambios, retiros y cobros de choferes y sin asignar; un cambio con cobro es dos avisos", () => {
  const items = managementItems([ana, internal, unassigned]);
  expect(items.map((i) => i.key)).toEqual(["a|exchange", "a|collection", "b|pickup", "c|collection", "f|exchange"]);
  expect(items.find((i) => i.key === "f|exchange")).toMatchObject({ driverName: "Sin asignar", assigned: false });
  expect(items.map((i) => i.state)).toEqual(["pending", "pending", "delivered", "pending", "absent"]);
  // Lo que sigue abierto de ayer sin moverse hoy entra marcado.
  expect(items.filter((i) => i.previous).map((i) => i.key)).toEqual(["c|collection"]);
});

test("los cerrados ayer (último día de reparto) entran marcados, en el grupo de su chofer", () => {
  const items = managementItems(
    [ana],
    [{ ...makeShipment({ id: "y1", management: "exchange", status: "delivered" }), assignedTo: "Ana", driverId: "d1" }],
  );
  const last = items.find((i) => i.key === "y1|exchange");
  expect(last).toMatchObject({ previous: true, state: "delivered", driverId: "d1" });
  expect(
    groupManagements(items)
      .find((g) => g.key === "d1|exchange")
      ?.items.map((i) => i.key),
  ).toEqual(["a|exchange", "y1|exchange"]);
});

test("filtros por estado, tipo, asignación, día y búsqueda; grupos por chofer y tipo", () => {
  const items = managementItems([ana, unassigned]);
  const base = { state: "all", type: "all", assignment: "all", when: "all", query: "" } as const;
  expect(filterManagements(items, { ...base, state: "pending" })).toHaveLength(3);
  expect(filterManagements(items, { ...base, state: "pending", when: "today" })).toHaveLength(2);
  expect(filterManagements(items, { ...base, when: "previous" })).toHaveLength(1);
  expect(filterManagements(items, { ...base, type: "exchange", assignment: "unassigned" })).toHaveLength(1);
  expect(filterManagements(items, { ...base, query: "ana" })).toHaveLength(4);
  expect(groupManagements(items).map((g) => `${g.driverName}|${g.type}`)).toEqual([
    "Ana|collection",
    "Ana|exchange",
    "Ana|pickup",
    "Sin asignar|exchange",
  ]);
});

test("el aviso no nombra al chofer y trae vendedor, monto, dirección, titular y teléfono", () => {
  const [collection] = managementItems([ana]).filter((i) => i.type === "collection");
  const text = managementMessage("collection", [collection]);
  expect(text.startsWith("¡Hola! Te recuerdo que tenés 1 envío particular con *COBRANZA*")).toBe(true);
  expect(text).toContain(`🏷️ *Cliente:* ${collection.shipment.client}`);
  expect(text).toMatch(/\*Monto:\* \$\s?15\.000/);
  expect(text).toContain("👤 *Titular:* Laura");
  expect(text).toContain("📞 *Teléfono:* 1155");
});
