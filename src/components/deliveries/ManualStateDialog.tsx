// Diálogo de Estado de envíos (Etapa B): muestra qué le pasaría a cada envío
// elegido (POST /v2/deliveries/states/preview, no escribe nada), pide el
// motivo y recién ahí aplica (POST /v2/deliveries/states/transition). El
// servidor vuelve a validar cada envío al aplicar: lo de acá es solo para
// que quien confirma sepa qué va a pasar.
import React, { useEffect, useState } from "react";
import Card from "../ui/Card";
import Button from "../ui/Button";
import { authFetch } from "../../lib/authFetch";

export type ManualTarget = "COLLECTED" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED";

export const TARGET_LABEL: Record<ManualTarget, string> = {
  COLLECTED: "Colectado",
  OUT_FOR_DELIVERY: "En camino",
  DELIVERED: "Entregado",
  CANCELLED: "Cancelado",
};

export const OPS_LABEL: Record<string, string> = {
  ENTERED: "Creado",
  COLLECTED: "Colectado",
  ARRIVED_WAREHOUSE: "En depósito",
  SHELVED: "En estantería",
  ASSIGNED_TO_ROUTE: "Asignado",
  OUT_FOR_DELIVERY: "En camino",
  DELIVERED: "Entregado",
  NOT_DELIVERED: "Sin entregar",
  CANCELLED: "Cancelado",
};

type PreviewItem = { id: number; lynx_code: string | null; from: string | null; steps: string[]; blocked: string | null };
type Result = { id: number; result: "applied" | "skipped" | "error"; reason?: string; steps: string[] };

type Props = {
  ids: number[];
  to: ManualTarget;
  token: string | null;
  onClose: () => void;
  onDone: (summary: string) => void;
};

const listStyle: React.CSSProperties = {
  maxHeight: "260px",
  overflowY: "auto",
  border: "1px solid var(--border)",
  borderRadius: "14px",
  background: "var(--surface-alt)",
};
const itemStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(110px, auto) minmax(0, 1fr)",
  gap: "10px",
  padding: "8px 12px",
  borderTop: "1px solid var(--border)",
  fontSize: "13px",
};

async function readJson(res: Response) {
  const json = await res.json().catch(() => ({} as any));
  if (!res.ok || json?.ok === false) throw new Error(json?.error || `Error ${res.status}`);
  return json;
}

const path = (from: string | null, steps: string[]) =>
  [from, ...steps].filter(Boolean).map((s) => OPS_LABEL[s as string] ?? s).join(" → ");

export default function ManualStateDialog({ ids, to, token, onClose, onDone }: Props) {
  const [items, setItems] = useState<PreviewItem[] | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [results, setResults] = useState<Result[] | null>(null);

  useEffect(() => {
    let vivo = true;
    authFetch("/v2/deliveries/states/preview", {
      token,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, to }),
    })
      .then(readJson)
      .then((j) => vivo && setItems(j.items))
      .catch((e) => vivo && setError(e.message));
    return () => {
      vivo = false;
    };
  }, [ids, to, token]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const applicable = items?.filter((i) => !i.blocked) ?? [];
  const blocked = items?.filter((i) => i.blocked) ?? [];
  const irreversible = to === "DELIVERED" || to === "CANCELLED";
  const canConfirm = applicable.length > 0 && reason.trim().length >= 3 && !saving && !results;

  const confirm = async () => {
    setSaving(true);
    setError(null);
    try {
      const j = await readJson(
        await authFetch("/v2/deliveries/states/transition", {
          token,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: applicable.map((i) => i.id), to, reason: reason.trim() }),
        })
      );
      setResults(j.results);
      const partes = [`${j.applied} cambiados a ${TARGET_LABEL[to]}`];
      if (j.skipped) partes.push(`${j.skipped} salteados`);
      if (j.errors) partes.push(`${j.errors} con error`);
      onDone(partes.join(", ") + ".");
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo aplicar el cambio");
    } finally {
      setSaving(false);
    }
  };

  const failed = results?.filter((r) => r.result !== "applied") ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      style={{ position: "fixed", inset: 0, zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px", background: "rgba(0,0,0,0.65)" }}
    >
      <div style={{ position: "absolute", inset: 0 }} onClick={() => !saving && onClose()} />
      <Card style={{ position: "relative", width: "100%", maxWidth: "620px", maxHeight: "88vh", overflowY: "auto" }}>
        <h2 style={{ margin: "0 0 6px", color: "var(--text-primary)", fontSize: "20px" }}>
          Pasar a «{TARGET_LABEL[to]}»
        </h2>
        <p style={{ margin: "0 0 16px", color: "var(--text-secondary)", fontSize: "14px" }}>
          Cada paso queda en el historial del envío con tu usuario y el motivo, y se avisa a la tienda.
        </p>

        {error ? <p style={{ color: "var(--danger)", margin: "0 0 12px" }}>{error}</p> : null}
        {!items && !error ? <p style={{ color: "var(--text-secondary)" }}>Calculando…</p> : null}

        {items && !results ? (
          <>
            <div style={{ fontWeight: 700, color: "var(--text-primary)", marginBottom: "8px" }}>
              Se van a cambiar {applicable.length} de {items.length}
            </div>
            {applicable.length ? (
              <div style={listStyle}>
                {applicable.map((i) => (
                  <div key={i.id} style={itemStyle}>
                    <span style={{ fontWeight: 700 }}>{i.lynx_code ?? `#${i.id}`}</span>
                    <span style={{ color: "var(--text-secondary)" }}>{path(i.from, i.steps)}</span>
                  </div>
                ))}
              </div>
            ) : null}

            {blocked.length ? (
              <>
                <div style={{ fontWeight: 700, color: "var(--text-primary)", margin: "16px 0 8px" }}>
                  No se tocan ({blocked.length})
                </div>
                <div style={listStyle}>
                  {blocked.map((i) => (
                    <div key={i.id} style={itemStyle}>
                      <span style={{ fontWeight: 700 }}>{i.lynx_code ?? `#${i.id}`}</span>
                      <span style={{ color: "var(--text-secondary)" }}>{i.blocked}</span>
                    </div>
                  ))}
                </div>
              </>
            ) : null}

            {applicable.length ? (
              <label style={{ display: "block", marginTop: "16px" }}>
                <span style={{ display: "block", fontSize: "12px", fontWeight: 700, marginBottom: "8px", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                  Motivo (obligatorio)
                </span>
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={500}
                  rows={3}
                  placeholder="Ej.: la tienda avisó por teléfono que el comprador lo canceló"
                  style={{ width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: "14px", border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text-primary)", fontSize: "14px", fontFamily: "inherit", resize: "vertical" }}
                />
              </label>
            ) : null}

            {irreversible && applicable.length ? (
              <p style={{ margin: "12px 0 0", padding: "10px 12px", borderRadius: "12px", border: "1px solid var(--danger)", color: "var(--danger)", fontSize: "13px" }}>
                «{TARGET_LABEL[to]}» no tiene vuelta atrás: después no se puede mover a otro estado.
              </p>
            ) : null}
          </>
        ) : null}

        {results ? (
          <div style={{ color: "var(--text-primary)" }}>
            <p style={{ margin: "0 0 10px", fontWeight: 700 }}>
              Listo: {results.length - failed.length} cambiados{failed.length ? `, ${failed.length} sin cambiar` : ""}.
            </p>
            {failed.length ? (
              <div style={listStyle}>
                {failed.map((r) => (
                  <div key={r.id} style={itemStyle}>
                    <span style={{ fontWeight: 700 }}>#{r.id}</span>
                    <span style={{ color: "var(--text-secondary)" }}>{r.reason}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "18px", flexWrap: "wrap" }}>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {results ? "Cerrar" : "Volver"}
          </Button>
          {!results ? (
            <Button variant={irreversible ? "danger" : "primary"} onClick={confirm} disabled={!canConfirm}>
              {saving ? "Aplicando…" : `Confirmar ${applicable.length ? `(${applicable.length})` : ""}`}
            </Button>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
