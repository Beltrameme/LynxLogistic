// Detalle de un cliente (Store) dentro de Liquidaciones > Clientes: lista
// de envíos de la semana WYN actual con su estado OPERATIVO real (nunca
// "Valorizado" — eso es un estado del proceso financiero de Lynx, no del
// envío) y edición financiera manual: Turbo, ×2 Doble y Precio manual. El
// override nunca destruye el cálculo automático: la UI conserva CALCULADO
// y FINAL como conceptos separados. Mismo patrón de overlay que
// EnvioLegacyDetailModal.tsx.
import React, { useEffect, useMemo, useState } from "react";
import Card from "../ui/Card";
import Button from "../ui/Button";
import Input from "../ui/Input";
import { authFetch } from "../../lib/authFetch";
import { downloadAuthenticatedFile } from "../../lib/downloadFile";
import { useAuth } from "../../context/AuthContext";
import OverrideEditModal, { DeliveryDetail } from "./OverrideEditModal";
import EnvioLegacyDetailModal from "../envios/EnvioLegacyDetailModal";

type ClienteSummary = {
  deliveries: number;
  pricedDeliveries: number;
  unresolvedDeliveries: number;
  subtotalBeforeDiscount: number;
  discountAmount: number;
  discount: number;
  total: number; // "Total liquidación": subtotal - descuento, SIN cobranzas
  // Cobranzas (ver informe "Nueva respuesta LightData"): dinero del Seller
  // cobrado en la entrega — SIEMPRE resta de la liquidación. Si supera el
  // total, el neto pasa a mostrarse como "Monto a rendir" (nunca negativo).
  cobranzaTotal: number;
  settleType: "TOTAL_A_PAGAR" | "MONTO_A_RENDIR";
  netAmount: number;
};

type ClienteDetailResponse = {
  ok: boolean;
  // readOnly (ver informe "Sprint Final — Cierre semanal", Parte 4): true
  // en una semana ya CERRADA — misma pantalla, mismos datos, pero sin
  // ningún botón de edición. El backend es la autoridad real (bloquea el
  // override igual aunque alguien fuerce el request); esto es solo para no
  // mostrar un botón que el server va a rechazar.
  period: { fromDisplay: string; toDisplay: string; readOnly?: boolean };
  store: { id: number; name: string | null };
  summary: ClienteSummary;
  deliveries: DeliveryDetail[];
};

type Props = {
  open: boolean;
  storeId: number | string | null;
  storeName: string | null;
  token: string | null;
  onClose: () => void;
  // ausente = semana abierta actual; con valor, abre esa semana histórica
  // (ver informe "Sprint Final — Cierre semanal", Parte 3/4).
  periodKey?: string | null;
  // Se llama después de guardar/quitar un override, para que la pantalla
  // que lista todos los clientes también refresque su total — sin recargar
  // toda la aplicación, solo un re-fetch del resumen.
  onOverrideChanged?: () => void;
};

const overlayStyle: React.CSSProperties = { position: "fixed", inset: 0, zIndex: 120, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" };
const backdropStyle: React.CSSProperties = { position: "absolute", inset: 0, background: "rgba(0,0,0,0.65)" };
const shellStyle: React.CSSProperties = { position: "relative", width: "100%", maxWidth: "min(96vw, 1600px)", maxHeight: "90vh", overflow: "hidden" };
const headerStyle: React.CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "18px 20px", borderBottom: "1px solid var(--border)" };
const titleStyle: React.CSSProperties = { margin: 0, fontSize: "18px", fontWeight: 700, color: "var(--text-primary)" };
const subtitleStyle: React.CSSProperties = { margin: "4px 0 0 0", fontSize: "13px", color: "var(--text-secondary)" };
const bodyStyle: React.CSSProperties = { padding: "20px", maxHeight: "76vh", overflowY: "auto", display: "flex", flexDirection: "column", gap: "14px" };
const stateStyle: React.CSSProperties = { padding: "24px 0", color: "var(--text-secondary)", fontSize: "14px", textAlign: "center" };
// A partir de 1180px (mismo breakpoint que ya usa el resto de la app, ver
// Deliveries.tsx/HomeAdmin.tsx/etc.) la tabla fluye libre sin scroll
// horizontal, porque el modal ya tiene ancho de sobra (shellStyle =
// min(96vw, 1600px)); por debajo de eso, overflow-x: auto queda como
// fallback para no romper pantallas angostas.
const tableWrapStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: "14px" };
const tableStyle: React.CSSProperties = { width: "100%", borderCollapse: "collapse" };
const thStyle: React.CSSProperties = { textAlign: "left", padding: "10px", color: "var(--text-secondary)", fontSize: "12px", fontWeight: 700, borderBottom: "1px solid var(--border)", whiteSpace: "nowrap", background: "rgba(255,255,255,0.02)" };
const tdStyle: React.CSSProperties = { padding: "8px 10px", color: "var(--text-primary)", fontSize: "13px", borderBottom: "1px solid var(--border)", whiteSpace: "nowrap" };
const badgeStyle = (color: string): React.CSSProperties => ({ display: "inline-block", padding: "2px 9px", borderRadius: "999px", fontSize: "11px", fontWeight: 700, border: `1px solid ${color}`, color, marginRight: "4px" });
const editButtonStyle: React.CSSProperties = { background: "transparent", border: "1px solid var(--border)", borderRadius: "8px", width: "28px", height: "28px", cursor: "pointer", fontSize: "13px", color: "var(--text-secondary)" };
const searchFieldStyle: React.CSSProperties = { maxWidth: "360px" };
const summaryCardStyle: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: "14px", padding: "14px 18px", display: "flex", flexDirection: "column", gap: "6px", maxWidth: "360px" };
const summaryRowStyle: React.CSSProperties = { display: "flex", justifyContent: "space-between", fontSize: "13px", color: "var(--text-secondary)" };
const summaryDividerStyle: React.CSSProperties = { borderTop: "1px solid var(--border)", margin: "4px 0" };
const summaryTotalRowStyle: React.CSSProperties = { display: "flex", justifyContent: "space-between", fontSize: "16px", fontWeight: 700, color: "var(--text-primary)" };

function money(n: number | null): string {
  if (n === null || n === undefined) return "—";
  return `$${n.toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Badges de excepción: ausencia de badge = cálculo normal, nunca se rotula "NORMAL".
function ExceptionBadges({ d }: { d: DeliveryDetail }) {
  return (
    <>
      {d.is_turbo && <span style={badgeStyle(d.turbo_source === "MANUAL" ? "#c99a1f" : "#1f7ac9")}>⚡ Turbo</span>}
      {d.is_double && <span style={badgeStyle("#1f9c7a")}>×2 Doble</span>}
      {d.manual_price !== null && <span style={badgeStyle("#8a3fd1")}>✏️ Manual</span>}
      {d.has_cobranza_override && <span style={badgeStyle("#2f8f5b")}>💰 Cobranza editada</span>}
    </>
  );
}

// Subtotal / Descuento (si existe) / Total liquidación / Cobranzas (si
// existen) / TOTAL A PAGAR o MONTO A RENDIR — ver informe "Nueva respuesta
// LightData". Nunca se muestra un monto negativo: cuando las cobranzas
// superan la liquidación, la etiqueta cambia a "Monto a rendir".
function SummaryBlock({ summary }: { summary: ClienteSummary }) {
  const isRendir = summary.settleType === "MONTO_A_RENDIR";
  return (
    <div style={summaryCardStyle}>
      {summary.discount > 0 && (
        <>
          <div style={summaryRowStyle}><span>Subtotal</span><span>{money(summary.subtotalBeforeDiscount)}</span></div>
          <div style={summaryRowStyle}><span>Descuento</span><span>-{money(summary.discountAmount)}</span></div>
        </>
      )}
      <div style={summaryRowStyle}><span>Total liquidación</span><span>{money(summary.total)}</span></div>
      {summary.cobranzaTotal > 0 && (
        <div style={summaryRowStyle}><span>Cobranzas</span><span>-{money(summary.cobranzaTotal)}</span></div>
      )}
      <div style={summaryDividerStyle} />
      <div style={summaryTotalRowStyle}>
        <span>{isRendir ? "Monto a rendir" : "Total a pagar"}</span>
        <span>{money(summary.netAmount)}</span>
      </div>
    </div>
  );
}

// Chip clickeable Pendientes (ver auditoría "Alejo 30/09" punto 7): cuenta
// SIEMPRE summary.unresolvedDeliveries (idéntica definición que ya usa el
// backend, pricing_status !== "PRICED") — nunca cuenta localmente para no
// tener dos fuentes de "pendiente". Sin pendientes queda deshabilitado, sin
// quitar la señal visual de que ya está todo resuelto.
function PendientesChip({ count, active, onToggle }: { count: number; active: boolean; onToggle: () => void }) {
  if (count === 0) {
    return <span style={{ ...badgeStyle("#2f8f5b"), opacity: 0.75 }}>🟢 Sin pendientes</span>;
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      style={{
        ...badgeStyle("#c99a1f"),
        cursor: "pointer",
        background: active ? "rgba(201, 154, 31, 0.22)" : "transparent",
        fontFamily: "inherit",
      }}
      title={active ? "Mostrando solo pendientes — click para ver todos" : "Mostrar solo pendientes"}
    >
      🟠 {count} pendiente{count === 1 ? "" : "s"}{active ? " · filtrando" : ""}
    </button>
  );
}

export default function ClienteDetailModal({ open, storeId, storeName, token, onClose, periodKey = null, onOverrideChanged }: Props) {
  // Corregir importes, ajustes y premios piden liquidaciones.ajustar (el
  // servidor también): con solo «ver», el detalle es de consulta.
  const { permissions } = useAuth();
  const puedeAjustar = !!permissions?.includes("liquidaciones.ajustar");
  const [data, setData] = useState<ClienteDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [editing, setEditing] = useState<DeliveryDetail | null>(null);
  // Modal sobre modal (ver "LYNX — FASE 3: Modal reutilizable"): abre
  // EnvioLegacyDetailModal (General/Historial) sin tocar ni perder
  // search/pendientesOnly/data de este modal padre -- estado separado.
  const [historyTarget, setHistoryTarget] = useState<number | string | null>(null);
  const [search, setSearch] = useState("");
  // Filtro Pendientes (ver auditoría "Alejo 30/09" + pedido de UX): misma
  // definición que YA usa el backend (pricing_status !== "PRICED",
  // summary.unresolvedDeliveries) — nunca una definición nueva. Se combina
  // con el buscador por AND, nunca lo reemplaza.
  const [pendientesOnly, setPendientesOnly] = useState(false);
  const periodSuffix = periodKey ? `?period=${encodeURIComponent(periodKey)}` : "";
  const readOnly = data?.period?.readOnly === true;

  useEffect(() => {
    if (!open || storeId === null || !token) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setSearch("");
    setPendientesOnly(false);

    authFetch(`/v1/liquidaciones/clientes/${storeId}${periodSuffix}`, { token })
      .then(async (res) => {
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || payload?.ok === false) throw new Error(payload?.error || "Error al cargar el detalle del cliente");
        if (!cancelled) setData(payload);
      })
      .catch((e: any) => {
        if (!cancelled) setError(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, storeId, token, periodSuffix]);

  // Buscador dentro del detalle (ver auditoría final UX): extendido a
  // localidad/CP/Driver — mismo criterio client-side de siempre, los
  // envíos del cliente ya están todos cargados en memoria, sin endpoint
  // nuevo.
  const filteredDeliveries = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    let base = data.deliveries;
    if (pendientesOnly) base = base.filter((d) => d.pricing_status !== "PRICED");
    if (!q) return base;
    return base.filter(
      (d) =>
        (d.tracking || "").toLowerCase().includes(q) ||
        (d.direccion || "").toLowerCase().includes(q) ||
        (d.destinatario || "").toLowerCase().includes(q) ||
        (d.localidad || "").toLowerCase().includes(q) ||
        (d.cp || "").toLowerCase().includes(q) ||
        (d.driver_name || d.cadete || "").toLowerCase().includes(q)
    );
  }, [data, search, pendientesOnly]);

  if (!open) return null;

  const handleDownload = async () => {
    if (storeId === null) return;
    setDownloading(true);
    try {
      await downloadAuthenticatedFile(
        `/v1/liquidaciones/clientes/${storeId}/export${periodSuffix}`,
        token,
        `liquidacion_${storeName || "cliente"}.xlsx`
      );
    } catch (e: any) {
      alert(e.message || "No se pudo descargar el Excel del cliente.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div style={overlayStyle}>
      <div style={backdropStyle} onClick={onClose} />
      <div style={shellStyle}>
        <Card padding="0" style={{ display: "flex", flexDirection: "column" }}>
          <div style={headerStyle}>
            <div>
              <h2 style={titleStyle}>{data?.store?.name || storeName || "Tienda"}</h2>
              {data && (
                <p style={subtitleStyle}>
                  {data.period.fromDisplay} → {data.period.toDisplay} · {data.deliveries.length} envío(s) ·{" "}
                  {data.summary.settleType === "MONTO_A_RENDIR" ? "Monto a rendir" : "Total a pagar"} {money(data.summary.netAmount)}
                  {readOnly && <span style={badgeStyle("#c99a1f")}> Semana cerrada · Solo lectura</span>}
                </p>
              )}
            </div>
            <div style={{ display: "flex", gap: "8px" }}>
              <Button variant="secondary" onClick={handleDownload} disabled={downloading || !data}>
                {downloading ? "Generando…" : "Descargar Excel"}
              </Button>
              <Button variant="secondary" onClick={onClose}>Cerrar</Button>
            </div>
          </div>

          <div style={bodyStyle}>
            {loading && <div style={stateStyle}>Cargando…</div>}
            {!loading && error && <div style={{ ...stateStyle, color: "var(--danger, #d1242f)" }}>{error}</div>}
            {!loading && !error && data && data.deliveries.length === 0 && (
              <div style={stateStyle}>
                {periodKey ? "Sin envíos para este cliente en esta semana." : "Sin envíos para este cliente en la semana actual."}
              </div>
            )}
            {!loading && !error && data && data.deliveries.length > 0 && (
              <>
                <SummaryBlock summary={data.summary} />
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <div style={searchFieldStyle}>
                    <Input
                      placeholder="Buscar por tracking, destinatario, dirección, localidad, CP o Driver..."
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                  <PendientesChip
                    count={data.summary.unresolvedDeliveries}
                    active={pendientesOnly}
                    onToggle={() => setPendientesOnly((v) => !v)}
                  />
                </div>
                {filteredDeliveries.length === 0 ? (
                  <div style={stateStyle}>Ningún envío coincide con la búsqueda.</div>
                ) : (
                  <div className="liq-wide-table-wrap" style={tableWrapStyle}>
                    <table style={tableStyle}>
                      <thead>
                        <tr>
                          <th style={thStyle}>Tracking</th>
                          <th style={thStyle}>Destinatario</th>
                          <th style={thStyle}>Dirección</th>
                          <th style={thStyle}>CP</th>
                          <th style={thStyle}>Localidad</th>
                          <th style={thStyle}>Estado</th>
                          <th style={thStyle}>Driver</th>
                          <th style={thStyle}>Tarifa</th>
                          <th style={thStyle}>Calculado</th>
                          <th style={thStyle}>Final</th>
                          <th style={thStyle}>Cobranza</th>
                          <th style={thStyle}></th>
                          {!readOnly && puedeAjustar && <th style={thStyle}></th>}
                        </tr>
                      </thead>
                      <tbody>
                        {filteredDeliveries.map((d) => {
                          const pending = d.final_price === null;
                          return (
                            <tr
                              key={String(d.lightdata_id)}
                              style={{ cursor: "pointer" }}
                              title={pending ? d.pricing_reason || undefined : d.override_observation || undefined}
                              onClick={() => setHistoryTarget(d.lightdata_id)}
                            >
                              <td style={tdStyle}>{d.tracking || "—"}</td>
                              <td style={tdStyle}>{d.destinatario || "Sin informar"}</td>
                              <td style={tdStyle}>{d.direccion || "Sin informar"}</td>
                              <td style={tdStyle}>
                                {d.cp ? d.cp : <span style={{ color: "var(--danger, #d1242f)" }} title="CP ausente — revisar Dirección/Localidad">Sin CP</span>}
                              </td>
                              <td style={tdStyle}>{d.localidad || "—"}</td>
                              <td style={tdStyle}>{d.estado || "—"}</td>
                              <td style={tdStyle}>{d.driver_name || d.cadete || "—"}</td>
                              <td style={tdStyle}>{d.tariff_name || "—"}</td>
                              <td style={tdStyle}>{money(d.calculated_price)}</td>
                              <td style={tdStyle}>
                                {pending ? <span style={{ color: "var(--danger, #d1242f)" }}>Pendiente</span> : money(d.final_price)}
                              </td>
                              <td style={tdStyle}>{money(d.cobranza ?? null)}</td>
                              <td style={tdStyle}>
                                <ExceptionBadges d={d} />
                              </td>
                              {!readOnly && puedeAjustar && (
                                <td style={tdStyle}>
                                  <button
                                    type="button"
                                    style={editButtonStyle}
                                    title="Editar precio / Turbo / Doble"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setEditing(d);
                                    }}
                                  >
                                    ✎
                                  </button>
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>
        </Card>
      </div>

      <OverrideEditModal
        open={editing !== null}
        entityLabel={`Tienda: ${data?.store?.name || storeName || "—"}`}
        token={token}
        delivery={editing}
        overrideUrl={`/v1/liquidaciones/clientes/${storeId}/envios/${editing?.lightdata_id}/override`}
        onClose={() => setEditing(null)}
        onSaved={(detail) => {
          setData(detail);
          setEditing(null);
          onOverrideChanged?.();
        }}
      />

      <EnvioLegacyDetailModal
        open={historyTarget !== null}
        lightdataId={historyTarget}
        token={token}
        onClose={() => setHistoryTarget(null)}
      />

      <style>
        {`
          .liq-wide-table-wrap {
            overflow-x: visible;
          }

          @media (max-width: 1180px) {
            .liq-wide-table-wrap {
              overflow-x: auto;
            }
          }
        `}
      </style>
    </div>
  );
}
