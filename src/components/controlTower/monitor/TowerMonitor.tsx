import React, { useEffect, useMemo, useRef, useState } from "react";
import Card from "../../ui/Card";
import TowerShipmentList from "../TowerShipmentList";
import TowerSection from "../TowerSection";
import TypeFilter, { ofType, ShipmentType } from "../TowerTypeFilter";
import TowerZoneTable from "./TowerZoneTable";
import TowerDriverFinder, { FinderSection } from "./TowerDriverFinder";
import { isToday } from "../model/monitorAlerts";
import { openUnassigned } from "../model/locateDrivers";
import { DriverOpenOptions } from "../model/driverFocus";
import { searchKey } from "../model/towerFormat";
import { statusTone } from "../model/shipmentStatus";
import { compareTowerDrivers, TowerDriverSort } from "../model/driverSort";
import type { DriverState, TowerDashboard, TowerDriver, TowerListedShipment } from "../../../types/controlTower";

// "Seguimiento": arranca en "En camino Flex", que es lo urgente.
type DriverFilter = "all" | "flexInTransit" | "nonFlexInTransit" | "pending" | "finished";
const FILTERS: [DriverFilter, string][] = [
  ["flexInTransit", "En camino Flex"],
  ["nonFlexInTransit", "En camino particular"],
  ["pending", "Pendientes de salida"],
  ["finished", "Finalizados"],
  ["all", "Todos"],
];
// Estado del chofer (calculado por el backend) que pide cada filtro por estado.
const FILTER_STATES: Partial<Record<DriverFilter, DriverState>> = {
  pending: "pending",
  finished: "finished",
};

// Monitoreo muestra lo de hoy: los conteos del backend (counts). Lo que sigue
// de días anteriores se ve en cada chofer como "+N" (carried). Para ver otras
// fechas está el Resumen.

const ZONE_ORDER = ["NORTE", "SUR", "CABA", "OESTE"];
// "2026-11-05" -> "05/11".
const shortDay = (key: string) => key.slice(8, 10) + "/" + key.slice(5, 7);

// Estado de lo que está en el depósito, con el mismo color que en las listas:
// en camino (no salió y había que reprogramarlo), nadie o rechazado, y reprogramado.
type DepotState = "inTransit" | "absent" | "rescheduled";
const DEPOT_STATES: [DepotState | "all", string][] = [
  ["all", "Todos"],
  ["inTransit", "En camino"],
  ["absent", "Nadie / rechazado"],
  ["rescheduled", "Reprogramados"],
];
function depotStateOf(s: TowerListedShipment): DepotState | "other" {
  const tone = statusTone(s);
  if (tone === "inTransit" || tone === "pending") return "inTransit";
  if (tone === "incident") return "absent";
  if (tone === "rescheduled") return "rescheduled";
  return "other";
}

// Monitoreo de choferes: alertas, zonas con sus choferes, depósito, lo que
// quedó sin cerrar en Lightdata y las ubicaciones por revisar.
export default function TowerMonitor({
  data,
  date,
  nowMs,
  alertsEnabled,
  countLabel,
  scopeDescription,
  operationalDateLabel,
  onSelectDriver,
  onOpenFlex,
  onOpenUnassigned,
}: {
  data: TowerDashboard;
  date: string;
  nowMs: number;
  alertsEnabled: boolean;
  countLabel: string;
  scopeDescription: string;
  operationalDateLabel: string;
  onSelectDriver: (driverId: string, options?: DriverOpenOptions) => void;
  // "Flex en camino": lleva al Resumen con esos envíos abiertos.
  onOpenFlex: () => void;
  // "Sin asignar": lleva a la pestaña de envíos sin asignar.
  onOpenUnassigned: () => void;
}) {
  const [search, setSearch] = useState("");
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({});
  const [driverFilter, setDriverFilter] = useState<DriverFilter>("flexInTransit");
  const [sort, setSort] = useState<TowerDriverSort>("risk");
  const [depotType, setDepotType] = useState<ShipmentType>("FLEX");
  // El depósito abre siempre en Flex en camino: lo que había que repartir.
  const [depotState, setDepotState] = useState<DepotState | "all">("inTransit");
  const [unclosedType, setUnclosedType] = useState<ShipmentType>("FLEX");

  // Al abrir la Torre las zonas arrancan plegadas, y un día nuevo las vuelve a
  // plegar. Cambiar el filtro de seguimiento sí las despliega, para ver el
  // resultado sin abrirlas una por una; la búsqueda no (muestra sus resultados
  // en una lista). Las demás secciones no dependen del filtro.
  const lastDate = useRef(date);
  const lastFilter = useRef(driverFilter);
  useEffect(() => {
    const newDay = lastDate.current !== date;
    const newFilter = lastFilter.current !== driverFilter;
    lastDate.current = date;
    lastFilter.current = driverFilter;
    if (newDay) setOpenSections({});
    else if (newFilter) {
      const zones = Object.fromEntries(ZONE_ORDER.map((key) => [key, driverFilter !== "all"]));
      setOpenSections((previous) => ({ ...previous, ...zones }));
    }
  }, [date, driverFilter]);
  const setSectionOpen = (key: string) => (open: boolean) =>
    setOpenSections((previous) => ({ ...previous, [key]: open }));
  // Al desplegar el depósito, Flex en camino.
  const resetDepot = () => {
    setDepotType("FLEX");
    setDepotState("inTransit");
  };
  // Despliega una sección de envíos (depósito o sin cerrar) y la muestra. Desde
  // el buscador, con todos los tipos y estados, para que se vea lo que se buscó.
  const openSection = (key: FinderSection, fromSearch = true) => {
    setOpenSections((previous) => ({ ...previous, [key]: true }));
    if (key === "depot" && fromSearch) {
      setDepotType("all");
      setDepotState("all");
    } else if (key === "depot") resetDepot();
    if (key === "unclosed") setUnclosedType("all");
    window.requestAnimationFrame(() =>
      document.getElementById(`tower-${key}`)?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  };

  // El mismo número que la pestaña "Envíos sin asignar".
  const unassignedOpen = useMemo(() => openUnassigned(data.drivers).length, [data]);
  const detailsById = useMemo(() => new Map(data.drivers.map((d) => [d.id, d])), [data]);
  const filtering = driverFilter !== "all";
  // Cada fila es el chofer en una zona tal como lo manda el backend: counts de
  // hoy, carried de días anteriores y su estado.
  const matches = (driver: TowerDriver) => {
    // "Sin asignar" se ve siempre que tenga envíos.
    if (driver.kind === "unassigned") return driver.counts.total + driver.carried.total > 0;
    if (driverFilter === "all") return true;
    if (driverFilter === "flexInTransit") return driver.counts.flexInTransit > 0;
    if (driverFilter === "nonFlexInTransit") return driver.counts.nonFlexInTransit > 0;
    return driver.state === FILTER_STATES[driverFilter];
  };
  // Las filas de cada zona son un recorte; la actividad se mide con el chofer completo.
  const overallOf = (driver: TowerDriver): TowerDriver => detailsById.get(driver.id) ?? driver;
  // "Sin asignar" primero; después, el orden elegido.
  const byOrder = (a: TowerDriver, b: TowerDriver) =>
    Number(b.kind === "unassigned") - Number(a.kind === "unassigned") ||
    compareTowerDrivers(a, b, sort, nowMs, alertsEnabled, overallOf);
  // Las zonas son de choferes; lo que no tiene zona se lista por envío más abajo.
  const groups = data.zones
    .filter((z) => ZONE_ORDER.includes(z.zone))
    .sort((a, b) => ZONE_ORDER.indexOf(a.zone) - ZONE_ORDER.indexOf(b.zone))
    .map((z) => ({ ...z, rows: z.drivers, shown: z.drivers.filter(matches).sort(byOrder) }));
  const flexInTransit = data.drivers
    .flatMap((d) => d.shipments)
    .filter((s) => s.status === "inTransit" && s.shippingUniverse === "FLEX" && isToday(s)).length;

  // Las listas de envíos también se filtran con el texto del buscador.
  const query = searchKey(search.trim());
  const matchesShipment = (s: TowerListedShipment) =>
    !query || searchKey(`${s.tracking} ${s.client} ${s.locality} ${s.postalCode} ${s.assignedTo}`).includes(query);
  const shownCount = (shown: number, total: number) => (query ? `${shown} de ${total}` : `${total}`);
  // Los envíos sin zona son de choferes: lo de hoy, como las zonas. El
  // depósito y lo sin cerrar se muestran completos.
  const reviewShipments: TowerListedShipment[] = data.drivers.flatMap((d) =>
    d.shipments
      .filter((s) => s.zone === "Sin clasificar" && isToday(s))
      .map((s) => ({ ...s, assignedTo: d.name, driverId: d.id })),
  );
  const reviewShown = reviewShipments.filter(matchesShipment);
  const depotShipments = data.depot?.shipments || [];
  const depotShown = ofType(depotShipments, depotType)
    .filter((s) => depotState === "all" || depotStateOf(s) === depotState)
    .filter(matchesShipment);
  const unclosedShipments = data.unclosed || [];
  // Flex sin cerrar de cada chofer en cada zona: se marcan en su fila. Los
  // particulares abiertos son habituales y solo se ven en su sección.
  const unclosedByDriver = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of data.unclosed || []) {
      if (!s.driverId || s.shippingUniverse !== "FLEX") continue;
      const key = `${s.driverId}|${s.zone}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }, [data]);
  const unclosedShown = ofType(unclosedShipments, unclosedType).filter(matchesShipment);

  return (
    <>
      <section id="tower-drivers" aria-label="Choferes por zona">
        <Card className="tower-board">
          <div className="tower-board-heading tower-board-heading-start">
            <div className="tower-board-badges">
              <button
                type="button"
                className="tower-flex-badge tower-badge-button"
                title="Ver los envíos Flex en camino (abre el Resumen con la lista)."
                onClick={onOpenFlex}
              >
                Flex en camino <b>{flexInTransit}</b>
              </button>
              <span
                className="tower-flex-badge tower-count-badge"
                title="Choferes con envíos en camino, de hoy o de días anteriores (como «Operación del día» en Resumen)."
              >
                <i className="tower-live-dot" aria-hidden="true" />
                Choferes activos <b>{data.summary.activeDrivers}</b>
              </span>
              <button
                type="button"
                className="tower-flex-badge tower-count-badge tower-badge-button"
                title="Envíos asignados a los usuarios del depósito (Larrazábal, Bermúdez, Yerbal) o «En espera». Abre la sección."
                onClick={() => openSection("depot", false)}
              >
                En depósito <b>{depotShipments.length}</b>
              </button>
              <button
                type="button"
                className="tower-flex-badge tower-count-badge tower-badge-button tower-badge-alert"
                title="Envíos sin chofer que siguen abiertos. Abre «Envíos sin asignar»."
                onClick={onOpenUnassigned}
              >
                Sin asignar <b>{unassignedOpen}</b>
              </button>
            </div>
          </div>
          <div className="tower-toolbar">
            <TowerDriverFinder
              data={data}
              search={search}
              onSearchChange={setSearch}
              alertsEnabled={alertsEnabled}
              nowMs={nowMs}
              onSelectDriver={(driverId) => onSelectDriver(driverId)}
              onOpenSection={openSection}
            />
            <label>
              Seguimiento
              <select value={driverFilter} onChange={(e) => setDriverFilter(e.target.value as DriverFilter)}>
                {FILTERS.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Ordenar
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as TowerDriverSort)}
                title={
                  sort === "risk"
                    ? "Primero las alertas (críticas, leves y sin entregas); después, más FLEX en camino."
                    : undefined
                }
              >
                <option value="risk">Por riesgo FLEX</option>
                <option value="flexInTransit">Más FLEX en camino</option>
                <option value="inactivity">Mayor inactividad</option>
                <option value="progress">Mayor progreso</option>
                <option value="name">Nombre</option>
              </select>
            </label>
          </div>

          {groups.map((group) => (
            <TowerZoneTable
              key={group.zone}
              zone={group.zone}
              rows={group.rows}
              shown={group.shown}
              hasDrivers={group.drivers.length > 0}
              filtering={filtering}
              activeKind={
                driverFilter === "flexInTransit" ? "flex" : driverFilter === "nonFlexInTransit" ? "nonFlex" : "all"
              }
              open={openSections[group.zone] || false}
              onToggle={setSectionOpen(group.zone)}
              countLabel={countLabel}
              scopeDescription={scopeDescription}
              detailsById={detailsById}
              unclosedByDriver={unclosedByDriver}
              alertsEnabled={alertsEnabled}
              nowMs={nowMs}
              onSelectDriver={onSelectDriver}
            />
          ))}

          <TowerSection
            id="tower-depot"
            className="tower-zone-unclosed"
            open={openSections.depot || false}
            onToggle={(open) => {
              if (open) resetDepot();
              setSectionOpen("depot")(open);
            }}
            title="En depósito"
            help="Asignados a los usuarios del depósito (Larrazábal, Bermúdez, Yerbal y sus variantes) o «En espera», sin entregar, cancelar ni devolver; incluye los que siguen ahí de días anteriores."
            metrics={
              <span>
                <b className="tower-number-flex">{ofType(depotShipments, "FLEX").length}</b> Flex ·{" "}
                {shownCount(depotShown.length, depotShipments.length)} envíos
              </span>
            }
          >
            <div className="tower-depot-filters">
              <TypeFilter
                label="Tipo de envío en depósito"
                shipments={depotShipments}
                value={depotType}
                onChange={setDepotType}
              />
              <div className="tower-map-filter-group" role="group" aria-label="Estado en depósito">
                {DEPOT_STATES.map(([id, text]) => (
                  <button
                    key={id}
                    type="button"
                    className={`tower-map-filter${depotState === id ? " active" : ""}`}
                    aria-pressed={depotState === id}
                    onClick={() => setDepotState(id)}
                  >
                    {text} (
                    {ofType(depotShipments, depotType).filter((s) => id === "all" || depotStateOf(s) === id).length})
                  </button>
                ))}
              </div>
            </div>
            <TowerShipmentList
              shipments={depotShown}
              showZone
              operationalDateLabel={operationalDateLabel}
              emptyText={
                !depotShipments.length
                  ? "No hay envíos en el depósito."
                  : query
                    ? "No hay envíos del depósito que coincidan con la búsqueda."
                    : "No hay envíos de este tipo y estado en el depósito."
              }
            />
          </TowerSection>

          {/* Siempre visible: en cero también informa que no quedó nada sin cerrar. */}
          <TowerSection
            id="tower-unclosed"
            className="tower-zone-unclosed"
            open={openSections.unclosed || false}
            onToggle={setSectionOpen("unclosed")}
            title="Sin cerrar en Lightdata · días anteriores"
            subtitle={
              data.unclosedRange
                ? `Colectados del ${shortDay(data.unclosedRange.from)} al ${shortDay(data.unclosedRange.to)} y sin movimiento desde entonces`
                : undefined
            }
            help="Siguen «En camino» o pendientes en Lightdata sin movimiento desde antes del último día de reparto. No suman en los conteos: hay que cerrarlos en Lightdata."
            metrics={
              <span>
                <b className="tower-number-flex">{ofType(unclosedShipments, "FLEX").length}</b> Flex ·{" "}
                {unclosedShipments.length} envíos
              </span>
            }
          >
            <TypeFilter
              label="Tipo de envío sin cerrar"
              shipments={unclosedShipments}
              value={unclosedType}
              onChange={setUnclosedType}
            />
            <TowerShipmentList
              shipments={unclosedShown}
              showZone
              operationalDateLabel={operationalDateLabel}
              emptyText={
                !unclosedShipments.length
                  ? "No quedaron envíos sin cerrar de días anteriores."
                  : ofType(unclosedShipments, unclosedType).length
                    ? "No hay envíos sin cerrar que coincidan con la búsqueda."
                    : "No hay envíos de este tipo sin cerrar."
              }
            />
          </TowerSection>

          {reviewShipments.length > 0 && (
            <>
              <div className="tower-location-review">
                <h3 title="La localidad no coincide con una regla segura y el código postal no alcanza para decidir la zona (falta o se reparte entre zonas).">
                  Ubicaciones por revisar <span className="tower-muted">{reviewShipments.length} envíos</span>
                </h3>
              </div>
              <TowerSection
                className="tower-zone-review"
                open={openSections.review || false}
                onToggle={setSectionOpen("review")}
                title="Envíos sin zona"
                help="Tocá un envío para abrir el detalle de su chofer."
                metrics={<span>{shownCount(reviewShown.length, reviewShipments.length)} envíos</span>}
              >
                <TowerShipmentList
                  shipments={reviewShown}
                  showZone={false}
                  operationalDateLabel={operationalDateLabel}
                  emptyText="No hay envíos por revisar que coincidan con la búsqueda."
                  onSelectDriver={onSelectDriver}
                />
              </TowerSection>
            </>
          )}
        </Card>
      </section>
    </>
  );
}
