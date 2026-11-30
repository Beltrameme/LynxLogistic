import React, { useMemo, useState } from "react";
import TowerDayNotice from "./TowerDayNotice";
import Card from "../ui/Card";
import Input from "../ui/Input";
import { useTowerDay } from "./hooks/useTowerDay";
import { formatPesos, usefulPhone } from "./model/towerFormat";
import { statusText, statusTone } from "./model/shipmentStatus";
import {
  filterManagements,
  groupManagements,
  ManagementFilters,
  ManagementItem,
  managementItems,
  managementMessage,
  MANAGEMENT_TYPE_LABELS,
} from "./model/managements";
import type { TowerDashboard } from "../../types/controlTower";

const STATES: [ManagementFilters["state"], string][] = [
  ["pending", "Pendientes"],
  ["absent", "Ausentes"],
  ["delivered", "Entregados"],
  ["all", "Todos"],
];
const TYPES: [ManagementFilters["type"], string][] = [
  ["all", "Todos"],
  ["collection", "Cobros"],
  ["exchange", "Cambios"],
  ["pickup", "Retiros"],
];
const ASSIGNMENTS: [ManagementFilters["assignment"], string][] = [
  ["all", "Todos"],
  ["assigned", "Asignados"],
  ["unassigned", "Sin asignar"],
];

const WHEN: [ManagementFilters["when"], string][] = [
  ["all", "Hoy y ayer"],
  ["today", "Solo hoy"],
  ["previous", "Ayer"],
];

// Tilde "aviso enviado": queda en esta PC (como en la torre original), por día.
const SENT_KEY = "tower.managements.sent";
function readSent(): Record<string, boolean> {
  try {
    return JSON.parse(window.localStorage.getItem(SENT_KEY) || "{}");
  } catch {
    return {};
  }
}
function writeSent(sent: Record<string, boolean>) {
  try {
    window.localStorage.setItem(SENT_KEY, JSON.stringify(sent));
  } catch {
    // Sin almacenamiento el tilde dura lo que la pantalla abierta.
  }
}

// Pestaña "Cambios y cobros": avisos a los choferes por cambios, retiros y
// cobros del día, agrupados por chofer y listos para copiar en WhatsApp.
export default function TowerManagements({
  data,
  today,
  token,
  operationalDateLabel,
}: {
  data: TowerDashboard;
  today: string;
  token: string | null;
  operationalDateLabel: string;
}) {
  const { day, setDay, data: source, error, retry, pastNote } = useTowerDay(today, data, token);
  const [filters, setFilters] = useState<ManagementFilters>({
    state: "pending",
    type: "all",
    assignment: "all",
    when: "all",
    query: "",
  });
  const [sent, setSent] = useState<Record<string, boolean>>(readSent);
  const [copied, setCopied] = useState<string | null>(null);
  const items = useMemo(() => managementItems(source?.drivers || [], source?.previousManagements || []), [source]);
  const groups = groupManagements(filterManagements(items, filters));
  const set =
    <K extends keyof ManagementFilters>(key: K) =>
    (value: ManagementFilters[K]) =>
      setFilters((previous) => ({ ...previous, [key]: value }));
  const sentKey = (item: ManagementItem) => `${day}|${item.key}`;
  const toggleSent = (item: ManagementItem) => {
    const next = { ...sent, [sentKey(item)]: !sent[sentKey(item)] };
    if (!next[sentKey(item)]) delete next[sentKey(item)];
    setSent(next);
    writeSent(next);
  };
  // Copiar un aviso lo marca como enviado: el del chofer, todos los de ese
  // aviso; el de un envío, solo ese (los demás del chofer quedan como estaban).
  const markSent = (list: ManagementItem[]) => {
    const next = { ...sent };
    for (const item of list) next[sentKey(item)] = true;
    setSent(next);
    writeSent(next);
  };
  const copy = async (id: string, text: string, list: ManagementItem[]) => {
    try {
      await navigator.clipboard.writeText(text);
      markSent(list);
      setCopied(id);
      window.setTimeout(() => setCopied((current) => (current === id ? null : current)), 1500);
    } catch {
      setCopied(null);
    }
  };

  return (
    <Card className="tower-board">
      <div className="tower-board-heading">
        <h2>
          Cambios y cobros <span className="tower-muted">{items.length}</span>
        </h2>
        <label className="tower-inline-date">
          Día
          <input type="date" className="tower-date" value={day} max={today} onChange={(e) => setDay(e.target.value)} />
        </label>
      </div>
      <TowerDayNotice error={error} onRetry={retry} pastNote={pastNote} />
      {!source && !error && (
        <p className="tower-muted" role="status">
          Cargando…
        </p>
      )}
      {source && (
        <>
          {/* Tipo: las tarjetas mismas son el filtro; los números siguen a los demás filtros. */}
          <div className="tower-management-types" role="group" aria-label="Tipo de gestión">
            {TYPES.map(([id, text]) => {
              const list = filterManagements(items, { ...filters, type: id });
              const amount = list.reduce(
                (sum, i) => sum + (i.type === "collection" ? i.shipment.collection || 0 : 0),
                0,
              );
              return (
                <button
                  key={id}
                  type="button"
                  className={`tower-management-type-card ${id}${filters.type === id ? " active" : ""}`}
                  aria-pressed={filters.type === id}
                  onClick={() => set("type")(id)}
                >
                  <small>{text}</small>
                  <strong>{list.length}</strong>
                  {(id === "collection" || id === "all") && amount > 0 && <span>{formatPesos(amount)} a cobrar</span>}
                </button>
              );
            })}
          </div>
          <div className="tower-managements-filters">
            {/* Estado: lo principal, como pestañas con su cantidad. */}
            <div className="tower-management-states" role="tablist" aria-label="Estado">
              {STATES.map(([id, text]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filters.state === id}
                  className={filters.state === id ? "active" : ""}
                  onClick={() => set("state")(id)}
                >
                  {text} <b>{filterManagements(items, { ...filters, state: id }).length}</b>
                </button>
              ))}
            </div>
            <label className="tower-management-select">
              Día
              <select value={filters.when} onChange={(e) => set("when")(e.target.value as ManagementFilters["when"])}>
                {WHEN.map(([id, text]) => (
                  <option key={id} value={id}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <label className="tower-management-select">
              Asignación
              <select
                value={filters.assignment}
                onChange={(e) => set("assignment")(e.target.value as ManagementFilters["assignment"])}
              >
                {ASSIGNMENTS.map(([id, text]) => (
                  <option key={id} value={id}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <div className="tower-search">
              <Input
                type="search"
                placeholder="Buscar chofer, tracking, vendedor o dirección"
                aria-label="Buscar"
                value={filters.query}
                onChange={(e) => set("query")(e.target.value)}
              />
            </div>
          </div>
          {groups.length === 0 && <p className="tower-empty">No hay cambios ni cobros con estos filtros.</p>}
          <div className="tower-managements">
            {groups.map((group) => (
              <section key={group.key} className="tower-management-group" aria-label={group.driverName}>
                <header>
                  <span className={`tower-management-type ${group.type}`}>{MANAGEMENT_TYPE_LABELS[group.type][0]}</span>
                  <strong>{group.driverName}</strong>
                  <small>
                    {group.items.length} envío{group.items.length === 1 ? "" : "s"}
                  </small>
                  <button
                    type="button"
                    className="tower-link-button"
                    onClick={() => copy(group.key, managementMessage(group.type, group.items), group.items)}
                  >
                    {copied === group.key ? "Copiado ✓" : "Copiar aviso"}
                  </button>
                </header>
                <ul>
                  {group.items.map((item) => {
                    const s = item.shipment;
                    const done = Boolean(sent[sentKey(item)]);
                    return (
                      <li key={item.key} className={done ? "sent" : ""}>
                        <label className="tower-management-check" title="Aviso enviado">
                          <input type="checkbox" checked={done} onChange={() => toggleSent(item)} />
                        </label>
                        <div className="tower-management-main">
                          <div>
                            <strong>{s.tracking}</strong>
                            <span className={`tower-state ${statusTone(s)}`}>{statusText(s)}</span>
                            {item.previous && (
                              <span
                                className="tower-type previous"
                                title="Del último día de reparto. Si sigue en camino, puede estar entregado y sin cerrar en Lightdata."
                              >
                                De ayer
                              </span>
                            )}
                            {item.type === "collection" && s.collection ? (
                              <b className="tower-management-amount">{formatPesos(s.collection)}</b>
                            ) : null}
                          </div>
                          <span>
                            {[s.address, s.locality].filter(Boolean).join(", ") || "Sin dirección"} · {s.client}
                          </span>
                          <small>
                            Titular: {s.recipient || "No informado"} · Tel:{" "}
                            {usefulPhone(s.recipientPhone) || "No informado"} · {operationalDateLabel}{" "}
                            {s.operationalDate || "sin fecha"}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="tower-link-button"
                          onClick={() => copy(item.key, managementMessage(item.type, [item]), [item])}
                        >
                          {copied === item.key ? "Copiado ✓" : "Copiar"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}
