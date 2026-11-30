// Código Lynx, QR, etiqueta y link público de seguimiento de un envío NATIVO.
// Reutilizable: detalle de Envíos del panel (Deliveries.tsx) y pantalla de
// etiquetas del vendedor (EtiquetasImpresion.tsx, vía DeliveryTrackingModal).
//
// Consultar, ver la etiqueta, imprimirla o descargarla desde acá NO escribe
// nada (ni impresa, ni estado, ni token). La única escritura es "Habilitar
// seguimiento" en un nativo histórico sin token: POST explícito, idempotente,
// que nunca regenera un token existente.
//
// Un envío que no es nativo (Mercado Libre, LightData) no muestra el panel.
import React, { useCallback, useEffect, useState } from "react";
import Button from "../ui/Button";
import type { PackageLabel } from "../../lib/packageLabel";
import { LABEL_PRINT_FORMATS, LabelPrintFormat } from "../../lib/labelPrint";
import {
  DeliveryTrackingInfo,
  PUBLIC_STATUS_LABEL,
  TrackingRequestError,
  copyText,
  downloadLabel,
  enableDeliveryTracking,
  fetchDeliveryTracking,
  fetchLabelPreview,
  printLabel,
  svgDataUri,
} from "../../lib/deliveryTracking";

const boxStyle: React.CSSProperties = {
  gridColumn: "1 / -1",
  border: "1px solid var(--border)",
  borderRadius: "16px",
  background: "var(--surface-alt)",
  padding: "14px",
  display: "flex",
  flexDirection: "column",
  gap: "12px",
};
const labelStyle: React.CSSProperties = {
  fontSize: "12px",
  color: "var(--text-secondary)",
  textTransform: "uppercase",
  letterSpacing: "0.04em",
};
const mutedStyle: React.CSSProperties = { color: "var(--text-secondary)", fontSize: "13px" };
const rowStyle: React.CSSProperties = { display: "flex", gap: "16px", alignItems: "flex-start", flexWrap: "wrap" };
const actionsStyle: React.CSSProperties = { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" };
const selectStyle: React.CSSProperties = {
  padding: "8px 10px",
  borderRadius: "10px",
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--text-primary)",
};
const urlStyle: React.CSSProperties = {
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: "12px",
  wordBreak: "break-all",
  padding: "8px 10px",
  borderRadius: "10px",
  border: "1px solid var(--border)",
  background: "var(--surface)",
  color: "var(--text-primary)",
};

type Props = {
  deliveryId: number;
  token: string | null;
  // En el detalle de Envíos un no nativo simplemente no muestra el panel; en
  // un modal dedicado (Impresión de etiquetas) se explica por qué no hay nada.
  explainNotNative?: boolean;
};

export default function DeliveryTrackingPanel({ deliveryId, token, explainNotNative = false }: Props) {
  const [info, setInfo] = useState<DeliveryTrackingInfo | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState<PackageLabel | null>(null);
  const [labelLoading, setLabelLoading] = useState(false);
  const [format, setFormat] = useState<LabelPrintFormat>("100x150");
  const [enabling, setEnabling] = useState(false);

  useEffect(() => {
    let vivo = true;
    setInfo(null);
    setHidden(false);
    setError(null);
    setNotice(null);
    setLabel(null);
    fetchDeliveryTracking(deliveryId, token)
      .then((data) => {
        if (vivo) setInfo(data);
      })
      .catch((err) => {
        if (!vivo) return;
        if (err instanceof TrackingRequestError && err.code === "NOT_NATIVE") setHidden(true);
        else setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      vivo = false;
    };
  }, [deliveryId, token]);

  // La etiqueta se pide recién cuando hace falta (ver/imprimir/descargar).
  const ensureLabel = useCallback(async (): Promise<PackageLabel> => {
    if (label) return label;
    setLabelLoading(true);
    try {
      const l = await fetchLabelPreview(deliveryId, token);
      setLabel(l);
      return l;
    } finally {
      setLabelLoading(false);
    }
  }, [deliveryId, token, label]);

  const run = async (fn: () => Promise<void> | void) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEnable = () =>
    run(async () => {
      if (!window.confirm("Se va a habilitar el seguimiento público de este envío (se crea su link, una sola vez). ¿Continuar?")) return;
      setEnabling(true);
      try {
        const data = await enableDeliveryTracking(deliveryId, token);
        setInfo(data);
        setLabel(null);
        setNotice("Seguimiento habilitado.");
      } finally {
        setEnabling(false);
      }
    });

  if (hidden) {
    if (!explainNotNative) return null;
    return (
      <div style={boxStyle}>
        <div style={labelStyle}>Etiqueta y seguimiento</div>
        <div style={mutedStyle}>
          Este envío no es nativo de Lynx (viene de Mercado Libre u otro proveedor): no tiene etiqueta Lynx ni seguimiento público propios.
        </div>
      </div>
    );
  }

  return (
    <div style={boxStyle} data-testid="delivery-tracking-panel">
      <div style={labelStyle}>Etiqueta y seguimiento</div>

      {error ? <div style={{ color: "var(--danger)" }}>{error}</div> : null}
      {notice ? <div style={{ color: "var(--success, #16a34a)" }}>{notice}</div> : null}
      {!info && !error ? <div style={mutedStyle}>Cargando…</div> : null}

      {info ? (
        <>
          <div style={rowStyle}>
            {info.qr_svg ? (
              <img
                src={svgDataUri(info.qr_svg)}
                alt={`QR ${info.qr_payload ?? ""}`}
                width={120}
                height={120}
                style={{ background: "#fff", borderRadius: "8px", padding: "4px" }}
              />
            ) : null}
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 }}>
              <div style={{ fontSize: "22px", fontWeight: 800, color: "var(--text-primary)", letterSpacing: "0.02em" }}>
                {info.lynx_code ?? "Sin código Lynx"}
              </div>
              {info.qr_payload ? <div style={mutedStyle}>QR: {info.qr_payload}</div> : null}
              <div style={mutedStyle}>
                Estado público: <b style={{ color: "var(--text-primary)" }}>{PUBLIC_STATUS_LABEL[info.public_status] ?? info.public_status}</b>
              </div>
              <div style={mutedStyle}>
                Origen: {info.origin === "api" ? "API" : "WebApp"}
                {info.external_reference ? ` · Ref. externa ${info.external_reference}` : ""}
              </div>
            </div>
          </div>

          {info.lynx_code ? (
            <div style={actionsStyle}>
              <select value={format} onChange={(e) => setFormat(e.target.value as LabelPrintFormat)} style={selectStyle} aria-label="Formato de etiqueta">
                {LABEL_PRINT_FORMATS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
              <Button variant="secondary" disabled={labelLoading} onClick={() => run(async () => { await ensureLabel(); })}>
                {labelLoading ? "Cargando…" : "Ver etiqueta"}
              </Button>
              <Button variant="secondary" disabled={labelLoading} onClick={() => run(async () => printLabel(await ensureLabel(), format))}>
                Imprimir
              </Button>
              <Button variant="secondary" disabled={labelLoading} onClick={() => run(async () => downloadLabel(await ensureLabel(), format))}>
                Descargar
              </Button>
            </div>
          ) : null}

          {label ? (
            <img
              src={svgDataUri(label.svgs?.[0] ?? label.svg)}
              alt={`Etiqueta ${label.code}`}
              style={{ width: "100%", maxWidth: "260px", background: "#fff", borderRadius: "8px", border: "1px solid var(--border)" }}
            />
          ) : null}

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={labelStyle}>Seguimiento público</div>
            {info.tracking_url ? (
              <>
                <div style={urlStyle}>{info.tracking_url}</div>
                <div style={actionsStyle}>
                  <Button
                    variant="secondary"
                    onClick={() =>
                      run(async () => {
                        await copyText(info.tracking_url as string);
                        setNotice("Link copiado.");
                      })
                    }
                  >
                    Copiar link
                  </Button>
                  <Button variant="secondary" onClick={() => window.open(info.tracking_url as string, "_blank", "noopener,noreferrer")}>
                    Abrir seguimiento
                  </Button>
                </div>
              </>
            ) : !info.tracking_enabled ? (
              <div style={actionsStyle}>
                <span style={mutedStyle}>Este envío todavía no tiene seguimiento público.</span>
                <Button onClick={handleEnable} disabled={enabling}>
                  {enabling ? "Habilitando…" : "Habilitar seguimiento"}
                </Button>
              </div>
            ) : (
              <span style={{ ...mutedStyle, color: "var(--warning, #d29922)" }}>
                El seguimiento existe, pero la URL pública no está configurada en el servidor (PUBLIC_TRACKING_BASE_URL).
              </span>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
