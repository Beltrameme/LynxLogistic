// Admin → Envíos → Estado de envíos (Etapa B).
//
// Envíos nativos (cargados por la API externa o el panel) con su estado, y el
// cambio manual de a uno o en tanda: Colectado, En camino, Entregado o
// Cancelado. Los que se operan por otro lado (Turbo, con recorrido, en
// estantería, vinculados a LightData, cerrados) se listan con el motivo y no
// se pueden elegir. Todo lo decide el servidor (manualStateService.js); esta
// pantalla solo lo muestra.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import Input from "../components/ui/Input";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";
import DeliveryTrackingModal from "../components/deliveries/DeliveryTrackingModal";
import OpsHistoryPanel from "../components/admin/delivery/OpsHistoryPanel";
import ManualStateDialog, { ManualTarget, OPS_LABEL, TARGET_LABEL } from "../components/deliveries/ManualStateDialog";

type Row = {
  id: number;
  lynx_code: string | null;
  external_reference: string | null;
  nombre_fantasia: string | null;
  nombre_destinatario: string | null;
  localidad: string | null;
  postal_code: string | null;
  origin: "api" | "panel";
  fecha_wynflex: string | null;
  ops_status: string;
  ops_status_at: string | null;
  public_status: string;
  cobranza: number;
  linked: boolean;
  lightdata_id: string | null;
  lightdata_estado: string | null;
  blocked: string | null;
  allowed_targets: ManualTarget[];
};

type StoreOption = { id: number; nombre_fantasia: string };

type Filters = {
  dateFrom: string;
  dateTo: string;
  storeId: string;
  opsStatus: string;
  origin: string;
  manageable: string;
  q: string;
};

const EMPTY: Filters = { dateFrom: "", dateTo: "", storeId: "", opsStatus: "", origin: "", manageable: "", q: "" };
const TARGETS: ManualTarget[] = ["COLLECTED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED"];

const titleStyle: React.CSSProperties = { margin: 0, fontSize: "28px", fontWeight: 800, color: "var(--text-primary)", letterSpacing: "-0.02em" };
const gridStyle: React.CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "14px" };
const labelTextStyle: React.CSSProperties = { display: "block", fontSize: "12px", fontWeight: 700, marginBottom: "8px", color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.08em" };
const selectStyle: React.CSSProperties = { width: "100%", minHeight: "46px", padding: "0 14px", borderRadius: "16px", border: "1px solid var(--border)", outline: "none", background: "var(--surface)", color: "var(--text-primary)", fontSize: "14px" };
const tableWrapStyle: React.CSSProperties = { overflowX: "auto", border: "1px solid var(--border)", borderRadius: "18px", background: "var(--surface)" };
const thStyle: React.CSSProperties = { textAlign: "left", padding: "12px 10px", color: "var(--text-secondary)", fontSize: "12px", fontWeight: 700, borderBottom: "1px solid var(--border)", background: "var(--surface-alt)", whiteSpace: "nowrap", textTransform: "uppercase", letterSpacing: "0.06em" };
const tdStyle: React.CSSProperties = { padding: "10px 10px", color: "var(--text-primary)", fontSize: "14px", borderBottom: "1px solid var(--border)", verticalAlign: "middle", whiteSpace: "nowrap" };
const linkStyle: React.CSSProperties = { background: "none", border: "none", padding: 0, color: "var(--text-primary)", fontSize: "13px", fontWeight: 700, textDecoration: "underline", cursor: "pointer" };
const pillStyle: React.CSSProperties = { padding: "3px 10px", borderRadius: "999px", fontSize: "12px", fontWeight: 700, border: "1px solid var(--border)", color: "var(--text-primary)" };

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "block", width: "100%" }}>
      <span style={labelTextStyle}>{label}</span>
      {children}
    </label>
  );
}

function buildQuery(f: Filters): string {
  const p = new URLSearchParams();
  if (f.dateFrom) p.set("date_from", f.dateFrom);
  if (f.dateTo) p.set("date_to", f.dateTo);
  if (f.storeId) p.set("store_id", f.storeId);
  if (f.opsStatus) p.set("ops_status", f.opsStatus);
  if (f.origin) p.set("origin", f.origin);
  if (f.manageable) p.set("manageable", f.manageable);
  if (f.q.trim()) p.set("q", f.q.trim());
  const qs = p.toString();
  return qs ? `?${qs}` : "";
}

const fecha = (v: string | null) => {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" });
};

const EstadoEnvios = () => {
  const { token } = useAuth();
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [stores, setStores] = useState<StoreOption[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [target, setTarget] = useState<ManualTarget>("COLLECTED");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialogIds, setDialogIds] = useState<number[] | null>(null);
  const [dialogTarget, setDialogTarget] = useState<ManualTarget>("COLLECTED");
  const [historyRow, setHistoryRow] = useState<Row | null>(null);
  const [trackingRow, setTrackingRow] = useState<Row | null>(null);
  const [unlinkRow, setUnlinkRow] = useState<Row | null>(null);
  const [unlinkReason, setUnlinkReason] = useState("");
  const [unlinking, setUnlinking] = useState(false);
  const [unlinkError, setUnlinkError] = useState<string | null>(null);

  const confirmUnlink = async () => {
    if (!unlinkRow) return;
    setUnlinking(true);
    setUnlinkError(null);
    try {
      const res = await authFetch("/v2/deliveries/states/unlink", {
        token,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: unlinkRow.id, reason: unlinkReason.trim() }),
      });
      const json = await res.json().catch(() => ({} as any));
      if (!res.ok || json?.ok === false) throw new Error(json?.error || `Error ${res.status}`);
      setNotice(`${unlinkRow.lynx_code ?? `#${unlinkRow.id}`} quedó desvinculado de LightData: ahora se puede cambiar desde acá.`);
      setUnlinkRow(null);
      load(applied);
    } catch (err) {
      setUnlinkError(err instanceof Error ? err.message : "No se pudo desvincular");
    } finally {
      setUnlinking(false);
    }
  };

  useEffect(() => {
    authFetch("/v2/deliveries/options", { token })
      .then((r) => r.json())
      .then((j) => {
        const list = (j?.stores ?? []) as any[];
        setStores(list.map((s) => ({ id: Number(s.id), nombre_fantasia: String(s.nombre_fantasia ?? `Tienda ${s.id}`) })).filter((s) => Number.isInteger(s.id)));
      })
      .catch(() => setStores([]));
  }, [token]);

  const load = useCallback(
    async (f: Filters) => {
      setLoading(true);
      setError(null);
      try {
        const res = await authFetch(`/v2/deliveries/states${buildQuery(f)}`, { token });
        const json = await res.json().catch(() => ({} as any));
        if (!res.ok || json?.ok === false) throw new Error(json?.error || `Error ${res.status}`);
        setRows(Array.isArray(json.deliveries) ? json.deliveries : []);
        setTruncated(!!json.truncated);
        setSelected(new Set());
      } catch (err) {
        setError(err instanceof Error ? err.message : "No se pudo cargar el listado");
        setRows([]);
      } finally {
        setLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    load(EMPTY);
  }, [load]);

  const selectable = useMemo(() => rows.filter((r) => !r.blocked), [rows]);
  const allSelected = selectable.length > 0 && selectable.every((r) => selected.has(r.id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(selectable.map((r) => r.id)));
  const toggle = (id: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const openDialog = (ids: number[], to: ManualTarget) => {
    setNotice(null);
    setDialogTarget(to);
    setDialogIds(ids);
  };

  const storeOptions = useMemo(() => [...stores].sort((a, b) => a.nombre_fantasia.localeCompare(b.nombre_fantasia)), [stores]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <div>
        <h1 style={titleStyle}>Estado de envíos</h1>
        <p style={{ margin: "6px 0 0", color: "var(--text-secondary)", fontSize: "14px" }}>
          Envíos cargados por la API o el panel. Los que se mueven solos (LightData, recorridos, depósito, Turbo) aparecen con el motivo y no se pueden cambiar acá.
        </p>
      </div>

      <Card>
        <div style={gridStyle}>
          <Field label="Fecha desde">
            <input type="date" value={draft.dateFrom} onChange={(e) => setDraft((f) => ({ ...f, dateFrom: e.target.value }))} style={selectStyle} />
          </Field>
          <Field label="Fecha hasta">
            <input type="date" value={draft.dateTo} onChange={(e) => setDraft((f) => ({ ...f, dateTo: e.target.value }))} style={selectStyle} />
          </Field>
          <Field label="Tienda">
            <select value={draft.storeId} onChange={(e) => setDraft((f) => ({ ...f, storeId: e.target.value }))} style={selectStyle}>
              <option value="">Todas</option>
              {storeOptions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.nombre_fantasia}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Estado">
            <select value={draft.opsStatus} onChange={(e) => setDraft((f) => ({ ...f, opsStatus: e.target.value }))} style={selectStyle}>
              <option value="">Todos</option>
              {Object.entries(OPS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Origen">
            <select value={draft.origin} onChange={(e) => setDraft((f) => ({ ...f, origin: e.target.value }))} style={selectStyle}>
              <option value="">Todos</option>
              <option value="api">API</option>
              <option value="panel">Panel</option>
            </select>
          </Field>
          <Field label="Se puede cambiar">
            <select value={draft.manageable} onChange={(e) => setDraft((f) => ({ ...f, manageable: e.target.value }))} style={selectStyle}>
              <option value="">Todos</option>
              <option value="true">Sí</option>
              <option value="false">No</option>
            </select>
          </Field>
          <Field label="Buscar">
            <Input value={draft.q} onChange={(e) => setDraft((f) => ({ ...f, q: e.target.value }))} placeholder="Id, código LP, referencia o destinatario" />
          </Field>
        </div>
        <div style={{ display: "flex", gap: "12px", marginTop: "16px" }}>
          <Button onClick={() => { setApplied(draft); load(draft); }} disabled={loading}>
            Filtrar
          </Button>
          <Button variant="secondary" onClick={() => { setDraft(EMPTY); setApplied(EMPTY); load(EMPTY); }} disabled={loading}>
            Limpiar filtros
          </Button>
        </div>
      </Card>

      {error ? (
        <Card style={{ borderColor: "var(--danger)" }}>
          <span style={{ color: "var(--danger)" }}>{error}</span>
        </Card>
      ) : null}
      {notice ? (
        <Card>
          <span style={{ color: "var(--text-primary)" }}>{notice}</span>
        </Card>
      ) : null}

      <Card padding="0">
        <div style={tableWrapStyle}>
          <table style={{ width: "100%", borderCollapse: "separate", borderSpacing: 0 }}>
            <thead>
              <tr>
                <th style={thStyle}>
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={!selectable.length} aria-label="Elegir todos los que se pueden cambiar" />
                </th>
                <th style={thStyle}>Envío</th>
                <th style={thStyle}>Alta</th>
                <th style={thStyle}>Tienda</th>
                <th style={thStyle}>Origen</th>
                <th style={thStyle}>Destinatario</th>
                <th style={thStyle}>Estado</th>
                <th style={thStyle}>Cambiar</th>
                <th style={thStyle}></th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td style={tdStyle} colSpan={9}>Cargando...</td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td style={tdStyle} colSpan={9}>Sin envíos para estos filtros.</td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.id} style={r.blocked ? { opacity: 0.75 } : undefined}>
                    <td style={tdStyle}>
                      <input type="checkbox" checked={selected.has(r.id)} disabled={!!r.blocked} onChange={() => toggle(r.id)} aria-label={`Elegir ${r.lynx_code ?? r.id}`} />
                    </td>
                    <td style={tdStyle}>
                      <div style={{ fontWeight: 700 }}>{r.lynx_code ?? `#${r.id}`}</div>
                      <div style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
                        #{r.id}
                        {r.external_reference ? ` · ${r.external_reference}` : ""}
                      </div>
                    </td>
                    <td style={tdStyle}>{fecha(r.fecha_wynflex)}</td>
                    <td style={tdStyle}>{r.nombre_fantasia ?? "—"}</td>
                    <td style={tdStyle}>{r.origin === "api" ? "API" : "Panel"}</td>
                    <td style={tdStyle}>
                      <div>{r.nombre_destinatario ?? "—"}</div>
                      <div style={{ color: "var(--text-secondary)", fontSize: "12px" }}>{[r.localidad, r.postal_code].filter(Boolean).join(" · ")}</div>
                    </td>
                    <td style={tdStyle}>
                      <span style={pillStyle}>{OPS_LABEL[r.ops_status] ?? r.ops_status}</span>
                      <div style={{ color: "var(--text-secondary)", fontSize: "12px", marginTop: "4px" }}>{fecha(r.ops_status_at)}</div>
                    </td>
                    <td style={{ ...tdStyle, whiteSpace: "normal", width: "220px", maxWidth: "240px" }}>
                      {r.blocked ? (
                        <>
                          <span style={{ color: "var(--text-secondary)", fontSize: "13px" }}>{r.blocked}</span>
                          {r.linked ? (
                            <div style={{ marginTop: "4px" }}>
                              <button
                                type="button"
                                style={linkStyle}
                                onClick={() => {
                                  setUnlinkReason("");
                                  setUnlinkError(null);
                                  setUnlinkRow(r);
                                }}
                              >
                                Desvincular
                              </button>
                            </div>
                          ) : null}
                        </>
                      ) : (
                        <select
                          value=""
                          onChange={(e) => e.target.value && openDialog([r.id], e.target.value as ManualTarget)}
                          style={{ ...selectStyle, minHeight: "38px", borderRadius: "12px", fontSize: "13px" }}
                          aria-label={`Cambiar estado de ${r.lynx_code ?? r.id}`}
                        >
                          <option value="">Cambiar a…</option>
                          {r.allowed_targets.map((t) => (
                            <option key={t} value={t}>
                              {TARGET_LABEL[t]}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td style={tdStyle}>
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px" }}>
                        <button type="button" onClick={() => setHistoryRow(r)} style={linkStyle}>Historial</button>
                        <button type="button" onClick={() => setTrackingRow(r)} style={linkStyle}>Seguimiento</button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {truncated ? (
          <p style={{ margin: 0, padding: "12px 16px", color: "var(--text-secondary)", fontSize: "13px" }}>
            Se muestran los 500 más recientes: acotá con los filtros para ver el resto.
          </p>
        ) : null}
      </Card>

      <Card>
        <div style={{ display: "flex", alignItems: "center", gap: "16px", flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, color: "var(--text-primary)" }}>Elegidos: {selected.size}</span>
          <div style={{ minWidth: "180px" }}>
            <select value={target} onChange={(e) => setTarget(e.target.value as ManualTarget)} style={selectStyle} aria-label="Estado de destino">
              {TARGETS.map((t) => (
                <option key={t} value={t}>
                  {TARGET_LABEL[t]}
                </option>
              ))}
            </select>
          </div>
          <Button onClick={() => openDialog(Array.from(selected), target)} disabled={!selected.size}>
            Cambiar estado…
          </Button>
        </div>
      </Card>

      {dialogIds ? (
        <ManualStateDialog
          ids={dialogIds}
          to={dialogTarget}
          token={token}
          onClose={() => setDialogIds(null)}
          onDone={(summary) => {
            setNotice(summary);
            load(applied);
          }}
        />
      ) : null}

      {historyRow ? (
        <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px", background: "rgba(0,0,0,0.65)" }}>
          <div style={{ position: "absolute", inset: 0 }} onClick={() => setHistoryRow(null)} />
          <Card style={{ position: "relative", width: "100%", maxWidth: "620px", maxHeight: "85vh", overflowY: "auto" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "14px" }}>
              <h2 style={{ margin: 0, color: "var(--text-primary)", fontSize: "20px" }}>Historial · {historyRow.lynx_code ?? `#${historyRow.id}`}</h2>
              <Button variant="ghost" onClick={() => setHistoryRow(null)}>Cerrar</Button>
            </div>
            <OpsHistoryPanel deliveryId={historyRow.id} token={token} />
          </Card>
        </div>
      ) : null}

      {unlinkRow ? (
        <div role="dialog" aria-modal="true" style={{ position: "fixed", inset: 0, zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px", background: "rgba(0,0,0,0.65)" }}>
          <div style={{ position: "absolute", inset: 0 }} onClick={() => !unlinking && setUnlinkRow(null)} />
          <Card style={{ position: "relative", width: "100%", maxWidth: "520px" }}>
            <h2 style={{ margin: "0 0 6px", color: "var(--text-primary)", fontSize: "20px" }}>
              Desvincular {unlinkRow.lynx_code ?? `#${unlinkRow.id}`} de LightData {unlinkRow.lightdata_id ?? ""}
            </h2>
            <p style={{ margin: "0 0 14px", color: "var(--text-secondary)", fontSize: "14px" }}>
              Desde ahora el estado deja de copiarse de LightData y el envío se cambia desde esta pantalla. El vínculo no se vuelve a armar solo.
              {unlinkRow.lightdata_estado ? ` Hoy LightData dice «${unlinkRow.lightdata_estado}».` : ""}
            </p>
            {unlinkError ? <p style={{ color: "var(--danger)", margin: "0 0 10px" }}>{unlinkError}</p> : null}
            <label style={{ display: "block" }}>
              <span style={labelTextStyle}>Motivo (obligatorio)</span>
              <textarea
                value={unlinkReason}
                onChange={(e) => setUnlinkReason(e.target.value)}
                maxLength={500}
                rows={3}
                placeholder="Ej.: el gemelo es de otro pedido del mismo cliente"
                style={{ width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: "14px", border: "1px solid var(--border)", background: "var(--surface)", color: "var(--text-primary)", fontSize: "14px", fontFamily: "inherit", resize: "vertical" }}
              />
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "16px" }}>
              <Button variant="secondary" onClick={() => setUnlinkRow(null)} disabled={unlinking}>Volver</Button>
              <Button variant="danger" onClick={confirmUnlink} disabled={unlinking || unlinkReason.trim().length < 3}>
                {unlinking ? "Desvinculando…" : "Desvincular"}
              </Button>
            </div>
          </Card>
        </div>
      ) : null}

      {trackingRow ? (
        <DeliveryTrackingModal
          deliveryId={trackingRow.id}
          title={trackingRow.lynx_code ? `Envío #${trackingRow.id} · ${trackingRow.lynx_code}` : `Envío #${trackingRow.id}`}
          token={token}
          onClose={() => setTrackingRow(null)}
        />
      ) : null}
    </div>
  );
};

export default EstadoEnvios;
