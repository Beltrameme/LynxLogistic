import React, { useEffect, useRef, useState } from "react";
import { ALERT_ZONE_ORDER, alertZone, driverAlertRows } from "./model/monitorAlerts";
import { openUnassigned } from "./model/locateDrivers";
import { DriverOpenOptions, inactivityOpenOptions, noDeliveriesLabel } from "./model/driverFocus";
import { formatMinutes } from "./model/towerFormat";
import { activateOnKey } from "./model/towerShared";
import { filterGeoAlerts, groupByDriver } from "./model/geoAlertsView";
import type { TowerDriverDetail, TowerGeoAlerts } from "../../types/controlTower";

const LEVEL_LABELS = { critical: "Crítico", warning: "Leve" } as const;

// Toda la fila abre lo que la alerta señala; también con Enter o espacio.
function rowProps(open: () => void) {
  return {
    role: "button",
    tabIndex: 0,
    onClick: open,
    onKeyDown: activateOnKey(open),
  };
}

const chevron = (
  <svg
    className="tower-chevron"
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    aria-hidden="true"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

// Alertas geográficas que se listan (principales y leves), agrupadas por chofer.
const geoGroups = (geo: TowerGeoAlerts | undefined) => groupByDriver(filterGeoAlerts(geo?.items || [], ""));

// Cuántas alertas hay hoy: lo mismo que suman los grupos del panel (una por
// chofer con alerta, cada envío sin asignar y cada alerta geográfica).
export function towerAlertCount(drivers: TowerDriverDetail[], geo: TowerGeoAlerts | undefined, nowMs: number) {
  return (
    driverAlertRows(drivers, nowMs).length +
    openUnassigned(drivers).length +
    geoGroups(geo).reduce((sum, group) => sum + group.alerts.length, 0)
  );
}

// Grupo plegable del panel: arranca cerrado y muestra cuántas alertas tiene.
function AlertGroup({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={`tower-alerts-group${open ? " open" : ""}`} aria-label={title}>
      <h3>
        <button type="button" className="tower-alerts-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {title} <span>{count}</span>
          <em>{open ? "Ocultar" : "Desplegar"}</em>
          {chevron}
        </button>
      </h3>
      {open && <ul>{children}</ul>}
    </section>
  );
}

// Panel de alertas del día: se abre encima de la Torre desde la campanita,
// como el detalle de un chofer, sin desplazar las zonas.
export default function TowerAlertsPanel({
  drivers,
  geo,
  nowMs,
  onClose,
  onOpenDriver,
  onOpenUnassigned,
  onOpenGeo,
}: {
  drivers: TowerDriverDetail[];
  geo: TowerGeoAlerts | undefined;
  nowMs: number;
  onClose: () => void;
  onOpenDriver: (driverId: string, options?: DriverOpenOptions) => void;
  onOpenUnassigned: () => void;
  onOpenGeo: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  const rows = driverAlertRows(drivers, nowMs);
  const unassigned = openUnassigned(drivers);
  const unassignedFlex = unassigned.filter((s) => s.shippingUniverse === "FLEX").length;
  const geoByDriver = geoGroups(geo);
  const geoCount = geoByDriver.reduce((sum, group) => sum + group.alerts.length, 0);
  const total = rows.length + unassigned.length + geoCount;
  // Una sección por zona, en el orden de Monitoreo; dentro, el orden de gravedad.
  const groups = [...ALERT_ZONE_ORDER, "Sin zona"]
    .map((zone) => ({ zone, items: rows.filter((row) => alertZone(row.driver) === zone) }))
    .filter((group) => group.items.length > 0);

  return (
    <dialog
      ref={ref}
      className="tower-dialog tower-alerts-panel"
      aria-labelledby="tower-alerts-title"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="tower-alerts-head">
        <h2 id="tower-alerts-title">
          Alertas <span className={`tower-tab-badge${total ? "" : " empty"}`}>{total}</span>
        </h2>
        <button type="button" className="tower-alerts-close" onClick={onClose} aria-label="Cerrar alertas">
          ×
        </button>
      </div>
      {total === 0 && <p className="tower-muted tower-alert-empty">Sin alertas por ahora.</p>}
      <div className="tower-alerts-list">
        {/* Dos bloques: choferes con alerta de inactividad (por zona) y envíos a revisar. */}
        {rows.length > 0 && (
          <p className="tower-alerts-section">
            Inactividad de choferes <span>{rows.length}</span>
          </p>
        )}
        {groups.map(({ zone, items }) => (
          <AlertGroup key={zone} title={zone} count={items.length}>
            {items.map(({ driver, alert, flexInTransit, localities }) => {
              const label =
                alert.level === "noDeliveries" ? noDeliveriesLabel(alert.movedToday) : LEVEL_LABELS[alert.level];
              const open = () =>
                onOpenDriver(driver.id, inactivityOpenOptions(alert, flexInTransit, driver.lastDelivery));
              // La zona ya es el encabezado: solo se nombran las otras en las que opera.
              const otherZones = driver.zones.filter((z) => z !== "Sin clasificar" && z !== zone);
              return (
                <li key={driver.id} {...rowProps(open)} aria-label={`${label}: abrir el detalle de ${driver.name}`}>
                  <span className={`tower-alert-level ${alert.level}`}>{label}</span>
                  <div className="tower-alert-main">
                    <strong>{driver.name}</strong>
                    <small>
                      {[
                        otherZones.length ? `También ${otherZones.join(" / ")}` : "",
                        ...localities.map((l) => `${l.name} (${l.count})`),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </div>
                  <div className="tower-alert-facts">
                    <span>
                      <b>{flexInTransit}</b> Flex
                    </span>
                    <span>
                      <b>{"idleMinutes" in alert ? formatMinutes(alert.idleMinutes) : "—"}</b>{" "}
                      {"idleMinutes" in alert ? "sin entregar" : alert.movedToday ? "con movimiento" : "sin movimiento"}
                    </span>
                    <span>Última {driver.lastDelivery?.slice(11) || "—"}</span>
                  </div>
                </li>
              );
            })}
          </AlertGroup>
        ))}
        {unassigned.length + geoCount > 0 && (
          <p className="tower-alerts-section">
            Envíos a revisar <span>{unassigned.length + geoCount}</span>
          </p>
        )}
        {unassigned.length > 0 && (
          <AlertGroup title="Sin asignar" count={unassigned.length}>
            <li {...rowProps(onOpenUnassigned)} aria-label="Ver los envíos sin asignar">
              <span className="tower-alert-level review">Revisar</span>
              <div className="tower-alert-main">
                <strong>
                  {unassigned.length} envío{unassigned.length === 1 ? "" : "s"} sin chofer
                </strong>
                <small>
                  {unassignedFlex} Flex · {unassigned.length - unassignedFlex} particulares
                </small>
              </div>
            </li>
          </AlertGroup>
        )}
        {geoCount > 0 && (
          <AlertGroup title="Alertas geográficas" count={geoCount}>
            {geoByDriver.map(({ driverId, driverName, alerts }) => {
              const main = alerts.filter((a) => a.severity === "main").length;
              return (
                <li key={driverId} {...rowProps(onOpenGeo)} aria-label={`Ver las alertas geográficas de ${driverName}`}>
                  <span className={`tower-alert-level ${main ? "critical" : "warning"}`}>
                    {main ? "Principal" : "Leve"}
                  </span>
                  <div className="tower-alert-main">
                    <strong>{driverName}</strong>
                    <small>
                      {alerts.length} envío{alerts.length === 1 ? "" : "s"} lejos de su zona ·{" "}
                      {[...new Set(alerts.map((a) => a.shipment.locality).filter(Boolean))].join(", ")}
                    </small>
                  </div>
                </li>
              );
            })}
          </AlertGroup>
        )}
      </div>
    </dialog>
  );
}
