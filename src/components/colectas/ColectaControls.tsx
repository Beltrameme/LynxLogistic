// Colectas en vivo · los tres controles de una parada (declaración,
// conciliación, recepción). Este archivo tiene los chips de estado y los
// paneles de Declaración y Recepción; la conciliación sigue siendo
// StopConciliacionPanel (ColectasEnVivoPage.tsx), sin cambios de reglas.
//
// Ninguna regla se reimplementa acá: los estados vienen calculados del
// backend (routeService.pickupControls) y cada acción es un endpoint que ya
// valida permisos, concurrencia y auditoría. Lo que se muestra pendiente
// nunca se pinta como falla.

import React, { useCallback, useEffect, useState } from "react";
import Button from "../ui/Button";
import CorregirDeclaracionModal, { CorregibleStop } from "./CorregirDeclaracionModal";

export type ControlState = "PENDIENTE" | "CORRECTA" | "DIFERENCIA";
export type CierreState = "ABIERTA" | "CERRADA" | "CERRADA_CON_DIFERENCIAS";
export type RecepcionFase =
  | "SIN_RECEPCION" | "EN_CURSO" | "COINCIDE_SIN_CERRAR" | "DIFIERE_CONCILIADO" | "EXCEDE"
  | "CERRADA_CORRECTA" | "CERRADA_CON_DIFERENCIA";
export type StopControls = {
  declaracion: ControlState; conciliacion: ControlState; recepcion: ControlState;
  recepcion_fase?: RecepcionFase;
  // Derivados del backend (routeService.pickupControls).
  conciliacion_fase?: "PENDIENTE" | "REVALIDAR" | "APROBADA" | "DIFERENCIA";
  con_diferencia?: boolean;
  cerrada: boolean; finalizada?: boolean; cierre?: CierreState;
};

// Fase de la recepción (routeService.receptionPhase). Ninguna cierra sola:
// «Coincide» pide la confirmación explícita de finalización.
export const FASE_META: Record<RecepcionFase, { label: string; color: string }> = {
  SIN_RECEPCION: { label: "Sin recepción", color: "var(--text-secondary)" },
  EN_CURSO: { label: "En curso", color: "var(--text-secondary)" },
  COINCIDE_SIN_CERRAR: { label: "Coincide: confirmar finalización", color: "var(--success)" },
  DIFIERE_CONCILIADO: { label: "Difiere de lo conciliado", color: "var(--warning, #d29922)" },
  EXCEDE: { label: "Excede lo declarado", color: "var(--warning, #d29922)" },
  CERRADA_CORRECTA: { label: "Finalizada correcta", color: "var(--success)" },
  CERRADA_CON_DIFERENCIA: { label: "Finalizada con diferencia", color: "var(--warning, #d29922)" },
};
type Req = (path: string, init?: RequestInit) => Promise<any>;

const smallMutedStyle: React.CSSProperties = { fontSize: "12px", color: "var(--text-secondary)" };
const panelStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: "18px", background: "rgba(255,255,255,0.03)", padding: "14px" };
const tableStyle: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "13px" };
const thStyle: React.CSSProperties = { textAlign: "left", padding: "8px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-secondary)", fontWeight: 600, fontSize: "11px", textTransform: "uppercase", letterSpacing: "0.04em", whiteSpace: "nowrap" };
const tdStyle: React.CSSProperties = { padding: "8px 10px", borderBottom: "1px solid var(--border)", color: "var(--text-primary)", verticalAlign: "top" };
const inputStyle: React.CSSProperties = { padding: "8px 10px", borderRadius: "10px", border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)", fontSize: "14px", fontFamily: "inherit" };
const textareaStyle: React.CSSProperties = { ...inputStyle, width: "100%", minHeight: "56px", resize: "vertical" };
const sectionTitle: React.CSSProperties = { margin: "0 0 8px", fontSize: "14px", fontWeight: 700, color: "var(--text-primary)" };
const pill = (color: string): React.CSSProperties => ({ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: "999px", fontSize: "11px", fontWeight: 600, border: `1px solid ${color}`, color, whiteSpace: "nowrap" });

export const CONTROL_META: Record<ControlState, { label: string; color: string; icon: string }> = {
  PENDIENTE: { label: "Pendiente", color: "var(--text-secondary)", icon: "○" },
  CORRECTA: { label: "Correcta", color: "var(--success)", icon: "✓" },
  DIFERENCIA: { label: "Con diferencia", color: "var(--warning, #d29922)", icon: "!" },
};
const CONTROL_NAME = { declaracion: "Declaración", conciliacion: "Conciliación", recepcion: "Recepción" } as const;

const hhmmFull = (t: string | null | undefined) => (t ? new Date(t).toLocaleString("es-AR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }) : "—");

// Tres chips compactos: Declaración · Conciliación · Recepción.
export function ControlChips({ controles, detail }: { controles: StopControls; detail?: Partial<Record<keyof typeof CONTROL_NAME, string>> }) {
  return (
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      {(Object.keys(CONTROL_NAME) as (keyof typeof CONTROL_NAME)[]).map((k) => {
        const m = CONTROL_META[controles[k]];
        // Recepción pendiente: la fase dice si no empezó, está en curso o ya
        // coincide y solo falta confirmar (Pendiente nunca es falla).
        const fase = k === "recepcion" && controles.recepcion === "PENDIENTE" && controles.recepcion_fase && controles.recepcion_fase !== "SIN_RECEPCION"
          ? FASE_META[controles.recepcion_fase]
          // Conciliación anulada que espera una nueva validación (p. ej. después de un ajuste).
          : k === "conciliacion" && controles.conciliacion_fase === "REVALIDAR" ? { label: "A revalidar", color: "var(--warning, #d29922)" } : null;
        return (
          <span key={k} style={pill(fase ? fase.color : m.color)} title={`${CONTROL_NAME[k]}: ${m.label}${fase ? ` · ${fase.label}` : ""}`}>
            {m.icon} {CONTROL_NAME[k]}{fase ? ` · ${fase.label}` : ""}{detail?.[k] ? ` · ${detail[k]}` : ""}
          </span>
        );
      })}
    </div>
  );
}

// Cierre de la parada (derivado en el backend): «Cerrada con diferencias» es
// una colecta finalizada cuyas diferencias quedaron justificadas al decidir
// cada control; nunca se muestra como los tres correctos.
export const CIERRE_META: Record<CierreState, { label: string; color: string } | null> = {
  ABIERTA: null,
  CERRADA: { label: "Cerrada", color: "var(--success)" },
  CERRADA_CON_DIFERENCIAS: { label: "Cerrada con diferencias justificadas", color: "var(--warning, #d29922)" },
};
export function CierreBadge({ controles }: { controles?: StopControls }) {
  const m = controles?.cierre ? CIERRE_META[controles.cierre] : controles?.cerrada ? CIERRE_META.CERRADA : null;
  return m ? <span style={pill(m.color)}>{m.label}</span> : null;
}

// Resumen de una colecta (varias paradas): cuántas paradas tienen cada control
// correcto. El color es el del peor estado presente (diferencia > pendiente).
export function RouteControlsSummary({ stops }: { stops: { controles?: StopControls }[] }) {
  const withControls = stops.filter((s) => s.controles);
  if (!withControls.length) return <span style={smallMutedStyle}>—</span>;
  return (
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
      {(Object.keys(CONTROL_NAME) as (keyof typeof CONTROL_NAME)[]).map((k) => {
        const states = withControls.map((s) => (s.controles as StopControls)[k]);
        const ok = states.filter((x) => x === "CORRECTA").length;
        const worst: ControlState = states.includes("DIFERENCIA") ? "DIFERENCIA" : ok === states.length ? "CORRECTA" : "PENDIENTE";
        const m = CONTROL_META[worst];
        return <span key={k} style={pill(m.color)} title={`${CONTROL_NAME[k]}: ${ok} de ${states.length} correctas`}>{m.icon} {CONTROL_NAME[k]} {ok}/{states.length}</span>;
      })}
      {withControls.every((s) => (s.controles as StopControls).cierre && (s.controles as StopControls).cierre !== "ABIERTA") ? (
        <CierreBadge controles={{
          ...(withControls[0].controles as StopControls),
          cierre: withControls.every((s) => (s.controles as StopControls).cierre === "CERRADA") ? "CERRADA" : "CERRADA_CON_DIFERENCIAS",
        }} />
      ) : null}
    </div>
  );
}

type DeclStop = CorregibleStop & {
  declared_at: string | null;
};
type DeclHistory = { declared_count: number; previous_count: number | null; ajuste?: number | null; source: "MOBILE" | "WEB" | null; motivo: string | null; actor: string | null; declared_at: string; user_name: string | null };
// Ajuste respecto del valor anterior (calculado en el backend: declared_count − previous_count).
export const fmtAjuste = (a: number | null | undefined) => (a === null || a === undefined ? null : a > 0 ? `+${a}` : a === 0 ? "0" : `${a}`);

// Control 1 · Declaración. Coordinación declara desde Web con el mismo
// endpoint que usa Mobile (expected_count: nunca se pisa en silencio). Una
// CORRECCIÓN siempre pasa por el modal guiado (CorregirDeclaracionModal): ahí
// se ve el impacto sobre la conciliación y la recepción y se registra todo
// junto. Lo que dijo el chofer queda siempre a la vista.
export function StopDeclaracionPanel({ routeId, stop, canEdit, req, onChanged }: {
  routeId: number; stop: DeclStop; canEdit: boolean; req: Req; onChanged: () => void;
}) {
  const [count, setCount] = useState<string>(stop.declared_count === null ? "" : String(stop.declared_count));
  const [busy, setBusy] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [history, setHistory] = useState<DeclHistory[] | null>(null);

  useEffect(() => { setCount(stop.declared_count === null ? "" : String(stop.declared_count)); }, [stop.declared_count]);

  const loadHistory = useCallback(async () => {
    if (!canEdit) return;
    try { setHistory((await req(`/v2/routes/${routeId}/stops/${stop.stop_id}/declaraciones`)).history ?? []); } catch { setHistory(null); }
  }, [req, routeId, stop.stop_id, canEdit]);
  useEffect(() => { loadHistory(); }, [loadHistory]);

  const n = Number(count);
  const valid = count.trim() !== "" && Number.isInteger(n) && n >= 0;

  const submit = async () => {
    setBusy(true); setMsg(null);
    try {
      await req(`/v2/routes/${routeId}/stops/${stop.stop_id}/declare-count`, {
        method: "PUT",
        body: JSON.stringify({ count: n, expected_count: stop.declared_count }),
      });
      setMsg({ ok: true, text: "Declaración registrada." });
      onChanged(); loadHistory();
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
      onChanged();
    } finally { setBusy(false); }
  };

  const who = stop.declared_count === null ? null
    : stop.declared_source === "WEB" ? `coordinación${stop.declared_by_name ? ` (${stop.declared_by_name})` : ""} desde Web`
    : "el chofer desde Mobile";

  return (
    <div>
      <p style={sectionTitle}>Declaración</p>
      <p style={{ ...smallMutedStyle, margin: "0 0 8px" }}>
        {stop.declared_count === null ? "Todavía nadie informó la cantidad retirada." : <>Declarado <b>{stop.declared_count}</b> por {who} · {hhmmFull(stop.declared_at)}</>}
        {stop.declared_source === "WEB" && stop.declarado_chofer !== null && stop.declarado_chofer !== undefined ? <> · <b>el chofer había declarado {stop.declarado_chofer}</b></> : null}
        {" "}Una declaración no es una recepción física.
      </p>
      {canEdit && stop.declared_count === null ? (
        <div style={{ display: "flex", gap: 8, alignItems: "flex-start", flexWrap: "wrap" }}>
          <input style={{ ...inputStyle, width: 90 }} type="number" min={0} value={count} onChange={(e) => setCount(e.target.value)} disabled={busy} aria-label="Cantidad retirada" />
          <Button disabled={busy || !valid} onClick={submit}>Declarar</Button>
        </div>
      ) : null}
      {canEdit && stop.declared_count !== null ? (
        <Button variant="secondary" onClick={() => setCorrecting(true)}>Corregir declaración</Button>
      ) : null}
      {correcting ? (
        <CorregirDeclaracionModal routeId={routeId} stop={stop} req={req}
          onDone={() => { onChanged(); loadHistory(); }} onClose={() => setCorrecting(false)} />
      ) : null}
      {msg ? <div style={{ fontSize: 13, marginTop: 6, color: msg.ok ? "var(--success)" : "var(--danger)" }}>{msg.text}</div> : null}
      {canEdit && history && history.length ? (
        <details style={{ marginTop: 8 }}>
          <summary style={{ cursor: "pointer", ...smallMutedStyle }}>Historial de declaraciones ({history.length})</summary>
          <table style={{ ...tableStyle, marginTop: 6 }}>
            <thead><tr><th style={thStyle}>Cuándo</th><th style={thStyle}>Cantidad</th><th style={thStyle}>Ajuste</th><th style={thStyle}>Origen</th><th style={thStyle}>Quién</th><th style={thStyle}>Motivo</th></tr></thead>
            <tbody>
              {history.map((h, i) => (
                <tr key={i}>
                  <td style={tdStyle}><span style={smallMutedStyle}>{hhmmFull(h.declared_at)}</span></td>
                  <td style={tdStyle}><b>{h.declared_count}</b></td>
                  <td style={tdStyle}>{fmtAjuste(h.ajuste) ? <><b>{fmtAjuste(h.ajuste)}</b> <span style={smallMutedStyle}>sobre {h.previous_count}</span></> : <span style={smallMutedStyle}>inicial</span>}</td>
                  <td style={tdStyle}>{h.source === "WEB" ? "Web" : h.source === "MOBILE" ? "Mobile" : "—"}</td>
                  <td style={tdStyle}>{h.user_name ?? h.actor ?? "—"}</td>
                  <td style={tdStyle}>{h.motivo ?? <span style={smallMutedStyle}>—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </div>
  );
}

type SinAtribuirRow = { delivery_id: number; tracking: string | null; lynx_code: string | null; nombre_fantasia: string | null; arrived_at: string };
type Counters = {
  recibidos_tienda_ventana: number; atribuidos_esta_colecta: number; atribuidos_otras_colectas: number; sin_atribuir_total: number;
  declarados: number | null; conciliados: number | null; colectas_tienda_fecha: number;
};
export type BulkPreview = {
  candidatos: number; huella: string; sin_atribuir_total: number;
  excluidos: { code: string; n: number; text: string }[];
  otras_colectas_tienda: { route_id: number; fecha: string; status: string; started_at: string | null; reception_status: string }[];
  declarado: number | null; conciliado: number | null; recibido_actual: number; recibido_resultante: number;
  diferencias_resultantes: { vs_declarado: number | null; vs_conciliado: number | null };
  bloqueo: { code: string; text: string } | null; permitido: boolean;
};
type Reception = {
  route_stop_id: number; fecha?: string; reception_status: ControlState; reception_closed_at: string | null; reception_closed_by: string | null;
  declarado: number | null; conciliado: number | null; recibido: number;
  diferencias: { vs_declarado: number | null; vs_conciliado: number | null };
  fase?: RecepcionFase;
  requiere_observacion: boolean; // receptionService.closeOutcome: finalizar ahora pide observación
  contadores?: Counters;
  items: { delivery_id: number; evidence: "ESCANEO_COLECTA" | "ESCANEO_TIENDA" | "MANUAL"; actor: string; received_at: string; note: string | null; tracking: string | null; lynx_code: string | null; nombre_fantasia: string | null }[];
  sin_atribuir: SinAtribuirRow[];
  sin_atribuir_total?: number;
  sin_atribuir_page?: { limit: number; offset: number; returned: number; total: number; has_more: boolean };
  history: { decision: string; delivery_id: number | null; recibido_observado: number | null; declared_count_observado: number | null; observacion: string | null; actor: string; created_at: string }[];
  history_total?: number;
};
const EVIDENCE_LABEL: Record<string, string> = { ESCANEO_COLECTA: "Escaneo en depósito (colecta abierta)", ESCANEO_TIENDA: "Escaneado por el chofer en la tienda", MANUAL: "Asignado por coordinación" };
const HISTORY_LABEL: Record<string, string> = { CERRADA: "Recepción finalizada", REABIERTA: "Recepción reabierta", ATRIBUIDO_MANUAL: "Atribuido a mano", DESATRIBUIDO: "Quitado de la colecta", RECHAZO_ESCANEO: "Escaneo no atribuido" };
const REJECT_LABEL: Record<string, string> = { OTRA_TIENDA: "no era de esta tienda", AMBIGUO: "más de una parada de esa tienda", YA_ATRIBUIDO: "ya contado en otra colecta", RECEPCION_CERRADA: "recepción cerrada", COLECTA_CANCELADA: "colecta cancelada" };
const diffText = (d: number | null) => (d === null ? "—" : d === 0 ? "0" : d > 0 ? `+${d} sobrante` : `${d} faltante`);
const code = (x: { tracking: string | null; lynx_code: string | null; delivery_id: number }) => x.tracking ?? x.lynx_code ?? `#${x.delivery_id}`;
const ddmm = (iso: string | undefined) => (iso ? iso.slice(8, 10) + "/" + iso.slice(5, 7) : "");

const counterBox: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 12, padding: "6px 10px", minWidth: 110 };
function Counter({ label, value, hint, warn }: { label: string; value: React.ReactNode; hint?: string; warn?: boolean }) {
  return (
    <div style={counterBox} title={hint}>
      <div style={{ ...smallMutedStyle, fontSize: 11 }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 700, color: warn ? "var(--warning, #d29922)" : "var(--text-primary)" }}>{value}</div>
    </div>
  );
}

// Control 3 · Recepción física. Lo recibido sale de los escaneos reales de
// depósito atribuidos a esta parada. La finalización es una confirmación
// explícita: llegar a la cantidad declarada no la da por buena sola.
export function StopRecepcionPanel({ routeId, stopId, canClose, canCoordinate, req, onChanged }: {
  routeId: number; stopId: number; canClose: boolean; canCoordinate: boolean; req: Req; onChanged: () => void;
}) {
  const [r, setR] = useState<Reception | null>(null);
  const [more, setMore] = useState<SinAtribuirRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [obs, setObs] = useState("");
  const [motivo, setMotivo] = useState("");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [preview, setPreview] = useState<BulkPreview | null>(null);
  const [bulkMotivo, setBulkMotivo] = useState("");

  const base = `/v2/routes/${routeId}/stops/${stopId}/recepcion`;
  const load = useCallback(async () => {
    try { setR((await req(base)).reception); setMore([]); setErr(null); } catch (e: any) { setErr(e.message); }
  }, [req, base]);
  useEffect(() => { load(); }, [load]);

  const act = async (path: string, body: Record<string, unknown>) => {
    setBusy(true); setErr(null); setInfo(null);
    try {
      const json = await req(`${base}/${path}`, { method: "POST", body: JSON.stringify(body) });
      setObs(""); setMotivo(""); setSelected(new Set());
      const rech = json?.resultado?.rechazados as { delivery_id: number; motivo: string }[] | undefined;
      if (rech && rech.length) setErr(`No se atribuyeron ${rech.length}: ${rech.slice(0, 20).map((x) => `#${x.delivery_id} (${x.motivo})`).join(", ")}${rech.length > 20 ? "…" : ""}`);
      await load(); onChanged();
      return json;
    } catch (e: any) { setErr(e.message); await load(); return null; }
    finally { setBusy(false); }
  };

  const loadMore = async () => {
    if (!r) return;
    setBusy(true);
    try {
      const offset = r.sin_atribuir.length + more.length;
      const page = (await req(`${base}?limit=500&offset=${offset}`)).reception as Reception;
      setMore((p) => [...p, ...page.sin_atribuir]);
    } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };

  const openPreview = async () => {
    setBusy(true); setErr(null); setInfo(null);
    try { setPreview((await req(`${base}/atribuir-todos`)).preview); } catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  };
  const confirmBulk = async () => {
    if (!preview) return;
    setBusy(true); setErr(null);
    try {
      const json = await req(`${base}/atribuir-todos`, { method: "POST", body: JSON.stringify({ esperado: preview.candidatos, huella: preview.huella, motivo: bulkMotivo }) });
      const n = (json?.resultado?.atribuidos ?? []).length;
      const rech = (json?.resultado?.rechazados ?? []).length;
      setInfo(`Se atribuyeron ${n} paquete/s a esta colecta${rech ? ` · ${rech} no se pudieron atribuir` : ""}.`);
      setPreview(null); setBulkMotivo("");
      await load(); onChanged();
    } catch (e: any) {
      // Si la lista cambió, el servidor manda la vista previa nueva: se muestra
      // para revisarla otra vez, nunca se confirma sola.
      if (e?.body?.preview) setPreview(e.body.preview);
      setErr(e.message);
    } finally { setBusy(false); }
  };

  if (!r) return <div><p style={sectionTitle}>Recepción en depósito</p><span style={err ? { color: "var(--danger)", fontSize: 13 } : smallMutedStyle}>{err ?? "Cargando…"}</span></div>;

  const m = CONTROL_META[r.reception_status];
  const open = r.reception_status === "PENDIENTE";
  const fase = r.fase ? FASE_META[r.fase] : null;
  const c = r.contadores;
  const sinTotal = r.sin_atribuir_total ?? c?.sin_atribuir_total ?? r.sin_atribuir.length;
  const sinList = [...r.sin_atribuir, ...more];
  const needsObs = r.requiere_observacion;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "baseline" }}>
        <p style={sectionTitle}>Recepción en depósito</p>
        <Button variant="secondary" onClick={load} disabled={busy}>Actualizar</Button>
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 8 }}>
        <span style={pill(m.color)}>{m.icon} {m.label}</span>
        {fase ? <span style={pill(fase.color)}>{fase.label}{r.fase === "EN_CURSO" && r.declarado !== null ? ` ${r.recibido}/${r.declarado}` : r.fase === "EXCEDE" && r.diferencias.vs_declarado !== null ? ` +${r.diferencias.vs_declarado}` : ""}</span> : null}
      </div>

      {/* Cinco números separados y rotulados: nunca un «0 de 248» suelto. */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        {c ? <Counter label={`Recibidos de la tienda (${ddmm(r.fecha)} y día sig.)`} value={c.recibidos_tienda_ventana} hint="Primer ingreso a depósito de paquetes de esta tienda en la fecha de la colecta o el día siguiente, atribuidos o no" /> : null}
        <Counter label="Atribuidos a esta colecta" value={r.recibido} />
        <Counter label="Sin atribuir" value={sinTotal} warn={sinTotal > 0} hint="Ingresaron sin elegir la colecta: no se suman solos" />
        <Counter label="Declarados" value={r.declarado ?? "—"} />
        <Counter label="Conciliados" value={r.conciliado ?? "sin conciliar"} />
      </div>
      <p style={{ ...smallMutedStyle, margin: "0 0 8px" }}>
        <b>{r.recibido} atribuidos</b>{r.declarado !== null ? <> de {r.declarado} declarados</> : " · sin declaración"}
        {sinTotal > 0 ? <> · <span style={{ color: "var(--warning, #d29922)" }}>{sinTotal} recibidos de la tienda sin atribuir</span></> : null}
        {" · "}vs. declarado: {diffText(r.diferencias.vs_declarado)} · vs. conciliado: {r.conciliado === null ? "sin conciliar" : diffText(r.diferencias.vs_conciliado)}
        {c && c.atribuidos_otras_colectas > 0 ? <> · {c.atribuidos_otras_colectas} de la tienda contados en otras colectas</> : null}
        {c && c.colectas_tienda_fecha > 1 ? <> · <b>la tienda tiene {c.colectas_tienda_fecha} colectas este día</b></> : null}
      </p>
      {!open ? <p style={{ ...smallMutedStyle, margin: "0 0 8px" }}>Finalizada por {r.reception_closed_by ?? "—"} · {hhmmFull(r.reception_closed_at)}</p> : null}
      {err ? <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 8 }}>{err}</div> : null}
      {info ? <div style={{ color: "var(--success)", fontSize: 13, marginBottom: 8 }}>{info}</div> : null}

      {open && canClose ? (
        <div style={{ ...panelStyle, padding: 10, marginBottom: 10 }}>
          <p style={{ ...smallMutedStyle, margin: "0 0 6px" }}>
            {needsObs
              ? "Lo atribuido no coincide con lo declarado o lo conciliado: para finalizar hay que justificar la diferencia."
              : "Coincide con lo declarado. La recepción no se cierra sola: confirmá cuando terminó de llegar todo."}
          </p>
          <textarea style={textareaStyle} value={obs} onChange={(e) => setObs(e.target.value)} disabled={busy}
            placeholder={needsObs ? "Observación (obligatoria: explicá la diferencia)" : "Observación (opcional)"} />
          <div style={{ marginTop: 6 }}>
            <Button disabled={busy || (needsObs && !obs.trim())}
              onClick={() => {
                const q = needsObs
                  ? `¿Finalizar con diferencia? Atribuidos ${r.recibido}${r.declarado !== null ? ` de ${r.declarado} declarados` : ""}.`
                  : `¿Confirmar la recepción finalizada con ${r.recibido} paquetes?`;
                if (window.confirm(q)) act("cerrar", { observacion: obs, recibido_esperado: r.recibido });
              }}>
              {needsObs ? "Finalizar con diferencia" : "Confirmar recepción finalizada"}
            </Button>
          </div>
        </div>
      ) : null}
      {!open && canCoordinate ? (
        <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
          <input style={{ ...inputStyle, flex: 1, minWidth: 220 }} placeholder="Motivo para reabrir (obligatorio)" value={motivo} onChange={(e) => setMotivo(e.target.value)} disabled={busy} />
          <Button variant="secondary" disabled={busy || !motivo.trim()} onClick={() => act("reabrir", { motivo })}>Reabrir recepción</Button>
        </div>
      ) : null}

      <details open={r.items.length > 0 && r.items.length <= 20}>
        <summary style={{ cursor: "pointer", ...smallMutedStyle }}>Paquetes atribuidos a esta colecta ({r.items.length})</summary>
        {r.items.length ? (
          <table style={{ ...tableStyle, marginTop: 6 }}>
            <thead><tr><th style={thStyle}>Paquete</th><th style={thStyle}>Cliente</th><th style={thStyle}>Evidencia</th><th style={thStyle}>Quién · cuándo</th>{open && canCoordinate ? <th style={thStyle}></th> : null}</tr></thead>
            <tbody>
              {r.items.map((it) => (
                <tr key={it.delivery_id}>
                  <td style={{ ...tdStyle, fontFamily: "monospace" }}>{code(it)}</td>
                  <td style={tdStyle}>{it.nombre_fantasia ?? "—"}</td>
                  <td style={tdStyle}>{EVIDENCE_LABEL[it.evidence] ?? it.evidence}{it.note ? <div style={smallMutedStyle}>{it.note}</div> : null}</td>
                  <td style={tdStyle}>{it.actor}<div style={smallMutedStyle}>{hhmmFull(it.received_at)}</div></td>
                  {open && canCoordinate ? (
                    <td style={tdStyle}>
                      <Button variant="ghost" disabled={busy} onClick={() => {
                        const why = window.prompt(`Motivo para quitar ${code(it)} de esta colecta:`);
                        if (why && why.trim()) act("desatribuir", { delivery_id: it.delivery_id, motivo: why });
                      }}>Quitar</Button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p style={smallMutedStyle}>Todavía no hay paquetes atribuidos a esta colecta.</p>}
      </details>

      {sinTotal > 0 ? (
        <details style={{ marginTop: 8 }} open={!!preview}>
          <summary style={{ cursor: "pointer", color: "var(--warning, #d29922)", fontSize: 12 }}>
            {sinTotal} paquete/s de esta tienda ingresaron a depósito sin atribuir a ninguna colecta
          </summary>
          <p style={{ ...smallMutedStyle, margin: "6px 0" }}>No se suman solos: pueden ser de otra colecta. Solo coordinación los asigna, con motivo.</p>

          {canCoordinate && open ? (
            <div style={{ marginBottom: 8 }}>
              {!preview ? (
                <Button variant="secondary" disabled={busy} onClick={openPreview}>Seleccionar todos ({sinTotal})</Button>
              ) : (
                <div style={{ ...panelStyle, padding: 10 }} aria-label="Vista previa de la atribución en bloque">
                  <p style={{ ...sectionTitle, fontSize: 13 }}>Vista previa: atribuir todos los sin atribuir a esta colecta</p>
                  {preview.bloqueo ? (
                    <p style={{ color: "var(--danger)", fontSize: 13, margin: "0 0 6px" }}>{preview.bloqueo.text}</p>
                  ) : (
                    <p style={{ fontSize: 13, margin: "0 0 6px" }}>
                      Se atribuirían <b>{preview.candidatos}</b> paquete/s. Quedaría: <b>{preview.recibido_resultante}</b> atribuidos
                      {preview.declarado !== null ? <> de {preview.declarado} declarados ({diffText(preview.diferencias_resultantes.vs_declarado)})</> : " · sin declaración"}
                      {preview.conciliado !== null ? <> · vs. conciliado {diffText(preview.diferencias_resultantes.vs_conciliado)}</> : null}.
                    </p>
                  )}
                  {preview.excluidos.length ? (
                    <ul style={{ ...smallMutedStyle, margin: "0 0 6px", paddingLeft: 18 }}>
                      {preview.excluidos.map((x) => <li key={x.code}>Quedan afuera {x.n}: {x.text}.</li>)}
                    </ul>
                  ) : null}
                  {preview.otras_colectas_tienda.length ? (
                    <p style={{ ...smallMutedStyle, margin: "0 0 6px" }}>
                      Otras colectas de la tienda cerca de esta fecha: {preview.otras_colectas_tienda.map((o) => `#${o.route_id} (${ddmm(o.fecha)}${o.started_at ? ", salió" : ", sin salir"})`).join(", ")}.
                    </p>
                  ) : <p style={{ ...smallMutedStyle, margin: "0 0 6px" }}>Es la única colecta de la tienda entre el día anterior y el siguiente.</p>}
                  {preview.permitido ? (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <input style={{ ...inputStyle, flex: 1, minWidth: 220 }} placeholder="Motivo (obligatorio)" value={bulkMotivo} onChange={(e) => setBulkMotivo(e.target.value)} disabled={busy} />
                      <Button disabled={busy || !bulkMotivo.trim()} onClick={confirmBulk}>Confirmar atribución de {preview.candidatos}</Button>
                      <Button variant="ghost" disabled={busy} onClick={() => { setPreview(null); setBulkMotivo(""); }}>Cancelar</Button>
                    </div>
                  ) : <Button variant="ghost" disabled={busy} onClick={() => setPreview(null)}>Cerrar</Button>}
                </div>
              )}
            </div>
          ) : null}

          <table style={tableStyle}>
            <thead><tr>{canCoordinate && open ? <th style={thStyle}></th> : null}<th style={thStyle}>Paquete</th><th style={thStyle}>Cliente</th><th style={thStyle}>Ingresó</th></tr></thead>
            <tbody>
              {sinList.map((x) => (
                <tr key={x.delivery_id}>
                  {canCoordinate && open ? (
                    <td style={tdStyle}><input type="checkbox" aria-label={`Elegir ${code(x)}`} checked={selected.has(x.delivery_id)} onChange={() => setSelected((p) => { const n = new Set(p); if (n.has(x.delivery_id)) n.delete(x.delivery_id); else n.add(x.delivery_id); return n; })} /></td>
                  ) : null}
                  <td style={{ ...tdStyle, fontFamily: "monospace" }}>{code(x)}</td>
                  <td style={tdStyle}>{x.nombre_fantasia ?? "—"}</td>
                  <td style={tdStyle}><span style={smallMutedStyle}>{hhmmFull(x.arrived_at)}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
          {sinList.length < sinTotal ? (
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6 }}>
              <span style={smallMutedStyle}>Mostrando {sinList.length} de {sinTotal}</span>
              <Button variant="ghost" disabled={busy} onClick={loadMore}>Mostrar más</Button>
            </div>
          ) : null}
          {canCoordinate && open ? (
            <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
              <input style={{ ...inputStyle, flex: 1, minWidth: 220 }} placeholder="Motivo (obligatorio)" value={motivo} onChange={(e) => setMotivo(e.target.value)} disabled={busy} />
              <Button variant="secondary" disabled={busy || !selected.size || !motivo.trim()} onClick={() => act("atribuir", { delivery_ids: [...selected], motivo })}>
                Atribuir {selected.size || ""} elegidos a esta colecta
              </Button>
            </div>
          ) : null}
        </details>
      ) : null}

      {r.history.length ? (
        <details style={{ marginTop: 8 }}>
          <summary style={{ cursor: "pointer", ...smallMutedStyle }}>
            Historial de recepción ({r.history_total && r.history_total > r.history.length ? `últimos ${r.history.length} de ${r.history_total}` : r.history.length})
          </summary>
          <table style={{ ...tableStyle, marginTop: 6 }}>
            <thead><tr><th style={thStyle}>Cuándo</th><th style={thStyle}>Evento</th><th style={thStyle}>Detalle</th><th style={thStyle}>Quién</th></tr></thead>
            <tbody>
              {r.history.map((h, i) => (
                <tr key={i}>
                  <td style={tdStyle}><span style={smallMutedStyle}>{hhmmFull(h.created_at)}</span></td>
                  <td style={tdStyle}>{HISTORY_LABEL[h.decision] ?? h.decision}</td>
                  <td style={tdStyle}>
                    {h.decision === "CERRADA" ? `atribuidos ${h.recibido_observado ?? "—"} / declarado ${h.declared_count_observado ?? "—"} ` : null}
                    {h.delivery_id ? `#${h.delivery_id} ` : null}
                    {h.decision === "RECHAZO_ESCANEO" ? (REJECT_LABEL[h.observacion ?? ""] ?? h.observacion) : h.observacion}
                  </td>
                  <td style={tdStyle}>{h.actor}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </div>
  );
}
