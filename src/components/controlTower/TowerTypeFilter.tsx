import React from "react";
import type { TowerListedShipment } from "../../types/controlTower";

// Tipo de envío en las listas de envíos (depósito, sin cerrar, cierre del día):
// arranca en Flex, que es lo urgente; particulares y todos sirven para ver el resto.
export type ShipmentType = "FLEX" | "NON_FLEX" | "all";
const SHIPMENT_TYPES: [ShipmentType, string][] = [
  ["FLEX", "Flex"],
  ["NON_FLEX", "Particulares"],
  ["all", "Todos"],
];
export const ofType = (shipments: TowerListedShipment[], type: ShipmentType) =>
  shipments.filter((s) => type === "all" || s.shippingUniverse === type);

export default function TowerTypeFilter({
  label,
  shipments,
  value,
  onChange,
}: {
  label: string;
  shipments: TowerListedShipment[];
  value: ShipmentType;
  onChange: (type: ShipmentType) => void;
}) {
  return (
    <div className="tower-panel-actions tower-panel-actions-start">
      <div className="tower-map-filter-group" role="group" aria-label={label}>
        {SHIPMENT_TYPES.map(([id, text]) => (
          <button
            key={id}
            type="button"
            className={`tower-map-filter${value === id ? " active" : ""}`}
            aria-pressed={value === id}
            onClick={() => onChange(id)}
          >
            {text} ({ofType(shipments, id).length})
          </button>
        ))}
      </div>
    </div>
  );
}
