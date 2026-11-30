import React, { useEffect, useState } from "react";
import { useParams } from "react-router-dom";

import { ThemeToggle } from "../components/ui/ThemeToggle";
import Card from "../components/ui/Card";
import { useIsMobileViewport } from "../hooks/useIsMobileViewport";

// Fase 6 (Tracking público) -- única página de toda la app sin login y sin
// ProtectedRoute. La abre el destinatario de un envío desde el enlace que
// le compartió el vendedor (Perfectto u otro integrador), nunca alguien
// con sesión en Lynx. Nunca pide credenciales ni redirige a /.

type PublicStatus =
  | "READY_TO_PRINT" | "TO_PICKUP" | "PICKED_UP" | "ASSIGNED"
  | "OUT_FOR_DELIVERY" | "FAILED_ATTEMPT" | "DELIVERED" | "CANCELLED";

type TimelineEntry = { public_status: PublicStatus; event_type: string | null; occurred_at: string };

type PromiseJson = {
  available: boolean;
  service_code: string | null;
  pickup?: { estimated_date: string } | null;
  delivery_commitment?: { date: string; window_from: string | null; window_to: string | null; deadline_at: string | null } | null;
};

type TrackingResponse = {
  ok: boolean;
  tracking?: {
    lynx_code: string;
    service_code: string | null;
    public_status: PublicStatus;
    delivered_at: string | null;
    last_updated_at: string;
    timeline: TimelineEntry[];
    promise: PromiseJson | null;
  };
  error?: string;
};

const STATUS_LABEL: Record<PublicStatus, string> = {
  READY_TO_PRINT: "Pedido recibido",
  TO_PICKUP: "Listo para retirar",
  PICKED_UP: "Retirado por Lynx",
  ASSIGNED: "Asignado a reparto",
  OUT_FOR_DELIVERY: "En camino",
  FAILED_ATTEMPT: "Intento de entrega sin éxito",
  DELIVERED: "Entregado",
  CANCELLED: "Cancelado",
};

const SERVICE_LABEL: Record<string, string> = {
  STANDARD: "Envío estándar", TURBO: "Turbo", SAME_DAY: "Mismo día", NEXT_DAY: "Día siguiente",
};

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

const pageStyle: React.CSSProperties = {
  minHeight: "100vh",
  background:
    "radial-gradient(circle at top left, rgba(198,165,106,0.14), transparent 30%), radial-gradient(circle at bottom right, rgba(201,107,99,0.08), transparent 24%), var(--background)",
  color: "var(--text-primary)",
  display: "flex",
  justifyContent: "center",
  padding: "88px 20px 40px",
  position: "relative",
};

const toggleWrapperStyle: React.CSSProperties = { position: "absolute", top: "20px", right: "20px", zIndex: 10 };

const containerStyle: React.CSSProperties = { width: "100%", maxWidth: "560px" };

const brandRowStyle: React.CSSProperties = { display: "flex", alignItems: "center", gap: "12px", marginBottom: "24px" };

const logoBoxStyle: React.CSSProperties = {
  width: "44px", height: "44px", borderRadius: "var(--radius-md)", display: "flex",
  alignItems: "center", justifyContent: "center", background: "var(--primary-soft)",
  border: "1px solid var(--border)", color: "var(--primary)", fontWeight: 800, fontSize: "15px",
};

const statusBadgeStyle = (variant: "default" | "success" | "warning" | "danger"): React.CSSProperties => {
  const palette: Record<string, { bg: string; fg: string }> = {
    default: { bg: "rgba(198,165,106,0.14)", fg: "var(--primary)" },
    success: { bg: "rgba(76,175,80,0.14)", fg: "#4caf50" },
    warning: { bg: "rgba(201,107,99,0.14)", fg: "#c96b63" },
    danger: { bg: "rgba(201,107,99,0.20)", fg: "#c96b63" },
  };
  const c = palette[variant];
  return {
    display: "inline-flex", alignItems: "center", padding: "6px 14px", borderRadius: "999px",
    background: c.bg, color: c.fg, fontWeight: 700, fontSize: "14px",
  };
};

function variantFor(status: PublicStatus): "default" | "success" | "warning" | "danger" {
  if (status === "DELIVERED") return "success";
  if (status === "FAILED_ATTEMPT" || status === "CANCELLED") return "danger";
  if (status === "OUT_FOR_DELIVERY" || status === "ASSIGNED") return "warning";
  return "default";
}

const timelineItemStyle: React.CSSProperties = {
  display: "flex", gap: "12px", padding: "10px 0", borderBottom: "1px solid var(--border)",
};

const dotStyle: React.CSSProperties = {
  width: "10px", height: "10px", borderRadius: "50%", background: "var(--primary)",
  marginTop: "6px", flexShrink: 0,
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: "13px", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase",
  color: "var(--text-secondary)", margin: "28px 0 12px 0",
};

const PublicTracking = () => {
  const { token } = useParams<{ token: string }>();
  const isMobile = useIsMobileViewport();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<TrackingResponse["tracking"] | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [serverError, setServerError] = useState(false);

  // Sin react-helmet en este proyecto -- un <meta name="robots"> imperativo
  // alcanza para esta única página pública que no debe indexarse (el
  // backend ya manda X-Robots-Tag: noindex en la respuesta de la API, esto
  // cubre el HTML servido por el propio frontend).
  useEffect(() => {
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    return () => { document.head.removeChild(meta); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setNotFound(false);
      setServerError(false);
      try {
        const response = await fetch(`${process.env.REACT_APP_BASE_URL}/v2/public/tracking/${token}`);
        const json: TrackingResponse = await response.json();
        if (cancelled) return;
        if (response.status === 404) { setNotFound(true); return; }
        if (!response.ok || !json.tracking) { setServerError(true); return; }
        setData(json.tracking);
      } catch {
        if (!cancelled) setServerError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [token]);

  const brand = (
    <div style={brandRowStyle}>
      <div style={logoBoxStyle}>LX</div>
      <div style={{ fontSize: "16px", fontWeight: 700 }}>Lynx</div>
    </div>
  );

  return (
    <div style={pageStyle}>
      <div style={toggleWrapperStyle}>
        <ThemeToggle />
      </div>
      <div style={containerStyle}>
        {brand}
        <Card padding={isMobile ? "20px" : "32px"}>
          {loading ? (
            <p style={{ color: "var(--text-secondary)" }}>Buscando tu envío…</p>
          ) : notFound ? (
            <>
              <h2 style={{ marginTop: 0 }}>No encontramos ese seguimiento</h2>
              <p style={{ color: "var(--text-secondary)" }}>
                El enlace puede estar vencido o no ser válido. Si el problema persiste, contactá a quien te lo envió.
              </p>
            </>
          ) : serverError ? (
            <>
              <h2 style={{ marginTop: 0 }}>No pudimos cargar el seguimiento</h2>
              <p style={{ color: "var(--text-secondary)" }}>Probá de nuevo en unos minutos.</p>
            </>
          ) : data ? (
            <>
              <div style={{ fontSize: "13px", color: "var(--text-secondary)", marginBottom: "6px" }}>
                Seguimiento {data.lynx_code}
                {data.service_code ? ` · ${SERVICE_LABEL[data.service_code] ?? data.service_code}` : ""}
              </div>
              <div style={statusBadgeStyle(variantFor(data.public_status))}>
                {STATUS_LABEL[data.public_status] ?? data.public_status}
              </div>
              <div style={{ fontSize: "13px", color: "var(--text-secondary)", marginTop: "10px" }}>
                Última actualización: {fmtDate(data.last_updated_at)}
              </div>

              {data.public_status === "DELIVERED" && data.delivered_at ? (
                <div style={{ marginTop: "8px", fontSize: "14px" }}>Entregado el {fmtDate(data.delivered_at)}.</div>
              ) : null}
              {data.public_status === "FAILED_ATTEMPT" ? (
                <div style={{ marginTop: "8px", fontSize: "14px", color: "var(--text-secondary)" }}>
                  Intentamos entregarlo y no fue posible. Vamos a reintentar.
                </div>
              ) : null}

              {data.promise?.available && data.promise.pickup ? (
                <div style={{ marginTop: "14px", fontSize: "14px" }}>
                  Retiro estimado: {data.promise.pickup.estimated_date}
                </div>
              ) : null}
              {data.promise?.available && data.promise.delivery_commitment ? (
                <div style={{ marginTop: "14px", fontSize: "14px" }}>
                  Entrega comprometida: {data.promise.delivery_commitment.date}
                  {data.promise.delivery_commitment.window_from && data.promise.delivery_commitment.window_to
                    ? ` de ${data.promise.delivery_commitment.window_from} a ${data.promise.delivery_commitment.window_to}`
                    : ""}
                </div>
              ) : null}

              {data.timeline.length > 1 ? (
                <>
                  <div style={sectionTitleStyle}>Historial</div>
                  {data.timeline.map((e, i) => (
                    <div style={timelineItemStyle} key={i}>
                      <div style={dotStyle} />
                      <div>
                        <div style={{ fontWeight: 600, fontSize: "14px" }}>
                          {STATUS_LABEL[e.public_status] ?? e.public_status}
                        </div>
                        <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>{fmtDate(e.occurred_at)}</div>
                      </div>
                    </div>
                  ))}
                </>
              ) : null}
            </>
          ) : null}
        </Card>
        <div style={{ textAlign: "center", marginTop: "18px", fontSize: "12px", color: "var(--text-secondary)" }}>
          Lynx Platform
        </div>
      </div>
    </div>
  );
};

export default PublicTracking;
