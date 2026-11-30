// Colectas en vivo · corrección guiada de una declaración (coordinación).
//
// No saltea ninguna regla: con la conciliación decidida o la recepción
// finalizada, el backend no cambia la cantidad sin deshacer antes esa
// decisión. Este modal muestra el impacto y pide cada paso EXPLÍCITO (anular,
// reabrir, volver a aprobar); el backend los ejecuta todos en una transacción
// (POST …/declaracion/corregir). Nada se reescribe: cada paso queda en su
// historial con el motivo. Current no se toca.
import React, { useEffect, useState } from "react";
import Button from "../ui/Button";
import EnVivoModal from "./EnVivoModal";
import { fmtAjuste } from "./ColectaControls";

type Req = (path: string, init?: RequestInit) => Promise<any>;
export type CorregibleStop = {
  stop_id: number; store_id?: number | null; store_name?: string | null;
  declared_count: number | null; declared_source?: "MOBILE" | "WEB" | null; declared_by_name?: string | null;
  declarado_chofer?: number | null;
  reconciliation_status?: "PENDIENTE" | "APROBADA" | "DIFERENCIA" | "ANULADA"; reconciliation_amount?: number | null;
  reception_status?: "PENDIENTE" | "CORRECTA" | "DIFERENCIA";
};
type DeclHistory = { declared_count: number; previous_count: number | null; ajuste?: number | null; source: "MOBILE" | "WEB" | null; motivo: string | null; actor: string | null; declared_at: string; user_name: string | null };

const small: React.CSSProperties = { fontSize: 12, color: "var(--text-secondary)" };
const input: React.CSSProperties = { padding: "8px 10px", borderRadius: 10, border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)", fontSize: 14, fontFamily: "inherit" };
const box: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 14, padding: 12, marginBottom: 10 };
const when = (t: string) => new Date(t).toLocaleString("es-AR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });

export default function CorregirDeclaracionModal({ routeId, stop, req, onDone, onClose }: {
  routeId: number; stop: CorregibleStop; req: Req; onDone: () => void; onClose: () => void;
}) {
  const [count, setCount] = useState<string>(stop.declared_count === null ? "" : String(stop.declared_count));
  const [motivo, setMotivo] = useState("");
  const [anular, setAnular] = useState(false);
  const [reabrir, setReabrir] = useState(false);
  const [reaprobar, setReaprobar] = useState(false);
  const [history, setHistory] = useState<DeclHistory[] | null>(null);
  const [disponible, setDisponible] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const decided = stop.reconciliation_status === "APROBADA" || stop.reconciliation_status === "DIFERENCIA";
  const closed = stop.reception_status === "CORRECTA" || stop.reception_status === "DIFERENCIA";

  useEffect(() => {
    req(`/v2/routes/${routeId}/stops/${stop.stop_id}/declaraciones`).then((j) => setHistory(j.history ?? [])).catch(() => setHistory([]));
    // Saldo disponible SI se anula esta conciliación (el backend excluye la
    // propia parada del saldo previo): solo orienta; aprobar lo recalcula.
    req(`/v2/routes/${routeId}/stops/${stop.stop_id}/conciliacion`).then((j) => setDisponible(j.reconciliation?.current_disponible ?? null)).catch(() => setDisponible(null));
  }, [req, routeId, stop.stop_id]);

  const n = Number(count);
  const valid = count.trim() !== "" && Number.isInteger(n) && n >= 0 && n !== stop.declared_count;
  const chofer = history?.find((h) => h.source === "MOBILE")?.declared_count ?? stop.declarado_chofer ?? null;
  const alcanza = disponible === null ? null : valid && n <= disponible;
  const ready = valid && motivo.trim() !== "" && (!decided || anular) && (!closed || reabrir) && !busy && !done;

  const pasos = [
    decided && anular ? `Anular la conciliación ${stop.reconciliation_status === "APROBADA" ? `aprobada (${stop.reconciliation_amount})` : "con diferencia"}: queda en el historial como ANULADA.` : null,
    closed && reabrir ? "Reabrir la recepción: vuelve a pendiente y habrá que confirmarla de nuevo." : null,
    valid ? `Corregir la declaración de ${stop.declared_count} a ${n}.` : null,
    reaprobar ? `Volver a aprobar la conciliación por ${valid ? n : "la cantidad nueva"} (si el saldo no alcanza, no se hace nada).` : null,
  ].filter(Boolean) as string[];

  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      const j = await req(`/v2/routes/${routeId}/stops/${stop.stop_id}/declaracion/corregir`, {
        method: "POST",
        body: JSON.stringify({ count: n, expected_count: stop.declared_count, motivo: motivo.trim(), anular_conciliacion: anular, reabrir_recepcion: reabrir, reaprobar }),
      });
      setDone(`Listo: ${(j.pasos ?? []).length} paso/s registrados.`);
      onDone();
    } catch (e: any) {
      setErr(e.message);
    } finally { setBusy(false); }
  };

  return (
    <EnVivoModal title={`Corregir declaración · ${stop.store_name ?? `Tienda ${stop.store_id}`}`} onClose={onClose} width="640px" zIndex={120}>
      <div style={box}>
        <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
          <div aria-label="Declaró el chofer"><div style={small}>Declaró el chofer</div><b>{chofer ?? "—"}</b></div>
          <div><div style={small}>Vigente</div><b>{stop.declared_count ?? "—"}</b>{stop.declared_source === "WEB" ? <span style={small}> · coordinación{stop.declared_by_name ? ` (${stop.declared_by_name})` : ""}</span> : <span style={small}> · chofer</span>}</div>
          <div><div style={small}>Conciliación</div><b>{stop.reconciliation_status ?? "PENDIENTE"}</b>{stop.reconciliation_status === "APROBADA" ? <span style={small}> · {stop.reconciliation_amount}</span> : null}</div>
          <div><div style={small}>Recepción</div><b>{closed ? "Finalizada" : "Abierta"}</b></div>
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 10 }}>
        <label style={small} htmlFor="corr-count">Cantidad correcta</label>
        <input id="corr-count" style={{ ...input, width: 100 }} type="number" min={0} value={count} onChange={(e) => setCount(e.target.value)} disabled={busy || !!done} />
        <input style={{ ...input, flex: 1, minWidth: 240 }} placeholder="Motivo de la corrección (obligatorio)" value={motivo} onChange={(e) => setMotivo(e.target.value)} disabled={busy || !!done} />
      </div>
      {valid && stop.declared_count !== null ? (
        <p aria-label="Ajuste" style={{ fontSize: 13, margin: "-4px 0 10px" }}>
          Ajuste <b>{fmtAjuste(n - stop.declared_count)}</b> sobre {stop.declared_count}: la declaración vigente pasa a <b>{n}</b>. La anterior queda en el historial.
        </p>
      ) : null}

      {decided ? (
        <div style={{ ...box, borderColor: "var(--warning, #d29922)" }}>
          <p style={{ margin: "0 0 6px", fontSize: 13 }}>
            La conciliación ya se decidió. Para cambiar la cantidad hay que <b>anularla</b>. La decisión anterior no se borra: queda en el historial.
          </p>
          <label style={{ display: "block", fontSize: 13 }}>
            <input type="checkbox" checked={anular} onChange={(e) => { setAnular(e.target.checked); if (!e.target.checked) setReaprobar(false); }} disabled={busy || !!done} /> Anular la conciliación con este motivo
          </label>
          <label style={{ display: "block", fontSize: 13, marginTop: 4 }}>
            <input type="checkbox" checked={reaprobar} onChange={(e) => setReaprobar(e.target.checked)} disabled={busy || !!done || !anular || alcanza === false} /> Volver a aprobarla con la cantidad nueva
            {disponible !== null ? <span style={small}> · disponible en Current para esta parada: {disponible}{alcanza === false ? " (no alcanza: queda pendiente para decidir aparte)" : ""}</span> : null}
          </label>
          <p style={{ ...small, margin: "6px 0 0" }}>
            Si lo que pasó es que aparecieron envíos nuevos en Current después de conciliar y la cantidad original era correcta, esto no es una corrección: corresponde una conciliación adicional (todavía no disponible).
          </p>
        </div>
      ) : null}
      {closed ? (
        <div style={{ ...box, borderColor: "var(--warning, #d29922)" }}>
          <label style={{ fontSize: 13 }}>
            <input type="checkbox" checked={reabrir} onChange={(e) => setReabrir(e.target.checked)} disabled={busy || !!done} /> La recepción está finalizada: reabrirla con este motivo (habrá que confirmarla de nuevo)
          </label>
        </div>
      ) : null}

      {pasos.length ? (
        <div style={box} aria-label="Pasos que se van a registrar">
          <div style={small}>Se registra, todo junto o nada:</div>
          <ol style={{ margin: "6px 0 0", paddingLeft: 20, fontSize: 13 }}>{pasos.map((p) => <li key={p}>{p}</li>)}</ol>
        </div>
      ) : null}

      {err ? <div style={{ color: "var(--danger)", fontSize: 13, marginBottom: 8 }}>{err}</div> : null}
      {done ? <div style={{ color: "var(--success)", fontSize: 13, marginBottom: 8 }}>{done}</div> : null}
      <div style={{ display: "flex", gap: 8 }}>
        <Button disabled={!ready} onClick={submit}>Confirmar corrección</Button>
        <Button variant="ghost" onClick={onClose}>{done ? "Cerrar" : "Cancelar"}</Button>
      </div>

      {history && history.length ? (
        <details style={{ marginTop: 12 }} open>
          <summary style={{ cursor: "pointer", ...small }}>Historial de declaraciones ({history.length})</summary>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginTop: 6 }}>
            <thead><tr>{["Cuándo", "Cantidad", "Ajuste", "Origen", "Quién", "Motivo"].map((h) => <th key={h} style={{ textAlign: "left", ...small, padding: "4px 6px" }}>{h}</th>)}</tr></thead>
            <tbody>
              {history.map((h, i) => (
                <tr key={i}>
                  <td style={{ padding: "4px 6px" }}><span style={small}>{when(h.declared_at)}</span></td>
                  <td style={{ padding: "4px 6px" }}><b>{h.declared_count}</b></td>
                  <td style={{ padding: "4px 6px" }}>{fmtAjuste(h.ajuste) ? <><b>{fmtAjuste(h.ajuste)}</b> <span style={small}>sobre {h.previous_count}</span></> : <span style={small}>inicial</span>}</td>
                  <td style={{ padding: "4px 6px" }}>{h.source === "WEB" ? "Coordinación" : h.source === "MOBILE" ? "Chofer" : "—"}</td>
                  <td style={{ padding: "4px 6px" }}>{h.user_name ?? h.actor ?? "—"}</td>
                  <td style={{ padding: "4px 6px" }}>{h.motivo ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </EnVivoModal>
  );
}
