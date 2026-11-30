import { isToday } from "./monitorAlerts";
import { formatPesos, searchKey, usefulPhone } from "./towerFormat";
import type { TowerDriverDetail, TowerListedShipment, TowerShipment } from "../../../types/controlTower";

// Pestaña "Cambios y cobros": los envíos con cambio o retiro (por el tracking)
// o con cobro al entregar (campo de cobranza de Lightdata), de choferes y sin
// asignar; el depósito queda afuera. Lo del día (colectado o movido hoy) y,
// marcado como "de ayer", lo del último día de reparto: lo que sigue abierto
// con el chofer sin moverse hoy y lo que se cerró ese día. Más atrás no: lo
// viejo sin cerrar está en "Sin cerrar en Lightdata" de Monitoreo.

export type ManagementType = "collection" | "exchange" | "pickup";
export type ManagementState = "pending" | "absent" | "delivered" | "other";

export type ManagementItem = {
  key: string;
  type: ManagementType;
  state: ManagementState;
  driverId: string;
  driverName: string;
  assigned: boolean;
  // Del último día de reparto, no de hoy.
  previous: boolean;
  shipment: TowerShipment;
};

export const MANAGEMENT_TYPE_LABELS: Record<ManagementType, [string, string]> = {
  collection: ["Cobro", "Cobros"],
  exchange: ["Cambio", "Cambios"],
  pickup: ["Retiro", "Retiros"],
};

// Pendiente: sigue en la calle (en camino, pendiente o reprogramado). Ausente:
// se cerró como nadie o no entregado.
export function managementState(shipment: Pick<TowerShipment, "status">): ManagementState {
  if (shipment.status === "delivered") return "delivered";
  if (shipment.status === "incident") return "absent";
  if (["inTransit", "pending", "delayed", "rescheduled"].includes(shipment.status)) return "pending";
  return "other";
}

const typesOf = (shipment: TowerShipment): ManagementType[] => [
  ...(shipment.management ? [shipment.management] : []),
  ...(shipment.collection ? (["collection"] as const) : []),
];

// lastDay: los que se cerraron el último día de reparto (previousManagements).
export function managementItems(drivers: TowerDriverDetail[], lastDay: TowerListedShipment[] = []): ManagementItem[] {
  const items: ManagementItem[] = [];
  for (const driver of drivers) {
    if (driver.kind === "internal") continue;
    for (const shipment of driver.shipments)
      for (const type of typesOf(shipment))
        items.push({
          key: `${shipment.id}|${type}`,
          type,
          state: managementState(shipment),
          driverId: driver.id,
          driverName: driver.kind === "unassigned" ? "Sin asignar" : driver.name,
          assigned: driver.kind !== "unassigned",
          previous: !isToday(shipment),
          shipment,
        });
  }
  for (const shipment of lastDay)
    for (const type of typesOf(shipment))
      items.push({
        key: `${shipment.id}|${type}`,
        type,
        state: managementState(shipment),
        driverId: shipment.driverId || shipment.assignedTo,
        driverName: shipment.assignedTo,
        assigned: true,
        previous: true,
        shipment,
      });
  return items;
}

export type ManagementFilters = {
  state: ManagementState | "all";
  type: ManagementType | "all";
  assignment: "all" | "assigned" | "unassigned";
  // Hoy, ayer (último día de reparto) o los dos.
  when: "all" | "today" | "previous";
  query: string;
};

export function filterManagements(items: ManagementItem[], f: ManagementFilters): ManagementItem[] {
  const q = searchKey(f.query.trim());
  return items.filter(
    (item) =>
      (f.state === "all" || item.state === f.state) &&
      (f.type === "all" || item.type === f.type) &&
      (f.assignment === "all" || item.assigned === (f.assignment === "assigned")) &&
      (f.when === "all" || item.previous === (f.when === "previous")) &&
      (!q ||
        searchKey(
          `${item.driverName} ${item.shipment.tracking} ${item.shipment.client} ${item.shipment.address} ${item.shipment.locality}`,
        ).includes(q)),
  );
}

// Un grupo por chofer y tipo, como el aviso que se le manda.
export function groupManagements(items: ManagementItem[]) {
  const groups = new Map<string, { key: string; driverName: string; type: ManagementType; items: ManagementItem[] }>();
  for (const item of items) {
    const key = `${item.driverId}|${item.type}`;
    if (!groups.has(key)) groups.set(key, { key, driverName: item.driverName, type: item.type, items: [] });
    groups.get(key)!.items.push(item);
  }
  const order: ManagementType[] = ["collection", "exchange", "pickup"];
  return [...groups.values()].sort(
    (a, b) => a.driverName.localeCompare(b.driverName, "es") || order.indexOf(a.type) - order.indexOf(b.type),
  );
}

// Aviso para WhatsApp, sin el nombre del chofer (en Lightdata suele ser el usuario).
export function managementMessage(type: ManagementType, items: ManagementItem[]): string {
  const many = items.length > 1;
  // Mismas palabras que el aviso de la torre original.
  const label = type === "collection" ? "COBRANZA" : MANAGEMENT_TYPE_LABELS[type][0].toUpperCase();
  const icon = type === "collection" ? "💸" : type === "exchange" ? "🔂" : "📦";
  const noun = many ? `${items.length} envíos particulares` : "1 envío particular";
  const intro = `¡Hola! Te recuerdo que tenés ${noun} con *${label}* para realizar ${icon}`;
  const instruction =
    type === "exchange"
      ? `Por favor, informá cuando hayas realizado ${many ? "cada entrega" : "la entrega"} y adjuntá una foto ${many ? "de cada cambio recibido" : "del cambio recibido"} 📦🙌🏻`
      : type === "collection"
        ? `Por favor, informá cuando hayas realizado ${many ? "cada entrega" : "la entrega"} y adjuntá una foto ${many ? "de cada monto recibido" : "del monto recibido"} o confirmá ${many ? "las cobranzas realizadas" : "la cobranza realizada"} 🙌🏻`
        : `Por favor, informá cuando hayas realizado ${many ? "cada retiro" : "el retiro"} y adjuntá una foto ${many ? "de cada paquete retirado" : "del paquete retirado"} 🙌🏻`;
  const details = items.map(({ shipment: s }, index) => {
    const lines = [`*${index + 1})*`];
    // El vendedor primero: con él se identifica el cambio, retiro o cobro.
    lines.push(`🏷️ *Cliente:* ${s.client || "No informado"}`);
    if (type === "collection" && s.collection) lines.push(`💵 *Monto:* ${formatPesos(s.collection)}`);
    lines.push(`📍 *Dirección:* ${[s.address, s.locality].filter(Boolean).join(", ") || "No informada"}`);
    lines.push(`👤 *Titular:* ${s.recipient || "No informado"}`);
    lines.push(`📞 *Teléfono:* ${usefulPhone(s.recipientPhone) || "No informado"}`);
    return lines.join("\n");
  });
  return [intro, instruction, details.join("\n\n")].join("\n\n");
}
