import React from "react";
import { statusTone } from "../model/shipmentStatus";
import { contactText, formatPesos, MANAGEMENT_LABELS, universeClass, universeLabel } from "../model/towerFormat";
import { hasCoordinates } from "../model/towerShared";
import type { TowerShipment } from "../../../types/controlTower";

// "2026-11-03 21:59" -> "03/11 21:59".
function shortDate(value: string | null) {
  const m = value?.match(/^\d{4}-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?/);
  return m ? `${m[2]}/${m[1]}${m[3] ? ` ${m[3]}` : ""}` : value || "";
}

const pin = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M12 21s-6-5.33-6-11a6 6 0 1 1 12 0c0 5.67-6 11-6 11z" />
    <circle cx="12" cy="10" r="2.2" />
  </svg>
);

// Envíos del detalle del chofer, una fila por envío: el borde con el color del
// estado (el mismo del mapa), el estado tal como figura en Lightdata con su
// hora, y el pin que lleva el mapa al envío.
export default function DriverShipmentTable({
  shipments,
  operationalDateLabel,
  onShowOnMap,
}: {
  shipments: TowerShipment[];
  operationalDateLabel: string;
  // Sin él no hay pin (por ejemplo, los sin cerrar, que no están en el mapa).
  onShowOnMap?: (shipmentId: string) => void;
}) {
  if (shipments.length === 0) return <p className="tower-empty">No hay envíos con estos filtros.</p>;
  return (
    <ul className="tower-shipment-rows">
      {shipments.map((s) => {
        const tone = statusTone(s);
        const located = hasCoordinates(s);
        return (
          <li key={s.id} className={`tower-shipment-row ${tone} ${universeClass(s.shippingUniverse)}`}>
            <div className="tower-shipment-row-main">
              <div className="tower-shipment-row-top">
                <strong>{s.client}</strong>
                <span className={`tower-type ${universeClass(s.shippingUniverse)}`}>
                  {s.shippingMode === "FLEX_TURBO" ? "Flex Turbo" : universeLabel(s.shippingUniverse)}
                </span>
                {s.management && <span className="tower-type management">{MANAGEMENT_LABELS[s.management]}</span>}
                {s.collection ? <span className="tower-type collection">Cobra {formatPesos(s.collection)}</span> : null}
                {s.carryover && (
                  <span
                    className="tower-type previous"
                    title="Sigue con este chofer desde otro día, sin movimiento hoy."
                  >
                    De días anteriores
                  </span>
                )}
              </div>
              <span className="tower-shipment-row-address">
                {s.address || "Sin dirección"}
                {s.locality ? `, ${s.locality}` : ""}
              </span>
              {contactText(s) && <small className="tower-shipment-row-contact">Recibe: {contactText(s)}</small>}
              <small>
                {s.tracking}
                {s.zone === "Sin clasificar" ? " · Zona por revisar" : ` · ${s.zone}`}
                {s.zoneFromDriver ? " (según su chofer)" : ""} · {operationalDateLabel}{" "}
                {shortDate(s.operationalDate) || "sin fecha"}
              </small>
            </div>
            <div className="tower-shipment-row-state">
              <span className={`tower-state ${tone}`}>{s.rawStatus}</span>
              <small>{shortDate(s.stateDate)}</small>
            </div>
            {onShowOnMap && (
              <button
                type="button"
                className="tower-pin-button"
                onClick={() => onShowOnMap(s.id)}
                disabled={!located}
                title={located ? "Ver en el mapa" : "Sin ubicación en el mapa"}
                aria-label={located ? `Ver ${s.client} en el mapa` : "Sin ubicación en el mapa"}
              >
                {pin}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
