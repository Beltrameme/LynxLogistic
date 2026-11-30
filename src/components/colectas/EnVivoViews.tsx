// Colectas en vivo · vistas Choferes y Tiendas, totales del día y detalle
// consolidado de una tienda. Todo sale de la MISMA respuesta de En vivo
// agrupada con enVivoGroups.ts (una sola regla de suma). Los paneles de cada
// parada (Declaración, Conciliación, Recepción) son los existentes: la página
// los pasa con renderStopPanels, no se duplican acá.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import Button from "../ui/Button";
import { CierreBadge, ControlChips, FASE_META, RouteControlsSummary, fmtAjuste } from "./ColectaControls";
import CorregirDeclaracionModal from "./CorregirDeclaracionModal";
import EnVivoModal from "./EnVivoModal";
import {
  DayTotals, DriverGroup, ESTADO_PASADAS, EnVivoRoute, EnVivoStop, StoreGroup, TiendaPasadas,
  colectaName, driverLabel, groupByStore, storeLabel,
} from "./enVivoGroups";

type Req = (path: string, init?: RequestInit) => Promise<any>;

const small: React.CSSProperties = { fontSize: 12, color: "var(--text-secondary)" };
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: 14 };
const th: React.CSSProperties = { textAlign: "left", padding: "10px 12px", borderBottom: "1px solid var(--border)", color: "var(--text-secondary)", fontWeight: 600, fontSize: 12, textTransform: "uppercase", letterSpacing: "0.04em", whiteSpace: "nowrap" };
const td: React.CSSProperties = { padding: "10px 12px", borderBottom: "1px solid var(--border)", color: "var(--text-primary)", verticalAlign: "top" };
const num: React.CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };
const warn = "var(--warning, #d29922)";
const pill = (color: string): React.CSSProperties => ({ display: "inline-flex", alignItems: "center", padding: "2px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600, border: `1px solid ${color}`, color, whiteSpace: "nowrap" });
const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : "—"); // departure_time es HH:MM:SS
const hhmmFull = (t: string | null | undefined) => (t ? new Date(t).toLocaleString("es-AR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }) : "—");
const fmt = (n: number | null | undefined) => (n === null || n === undefined ? "—" : n.toLocaleString("es-AR"));

export const PAGE_SIZE = 50;

// Estado general de un grupo: diferencias primero (nunca se compensan),
// después pendientes; «Cerrada» solo si todas sus paradas lo están.
function Estado({ g, remanente }: { g: { diferencias: number; abiertas: number; paradas: number }; remanente?: number }) {
  return (
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      {g.diferencias ? <span style={pill(warn)}>⚠ {g.diferencias} con diferencia</span> : null}
      {g.abiertas ? <span style={pill("var(--text-secondary)")}>{g.abiertas} pendiente{g.abiertas === 1 ? "" : "s"}</span> : null}
      {remanente && remanente > 0 ? <span style={pill(warn)} title="Current menos lo conciliado (por cantidad)">remanente {remanente}</span> : null}
      {remanente !== undefined && remanente < 0 ? <span style={pill("var(--danger)")} title="Hay más conciliado que en Current (por ejemplo, envíos cancelados después)">conciliado &gt; Current ({-remanente})</span> : null}
      {!g.diferencias && !g.abiertas && g.paradas ? <span style={pill("var(--success)")}>Cerrada</span> : null}
    </div>
  );
}

// «250 coord. · chofer 248»: nunca una corrección se lee como si fuera del chofer.
export function DeclaradoCell({ s }: { s: EnVivoStop }) {
  if (s.declared_count === null) return <span style={small}>Sin informar</span>;
  return (
    <span>
      <b>{s.declared_count}</b>{" "}
      <span style={small}>{s.declared_source === "WEB" ? "coord." : "chofer"}</span>
      {s.declaracion_corregida ? <div style={{ ...small, color: warn }}>chofer declaró {s.declarado_chofer}</div> : null}
    </span>
  );
}

function Pager({ page, total, onPage }: { page: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages <= 1) return null;
  return (
    <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
      <Button variant="ghost" disabled={page === 0} onClick={() => onPage(page - 1)}>Anterior</Button>
      <span style={small}>Página {page + 1} de {pages} · {total} filas</span>
      <Button variant="ghost" disabled={page >= pages - 1} onClick={() => onPage(page + 1)}>Siguiente</Button>
    </div>
  );
}

/* ---------------- Totales del día ---------------- */
export function DayTotalsBar({ t }: { t: DayTotals }) {
  const item = (label: string, value: React.ReactNode, color?: string, title?: string) => (
    <span title={title} aria-label={label} style={{ fontSize: 13 }}><span style={small}>{label}</span> <b style={color ? { color } : undefined}>{value}</b></span>
  );
  return (
    <div aria-label="Totales del día" style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "baseline", margin: "4px 0 12px" }}>
      {item("Tiendas", t.tiendas)}{item("Colectas", t.colectas)}{item("Choferes", t.choferes)}
      {item("Declarado", fmt(t.declarado))}{item("Conciliado", fmt(t.conciliado))}{item("Current", fmt(t.current_total))}
      {item("Recibido", fmt(t.recibidos), undefined, "Primer ingreso a depósito de paquetes de las tiendas del día")}
      {item("Atribuido", fmt(t.atribuido))}
      {item("Sin atribuir", fmt(t.sin_atribuir), t.sin_atribuir ? warn : undefined)}
      {item("Remanente (por cantidad)", fmt(t.remanente), t.remanente ? warn : undefined, "Suma de Current − conciliado de cada tienda (solo positivos; no compensa entre tiendas)")}
      {item("Con diferencias", t.diferencias, t.diferencias ? warn : undefined)}
      {item("Pendientes", t.abiertas)}
    </div>
  );
}

/* ---------------- Vista Choferes ---------------- */
export function ChoferesView({ groups, onOpenRoute, onOpenStore }: {
  groups: DriverGroup[]; onOpenRoute: (routeId: number) => void; onOpenStore: (storeId: number) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  useEffect(() => { setPage(0); }, [groups.length]);
  const rows = groups.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={table}>
        <thead><tr>
          <th style={th}>Chofer</th><th style={th}>Colectas</th><th style={th}>Paradas</th>
          <th style={{ ...th, textAlign: "right" }}>Declarado</th><th style={{ ...th, textAlign: "right" }}>Conciliado</th>
          <th style={{ ...th, textAlign: "right" }}>Atribuido</th><th style={th}>Estado</th><th style={th}></th>
        </tr></thead>
        <tbody>
          {groups.length === 0 ? <tr><td style={td} colSpan={8}><span style={small}>Ningún chofer coincide.</span></td></tr> : null}
          {rows.map((g) => (
            <React.Fragment key={g.key}>
              <tr>
                <td style={td}><b>{g.driver_name}</b>{g.tiendas_con_remanente ? <div style={{ ...small, color: warn }}>{g.tiendas_con_remanente} tienda/s con remanente</div> : null}</td>
                <td style={td}>{g.colectas}</td><td style={td}>{g.paradas}</td>
                <td style={num}>{fmt(g.declarado)}</td><td style={num}>{fmt(g.conciliado)}</td><td style={num}>{fmt(g.atribuido)}</td>
                <td style={td}><Estado g={g} /></td>
                <td style={td}><Button variant="secondary" onClick={() => setOpen(open === g.key ? null : g.key)}>{open === g.key ? "Ocultar" : "Ver colectas"}</Button></td>
              </tr>
              {open === g.key ? (
                <tr><td style={{ ...td, background: "rgba(255,255,255,0.02)" }} colSpan={8}>
                  <table style={{ ...table, fontSize: 13 }}>
                    <thead><tr><th style={th}>Colecta</th><th style={th}>Tiendas</th><th style={th}>Controles</th><th style={th}></th></tr></thead>
                    <tbody>
                      {g.routes.map((r) => (
                        <tr key={r.route_id}>
                          <td style={td}><b>{colectaName(r)}</b> <span style={small}>#{r.route_id} · {hhmm(r.departure_time)} · {r.status}</span></td>
                          <td style={td}>
                            {r.stops.filter((s) => s.store_id !== null).map((s) => (
                              <div key={s.stop_id}>
                                <button type="button" onClick={() => onOpenStore(s.store_id as number)} style={{ background: "none", border: "none", padding: 0, color: "var(--primary, #4f8cff)", cursor: "pointer", fontSize: 13 }}>{storeLabel(s)}</button>
                                <span style={small}> · <DeclaradoCell s={s} /></span>
                              </div>
                            ))}
                          </td>
                          <td style={td}><RouteControlsSummary stops={r.stops} /></td>
                          <td style={td}><Button variant="secondary" onClick={() => onOpenRoute(r.route_id)}>Ver detalle</Button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </td></tr>
              ) : null}
            </React.Fragment>
          ))}
        </tbody>
      </table>
      <Pager page={page} total={groups.length} onPage={setPage} />
    </div>
  );
}

/* ---------------- Vista Tiendas ---------------- */
// Pasadas del cliente en el día (punto 5): «1 de 2» y si quedó completo; el
// detalle de qué falta va en el título y en la Planilla.
function PasadasCell({ t }: { t: TiendaPasadas | undefined }) {
  if (!t) return <span style={small}>—</span>;
  const e = ESTADO_PASADAS[t.estado];
  const color = e.tono === "ok" ? "var(--success)" : e.tono === "danger" ? "var(--danger)" : e.tono === "warn" ? warn : "var(--text-secondary)";
  return (
    <div title={t.avisos.join("\n") || "Completo"}>
      {t.esperadas ? <span style={{ fontVariantNumeric: "tabular-nums" }}>{t.con_colecta} de {t.esperadas}</span> : <span style={small}>sin habituales</span>}
      {t.agrega.length ? <span style={small}> +{t.agrega.length}</span> : null}
      <div><span style={pill(color)}>{t.completo ? "✓ " : ""}{e.label}</span></div>
    </div>
  );
}

export function TiendasView({ groups, pasadas, onOpenStore }: { groups: StoreGroup[]; pasadas?: Map<number, TiendaPasadas>; onOpenStore: (storeId: number) => void }) {
  const [page, setPage] = useState(0);
  useEffect(() => { setPage(0); }, [groups.length]);
  const rows = groups.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  return (
    <div style={{ overflowX: "auto" }}>
      <p style={{ ...small, margin: "0 0 8px" }}>
        Una fila por tienda (<code>store_id</code>). Current, Recibido, Sin atribuir y Remanente son de la tienda y se cuentan una sola vez,
        aunque tenga varias colectas. Ver la tienda junta no fusiona colectas ni compensa diferencias entre ellas.
      </p>
      <table style={table}>
        <thead><tr>
          <th style={th}>Tienda</th><th style={th}>Colectas</th><th style={th} title="Pasadas con colecta de las esperadas ese día">Pasadas</th><th style={th}>Choferes</th>
          <th style={{ ...th, textAlign: "right" }}>Declarado</th><th style={{ ...th, textAlign: "right" }}>Conciliado</th>
          <th style={{ ...th, textAlign: "right" }}>Current</th><th style={{ ...th, textAlign: "right" }}>Recibido</th>
          <th style={{ ...th, textAlign: "right" }}>Atribuido</th><th style={{ ...th, textAlign: "right" }}>Sin atribuir</th>
          <th style={{ ...th, textAlign: "right" }} title="Current − conciliado, por cantidad">Remanente*</th>
          <th style={th}>Estado</th><th style={th}></th>
        </tr></thead>
        <tbody>
          {groups.length === 0 ? <tr><td style={td} colSpan={13}><span style={small}>Ninguna tienda coincide.</span></td></tr> : null}
          {rows.map((g) => (
            <tr key={g.store_id} aria-label={`Tienda ${g.store_name}`}>
              <td style={td}><b>{g.store_name}</b> <span style={small}>#{g.store_id}{pasadas?.get(g.store_id)?.cliente ? ` · ${pasadas.get(g.store_id)!.cliente}` : ""}</span></td>
              <td style={td}>{g.colectas}</td>
              <td style={td}><PasadasCell t={pasadas?.get(g.store_id)} /></td>
              <td style={td}><span style={{ fontSize: 13 }}>{g.choferes.join(", ")}</span></td>
              <td style={num}>{fmt(g.declarado)}</td><td style={num}>{fmt(g.conciliado)}</td>
              <td style={num}>{fmt(g.current_total)}</td><td style={num}>{fmt(g.recibidos)}</td>
              <td style={num}>{fmt(g.atribuido)}</td>
              <td style={{ ...num, color: g.sin_atribuir ? warn : undefined }}>{fmt(g.sin_atribuir)}</td>
              <td style={{ ...num, color: g.remanente > 0 ? warn : g.remanente < 0 ? "var(--danger)" : undefined }}>{fmt(g.remanente)}</td>
              <td style={td}><Estado g={g} remanente={g.remanente} /></td>
              <td style={td}><Button variant="secondary" onClick={() => onOpenStore(g.store_id)}>Ver tienda</Button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ ...small, margin: "6px 0 0" }}>* Remanente por cantidad: envíos en Current menos lo conciliado de la tienda en la fecha. No identifica cuáles envíos son.</p>
      <Pager page={page} total={groups.length} onPage={setPage} />
    </div>
  );
}

/* ---------------- Detalle consolidado de tienda ---------------- */
type StoreDay = {
  store_id: number; store_name: string | null; fecha: string;
  current_total: number; recibidos_tienda: number; sin_atribuir_tienda: number;
  conciliado_tienda: number; remanente: number; // del backend (misma regla que En vivo)
  pasadas?: TiendaPasadas | null; // pasadas esperadas del día y si quedó completo
  routes: EnVivoRoute[];
  timeline: {
    control: "DECLARACION" | "CONCILIACION" | "RECEPCION"; route_stop_id: number; at: string; decision: string;
    valor: number | null; anterior: number | null; observado: number | null;
    ajuste: number | null; causa: "AJUSTE_DECLARACION" | null;
    origen: string | null; observacion: string | null; actor: string | null; n: number;
  }[];
};
const CONTROL_LABEL = { DECLARACION: "Declaración", CONCILIACION: "Conciliación", RECEPCION: "Recepción" } as const;
const DECISION_LABEL: Record<string, string> = {
  DECLARADA: "Declarada", CORREGIDA: "Corregida", APROBADA: "Aprobada", DIFERENCIA: "Con diferencia", ANULADA: "Anulada",
  CERRADA: "Finalizada", REABIERTA: "Reabierta", ATRIBUIDO_MANUAL: "Atribuidos a mano", DESATRIBUIDO: "Quitados", RECHAZO_ESCANEO: "Escaneo no atribuido",
};

export function TiendaDetail({ storeId, date, req, canCoordinate, renderStopPanels, onChanged, onClose, onOpenRoute }: {
  storeId: number; date: string; req: Req; canCoordinate: boolean;
  renderStopPanels: (route: EnVivoRoute, stop: EnVivoStop, onChanged: () => void) => React.ReactNode;
  onChanged: () => void; onClose: () => void; onOpenRoute?: (routeId: number) => void;
}) {
  const [data, setData] = useState<StoreDay | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openStop, setOpenStop] = useState<number | null>(null);
  const [correct, setCorrect] = useState<{ route: EnVivoRoute; stop: EnVivoStop } | null>(null);

  const load = useCallback(async () => {
    try { setData((await req(`/v2/routes/en-vivo/tiendas/${storeId}?date=${date}`)).tienda); setErr(null); } catch (e: any) { setErr(e.message); }
  }, [req, storeId, date]);
  useEffect(() => { load(); }, [load]);
  const changed = useCallback(() => { load(); onChanged(); }, [load, onChanged]);

  // Misma regla de suma que la vista Tiendas; los hechos de la tienda vienen
  // del backend (también cuando la tienda no tiene colectas ese día).
  const g = useMemo(() => (data ? groupByStore(data.routes)[0] ?? null : null), [data]);
  const stopName = useMemo(() => {
    const m = new Map<number, string>();
    for (const r of data?.routes ?? []) for (const s of r.stops) m.set(s.stop_id, `${colectaName(r)} #${r.route_id}`);
    return m;
  }, [data]);

  const title = data ? `${data.store_name ?? `Tienda ${storeId}`} · ${date}` : `Tienda #${storeId}`;
  if (!data) return <EnVivoModal title={title} onClose={onClose} width="1100px"><span style={err ? { color: "var(--danger)" } : small}>{err ?? "Cargando…"}</span></EnVivoModal>;

  const conciliado = data.conciliado_tienda;
  const remanente = data.remanente;
  const fact = (label: string, value: React.ReactNode, color?: string, hint?: string) => (
    <div title={hint} style={{ border: "1px solid var(--border)", borderRadius: 12, padding: "6px 10px", minWidth: 100 }}>
      <div style={{ ...small, fontSize: 11 }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 700, color: color ?? "var(--text-primary)" }}>{value}</div>
    </div>
  );

  return (
    <EnVivoModal title={title} onClose={onClose} width="1100px">
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        {fact("Colectas", g?.colectas ?? 0)}
        {fact("Declarado", fmt(g?.declarado ?? null))}
        {fact("Conciliado", fmt(conciliado))}
        {fact("Current (tienda)", fmt(data.current_total))}
        {fact("Recibido (tienda)", fmt(data.recibidos_tienda), undefined, "Primer ingreso a depósito de la fecha o el día siguiente")}
        {fact("Atribuido", fmt(g?.atribuido ?? 0))}
        {fact("Sin atribuir", fmt(data.sin_atribuir_tienda), data.sin_atribuir_tienda ? warn : undefined)}
        {fact("Remanente (por cantidad)", fmt(remanente), remanente > 0 ? warn : remanente < 0 ? "var(--danger)" : undefined, "Current − conciliado. No identifica cuáles envíos son.")}
      </div>
      {data.pasadas ? (
        <div style={{ border: `1px solid ${data.pasadas.completo ? "var(--success)" : data.pasadas.estado === "FALTA_PASADA" ? "var(--danger)" : warn}`, borderRadius: 12, padding: "8px 12px", margin: "6px 0 10px" }} aria-label="Pasadas del día">
          <b>{data.pasadas.completo ? "✓ Completo" : ESTADO_PASADAS[data.pasadas.estado].label}</b>
          <span style={small}> · {data.pasadas.esperadas ? `${data.pasadas.con_colecta} de ${data.pasadas.esperadas} pasadas con colecta` : "sin colectas habituales ese día"}{data.pasadas.agrega.length ? ` · ${data.pasadas.agrega.length} de más` : ""}</span>
          {data.pasadas.avisos.length ? <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 13 }}>{data.pasadas.avisos.map((a) => <li key={a}>{a}</li>)}</ul> : null}
        </div>
      ) : null}
      <p style={{ ...small, margin: "0 0 12px" }}>
        Remanente por cantidad: {fmt(data.current_total)} en Current − {fmt(conciliado)} conciliados. Todavía no se puede saber <b>cuáles</b> envíos son
        (eso llega con la conciliación por envío). Ver la tienda junta no fusiona colectas ni compensa diferencias entre ellas: cada colecta se decide por separado.
      </p>

      {g ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 10, marginBottom: 12 }}>
          {g.entries.map(({ route, stop }) => {
            const fase = stop.controles?.recepcion_fase ? FASE_META[stop.controles.recepcion_fase] : null;
            return (
              <div key={stop.stop_id} style={{ border: "1px solid var(--border)", borderRadius: 16, padding: 12 }} aria-label={`Colecta ${route.route_id}`}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div><b>{colectaName(route)}</b> <span style={small}>#{route.route_id} · {driverLabel(route)} · {hhmm(route.departure_time)} · {route.status}</span></div>
                  <CierreBadge controles={stop.controles} />
                </div>
                <table style={{ ...table, fontSize: 13, marginTop: 6 }}>
                  <tbody>
                    <tr><td style={{ ...small, padding: "3px 0" }}>Declaración</td><td style={{ padding: "3px 0" }}><DeclaradoCell s={stop} /></td></tr>
                    <tr><td style={{ ...small, padding: "3px 0" }}>Conciliación</td><td style={{ padding: "3px 0" }}>
                      {stop.reconciliation_status === "APROBADA" ? <><b>{stop.reconciliation_amount}</b> aprobados</> : stop.reconciliation_status ?? "PENDIENTE"}
                    </td></tr>
                    <tr><td style={{ ...small, padding: "3px 0" }}>Recepción</td><td style={{ padding: "3px 0" }}>
                      <b>{stop.received_count ?? 0}</b> atribuidos {fase ? <span style={pill(fase.color)}>{fase.label}</span> : null}
                    </td></tr>
                  </tbody>
                </table>
                {stop.controles ? <div style={{ marginTop: 6 }}><ControlChips controles={stop.controles} /></div> : null}
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                  {canCoordinate && stop.declared_count !== null ? <Button variant="secondary" onClick={() => setCorrect({ route, stop })}>Corregir declaración</Button> : null}
                  <Button variant="ghost" onClick={() => setOpenStop(openStop === stop.stop_id ? null : stop.stop_id)}>{openStop === stop.stop_id ? "Ocultar controles" : "Ver controles"}</Button>
                  {onOpenRoute ? <Button variant="ghost" onClick={() => onOpenRoute(route.route_id)}>Ver colecta</Button> : null}
                </div>
                {openStop === stop.stop_id ? <div style={{ marginTop: 10 }}>{renderStopPanels(route, stop, changed)}</div> : null}
              </div>
            );
          })}
        </div>
      ) : <p style={small}>La tienda no tiene colectas el {date}.</p>}

      <details open={data.timeline.length > 0 && data.timeline.length <= 30}>
        <summary style={{ cursor: "pointer", ...small }}>Historial de los tres controles ({data.timeline.length}{data.timeline.length === 300 ? ", los más recientes" : ""})</summary>
        <table style={{ ...table, fontSize: 13, marginTop: 6 }}>
          <thead><tr><th style={th}>Cuándo</th><th style={th}>Colecta</th><th style={th}>Control</th><th style={th}>Evento</th><th style={th}>Detalle</th><th style={th}>Quién</th></tr></thead>
          <tbody>
            {data.timeline.map((h, i) => (
              <tr key={i}>
                <td style={td}><span style={small}>{hhmmFull(h.at)}</span></td>
                <td style={td}><span style={small}>{stopName.get(h.route_stop_id) ?? `#${h.route_stop_id}`}</span></td>
                <td style={td}>{CONTROL_LABEL[h.control]}</td>
                <td style={td}>
                  {h.causa === "AJUSTE_DECLARACION" ? "Reemplazada por ajuste" : h.decision === "CORREGIDA" && fmtAjuste(h.ajuste) ? `Ajuste ${fmtAjuste(h.ajuste)}` : DECISION_LABEL[h.decision] ?? h.decision}
                  {h.n > 1 ? ` (${h.n})` : ""}
                </td>
                <td style={td}>
                  {h.control === "DECLARACION" ? <>{h.anterior !== null ? `${h.anterior} → ` : ""}<b>{h.valor}</b> <span style={small}>{h.origen === "WEB" ? "coordinación" : h.origen === "MOBILE" ? "chofer" : ""}</span> </> : null}
                  {h.control === "CONCILIACION" && h.valor !== null ? <><b>{h.valor}</b> <span style={small}>(Current observado {h.observado ?? "—"})</span> </> : null}
                  {h.control === "RECEPCION" && h.decision === "CERRADA" ? <>atribuidos {h.valor ?? "—"} / declarado {h.observado ?? "—"} </> : null}
                  {h.observacion ? <span style={small}>{h.observacion}</span> : null}
                </td>
                <td style={td}>{h.actor ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>

      {correct ? (
        <CorregirDeclaracionModal routeId={correct.route.route_id} stop={correct.stop} req={req}
          onDone={changed} onClose={() => setCorrect(null)} />
      ) : null}
    </EnVivoModal>
  );
}
