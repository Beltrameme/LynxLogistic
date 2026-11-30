// Colectas → En vivo (ver informes "LYNX — Colectas WebApp: interfaz
// unificada y confirmaciones diarias", "LYNX — Colectas: declaración de
// cantidades y En vivo" y "LYNX — Colectas: cierre funcional"). Consume
// GET /v2/routes/en-vivo para lo operativo (declarado por el chofer) --
// una sola consulta, sin cruzar nada a mano acá.
//
// "Mis colectas" depende de una relación coordinador↔colecta que todavía
// no existe en el backend (ver informe "LYNX — Colectas: diseño ajustado",
// punto 5). Esta pantalla NO inventa esa asignación ni la simula en el
// frontend: muestra la dependencia explícitamente y deja "Todas"
// funcionando de punta a punta, protegida por el mismo db_access que ya
// protege el resto del módulo.
//
// Separación respetada (pedida en el diseño): Colectas = planificación
// (plantillas, horarios, choferes habituales); En vivo = supervisión
// operativa del día + (Etapa 3) conciliación administrativa contra Current.
//
// Etapa 3 -- LYNX "Colectas en vivo: integración WebApp": incorpora acá la
// conciliación individual y masiva ya implementada en el backend
// (conciliacionService.js, Etapas 1 y 2), sin reescribir ninguna regla de
// negocio. La ruta de esta pantalla solo exige db_access (App.js), pero
// los endpoints de conciliación exigen el perfil COORDINADOR o ADMIN_TOTAL
// (requireProfile, mismo criterio que Reportes Operativos) -- por eso toda
// la UI de conciliación queda gateada en el cliente por `canConciliar`
// (adminProfile), igual que ReportesOperativos.tsx: un Picker o un perfil
// Liquidaciones que llegue a esta pantalla sigue viendo exactamente lo
// mismo que antes de esta etapa (solo lo declarado), nunca un botón que
// vaya a devolver 403.
//
// El estado de conciliación de TODAS las paradas del día se trae en una
// sola consulta extra (POST /conciliacion/preview con { fecha }, el mismo
// endpoint que ya existe para la masiva) en vez de una consulta por parada
// -- previewMasivo ya clasifica cada parada PICKUP de la jornada
// (stopsPorJornada es el mismo filtro que usa enVivoSummary), así que no
// hace falta ningún endpoint nuevo para pintar el estado administrativo en
// la lista. El detalle exacto de una parada puntual (monto aprobado,
// saldo, historial) se pide aparte, al expandirla, con el endpoint
// individual ya existente -- nunca antes de que el coordinador lo pida.
//
// El preview nunca garantiza disponibilidad futura: confirmarMasivo()
// vuelve a clasificar desde cero al momento de confirmar. Por eso un
// preview corrido sobre una selección queda invalidado en cuanto la
// selección cambia (massPreviewKey vs. selectionKey), y el resultado de
// una confirmación muestra aprobados y omitidos por separado -- nunca un
// único "éxito" si quedó algo omitido.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import Input from "../components/ui/Input";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";
import { CierreBadge, ControlChips, RouteControlsSummary, StopDeclaracionPanel, StopRecepcionPanel } from "../components/colectas/ColectaControls";
import Modal from "../components/colectas/EnVivoModal";
import { ChoferesView, DayTotalsBar, DeclaradoCell, TiendaDetail, TiendasView } from "../components/colectas/EnVivoViews";
import { PlanillaView } from "../components/colectas/PlanillaView";
import {
  AGRUPAR_PLANILLA, AgruparPlanilla, EnVivoRoute, EnVivoStop, FILTROS, Filtro, TiendaPasadas, colectaName, dayTotals, driverMatches, groupByDriver, groupByStore, groupPlanilla,
  routeMatchesFilter, routeMatchesSearch, stopHasDifference, storeMatches, tiendaPasadasMatches,
} from "../components/colectas/enVivoGroups";

// Tres controles por parada (ver routeService.enVivoSummary / pickupControls):
// declaración, conciliación con Current y recepción física en depósito. Los
// tipos y las agrupaciones de las tres vistas viven en enVivoGroups.ts.
type StopSummary = EnVivoStop;
type RouteSummary = EnVivoRoute;
type Vista = "colectas" | "choferes" | "tiendas" | "planilla";
const VISTAS: { key: Vista; label: string }[] = [
  { key: "colectas", label: "Colectas" }, { key: "choferes", label: "Choferes" }, { key: "tiendas", label: "Tiendas" },
  { key: "planilla", label: "Planilla" },
];
// Los filtros de arriba, leídos sobre el estado de pasadas del cliente.
function planillaMatchesFilter(t: TiendaPasadas, f: Filtro): boolean {
  switch (f) {
    case "todas": return true;
    case "diferencias": return t.estado === "CON_DIFERENCIA" || t.remanente < 0;
    case "pendientes": return !t.completo;
    case "cerradas": return t.completo;
    case "sin_atribuir": return t.remanente > 0;
  }
}

// Contratos reales de conciliacionService.js (ver server/current/routes/
// conciliacionService.js) -- no se inventa ningún campo que el backend no
// devuelva.
type ReconciliationStatus = "PENDIENTE" | "APROBADA" | "DIFERENCIA" | "ANULADA";
type ReconciliationHistoryEntry = {
  decision: ReconciliationStatus;
  declared_count_observado: number | null;
  current_total_observado: number | null;
  saldo_previo_observado: number | null;
  current_disponible_observado: number | null;
  cantidad_aprobada: number | null;
  observacion: string | null;
  actor: string;
  created_at: string;
  // Derivada en el backend (conciliacionService.causaSql), sin tocar el
  // historial persistido: la anulación la hizo un ajuste de declaración.
  causa?: "AJUSTE_DECLARACION" | null;
};
type ReconciliationDetail = {
  route_stop_id: number; store_id: number; fecha: string;
  declared_count: number | null;
  reconciliation_status: ReconciliationStatus;
  reconciliation_amount: number | null;
  reconciled_at: string | null; reconciled_by: string | null;
  current_total: number; saldo_previo: number; current_disponible: number;
  // Si se aprueba lo declarado, cuánto de Current queda para otras colectas
  // de la tienda (calculado en el backend; negativo = no alcanza).
  queda_para_otras?: number | null;
  history: ReconciliationHistoryEntry[];
};
type PreviewGrupo = {
  store_id: number; fecha: string; route_stop_ids: number[];
  declarado_total: number; current_total: number; saldo_previo: number; disponible: number; ambiguo: boolean;
};
type AmbiguoExcluido = { route_stop_id: number; store_id: number; fecha: string; motivo: string };
type PreviewResult = {
  route_stop_ids: number[];
  elegibles: number[]; yaAprobadas: number[]; diferenciasPendientes: number[]; sinDeclaracion: number[];
  depositosExcluidos: number[]; ambiguosExcluidos: AmbiguoExcluido[]; grupos: PreviewGrupo[];
};
type ConfirmResult = {
  aprobados: { route_stop_id: number; reconciliation_status: string; reconciliation_amount: number }[];
  omitidos: { route_stop_id: number; motivo: string }[];
};

type Bucket = "APROBADA" | "DIFERENCIA" | "AMBIGUO" | "ELEGIBLE" | "SIN_DECLARAR" | "DEPOSITO";

const isoToday = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : "—");
const hhmmFull = (t: string | null | undefined) => (t ? new Date(t).toLocaleString("es-AR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }) : "—");

const titleStyle: React.CSSProperties = { margin: 0, fontSize: "24px", fontWeight: 700, color: "var(--text-primary)" };
const subtitleStyle: React.CSSProperties = { margin: "8px 0 0 0", color: "var(--text-secondary)", fontSize: "15px", lineHeight: 1.6 };
const smallMutedStyle: React.CSSProperties = { fontSize: "12px", color: "var(--text-secondary)" };
const tableStyle: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "14px" };
const thStyle: React.CSSProperties = { textAlign: "left", padding: "10px 12px", borderBottom: "1px solid var(--border)", color: "var(--text-secondary)", fontWeight: 600, fontSize: "12px", textTransform: "uppercase", letterSpacing: "0.04em", whiteSpace: "nowrap" };
const tdStyle: React.CSSProperties = { padding: "10px 12px", borderBottom: "1px solid var(--border)", color: "var(--text-primary)", verticalAlign: "top" };
const panelStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: "18px", background: "rgba(255,255,255,0.03)", padding: "14px" };
const badge = (color: string): React.CSSProperties => ({ display: "inline-block", padding: "3px 10px", borderRadius: "999px", fontSize: "12px", fontWeight: 600, border: `1px solid ${color}`, color });
const smallBadge = (color: string): React.CSSProperties => ({ ...badge(color), padding: "2px 8px", fontSize: "11px" });
const chip = (on: boolean): React.CSSProperties => ({ padding: "6px 14px", borderRadius: "999px", fontSize: "13px", fontWeight: 600, cursor: "pointer", border: `1px solid ${on ? "var(--primary, #4f8cff)" : "var(--border)"}`, color: on ? "var(--primary, #4f8cff)" : "var(--text-secondary)", background: "transparent" });
const textareaStyle: React.CSSProperties = {
  width: "100%", minHeight: "70px", padding: "10px 12px", borderRadius: "12px", border: "1px solid var(--border)",
  outline: "none", background: "var(--surface-alt)", color: "var(--text-primary)", fontSize: "14px", fontFamily: "inherit", resize: "vertical",
};

const CONFIRMATION: Record<string, { label: string; color: string }> = {
  ACCEPTED: { label: "Confirmada", color: "var(--success)" },
  DECLINED: { label: "Rechazada", color: "var(--danger)" },
};
const RECONCILIATION_STATUS: Record<ReconciliationStatus, { label: string; color: string }> = {
  PENDIENTE: { label: "Pendiente", color: "var(--text-secondary)" },
  APROBADA: { label: "Aprobada", color: "var(--success)" },
  DIFERENCIA: { label: "Diferencia", color: "var(--warning, #d29922)" },
  ANULADA: { label: "Anulada", color: "var(--danger)" },
};
// Resumen por lote (preview masivo): no distingue PENDIENTE de ANULADA (el
// backend tampoco lo necesita para clasificar), eso solo se ve en el
// detalle individual de la parada.
const BUCKET_META: Record<Bucket, { label: string; color: string }> = {
  APROBADA: { label: "Aprobada", color: "var(--success)" },
  DIFERENCIA: { label: "Diferencia", color: "var(--warning, #d29922)" },
  AMBIGUO: { label: "Pendiente · grupo ambiguo", color: "var(--danger)" },
  ELEGIBLE: { label: "Pendiente", color: "var(--text-secondary)" },
  SIN_DECLARAR: { label: "Sin declarar", color: "var(--text-secondary)" },
  DEPOSITO: { label: "Depósito", color: "var(--text-secondary)" },
};
function buildBucketMap(preview: PreviewResult | null): Map<number, { bucket: Bucket; motivo?: string }> {
  const m = new Map<number, { bucket: Bucket; motivo?: string }>();
  if (!preview) return m;
  for (const id of preview.yaAprobadas) m.set(id, { bucket: "APROBADA" });
  for (const id of preview.diferenciasPendientes) m.set(id, { bucket: "DIFERENCIA" });
  for (const id of preview.sinDeclaracion) m.set(id, { bucket: "SIN_DECLARAR" });
  for (const id of preview.depositosExcluidos) m.set(id, { bucket: "DEPOSITO" });
  for (const a of preview.ambiguosExcluidos) m.set(a.route_stop_id, { bucket: "AMBIGUO", motivo: a.motivo });
  for (const id of preview.elegibles) m.set(id, { bucket: "ELEGIBLE" });
  return m;
}

// Panel de conciliación individual de una parada -- colapsado por defecto,
// solo pide el detalle real (GET .../conciliacion) cuando el coordinador lo
// abre. Reutiliza aprobar/diferencia/anular tal cual el backend los expone;
// ninguna regla de elegibilidad se reimplementa acá.
function StopConciliacionPanel({
  routeId, stopId, storeLabel, onChanged,
  req,
}: {
  routeId: number; stopId: number; storeLabel: string; onChanged: () => void;
  req: (path: string, init?: RequestInit) => Promise<any>;
}) {
  const [detail, setDetail] = useState<ReconciliationDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [observacion, setObservacion] = useState("");
  const [motivo, setMotivo] = useState("");

  const fetchDetail = useCallback(async () => {
    setLoading(true); setLocalError(null);
    try {
      const r = await req(`/v2/routes/${routeId}/stops/${stopId}/conciliacion`);
      setDetail(r.reconciliation);
    } catch (e: any) { setLocalError(e.message); }
    finally { setLoading(false); }
  }, [req, routeId, stopId]);

  useEffect(() => { fetchDetail(); }, [fetchDetail]);

  const runAction = async (action: "aprobar" | "diferencia" | "anular", body?: Record<string, unknown>) => {
    setBusy(true); setLocalError(null);
    try {
      await req(`/v2/routes/${routeId}/stops/${stopId}/conciliacion/${action}`, { method: "POST", body: JSON.stringify(body ?? {}) });
      setObservacion(""); setMotivo("");
      await fetchDetail();
      onChanged();
    } catch (e: any) {
      // 409 = algo cambió entre que se abrió el panel y se confirmó la
      // acción (otra aprobación concurrente, otra anulación). Se informa
      // el motivo real y se vuelve a traer el estado vigente -- nunca se
      // deja la UI mostrando un estado que ya no es cierto.
      setLocalError(e.status === 409 ? `Conflicto: ${e.message}` : e.message);
      await fetchDetail();
    } finally { setBusy(false); }
  };

  if (loading && !detail) return <div style={{ ...panelStyle, marginTop: 8 }}><span style={smallMutedStyle}>Cargando conciliación de {storeLabel}…</span></div>;
  if (!detail) return (
    <div style={{ ...panelStyle, marginTop: 8, borderColor: "var(--danger)" }}>
      <span style={{ color: "var(--danger)" }}>{localError ?? "No se pudo cargar"}</span>{" "}
      <Button variant="secondary" onClick={fetchDetail}>Reintentar</Button>
    </div>
  );

  // ANULADA = espera una nueva validación (p. ej. después de un ajuste): no es un error.
  const st = detail.reconciliation_status === "ANULADA" ? { label: "A revalidar", color: "var(--warning, #d29922)" } : RECONCILIATION_STATUS[detail.reconciliation_status];
  const puedeAprobarODiferencia = detail.reconciliation_status === "PENDIENTE" || detail.reconciliation_status === "ANULADA";
  const puedeAnular = detail.reconciliation_status === "APROBADA" || detail.reconciliation_status === "DIFERENCIA";
  const queda = detail.queda_para_otras ?? null;
  // Lo que vio el coordinador: el backend lo compara con la fila bloqueada.
  const visto = { expected_declared: detail.declared_count };

  return (
    <div style={{ ...panelStyle, marginTop: 8 }}>
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
        <div>
          <span style={badge(st.color)}>{st.label}</span>{" "}
          <span style={smallMutedStyle}>
            Declarado: <b>{detail.declared_count ?? "—"}</b> · Aprobado: <b>{detail.reconciliation_amount ?? "—"}</b> · Disponible en Current: <b>{detail.current_disponible}</b>
            {" "}(total {detail.current_total} − ya aprobado {detail.saldo_previo})
          </span>
        </div>
        <Button variant="secondary" onClick={fetchDetail}>Actualizar</Button>
      </div>

      {localError ? <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 10 }}>{localError}</div> : null}

      {puedeAprobarODiferencia && queda !== null ? (
        <p aria-label="Remanente si se aprueba" style={{ fontSize: 13, margin: "0 0 10px", color: queda < 0 ? "var(--danger)" : "var(--text-primary)" }}>
          {queda > 0 ? <>Si se aprueban {detail.declared_count}, quedan <b>{queda}</b> envío/s de Current disponibles para otras colectas de la tienda. No es un error: Current es compartido por tienda y fecha.</>
            : queda === 0 ? <>Si se aprueban {detail.declared_count}, se usa todo el disponible de Current de la tienda.</>
            : <>No alcanza: lo declarado supera el disponible en {-queda}. Aprobar va a ser rechazado; corresponde revisar o marcar diferencia.</>}
        </p>
      ) : null}

      {puedeAprobarODiferencia ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 10 }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <Button
              disabled={busy || !(Number.isInteger(detail.declared_count) && (detail.declared_count as number) > 0)}
              onClick={() => {
                const resto = queda !== null && queda > 0 ? ` Quedan ${queda} de Current para otras colectas de la tienda.` : "";
                if (window.confirm(`¿Aprobar ${detail.declared_count} unidad/es de ${storeLabel}? Consume saldo disponible de Current compartido con otras colectas de esta tienda y fecha.${resto}`)) runAction("aprobar", visto);
              }}
            >
              Aprobar {detail.declared_count ?? ""}
            </Button>
            {!(Number.isInteger(detail.declared_count) && (detail.declared_count as number) > 0) ? (
              <span style={smallMutedStyle}>Sin cantidad declarada positiva: no se puede aprobar todavía.</span>
            ) : null}
          </div>
          <div>
            <textarea style={textareaStyle} placeholder="Observación (obligatoria para marcar diferencia)" value={observacion} onChange={(e) => setObservacion(e.target.value)} disabled={busy} />
            <div style={{ marginTop: 8 }}>
              <Button variant="secondary" disabled={busy || !observacion.trim()} onClick={() => runAction("diferencia", { observacion, ...visto })}>Marcar diferencia</Button>
            </div>
          </div>
        </div>
      ) : null}

      {puedeAnular ? (
        <div style={{ marginBottom: 10 }}>
          <textarea style={textareaStyle} placeholder="Motivo (obligatorio para anular)" value={motivo} onChange={(e) => setMotivo(e.target.value)} disabled={busy} />
          <div style={{ marginTop: 8 }}>
            <Button
              variant="danger"
              disabled={busy || !motivo.trim()}
              onClick={() => { if (window.confirm(`¿Anular la conciliación vigente de ${storeLabel}? Libera el saldo que había consumido.`)) runAction("anular", { motivo }); }}
            >
              Anular conciliación vigente
            </Button>
          </div>
        </div>
      ) : null}

      <details>
        <summary style={{ cursor: "pointer", color: "var(--text-secondary)", fontSize: 13 }}>Historial ({detail.history.length})</summary>
        {detail.history.length === 0 ? <p style={smallMutedStyle}>Sin decisiones todavía.</p> : (
          <table style={{ ...tableStyle, marginTop: 8 }}>
            <thead><tr><th style={thStyle}>Cuándo</th><th style={thStyle}>Decisión</th><th style={thStyle}>Cant. aprobada</th><th style={thStyle}>Observación/Motivo</th><th style={thStyle}>Actor</th></tr></thead>
            <tbody>
              {detail.history.map((h, i) => (
                <tr key={i}>
                  <td style={tdStyle}><span style={smallMutedStyle}>{hhmmFull(h.created_at)}</span></td>
                  <td style={tdStyle}>
                    {h.causa === "AJUSTE_DECLARACION"
                      ? <span style={badge("var(--text-secondary)")} title="Anulada por un ajuste de la declaración, en la misma operación">Reemplazada por ajuste</span>
                      : <span style={badge(RECONCILIATION_STATUS[h.decision].color)}>{RECONCILIATION_STATUS[h.decision].label}</span>}
                  </td>
                  <td style={tdStyle}>{h.cantidad_aprobada ?? "—"}</td>
                  <td style={tdStyle}>{h.observacion ?? <span style={smallMutedStyle}>—</span>}</td>
                  <td style={tdStyle}>{h.actor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </details>
    </div>
  );
}

export default function ColectasEnVivoPage() {
  const { token, permissions } = useAuth();
  // Por permiso (antes, por el nombre del perfil): conciliar incluye corregir,
  // reabrir y atribuir a mano; recibir es la consulta y el cierre.
  const canConciliar = !!permissions?.includes("colectas.conciliar");
  const canRecepcion = !!permissions?.includes("colectas.recibir");

  const req = useCallback(async (path: string, init?: RequestInit) => {
    const res = await authFetch(path, { ...(init ?? {}), token, json: init?.body !== undefined });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json?.ok === false) {
      const err = new Error(json?.error || `Error ${res.status}`) as Error & { status?: number; code?: string; body?: any };
      err.status = res.status;
      err.code = json?.code;
      err.body = json;
      throw err;
    }
    return json;
  }, [token]);

  // Vista, búsqueda, filtro, tienda abierta y fecha viajan en la URL
  // (?vista=tiendas&tienda=114&fecha=2026-11-16): un enlace lleva al caso.
  const [params, setParams] = useSearchParams();
  const setParam = useCallback((k: string, v: string | null) => {
    setParams((prev) => {
      const n = new URLSearchParams(prev);
      if (v === null || v === "") n.delete(k); else n.set(k, v);
      return n;
    }, { replace: true });
  }, [setParams]);
  const vista: Vista = (["colectas", "choferes", "tiendas", "planilla"] as Vista[]).includes(params.get("vista") as Vista) ? (params.get("vista") as Vista) : "colectas";
  const q = params.get("q") ?? "";
  const filtro: Filtro = (FILTROS.map((f) => f.key) as string[]).includes(params.get("filtro") ?? "") ? (params.get("filtro") as Filtro) : "todas";
  const tiendaAbierta = Number(params.get("tienda")) || null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(params.get("fecha") ?? "") ? (params.get("fecha") as string) : isoToday();
  const setDate = (d: string) => setParam("fecha", d === isoToday() ? null : d);
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  // Pasadas por cliente (pasadasService): incluye a los que esperan una pasada y no tienen colecta.
  const [tiendasPasadas, setTiendasPasadas] = useState<TiendaPasadas[]>([]);
  // El detalle se arma desde `routes` (no una copia): después de declarar,
  // conciliar o recibir, el load() refresca también lo que se ve en el modal.
  const [detailRouteId, setDetailRouteId] = useState<number | null>(null);
  const detail = useMemo(() => routes.find((r) => r.route_id === detailRouteId) ?? null, [routes, detailRouteId]);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [openStopId, setOpenStopId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const envivo = await req(`/v2/routes/en-vivo?date=${date}`);
      setRoutes(envivo.routes ?? []);
      setTiendasPasadas(envivo.tiendas ?? []);
    } catch (e: any) { setError(e.message); return; }
    if (!canConciliar) { setPreview(null); return; }
    try {
      const r = await req(`/v2/routes/conciliacion/preview`, { method: "POST", body: JSON.stringify({ fecha: date }) });
      setPreview(r.preview ?? null);
    } catch (e: any) { setError(e.message); }
  }, [req, date, canConciliar]);
  useEffect(() => { load(); }, [load]);

  // Las tres vistas agrupan la MISMA respuesta (enVivoGroups.ts): una sola
  // regla de suma; lo de la tienda, una vez por store_id.
  const storeGroups = useMemo(() => groupByStore(routes), [routes]);
  const storeById = useMemo(() => new Map(storeGroups.map((g) => [g.store_id, g])), [storeGroups]);
  const driverGroups = useMemo(() => groupByDriver(routes, storeGroups), [routes, storeGroups]);
  const totals = useMemo(() => dayTotals(routes, storeGroups), [routes, storeGroups]);
  const visibleRoutes = useMemo(() => routes.filter((r) => routeMatchesSearch(r, q) && routeMatchesFilter(r, filtro, storeById)), [routes, q, filtro, storeById]);
  const visibleStores = useMemo(() => storeGroups.filter((g) => storeMatches(g, filtro, q)), [storeGroups, filtro, q]);
  const visibleDrivers = useMemo(() => driverGroups.filter((g) => driverMatches(g, filtro, q, storeById)), [driverGroups, filtro, q, storeById]);
  const pasadasByStore = useMemo(() => new Map(tiendasPasadas.map((t) => [t.store_id, t])), [tiendasPasadas]);
  // Planilla agrupada por chofer (por defecto), grupo de colectas o cliente (puntos 6 y 10).
  const agrupar: AgruparPlanilla = (AGRUPAR_PLANILLA.map((a) => a.key) as string[]).includes(params.get("agrupar") ?? "") ? (params.get("agrupar") as AgruparPlanilla) : "chofer";
  const planilla = useMemo(() => groupPlanilla(tiendasPasadas.filter((t) => tiendaPasadasMatches(t, q) && planillaMatchesFilter(t, filtro)), agrupar), [tiendasPasadas, q, filtro, agrupar]);
  const counts: Record<Vista, number> = { colectas: routes.length, choferes: driverGroups.length, tiendas: storeGroups.length, planilla: tiendasPasadas.length };
  const bucketByStop = useMemo(() => buildBucketMap(preview), [preview]);

  // Los tres paneles existentes de una parada, reutilizados tal cual en el
  // detalle de colecta y en el detalle de tienda.
  const renderStopPanels = (route: RouteSummary, s: StopSummary, onChanged: () => void) => {
    const label = s.store_name ?? `Tienda ${s.store_id}`;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={panelStyle}>
          <StopDeclaracionPanel routeId={route.route_id} stop={s} canEdit={canConciliar} req={req} onChanged={onChanged} />
        </div>
        {canConciliar ? (
          <div>
            <p style={{ margin: "0 0 4px", fontSize: 14, fontWeight: 700, color: "var(--text-primary)" }}>Conciliación con Current</p>
            <StopConciliacionPanel routeId={route.route_id} stopId={s.stop_id} storeLabel={label} req={req} onChanged={onChanged} />
          </div>
        ) : null}
        {canRecepcion ? (
          <div style={panelStyle}>
            <StopRecepcionPanel routeId={route.route_id} stopId={s.stop_id} canClose={canRecepcion} canCoordinate={canConciliar} req={req} onChanged={onChanged} />
          </div>
        ) : null}
      </div>
    );
  };
  const stopInfo = useMemo(() => {
    const m = new Map<number, { storeLabel: string; routeLabel: string }>();
    for (const r of routes) for (const s of r.stops) {
      m.set(s.stop_id, { storeLabel: s.store_name ?? `Tienda ${s.store_id}`, routeLabel: colectaName(r) });
    }
    return m;
  }, [routes]);

  // --- Selección y conciliación masiva (Etapa 2, reutilizada tal cual) ---
  const [selectedRouteIds, setSelectedRouteIds] = useState<Set<number>>(new Set());
  const [massPreview, setMassPreview] = useState<PreviewResult | null>(null);
  const [massPreviewKey, setMassPreviewKey] = useState<string | null>(null);
  const [massBusy, setMassBusy] = useState(false);
  const [massResult, setMassResult] = useState<ConfirmResult | null>(null);

  useEffect(() => { setSelectedRouteIds(new Set()); setMassPreview(null); setMassPreviewKey(null); setMassResult(null); }, [date]);

  const selectedStopIds = useMemo(() => {
    const ids: number[] = [];
    for (const r of routes) if (selectedRouteIds.has(r.route_id)) for (const s of r.stops) ids.push(s.stop_id);
    return ids;
  }, [routes, selectedRouteIds]);
  const selectionKey = useMemo(() => [...selectedStopIds].sort((a, b) => a - b).join(","), [selectedStopIds]);

  const toggleRoute = (routeId: number) => {
    setSelectedRouteIds((prev) => {
      const next = new Set(prev);
      if (next.has(routeId)) next.delete(routeId); else next.add(routeId);
      return next;
    });
  };
  const allVisibleSelected = visibleRoutes.length > 0 && visibleRoutes.every((r) => selectedRouteIds.has(r.route_id));
  const toggleAllVisible = () => {
    setSelectedRouteIds(allVisibleSelected ? new Set() : new Set(visibleRoutes.map((r) => r.route_id)));
  };

  const runMassPreview = async () => {
    setMassBusy(true); setError(null); setMassResult(null);
    try {
      const r = await req(`/v2/routes/conciliacion/preview`, { method: "POST", body: JSON.stringify({ route_stop_ids: selectedStopIds }) });
      setMassPreview(r.preview); setMassPreviewKey(selectionKey);
    } catch (e: any) { setError(e.message); }
    finally { setMassBusy(false); }
  };
  const runMassConfirm = async () => {
    if (massPreviewKey !== selectionKey || !selectedStopIds.length) return;
    if (!window.confirm(`¿Confirmar la conciliación de ${selectedStopIds.length} parada/s? El backend puede rechazar algunas si el saldo cambió desde la vista previa.`)) return;
    setMassBusy(true); setError(null);
    try {
      const r = await req(`/v2/routes/conciliacion/confirmar`, { method: "POST", body: JSON.stringify({ route_stop_ids: selectedStopIds }) });
      setMassResult(r.resultado);
      setMassPreview(null); setMassPreviewKey(null); setSelectedRouteIds(new Set());
      await load();
    } catch (e: any) { setError(e.message); }
    finally { setMassBusy(false); }
  };

  const colCount = 7 + (canConciliar ? 1 : 0);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <Card>
        <h2 style={titleStyle}>Colectas · En vivo</h2>
        <p style={subtitleStyle}>
          Supervisión operativa del día, en tres controles por tienda: la cantidad retirada que se declaró (chofer o
          coordinación), su conciliación contra los envíos de Current y la recepción física en depósito. Pendiente no es
          falla: una colecta queda cerrada recién con los tres correctos.
        </p>
      </Card>

      {error ? <div style={{ ...panelStyle, borderColor: "var(--danger)", color: "var(--danger)" }}>{error} <Button variant="secondary" onClick={() => setError(null)}>Cerrar</Button></div> : null}

      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", flexWrap: "wrap", alignItems: "end", marginBottom: "10px" }}>
          {/* «Mis colectas» salió de las solapas: depende de un vínculo
              coordinador↔colecta que no existe todavía (vuelve como filtro). */}
          <div role="tablist" aria-label="Vista" style={{ display: "flex", gap: 8 }}>
            {VISTAS.map((v) => (
              <button key={v.key} type="button" role="tab" aria-selected={vista === v.key} style={chip(vista === v.key)}
                onClick={() => setParam("vista", v.key === "colectas" ? null : v.key)}>
                {v.label} <span style={smallMutedStyle}>· {counts[v.key]}</span>
              </button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap" }}>
            <Input label="Buscar" placeholder="Tienda, chofer o colecta" value={q} onChange={(e) => setParam("q", e.target.value)} />
            <Input label="Fecha operativa" type="date" value={date} onChange={(e) => setDate(e.target.value || isoToday())} />
            <Button variant="secondary" onClick={load}>Actualizar</Button>
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }} aria-label="Filtros">
          {FILTROS.map((f) => (
            <button key={f.key} type="button" aria-pressed={filtro === f.key} style={{ ...chip(filtro === f.key), padding: "4px 10px", fontSize: 12 }}
              onClick={() => setParam("filtro", f.key === "todas" ? null : f.key)}>{f.label}</button>
          ))}
        </div>
        <DayTotalsBar t={totals} />

        {vista === "planilla" ? (
          <>
          <div role="group" aria-label="Agrupar la planilla" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", margin: "4px 0 10px" }}>
            <span style={{ fontSize: 12, color: "var(--text-secondary)", fontWeight: 600 }}>Agrupar por</span>
            {AGRUPAR_PLANILLA.map((a) => (
              <button key={a.key} type="button" aria-pressed={agrupar === a.key} style={chip(agrupar === a.key)} onClick={() => setParam("agrupar", a.key === "chofer" ? null : a.key)}>{a.label}</button>
            ))}
          </div>
          <PlanillaView grupos={planilla} canEdit={canConciliar && date <= isoToday()} req={req} onChanged={load} onOpenStore={(id) => setParam("tienda", String(id))} />
          </>
        ) : vista === "choferes" ? (
          <ChoferesView groups={visibleDrivers} onOpenRoute={setDetailRouteId} onOpenStore={(id) => setParam("tienda", String(id))} />
        ) : vista === "tiendas" ? (
          <TiendasView groups={visibleStores} pasadas={pasadasByStore} onOpenStore={(id) => setParam("tienda", String(id))} />
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  {canConciliar ? <th style={thStyle}><input type="checkbox" aria-label="Seleccionar las colectas visibles" checked={allVisibleSelected} onChange={toggleAllVisible} /></th> : null}
                  <th style={thStyle}>Colecta</th><th style={thStyle}>Chofer</th><th style={thStyle}>Tiendas</th>
                  <th style={thStyle}>Cantidad informada</th><th style={thStyle}>Controles</th>
                  <th style={thStyle}>Confirmación</th><th style={thStyle}></th>
                </tr>
              </thead>
              <tbody>
                {routes.length === 0 ? <tr><td style={tdStyle} colSpan={colCount}><span style={smallMutedStyle}>Nada generado para {date}.</span></td></tr> : null}
                {routes.length > 0 && visibleRoutes.length === 0 ? <tr><td style={tdStyle} colSpan={colCount}><span style={smallMutedStyle}>Ninguna colecta coincide con la búsqueda o el filtro.</span></td></tr> : null}
                {visibleRoutes.map((r) => {
                  const conf = r.driver_confirmation ? CONFIRMATION[r.driver_confirmation] : null;
                  const corregidas = r.stops.filter((s) => s.declaracion_corregida).length;
                  const difs = r.stops.filter(stopHasDifference).length;
                  return (
                    <tr key={r.route_id}>
                      {canConciliar ? <td style={tdStyle}><input type="checkbox" checked={selectedRouteIds.has(r.route_id)} onChange={() => toggleRoute(r.route_id)} /></td> : null}
                      <td style={tdStyle}><b>{colectaName(r)}</b> <span style={smallMutedStyle}>· {hhmm(r.departure_time)} · {r.status}</span></td>
                      <td style={tdStyle}>{r.driver_name ?? r.driver_username ?? <span style={smallMutedStyle}>sin asignar</span>}</td>
                      <td style={tdStyle}>{r.stops_total}{r.stops_pending ? <span style={smallMutedStyle}> · {r.stops_pending} sin informar</span> : null}</td>
                      <td style={tdStyle}>
                        {r.total_declared === null ? <span style={smallMutedStyle}>—</span> : <b>{r.total_declared}</b>}
                        {corregidas ? <div style={{ ...smallMutedStyle, color: "var(--warning, #d29922)" }}>{corregidas} corregida/s por coordinación</div> : null}
                      </td>
                      <td style={tdStyle}>
                        <RouteControlsSummary stops={r.stops} />
                        {difs ? <div style={{ ...smallMutedStyle, color: "var(--warning, #d29922)", marginTop: 4 }}>⚠ {difs} con diferencia</div> : null}
                      </td>
                      <td style={tdStyle}>{conf ? <span style={badge(conf.color)}>{conf.label}</span> : <span style={smallMutedStyle}>—</span>}</td>
                      <td style={tdStyle}><Button variant="secondary" onClick={() => setDetailRouteId(r.route_id)}>Ver detalle</Button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {canConciliar && vista === "colectas" ? (
        <Card>
          <h3 style={{ margin: "0 0 10px", fontSize: "16px", color: "var(--text-primary)" }}>Conciliación masiva</h3>
          <p style={{ ...smallMutedStyle, margin: "0 0 12px" }}>
            Seleccioná colectas de la tabla de arriba. La vista previa no reserva saldo ni garantiza el resultado: el backend
            vuelve a evaluar todo al confirmar, y puede aprobar solo una parte del lote si algo cambió desde la vista previa.
          </p>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
            <span style={smallMutedStyle}>{selectedRouteIds.size} colecta/s seleccionada/s · {selectedStopIds.length} parada/s</span>
            <Button variant="secondary" disabled={!selectedStopIds.length || massBusy} onClick={runMassPreview}>Vista previa</Button>
            <Button disabled={massPreviewKey !== selectionKey || !selectedStopIds.length || massBusy} onClick={runMassConfirm}>Confirmar</Button>
            <Button variant="ghost" disabled={massBusy} onClick={() => { setSelectedRouteIds(new Set()); setMassPreview(null); setMassPreviewKey(null); setMassResult(null); }}>Limpiar selección</Button>
          </div>

          {massPreview ? (
            <div style={{ ...panelStyle, marginBottom: 12 }}>
              <p style={{ margin: "0 0 8px", fontWeight: 600 }}>
                Vista previa{massPreviewKey !== selectionKey ? <span style={{ color: "var(--warning, #d29922)" }}> (desactualizada: la selección cambió, volvé a previsualizar)</span> : null}
              </p>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
                <span style={smallBadge(BUCKET_META.ELEGIBLE.color)}>{massPreview.elegibles.length} aprobables</span>
                <span style={smallBadge(BUCKET_META.APROBADA.color)}>{massPreview.yaAprobadas.length} ya aprobadas</span>
                <span style={smallBadge(BUCKET_META.DIFERENCIA.color)}>{massPreview.diferenciasPendientes.length} con diferencia pendiente</span>
                <span style={smallBadge(BUCKET_META.SIN_DECLARAR.color)}>{massPreview.sinDeclaracion.length} sin declarar</span>
                <span style={smallBadge(BUCKET_META.DEPOSITO.color)}>{massPreview.depositosExcluidos.length} depósito</span>
                <span style={smallBadge(BUCKET_META.AMBIGUO.color)}>{massPreview.ambiguosExcluidos.length} en grupo ambiguo</span>
              </div>
              {massPreview.ambiguosExcluidos.length ? (
                <details style={{ marginBottom: 8 }}>
                  <summary style={{ cursor: "pointer", color: "var(--danger)", fontSize: 13 }}>Grupos ambiguos (excluidos, requieren intervención individual)</summary>
                  <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                    {massPreview.ambiguosExcluidos.map((a) => (
                      <li key={a.route_stop_id} style={{ fontSize: 13, marginBottom: 4 }}>
                        <b>{stopInfo.get(a.route_stop_id)?.storeLabel ?? `Tienda ${a.store_id}`}</b> ({stopInfo.get(a.route_stop_id)?.routeLabel ?? `#${a.route_stop_id}`}): {a.motivo}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              {massPreview.grupos.length ? (
                <details>
                  <summary style={{ cursor: "pointer", color: "var(--text-secondary)", fontSize: 13 }}>Grupos tienda + fecha ({massPreview.grupos.length})</summary>
                  <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
                    {massPreview.grupos.map((g, i) => (
                      <li key={i} style={{ fontSize: 13, marginBottom: 4 }}>
                        <b>{stopInfo.get(g.route_stop_ids[0])?.storeLabel ?? `Tienda ${g.store_id}`}</b> · {g.fecha} · {g.route_stop_ids.length} colecta/s ·
                        declarado {g.declarado_total} / disponible {g.disponible}{g.ambiguo ? " · AMBIGUO" : ""}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}

          {massResult ? (
            <div style={{ ...panelStyle, borderColor: massResult.omitidos.length ? "var(--warning, #d29922)" : "var(--success)" }}>
              <p style={{ margin: "0 0 8px", fontWeight: 600 }}>
                Resultado de la confirmación: {massResult.aprobados.length} aprobada/s
                {massResult.omitidos.length ? `, ${massResult.omitidos.length} omitida/s (nunca interpretar esto como éxito total)` : ""}
              </p>
              {massResult.omitidos.length ? (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {massResult.omitidos.map((o, i) => (
                    <li key={i} style={{ fontSize: 13, marginBottom: 4 }}>
                      <b>{stopInfo.get(o.route_stop_id)?.storeLabel ?? `#${o.route_stop_id}`}</b>: {o.motivo}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </Card>
      ) : null}

      {detail ? (
        <Modal title={`${colectaName(detail)} · ${date}`} onClose={() => { setDetailRouteId(null); setOpenStopId(null); }} width="920px">
          <p style={{ ...smallMutedStyle, margin: "0 0 12px" }}>
            Chofer: {detail.driver_name ?? detail.driver_username ?? "sin asignar"} · {detail.stops_total} tiendas · total informado:{" "}
            {detail.total_declared === null ? "—" : detail.total_declared} · {detail.status}
          </p>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>#</th><th style={thStyle}>Tienda</th><th style={thStyle}>Declarado</th>
                <th style={thStyle} title="Envíos de la tienda en Current para la fecha (saldo compartido entre las colectas de la tienda)">Current (tienda)</th>
                <th style={thStyle}>Recibido</th><th style={thStyle}>Controles</th><th style={thStyle}></th>
              </tr>
            </thead>
            <tbody>
              {detail.stops.map((s) => {
                const b = bucketByStop.get(s.stop_id);
                const isOpen = openStopId === s.stop_id;
                const storeLabel = s.store_name ?? `Tienda ${s.store_id}`;
                return (
                  <React.Fragment key={s.stop_id}>
                    <tr>
                      <td style={tdStyle}>{s.sequence}</td>
                      <td style={tdStyle}>
                        {storeLabel}
                        {s.store_id !== null ? (
                          <div><button type="button" onClick={() => setParam("tienda", String(s.store_id))}
                            style={{ background: "none", border: "none", padding: 0, color: "var(--primary, #4f8cff)", cursor: "pointer", fontSize: 12 }}>Ver tienda</button></div>
                        ) : null}
                      </td>
                      <td style={tdStyle}>
                        <DeclaradoCell s={s} />
                        {s.declared_count !== null ? <div style={smallMutedStyle}>{hhmmFull(s.declared_at)}</div> : null}
                      </td>
                      <td style={tdStyle}>
                        {s.current_total_tienda ?? "—"} <span style={smallMutedStyle}>compartido</span>
                        {s.reconciliation_status === "APROBADA" ? <div style={smallMutedStyle}>aprobado {s.reconciliation_amount}</div> : null}
                      </td>
                      <td style={tdStyle}>
                        {s.store_id === null ? "—" : <><b>{s.received_count ?? 0}</b> <span style={smallMutedStyle}>atribuidos{s.declared_count !== null ? ` de ${s.declared_count}` : ""}</span></>}
                        {s.sin_atribuir_tienda ? (
                          <div style={{ fontSize: 12, color: "var(--warning, #d29922)" }} title="Ingresaron a depósito sin elegir la colecta: no se suman solos">
                            {s.sin_atribuir_tienda} de la tienda sin atribuir
                          </div>
                        ) : null}
                      </td>
                      <td style={tdStyle}>
                        {s.controles ? <ControlChips controles={s.controles} /> : <span style={smallMutedStyle}>—</span>}
                        {canConciliar && b?.bucket === "AMBIGUO" ? <div style={{ ...smallMutedStyle, color: "var(--danger)", marginTop: 4 }} title={b.motivo}>Conciliación: grupo ambiguo</div> : null}
                        <div style={{ marginTop: 4 }}><CierreBadge controles={s.controles} /></div>
                      </td>
                      <td style={tdStyle}>
                        {s.store_id === null || !(canConciliar || canRecepcion) ? null : (
                          <Button variant="secondary" onClick={() => setOpenStopId(isOpen ? null : s.stop_id)}>{isOpen ? "Cerrar" : "Abrir"}</Button>
                        )}
                      </td>
                    </tr>
                    {isOpen ? (
                      <tr>
                        <td style={{ ...tdStyle, borderTop: "none" }} colSpan={7}>
                          {renderStopPanels(detail, s, load)}
                        </td>
                      </tr>
                    ) : null}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </Modal>
      ) : null}

      {tiendaAbierta ? (
        <TiendaDetail storeId={tiendaAbierta} date={date} req={req} canCoordinate={canConciliar}
          renderStopPanels={renderStopPanels} onChanged={load}
          onClose={() => setParam("tienda", null)}
          onOpenRoute={(id) => { setParam("tienda", null); setDetailRouteId(id); }} />
      ) : null}
    </div>
  );
}
