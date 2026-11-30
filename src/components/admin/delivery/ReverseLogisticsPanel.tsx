// Logística inversa del envío (Coordinador o Admin Total): pedir que el
// chofer traiga algo de vuelta, ver en qué etapa está (pedido, declarado por
// el chofer, recibido por el picker) y el historial de cambios. Pedirlo no
// significa que el chofer lo tenga: eso lo declara él al entregar.
import React, { useEffect, useRef, useState } from "react";
import { authFetch } from "../../../lib/authFetch";
import Button from "../../ui/Button";

export type ReverseKind = "CAMBIO" | "RECUPERO" | "VA_Y_VUELVE" | "OTRO";
export const REVERSE_LABEL: Record<ReverseKind, string> = { CAMBIO: "Cambio", RECUPERO: "Recupero", VA_Y_VUELVE: "Va y vuelve", OTRO: "Otro" };

type LogRow = { id: number; prev_kind: ReverseKind | null; prev_note: string | null; kind: ReverseKind | null; note: string | null; actor: string; at: string };
type Data = {
  reverse: { kind: ReverseKind | null; note: string | null; by: string | null; at: string | null };
  declared: { closure: string; return_item: string | null; outcome_at: string } | null;
  received: { closure: string; notes: string | null; created_by: string; created_at: string } | null;
  to_verify: boolean;
  log: LogRow[];
};

const fecha = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
const tipo = (k: string | null) => (k ? REVERSE_LABEL[k as ReverseKind] ?? k : "sin pedido");

const boxStyle: React.CSSProperties = { gridColumn: "1 / -1", border: "1px solid var(--border)", borderRadius: "16px", background: "var(--surface-alt)", padding: "14px" };
const labelStyle: React.CSSProperties = { fontSize: "12px", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: "6px" };
const mutedStyle: React.CSSProperties = { color: "var(--text-secondary)", fontSize: "13px" };
const inputStyle: React.CSSProperties = { padding: "8px 10px", borderRadius: "10px", border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text-primary)" };

async function call(path: string, token: string | null, init?: { method: string; body: unknown }) {
  const r = await authFetch(path, { token, ...(init ? { method: init.method, body: JSON.stringify(init.body), headers: { "Content-Type": "application/json" } } : {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.ok === false) throw new Error(j?.error || `Error ${r.status}`);
  return j as Data & { changed?: boolean };
}

export default function ReverseLogisticsPanel({ deliveryId, token }: { deliveryId: number; token: string | null }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<ReverseKind | "">("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);

  const show = (d: Data) => { setData(d); setKind(d.reverse.kind ?? ""); setNote(d.reverse.note ?? ""); };

  useEffect(() => {
    let vivo = true;
    setData(null); setError(null);
    call(`/v2/deliveries/${deliveryId}/reverse-logistics`, token)
      .then((d) => { if (vivo) show(d); })
      .catch((e) => { if (vivo) setError(e instanceof Error ? e.message : String(e)); });
    return () => { vivo = false; };
  }, [deliveryId, token]);

  const save = async () => {
    if (sending.current) return;
    sending.current = true; setBusy(true); setError(null);
    try {
      show(await call(`/v2/deliveries/${deliveryId}/reverse-logistics`, token, { method: "PUT", body: { kind: kind || null, note: kind ? note.trim() || null : null } }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { sending.current = false; setBusy(false); }
  };

  const closed = !!data?.received;
  const dirty = !!data && ((kind || null) !== data.reverse.kind || (kind ? note.trim() || null : null) !== (data.reverse.note ?? null));

  return (
    <div style={boxStyle}>
      <div style={labelStyle}>Logística inversa</div>
      {error ? <div style={{ color: "var(--danger)", marginBottom: "6px" }}>{error}</div> : null}
      {!data && !error ? <div style={mutedStyle}>Cargando…</div> : null}
      {data ? (
        <>
          <div style={{ display: "grid", gap: "4px", marginBottom: "10px" }}>
            <div>Pedido por coordinación: <strong>{tipo(data.reverse.kind)}</strong>{data.reverse.note ? ` · ${data.reverse.note}` : ""}
              {data.reverse.by ? <span style={mutedStyle}> ({data.reverse.by}, {fecha(data.reverse.at)})</span> : null}</div>
            <div>Retirado (declarado por el chofer): {data.declared ? <strong>{tipo(data.declared.closure)}{data.declared.return_item ? ` · ${data.declared.return_item}` : ""}</strong> : <span style={mutedStyle}>no declarado</span>}</div>
            <div>Recibido por el picker: {data.received ? <strong>{tipo(data.received.closure)} · {data.received.created_by}, {fecha(data.received.created_at)}</strong> : <span style={mutedStyle}>no</span>}</div>
            {data.to_verify ? <div style={{ color: "var(--warning, #d29922)", fontWeight: 600 }}>A verificar: se entregó y el chofer no declaró haberlo retirado.</div> : null}
          </div>
          {closed ? (
            <div style={mutedStyle}>Ya se recibió en el Baúl: el pedido no se modifica.</div>
          ) : (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <select aria-label="Tipo de logística inversa" style={inputStyle} value={kind} onChange={(e) => setKind(e.target.value as ReverseKind | "")}>
                <option value="">Sin logística inversa</option>
                {(Object.keys(REVERSE_LABEL) as ReverseKind[]).map((k) => <option key={k} value={k}>{REVERSE_LABEL[k]}</option>)}
              </select>
              <input aria-label="Observación de logística inversa" style={{ ...inputStyle, flex: "1 1 220px" }} maxLength={500} disabled={!kind}
                placeholder="Qué tiene que traer (ej. remera talle M)" value={kind ? note : ""} onChange={(e) => setNote(e.target.value)} />
              <Button variant="secondary" disabled={busy || !dirty} onClick={save}>Guardar</Button>
            </div>
          )}
          {data.log.length ? (
            <details style={{ marginTop: "10px" }}>
              <summary style={mutedStyle}>Historial ({data.log.length})</summary>
              {data.log.map((l) => (
                <div key={l.id} style={{ ...mutedStyle, padding: "4px 0" }}>
                  {fecha(l.at)} · {l.actor}: {tipo(l.prev_kind)} → <strong>{tipo(l.kind)}</strong>{l.note ? ` · ${l.note}` : ""}
                </div>
              ))}
            </details>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
