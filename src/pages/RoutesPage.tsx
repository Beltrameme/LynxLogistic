// Recorridos: armado mínimo desde el panel (PR 2). Colectas, repartos y
// turbos con sus paradas; asignación de chofer; conteo del depósito;
// horarios de corte por tienda.
//
// Mapa y ruteo simple (components/routes/RoutePlanner): al armar y en el
// detalle de un recorrido que todavía se arma, las paradas se ven en el mapa
// y se ordenan solas desde un inicio hasta un fin, o a mano desde el mapa.
//
// Chofer por zona (Sistema → Zonas → Configuración): si está prendido, el
// detalle de un reparto sugiere y preselecciona el chofer habitual de donde
// caen sus envíos (se asigna igual, con «Guardar chofer»); en modo
// borradores, además, «Armar borradores por zona» arma un reparto por chofer
// sugerido, sin asignar ni avisar.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import Input from "../components/ui/Input";
import { panelStyle, smallMutedStyle, subtitleStyle, tableStyle, tdStyle, thStyle, titleStyle } from "../components/ui/pageStyles";
import { useAuth } from "../context/AuthContext";
import { useDriverHomes } from "../hooks/useDriverHomes";
import { useFlash } from "../hooks/useFlash";
import { driverName } from "../lib/driverName";
import { requestJson } from "../lib/requestJson";
import RoutePlanner, { orderByKeys, PlannerHome, PlannerItem, STALE_ORDER_MSG, toPlannerHome } from "../components/routes/RoutePlanner";
import { turboOrderError } from "../lib/routeOrder";
import type { StreetRouting } from "../lib/streetRouting";

/* ===== Tipos ===== */
type RouteType = "PICKUP" | "DELIVERY" | "TURBO";
type RouteStatus = "PLANNED" | "ASSIGNED" | "LOADED" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED";

type RouteRow = {
  id: number; type: RouteType; status: RouteStatus; scheduled_date: string;
  driver_id: number | null; driver_username: string | null;
  capacity: number | null; load_expected_count: number | null; load_confirmed_count: number | null;
  stops_count: number; deliveries_count: number; started_at: string | null; completed_at: string | null;
  template_id?: number | null; template_name?: string | null; departure_time?: string | null;
  confirmation_state?: "ACCEPTED" | "DECLINED" | "PENDING" | "OVERDUE" | null;
};
type StopDelivery = { delivery_id: number; store_id?: number | null; tracking: string | number | null; nombre_destinatario: string | null; direccion: string | null; codigo_postal: string | null; ops_status: string; outcome: string | null; outcome_at: string | null; loaded_at?: string | null; loaded_by?: string | null; load_warehouse_name?: string | null };
type Stop = {
  id: number; sequence: number; type: "PICKUP" | "DELIVERY"; status: string; arrived_at: string | null; completed_at: string | null; notes: string | null;
  store_id?: number | null; store_name?: string; store_address?: string; cutoff_snapshot?: string | null; window_snapshot?: number | null; collected_count?: number; store_ready_at?: string | null;
  warehouse_id?: number | null; warehouse_name?: string; warehouse_type?: "CROSSDOCK" | "DROPOFF"; latitude_snapshot?: number | null; longitude_snapshot?: number | null;
  address?: string | null; postal_code?: string | null; receiver_name?: string | null; latitude?: number | null; longitude?: number | null;
  deliveries: StopDelivery[];
};
type RouteDetail = RouteRow & { qr_token: string; notes: string | null; warehouse_id: number | null; driver: { username: string; first_name: string | null; last_name: string | null } | null; stops: Stop[] };
type Store = { id: number; nombre_fantasia: string; direccion?: string | null; codigo_postal?: string | number | null; latitude?: number | null; longitude?: number | null };
type Driver = { id: number; username: string; first_name: string | null; last_name: string | null; vehiculo: string | null };
type WarehouseOption = { id: number; name: string; type: "CROSSDOCK" | "DROPOFF"; address: string | null; latitude: number | null; longitude: number | null; active: boolean };
type Attachable = { id: number; tracking: string | number | null; nombre_destinatario: string | null; direccion: string | null; codigo_postal: string | null; postal_code_norm?: string | null; localidad: string | null; seller: string | null; ops_status: string; geo_status?: string; shelf_id?: number | null; shelf_code?: string | null; warehouse_id?: number | null; warehouse_name?: string | null; latitude?: number | null; longitude?: number | null };
type ShelfOption = { id: number; code: string; name: string; deliveries_count: number; unclassified: boolean };
type PendingItem = { delivery_id: number; tracking: string | number | null; nombre_destinatario: string | null; codigo_postal: string | null; ops_status: string };
type ZoneMode = "off" | "suggest" | "drafts";
type RouteOffer = { id: number; driver_id: number; driver_name: string | null; source: string; offered_by: string | null; offered_at: string; expires_at: string; response: string | null; responded_at: string | null };
type RouteDispatch = { kind: "ADMIN" | "SHELF" | "SCAN"; status: "OFFERING" | "ASSIGNED" | "EXPIRED" | "CANCELLED"; offer_expires_at: string | null } | null;
type Suggestion = { mode: ZoneMode; total: number; without_driver: number; drivers: { driver_id: number; name: string; count: number; via: string[] }[] };
type DraftsResult = { created: { route_id: number; driver: string; deliveries: number }[]; without_driver: number; total: number };

const TYPE_LABEL: Record<RouteType, string> = { PICKUP: "Colecta", DELIVERY: "Reparto", TURBO: "Turbo" };
// Cada tipo de recorrido es de un módulo y el servidor pide su permiso
// (current/routes/routes.js): acá se ofrece ver, crear y editar solo lo que
// el usuario puede.
const VIEW_KEYS: Record<RouteType, string[]> = { PICKUP: ["colectas.ver", "colectas.fijas"], DELIVERY: ["recorridos.ver"], TURBO: ["turbo.ver", "turbo.despachar"] };
const MANAGE_KEY: Record<RouteType, string> = { PICKUP: "colectas.gestionar", DELIVERY: "recorridos.gestionar", TURBO: "turbo.despachar" };
const ROUTE_TYPES = Object.keys(TYPE_LABEL) as RouteType[];
const STATUS_LABEL: Record<RouteStatus, string> = { PLANNED: "Planificado", ASSIGNED: "Asignado", LOADED: "Cargado", IN_PROGRESS: "En calle", COMPLETED: "Completado", CANCELLED: "Cancelado" };
const STOP_STATUS_LABEL: Record<string, string> = { PENDING: "Pendiente", ARRIVED: "Llegó", DONE: "Cerrada", SKIPPED: "Salteada" };
const OPS_LABEL: Record<string, string> = { ENTERED: "Ingresado", COLLECTED: "Colectado", ARRIVED_WAREHOUSE: "En planta", SHELVED: "Estanteado", ASSIGNED_TO_ROUTE: "En recorrido", OUT_FOR_DELIVERY: "En calle", DELIVERED: "Entregado", NOT_DELIVERED: "Sin entregar (con el chofer)", CANCELLED: "Cancelado" };
// Hoy en el depósito (Buenos Aires), no en UTC: después de las 21 h, UTC ya
// es mañana y los repartos y borradores salían con la fecha corrida.
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
// Con cien choferes un desplegable solo no alcanza: se filtra por nombre,
// apellido o usuario, y el usuario se muestra en cada opción (el chofer de
// prueba es «Chofer De Prueba», usuario prueba1: nadie lo encontraba).
function DriverPicker({ drivers, value, onChange, disabled }: { drivers: Driver[]; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const [q, setQ] = useState("");
  const visibles = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? drivers.filter((d) => [d.first_name, d.last_name, d.username].filter(Boolean).join(" ").toLowerCase().includes(t)) : drivers;
  }, [drivers, q]);
  const actual = drivers.find((d) => String(d.id) === value);
  const etiqueta = (d: Driver) => `${driverName(d)} · ${d.username}${d.vehiculo ? ` · ${d.vehiculo}` : ""}`;
  return (
    <div>
      <input style={{ ...selectStyle, minHeight: "36px", marginTop: "6px" }} placeholder="Buscar por nombre o usuario" value={q} onChange={(e) => setQ(e.target.value)} disabled={disabled} />
      <select style={{ ...selectStyle, marginTop: "6px" }} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
        <option value="">Sin asignar</option>
        {actual && !visibles.includes(actual) ? <option value={actual.id}>{etiqueta(actual)}</option> : null}
        {visibles.map((d) => <option key={d.id} value={d.id}>{etiqueta(d)}</option>)}
      </select>
      {q && visibles.length === 0 ? <div style={{ ...smallMutedStyle, marginTop: "4px" }}>Ningún chofer coincide.</div> : null}
    </div>
  );
}

const fmtTime = (v: string | null | undefined) => (v ? new Date(v).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" }) : "—");
// Las coordenadas pueden llegar como texto (columnas numeric de Postgres).
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

/* ===== Estilos (mismo lenguaje que Stores.tsx) ===== */
const selectStyle: React.CSSProperties = { width: "100%", minHeight: "48px", padding: "0 14px", borderRadius: "16px", border: "1px solid var(--border)", background: "var(--surface-alt)", color: "var(--text-primary)" };
const badge = (color: string): React.CSSProperties => ({ display: "inline-block", padding: "3px 10px", borderRadius: "999px", fontSize: "12px", fontWeight: 600, border: `1px solid ${color}`, color });
// La respuesta del chofer al aviso de la noche anterior (solo rondas fijas).
const CONFIRMATION: Record<string, { label: string; color: string }> = {
  ACCEPTED: { label: "Confirmó", color: "var(--success)" }, DECLINED: { label: "No puede", color: "var(--danger)" },
  PENDING: { label: "Sin confirmar", color: "var(--warning, #d29922)" }, OVERDUE: { label: "Sin confirmar · vencido", color: "var(--danger)" },
};
const statusColor: Record<RouteStatus, string> = { PLANNED: "var(--text-secondary)", ASSIGNED: "var(--warning, #d29922)", LOADED: "var(--warning, #d29922)", IN_PROGRESS: "var(--primary, #4f8cff)", COMPLETED: "var(--success)", CANCELLED: "var(--danger)" };

// `solid`: para un modal que se abre ENCIMA de otro (ofrecer, sumar paquetes,
// sobre el detalle del recorrido). La tarjeta normal es casi transparente y,
// con dos modales apilados, se leía el de abajo a través.
// Fondo opaco y sin el desenfoque de Card: con un mapa adentro, el vidrio se
// recalcula en cada cuadro al mover el mapa o cargar tiles (casi el doble de CPU).
const SOLID_CARD: React.CSSProperties = { background: "var(--background)", backdropFilter: "none", WebkitBackdropFilter: "none" };

// Mientras haya un modal abierto, la página de abajo apaga su vidrio
// (body.lynx-modal-open en index.css): bajo el velo casi no se ve, y con el
// mapa abierto cada cuadro lo volvía a calcular (medido: ~2× CPU). Contador
// porque hay modales anidados (detalle → sumar paquetes).
let openModals = 0;
function useModalOpenClass() {
  useEffect(() => {
    openModals += 1;
    document.body.classList.add("lynx-modal-open");
    return () => {
      openModals -= 1;
      if (openModals === 0) document.body.classList.remove("lynx-modal-open");
    };
  }, []);
}

function Modal({ title, onClose, children, width = "900px", solid = false }: { title: React.ReactNode; onClose: () => void; children: React.ReactNode; width?: string; solid?: boolean }) {
  useModalOpenClass();
  // Se cierra solo si el toque empezó y terminó en el velo: seleccionar texto
  // arrastrando hasta afuera también da un click en el velo.
  const pressedOverlay = useRef(false);
  return (
    <div onMouseDown={(e) => { pressedOverlay.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (pressedOverlay.current && e.target === e.currentTarget) onClose(); pressedOverlay.current = false; }} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "40px 16px", zIndex: 100, overflowY: "auto" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ width: "100%", maxWidth: width }}>
        <Card style={solid ? SOLID_CARD : undefined}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", marginBottom: "16px" }}>
            <h3 style={{ margin: 0, fontSize: "18px", color: "var(--text-primary)" }}>{title}</h3>
            <Button variant="ghost" onClick={onClose}>Cerrar</Button>
          </div>
          {children}
        </Card>
      </div>
    </div>
  );
}

/* ===== Página ===== */
export default function RoutesPage() {
  const { token, permissions } = useAuth();
  const viewable = useMemo(() => ROUTE_TYPES.filter((t) => VIEW_KEYS[t].some((k) => !!permissions?.includes(k))), [permissions]);
  const manageable = useMemo(() => ROUTE_TYPES.filter((t) => !!permissions?.includes(MANAGE_KEY[t])), [permissions]);
  const canManage = useCallback((t: RouteType) => manageable.includes(t), [manageable]);
  const [date, setDate] = useState(() => new URLSearchParams(window.location.search).get("date") || today());
  const [typeFilter, setTypeFilter] = useState<"" | RouteType>("");
  const [statusFilter, setStatusFilter] = useState<"" | RouteStatus>("");
  const [routes, setRoutes] = useState<RouteRow[]>([]);
  const [stores, setStores] = useState<Store[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [warehouses, setWarehouses] = useState<WarehouseOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, flash] = useFlash(4000);
  const [creating, setCreating] = useState(false);
  // ?recorrido=ID abre ese recorrido (lo usa el mapa de Choferes en vivo).
  const [detailId, setDetailId] = useState<number | null>(() => Number(new URLSearchParams(window.location.search).get("recorrido")) || null);
  const navigate = useNavigate();
  // Al cerrarlo se saca ?recorrido de la dirección (reemplazando, sin sumar
  // un paso al historial): si no, recargar o volver atrás lo abría de nuevo.
  const closeDetail = () => {
    setDetailId(null);
    const q = new URLSearchParams(window.location.search);
    if (!q.has("recorrido")) return;
    q.delete("recorrido");
    const search = q.toString();
    navigate({ search: search ? `?${search}` : "", hash: window.location.hash }, { replace: true });
  };
  const [zoneMode, setZoneMode] = useState<ZoneMode>("off");
  const [draftsAsk, setDraftsAsk] = useState(false);
  const [draftsBusy, setDraftsBusy] = useState(false);

  // Llama a la API y devuelve el JSON; ok:false o error HTTP se convierten en excepción con el mensaje del servidor.
  const req = useCallback((path: string, init: { method?: string; body?: unknown } = {}) => requestJson(path, { ...init, token }), [token]);

  const loadRoutes = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const q = new URLSearchParams();
      if (date) q.set("date", date);
      if (typeFilter) q.set("type", typeFilter);
      if (statusFilter) q.set("status", statusFilter);
      const json = await req(`/v2/routes?${q.toString()}`);
      setRoutes(json.routes ?? []);
    } catch (e: any) { setError(e.message); } finally { setLoading(false); }
  }, [req, date, typeFilter, statusFilter]);

  useEffect(() => { loadRoutes(); }, [loadRoutes]);
  useEffect(() => {
    (async () => {
      try {
        const [s, d, w] = await Promise.all([req("/v2/routes/stores"), req("/v2/routes/drivers"), req("/v2/warehouses")]);
        setStores((s.stores ?? []).map((x: any) => ({ id: Number(x.id), nombre_fantasia: x.nombre_fantasia ?? `Tienda ${x.id}`, direccion: x.direccion, codigo_postal: x.codigo_postal, latitude: num(x.latitude), longitude: num(x.longitude) })));
        setDrivers(d.drivers ?? []);
        setWarehouses((w.warehouses ?? []).filter((x: any) => x.active));
      } catch (e: any) { setError(e.message); }
    })();
  }, [req]);

  // Si no se puede leer la configuración de zonas, todo sigue como antes (sin sugerencias).
  useEffect(() => {
    req("/v2/zones/settings").then((r) => setZoneMode(r.settings?.driver_mode ?? "off")).catch(() => setZoneMode("off"));
  }, [req]);


  // Inicio o fin del recorrido en una dirección: el mismo buscador que Planta
  // (LocationIQ). Sin key o sin permiso, el mapa sigue sirviendo para marcarla.
  const searchAddress = useCallback(async (q: string) => {
    const j = await req(`/v2/deliveries/geo/search?${new URLSearchParams({ direccion: q }).toString()}`);
    const c = (j.candidates ?? [])[0];
    return c ? { pt: { lat: Number(c.latitude), lng: Number(c.longitude) }, label: c.displayName || c.address || q } : null;
  }, [req]);

  // Domicilios de los choferes, como opción de inicio o fin del recorrido.
  // Piden user_access o db_access: sin permiso, simplemente no se ofrecen.
  const driverHomes = useDriverHomes(token);
  const homes = useMemo<PlannerHome[]>(() => (driverHomes || []).map(toPlannerHome), [driverHomes]);

  // Ruteo por calles: Valhalla a través del servidor. Si no está configurado
  // o no responde, el mapa sigue en línea recta.
  const streetRouting = useMemo<StreetRouting>(() => ({
    matrix: (points) => req("/v2/routes/street/matrix", { method: "POST", body: { points } }),
    shape: (points) => req("/v2/routes/street/shape", { method: "POST", body: { points } }),
  }), [req]);

  const buildDrafts = async () => {
    setDraftsBusy(true); setError(null);
    try {
      const r: DraftsResult = await req("/v2/route-suggestions/drafts", { method: "POST", body: { scheduled_date: date } });
      setDraftsAsk(false);
      const list = r.created.map((c) => `#${c.route_id} ${c.driver} (${c.deliveries})`).join(", ");
      flash(
        r.created.length
          ? `Se armaron ${r.created.length} borrador(es): ${list}.${r.without_driver ? ` ${r.without_driver} envío(s) sin chofer sugerido quedaron afuera.` : ""}`
          : r.total ? `No se armó ningún borrador: ${r.without_driver} envío(s) listos, ninguno con chofer sugerido.` : "No hay envíos en las estanterías listos para salir.",
        12000
      );
      loadRoutes();
    } catch (e: any) { setError(e.message); } finally { setDraftsBusy(false); }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", gap: "16px", flexWrap: "wrap", alignItems: "flex-start" }}>
          <div>
            <h2 style={titleStyle}>Recorridos</h2>
            <p style={subtitleStyle}>Colectas en tiendas, repartos desde el depósito y turbos. Un reparto no sale hasta que el chofer confirma la misma cantidad que contó el depósito. Los horarios de corte de cada tienda se administran desde Tiendas.</p>
          </div>
          {zoneMode === "drafts" && canManage("DELIVERY") ? <Button variant="secondary" onClick={() => setDraftsAsk(true)} disabled={draftsBusy}>Armar borradores por zona</Button> : null}
        </div>
      </Card>

      {error ? <div style={{ ...panelStyle, borderColor: "var(--danger)", color: "var(--danger)" }}>{error}</div> : null}
      {notice ? <div style={{ ...panelStyle, borderColor: "var(--success)", color: "var(--success)" }}>{notice}</div> : null}
      {draftsAsk ? (
        <div style={{ ...panelStyle, borderColor: "var(--warning, #d29922)", display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between" }}>
          <span>
            Se arma un reparto por chofer sugerido, para el <b>{date}</b>, con lo que está en las estanterías y listo para salir
            («Sin clasificar» no entra). Quedan planificados, sin chofer asignado y sin avisar a nadie.
          </span>
          <span style={{ display: "flex", gap: "8px" }}>
            <Button variant="ghost" onClick={() => setDraftsAsk(false)} disabled={draftsBusy}>Cancelar</Button>
            <Button onClick={buildDrafts} disabled={draftsBusy || !date}>{draftsBusy ? "Armando…" : "Armar"}</Button>
          </span>
        </div>
      ) : null}

      <Card>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "12px", alignItems: "end", marginBottom: "16px" }}>
          <Input label="Fecha" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          <label style={{ display: "block" }}>
            <span style={{ ...smallMutedStyle, display: "block", marginBottom: "8px", fontWeight: 600 }}>Tipo</span>
            <select style={selectStyle} value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as any)}>
              <option value="">Todos</option>
              {viewable.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
            </select>
          </label>
          <label style={{ display: "block" }}>
            <span style={{ ...smallMutedStyle, display: "block", marginBottom: "8px", fontWeight: 600 }}>Estado</span>
            <select style={selectStyle} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as any)}>
              <option value="">Todos</option>
              {(Object.keys(STATUS_LABEL) as RouteStatus[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
            </select>
          </label>
          <div style={{ display: "flex", gap: "10px" }}>
            <Button variant="secondary" onClick={loadRoutes} disabled={loading}>{loading ? "Cargando…" : "Actualizar"}</Button>
            {manageable.length ? <Button onClick={() => setCreating(true)}>Nuevo recorrido</Button> : null}
          </div>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>#</th><th style={thStyle}>Tipo</th><th style={thStyle}>Fecha</th><th style={thStyle}>Estado</th>
                <th style={thStyle}>Chofer</th><th style={thStyle}>Confirmación</th><th style={thStyle}>Paradas</th><th style={thStyle}>Envíos</th><th style={thStyle}>Carga</th><th style={thStyle}></th>
              </tr>
            </thead>
            <tbody>
              {routes.length === 0 ? (
                <tr><td style={tdStyle} colSpan={10}><span style={smallMutedStyle}>No hay recorridos para esos filtros.</span></td></tr>
              ) : routes.map((r) => (
                <tr key={r.id}>
                  <td style={tdStyle}>{r.id}</td>
                  <td style={tdStyle}>{TYPE_LABEL[r.type]}{r.template_name ? <div style={smallMutedStyle}>{r.template_name} · {r.departure_time?.slice(0, 5)}</div> : null}</td>
                  <td style={tdStyle}>{r.scheduled_date?.slice(0, 10)}</td>
                  <td style={tdStyle}><span style={badge(statusColor[r.status])}>{STATUS_LABEL[r.status]}</span></td>
                  <td style={tdStyle}>{r.driver_username ?? "—"}</td>
                  <td style={tdStyle}>{r.confirmation_state ? <span style={badge(CONFIRMATION[r.confirmation_state].color)}>{CONFIRMATION[r.confirmation_state].label}</span> : <span style={smallMutedStyle}>—</span>}</td>
                  <td style={tdStyle}>{r.stops_count}</td>
                  <td style={tdStyle}>{r.deliveries_count}</td>
                  <td style={tdStyle}>{r.type === "DELIVERY" ? `${r.load_confirmed_count ?? "–"} / ${r.load_expected_count ?? "–"}` : "—"}</td>
                  <td style={tdStyle}><Button variant="secondary" onClick={() => setDetailId(r.id)}>Ver</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {creating ? (
        <CreateRouteModal types={manageable} stores={stores} warehouses={warehouses} req={req} defaultDate={date} searchAddress={searchAddress} streetRouting={streetRouting} homes={homes}
          onClose={() => setCreating(false)}
          onCreated={(id) => { setCreating(false); flash(`Recorrido #${id} creado`); loadRoutes(); setDetailId(id); }} />
      ) : null}
      {detailId !== null ? (
        <RouteDetailModal canManage={canManage} routeId={detailId} drivers={drivers} warehouses={warehouses} req={req} zoneMode={zoneMode} searchAddress={searchAddress} streetRouting={streetRouting} homes={homes} onClose={closeDetail} onChanged={loadRoutes} />
      ) : null}
    </div>
  );
}

/* ===== Alta ===== */
// uid/lat/lng: solo para el mapa y el orden; no viajan al crear.
type DraftStop = { uid: string; type: "PICKUP" | "DELIVERY"; store_id?: number; warehouse_id?: number; window_seq?: number; delivery_ids?: number[]; label: string; lat?: number | null; lng?: number | null };
// La lista de envíos muestra hasta LIST_MAX; el backend devuelve hasta
// ATTACHABLE_LIMIT (GET /v2/routes/attachable, el mismo tope por defecto).
const LIST_MAX = 200;
const ATTACHABLE_LIMIT = 300;
type SearchAddress = (q: string) => Promise<{ pt: { lat: number; lng: number }; label: string } | null>;

function CreateRouteModal({ types, stores, warehouses, req, defaultDate, searchAddress, streetRouting, homes, onClose, onCreated }: { types: RouteType[]; stores: Store[]; warehouses: WarehouseOption[]; req: (p: string, i?: any) => Promise<any>; defaultDate: string; searchAddress?: SearchAddress; streetRouting?: StreetRouting; homes?: PlannerHome[]; onClose: () => void; onCreated: (id: number) => void }) {
  const [type, setType] = useState<RouteType>(types.includes("PICKUP") ? "PICKUP" : types[0] ?? "PICKUP");
  const [date, setDate] = useState(defaultDate);
  const [capacity, setCapacity] = useState("");
  const [notes, setNotes] = useState("");
  const [stops, setStops] = useState<DraftStop[]>([]);
  const [showMap, setShowMap] = useState(false);
  const [storeId, setStoreId] = useState("");
  const [windowSeq, setWindowSeq] = useState("1");
  const crossdocks = warehouses.filter((w) => w.type === "CROSSDOCK");
  // Un Dropoff sin dirección y coordenadas puede existir, pero no sirve
  // como origen operativo de una colecta (ver informe "LYNX —
  // Multi-Warehouse, Dropoffs, Pickers y Estanterías", cierre de PR 6) --
  // se excluye acá para no ofrecerlo y que el 400 del backend sea la
  // primera noticia; el Crossdock de destino NO tiene esta restricción, el
  // flujo operativo de hoy no la necesita.
  const dropoffsTodos = warehouses.filter((w) => w.type === "DROPOFF");
  const dropoffs = dropoffsTodos.filter((w) => w.address && w.latitude != null && w.longitude != null);
  const dropoffsSinGeolocalizar = dropoffsTodos.length - dropoffs.length;
  // Destino operativo del recorrido (routes.warehouse_id): un Crossdock
  // activo, elegible, nunca hardcodeado -- con uno solo (el caso de hoy) se
  // preselecciona para no agregar un paso extra, pero el campo es real y
  // editable (ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
  // Estanterías", PR 6).
  const [destinoWarehouseId, setDestinoWarehouseId] = useState("");
  useEffect(() => {
    if (destinoWarehouseId || !crossdocks.length) return;
    if (crossdocks.length === 1) setDestinoWarehouseId(String(crossdocks[0].id));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crossdocks.length]);
  const [dropoffWarehouseId, setDropoffWarehouseId] = useState("");
  const [attachable, setAttachable] = useState<Attachable[]>([]);
  const [shelves, setShelves] = useState<ShelfOption[]>([]);
  const [shelfId, setShelfId] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [filter, setFilter] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Clave propia de cada parada en armado: no cambia al reordenar y no se
  // repite aunque se agregue dos veces la misma tienda.
  const nextUid = useRef(0);
  const [backendCapped, setBackendCapped] = useState(false);
  const uid = () => `p${++nextUid.current}`;

  useEffect(() => {
    if (type === "PICKUP") { setAttachable([]); setBackendCapped(false); return; }
    // El depósito arma el reparto mirando un estante: con estantería elegida
    // solo entra lo que está físicamente ahí.
    const q = `?type=${type}&limit=${ATTACHABLE_LIMIT}${shelfId ? `&shelf_id=${shelfId}` : ""}`;
    req(`/v2/routes/attachable${q}`).then((j) => {
      const all: Attachable[] = j.deliveries ?? [];
      // Un no entregado lo tiene un chofer: solo entra a un recorrido de ese
      // chofer, y el alta crea el recorrido sin chofer (el servidor lo rechaza
      // con HELD_BY_DRIVER y no crea nada). Se suma después, con el chofer
      // asignado, desde «Sumar paquetes».
      setAttachable(all.filter((d) => d.ops_status !== "NOT_DELIVERED"));
      // Llegó el tope: puede haber más envíos que no se listan (sigue
      // valiendo aunque después se agreguen y la lista se achique).
      setBackendCapped(all.length >= ATTACHABLE_LIMIT);
    }).catch((e) => setError(e.message));
    setPicked(new Set());
  }, [type, shelfId, req]);

  useEffect(() => {
    if (type === "PICKUP") return;
    req("/v2/warehouse/shelves").then((j) => setShelves(j.shelves ?? [])).catch(() => setShelves([]));
  }, [type, req]);

  const addPickup = () => {
    const s = stores.find((x) => x.id === Number(storeId));
    if (!s) return;
    setStops((prev) => [...prev, { uid: uid(), type: "PICKUP", store_id: s.id, window_seq: Number(windowSeq) || 1, label: `Retiro · ${s.nombre_fantasia}${Number(windowSeq) > 1 ? ` (pasada ${windowSeq})` : ""}`, lat: s.latitude, lng: s.longitude }]);
  };
  // Parada de retiro con origen Dropoff (PR 6): misma lista `stops`, mismo
  // orden editable con mover arriba/abajo -- combinarla con paradas Store en
  // cualquier orden no necesita ninguna rama nueva, addStop() ya resuelve
  // cada origen por separado del lado del servidor.
  const addDropoffStop = () => {
    const w = dropoffs.find((x) => x.id === Number(dropoffWarehouseId));
    if (!w) return;
    setStops((prev) => [...prev, { uid: uid(), type: "PICKUP", warehouse_id: w.id, label: `Retiro · ${w.name} (Dropoff)`, lat: w.latitude, lng: w.longitude }]);
  };
  // Cada envío elegido es una parada; los que comparten dirección se agrupan en una.
  const addDropoffs = (chosen: Attachable[]) => {
    const ids = new Set(chosen.map((d) => d.id));
    const byAddress = new Map<string, Attachable[]>();
    for (const d of chosen) { const k = `${(d.direccion ?? "").trim().toLowerCase()}|${d.codigo_postal ?? ""}`; byAddress.set(k, [...(byAddress.get(k) ?? []), d]); }
    setStops((prev) => [...prev, ...[...byAddress.values()].map((g) => {
      const conUbicacion = g.find((d) => num(d.latitude) !== null && num(d.longitude) !== null);
      return { uid: uid(), type: "DELIVERY" as const, delivery_ids: g.map((d) => d.id), label: `Entrega · ${g[0].direccion ?? "sin dirección"} (${g.length})`, lat: num(conUbicacion?.latitude), lng: num(conUbicacion?.longitude) };
    })]);
    setAttachable((prev) => prev.filter((d) => !ids.has(d.id)));
    setPicked(new Set());
  };
  const removeStop = (i: number) => setStops((prev) => prev.filter((_, k) => k !== i));
  const move = (i: number, dir: -1 | 1) => setStops((prev) => { const n = [...prev]; const j = i + dir; if (j < 0 || j >= n.length) return prev; [n[i], n[j]] = [n[j], n[i]]; return n; });

  const submit = async () => {
    setSaving(true); setError(null);
    try {
      const json = await req("/v2/routes", { method: "POST", body: {
        type, scheduled_date: date, capacity: capacity ? Number(capacity) : null, notes: notes || null,
        warehouse_id: type !== "TURBO" && destinoWarehouseId ? Number(destinoWarehouseId) : null,
        stops: stops.map(({ uid: _uid, label, lat, lng, ...s }) => s),
      } });
      onCreated(json.route.id);
    } catch (e: any) { setError(e.message); } finally { setSaving(false); }
  };

  const visible = attachable.filter((d) => !filter || [d.tracking, d.nombre_destinatario, d.direccion, d.codigo_postal, d.localidad, d.seller].join(" ").toLowerCase().includes(filter.toLowerCase()));
  // «Agregar todas» suma exactamente lo que se ve en la lista (hasta LIST_MAX).
  const shown = visible.slice(0, LIST_MAX);
  const allowsPickup = type !== "DELIVERY", allowsDropoff = type !== "PICKUP";
  // Para el mapa, cada parada con una clave que no cambia al reordenar.
  const plannerItems = useMemo<PlannerItem[]>(() => stops.map((s) => ({
    key: s.uid, label: s.label, lat: s.lat, lng: s.lng, kind: s.type,
  })), [stops]);

  return (
    <Modal title="Nuevo recorrido" onClose={onClose} solid>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "12px", marginBottom: "16px" }}>
        <label style={{ display: "block" }}>
          <span style={{ ...smallMutedStyle, display: "block", marginBottom: "8px", fontWeight: 600 }}>Tipo</span>
          <select style={selectStyle} value={type} onChange={(e) => { setType(e.target.value as RouteType); setStops([]); }}>
            {types.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
        </label>
        <Input label="Fecha" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <Input label="Capacidad (bultos, opcional)" type="number" min={1} value={capacity} onChange={(e) => setCapacity(e.target.value)} />
        <Input label="Notas" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Opcional" />
        {type !== "TURBO" ? (
          <label style={{ display: "block" }}>
            <span style={{ ...smallMutedStyle, display: "block", marginBottom: "8px", fontWeight: 600 }}>Destino (Crossdock)</span>
            <select style={selectStyle} value={destinoWarehouseId} onChange={(e) => setDestinoWarehouseId(e.target.value)}>
              <option value="">Sin destino</option>
              {crossdocks.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
          </label>
        ) : null}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "16px" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {allowsPickup ? (
            <div style={panelStyle}>
              <div style={{ ...smallMutedStyle, marginBottom: "8px", fontWeight: 600 }}>Agregar parada de retiro · Store</div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 90px auto", gap: "8px", alignItems: "end" }}>
                <select style={selectStyle} value={storeId} onChange={(e) => setStoreId(e.target.value)}>
                  <option value="">Tienda…</option>
                  {stores.map((s) => <option key={s.id} value={s.id}>{s.nombre_fantasia}</option>)}
                </select>
                <Input label="Pasada" type="number" min={1} value={windowSeq} onChange={(e) => setWindowSeq(e.target.value)} />
                <Button variant="secondary" onClick={addPickup} disabled={!storeId}>Agregar</Button>
              </div>
              <div style={{ ...smallMutedStyle, marginTop: "6px" }}>El horario de corte vigente de la tienda se congela en la parada al crear el recorrido.</div>
            </div>
          ) : null}
          {allowsPickup && dropoffsTodos.length ? (
            <div style={panelStyle}>
              <div style={{ ...smallMutedStyle, marginBottom: "8px", fontWeight: 600 }}>Agregar parada de retiro · Dropoff</div>
              {dropoffs.length ? (
                <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: "8px", alignItems: "end" }}>
                  <select style={selectStyle} value={dropoffWarehouseId} onChange={(e) => setDropoffWarehouseId(e.target.value)}>
                    <option value="">Dropoff…</option>
                    {dropoffs.map((w) => <option key={w.id} value={w.id}>{w.name}{w.address ? ` · ${w.address}` : ""}</option>)}
                  </select>
                  <Button variant="secondary" onClick={addDropoffStop} disabled={!dropoffWarehouseId}>Agregar</Button>
                </div>
              ) : (
                <div style={smallMutedStyle}>Ningún Dropoff tiene dirección y coordenadas cargadas todavía (Sistema → Warehouses → Geolocalizar).</div>
              )}
              <div style={{ ...smallMutedStyle, marginTop: "6px" }}>
                Se puede combinar con paradas Store en cualquier orden dentro del mismo recorrido.
                {dropoffsSinGeolocalizar > 0 ? ` ${dropoffsSinGeolocalizar} Dropoff(s) sin geolocalizar no se muestran acá.` : ""}
              </div>
            </div>
          ) : null}
          {allowsDropoff ? (
            <div style={panelStyle}>
              <div style={{ ...smallMutedStyle, marginBottom: "8px", fontWeight: 600 }}>
                Envíos disponibles para {type === "TURBO" ? "turbo (ingresados)" : "reparto (en planta o no entregados)"} · {attachable.length}
              </div>
              {shelves.length ? (
                <label style={{ display: "block", marginBottom: "8px" }}>
                  <span style={{ ...smallMutedStyle, display: "block", marginBottom: "6px", fontWeight: 600 }}>Origen</span>
                  <select style={selectStyle} value={shelfId} onChange={(e) => setShelfId(e.target.value)}>
                    <option value="">Todo el depósito</option>
                    {shelves.map((s) => <option key={s.id} value={s.id}>{s.code} — {s.name} ({s.deliveries_count})</option>)}
                  </select>
                </label>
              ) : null}
              <Input placeholder="Filtrar por tracking, destinatario, dirección, CP…" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <div style={{ maxHeight: "260px", overflowY: "auto", marginTop: "8px" }}>
                {visible.length === 0 ? <div style={smallMutedStyle}>Nada para mostrar.</div> : shown.map((d) => (
                  <label key={d.id} style={{ display: "flex", gap: "10px", padding: "6px 0", borderBottom: "1px solid var(--border)", cursor: "pointer", color: "var(--text-primary)", fontSize: "13px" }}>
                    <input type="checkbox" checked={picked.has(d.id)} onChange={(e) => setPicked((p) => { const n = new Set(p); e.target.checked ? n.add(d.id) : n.delete(d.id); return n; })} />
                    <span style={{ fontFamily: "monospace" }}>{d.tracking ?? d.id}</span>
                    <span>{d.nombre_destinatario ?? "—"}</span>
                    <span style={smallMutedStyle}>
                      {d.direccion} · CP {d.postal_code_norm ?? d.codigo_postal} · {OPS_LABEL[d.ops_status] ?? d.ops_status}
                      {d.shelf_code ? ` · ${d.shelf_code}` : ""}
                      {d.geo_status === "pending" ? " · ⚠ falta ubicación" : ""}
                    </span>
                  </label>
                ))}
              </div>
              <div style={{ marginTop: "8px", display: "flex", gap: "8px", flexWrap: "wrap" }}>
                <Button variant="secondary" onClick={() => addDropoffs(attachable.filter((d) => picked.has(d.id)))} disabled={picked.size === 0}>Agregar {picked.size || ""} como paradas</Button>
                <Button variant="secondary" onClick={() => addDropoffs(shown)} disabled={shown.length === 0}>Agregar todas ({shown.length})</Button>
              </div>
              {visible.length > LIST_MAX ? (
                <div style={{ ...smallMutedStyle, marginTop: "6px", color: "var(--warning, #d29922)" }} data-testid="attachable-list-capped">
                  Se muestran {LIST_MAX} de {visible.length}: «Agregar todas» suma solo esas. Filtrá o elegí una estantería para ver el resto.
                </div>
              ) : null}
              {backendCapped ? (
                <div style={{ ...smallMutedStyle, marginTop: "6px", color: "var(--warning, #d29922)" }} data-testid="attachable-backend-capped">
                  Se trajeron los primeros {ATTACHABLE_LIMIT} envíos disponibles: puede haber más que no aparecen acá. Elegí una estantería para ver otros.
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div style={panelStyle}>
          <div style={{ ...smallMutedStyle, marginBottom: "8px", fontWeight: 600 }}>Paradas en orden · {stops.length}</div>
          {stops.length === 0 ? <div style={smallMutedStyle}>Todavía no hay paradas. Se pueden agregar después también.</div> : null}
          {stops.map((s, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "6px 0", borderBottom: "1px solid var(--border)", color: "var(--text-primary)", fontSize: "14px" }}>
              <span style={{ ...smallMutedStyle, width: "22px" }}>{i + 1}</span>
              <span style={{ flex: 1 }}>{s.label}</span>
              <Button variant="ghost" onClick={() => move(i, -1)} disabled={i === 0}>↑</Button>
              <Button variant="ghost" onClick={() => move(i, 1)} disabled={i === stops.length - 1}>↓</Button>
              <Button variant="ghost" onClick={() => removeStop(i)}>✕</Button>
            </div>
          ))}
        </div>
      </div>

      {stops.length ? (
        <div style={{ marginTop: "16px" }}>
          <Button variant="secondary" onClick={() => setShowMap((v) => !v)}>{showMap ? "Ocultar mapa" : "Mapa y orden de las paradas"}</Button>
          {showMap ? (
          <div style={{ marginTop: "10px" }}>
          <RoutePlanner items={plannerItems} warehouses={warehouses} editable
            defaultWarehouseId={destinoWarehouseId ? Number(destinoWarehouseId) : null}
            defaultEnd={type === "PICKUP" ? "start" : "free"}
            canOptimize={type !== "TURBO"} optimizeHint="en un Turbo cada retiro va antes de su entrega: el orden se arma a mano"
            searchAddress={searchAddress} streetRouting={streetRouting} homes={homes}
            onOrder={(keys) => setStops((prev) => orderByKeys(prev, keys, (s) => s.uid) ?? prev)}
            onRemove={(key) => setStops((prev) => prev.filter((s) => s.uid !== key))} />
          </div>
          ) : null}
        </div>
      ) : null}

      {error ? <div style={{ ...panelStyle, borderColor: "var(--danger)", color: "var(--danger)", marginTop: "12px" }}>{error}</div> : null}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "16px" }}>
        <Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button onClick={submit} disabled={saving || !date}>{saving ? "Creando…" : "Crear recorrido"}</Button>
      </div>
    </Modal>
  );
}

/* ===== Detalle ===== */
// En el mapa del detalle, la clave de cada parada es su id.
const stopKey = (s: Stop) => String(s.id);

// «Quedó: 1 al Baúl de Juan · 1 a la estantería B3», de la respuesta de
// cancelar o quitar; null si no salió nada.
function leftRouteNotice(j: any): string | null {
  const msgs = ((j?.route?.warnings ?? []) as { code?: string; message?: string }[]).filter((w) => w.code === "LEFT_ROUTE" && w.message).map((w) => w.message);
  return msgs.length ? `Quedó: ${msgs.join(" · ")}` : null;
}

function RouteDetailModal({ canManage, routeId, drivers, warehouses, req, zoneMode = "off", searchAddress, streetRouting, homes, onClose, onChanged }: { canManage: (t: RouteType) => boolean; routeId: number; drivers: Driver[]; warehouses: WarehouseOption[]; req: (p: string, i?: any) => Promise<any>; zoneMode?: ZoneMode; searchAddress?: SearchAddress; streetRouting?: StreetRouting; homes?: PlannerHome[]; onClose: () => void; onChanged: () => void }) {
  const [route, setRoute] = useState<RouteDetail | null>(null);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [driverId, setDriverId] = useState("");
  const [expected, setExpected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Dónde quedó lo que salió del recorrido al cancelarlo o al quitarlo (el
  // servidor lo manda como LEFT_ROUTE en `warnings`).
  const [notice, setNotice] = useState<string | null>(null);
  // Pendientes por parada de retiro (PR 6): se piden a demanda, no de
  // entrada -- mismo endpoint para origen Store o Dropoff (GET /:id/stops/
  // :stopId/pending), la rama la resuelve el servidor según la parada.
  const [pendingByStop, setPendingByStop] = useState<Record<number, PendingItem[] | "loading" | null>>({});
  // Ofertas (mismo mecanismo que el Turbo): a quién se le ofreció y qué contestó.
  const [offers, setOffers] = useState<{ dispatch: RouteDispatch; offers: RouteOffer[] } | null>(null);
  const [offering, setOffering] = useState(false);
  const [adding, setAdding] = useState(false);
  const [showMap, setShowMap] = useState(false);
  const verPendientes = async (stopId: number) => {
    if (pendingByStop[stopId]) { setPendingByStop((p) => ({ ...p, [stopId]: null })); return; }
    setPendingByStop((p) => ({ ...p, [stopId]: "loading" }));
    try {
      const j = await req(`/v2/routes/${routeId}/stops/${stopId}/pending`);
      setPendingByStop((p) => ({ ...p, [stopId]: j.deliveries ?? [] }));
    } catch (e: any) {
      setError(e.message);
      setPendingByStop((p) => ({ ...p, [stopId]: null }));
    }
  };

  const load = useCallback(async () => {
    try {
      const j = await req(`/v2/routes/${routeId}`);
      setRoute(j.route); setDriverId(j.route.driver_id ? String(j.route.driver_id) : ""); setExpected(j.route.load_expected_count ?? "");
      if (j.route.type === "DELIVERY") {
        req(`/v2/routes/${routeId}/offers`).then((o) => setOffers({ dispatch: o.dispatch ?? null, offers: o.offers ?? [] })).catch(() => setOffers(null));
      }
    } catch (e: any) { setError(e.message); }
  }, [req, routeId]);
  useEffect(() => { load(); }, [load]);

  // Chofer sugerido por zona: se pide una vez por reparto y, si todavía no
  // tiene chofer, se preselecciona el primero (se asigna con «Guardar chofer»).
  const routeType = route?.type;
  const routeEditable = route ? ["PLANNED", "ASSIGNED"].includes(route.status) : false;
  const unassigned = route ? route.driver_id === null : false;
  useEffect(() => {
    if (zoneMode === "off" || routeType !== "DELIVERY" || !routeEditable) return;
    let alive = true;
    req(`/v2/route-suggestions/routes/${routeId}`).then((s: Suggestion) => {
      if (!alive) return;
      setSuggestion(s);
      if (unassigned && s.drivers.length) setDriverId((cur) => cur || String(s.drivers[0].driver_id));
    }).catch(() => {});
    return () => { alive = false; };
  }, [req, routeId, zoneMode, routeType, routeEditable, unassigned]);

  const act = async (fn: () => Promise<any>) => {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(leftRouteNotice(await fn())); await load(); onChanged(); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  // Sin el permiso de administrar ese tipo de recorrido, el detalle es de solo lectura.
  const manages = route ? canManage(route.type) : false;
  const editable = route ? manages && ["PLANNED", "ASSIGNED"].includes(route.status) : false;
  const cancellable = route ? manages && !["COMPLETED", "CANCELLED"].includes(route.status) : false;
  // Ofrecer: reparto armándose sin chofer. Sumar paquetes: reparto abierto,
  // también cargado o en la calle (lo sumado se retira escaneándolo).
  const canOffer = route ? manages && route.type === "DELIVERY" && route.status === "PLANNED" && route.driver_id === null : false;
  const canAdd = route ? manages && route.type === "DELIVERY" && ["PLANNED", "ASSIGNED", "LOADED", "IN_PROGRESS"].includes(route.status) : false;

  // Mapa: cada parada con sus coordenadas (retiro: la foto de la tienda o el
  // Dropoff al armarla; entrega: la del envío). Reordenar usa PUT
  // /stops/order; quitar, DELETE /stops/:stopId (toda la parada en una
  // transacción: salen todos sus envíos o ninguno).
  const plannerItems = useMemo<PlannerItem[]>(() => (route?.stops ?? []).map((s) => ({
    key: stopKey(s), kind: s.type,
    label: s.type === "PICKUP" ? `Retiro · ${s.warehouse_name ?? s.store_name ?? "—"}` : `Entrega · ${s.address ?? "sin dirección"} (${s.deliveries.length})`,
    lat: num(s.type === "PICKUP" ? s.latitude_snapshot : s.latitude), lng: num(s.type === "PICKUP" ? s.longitude_snapshot : s.longitude),
  })), [route]);
  // El PUT ya devuelve el recorrido con el orden nuevo: se muestra ese. Si
  // falla el PUT, el error llega al mapa («no se guardó»); refrescar la lista
  // de afuera es aparte y no se confunde con un error de guardado.
  const reorder = async (keys: string[]) => {
    if (!route) return;
    const stops = orderByKeys(route.stops, keys, stopKey);
    if (!stops) throw new Error(STALE_ORDER_MSG);
    const j = await req(`/v2/routes/${route.id}/stops/order`, { method: "PUT", body: { stop_ids: stops.map((s) => s.id) } });
    if (j?.route) setRoute(j.route); else await load();
    onChanged();
  };
  // Turbo: un orden con la entrega antes del retiro en su tienda ni se manda.
  const validateOrder = useCallback((keys: string[]) => {
    if (!route || route.type !== "TURBO") return null;
    const stops = orderByKeys(route.stops, keys, stopKey);
    if (!stops) return STALE_ORDER_MSG;
    return turboOrderError(stops.map((s) => ({ type: s.type, store_id: s.store_id ?? null, store_name: s.store_name ?? null, delivery_store_ids: s.deliveries.map((d) => d.store_id) })));
  }, [route]);
  const removeStopAt = async (key: string) => {
    const i = route ? route.stops.findIndex((x) => stopKey(x) === key) : -1;
    const s = route?.stops[i];
    if (!route || !s) return;
    if (s.type !== "DELIVERY") throw new Error("Las paradas de retiro no se quitan desde el mapa.");
    if (!window.confirm(`¿Quitar la parada ${i + 1} (${s.deliveries.length} envío/s)? Vuelven a su estantería.`)) return;
    setBusy(true); setNotice(null);
    try {
      setNotice(leftRouteNotice(await req(`/v2/routes/${route.id}/stops/${s.id}`, { method: "DELETE" })));
    } finally {
      // Salga bien o mal, se recarga: lo que muestra el detalle es lo que quedó.
      await load(); onChanged(); setBusy(false);
    }
  };

  if (!route) return <Modal title={`Recorrido #${routeId}`} onClose={onClose} solid>{error ? <div style={{ color: "var(--danger)" }}>{error}</div> : <span style={smallMutedStyle}>Cargando…</span>}</Modal>;

  return (
    <Modal title={<span>Recorrido #{route.id} · {TYPE_LABEL[route.type]} · <span style={badge(statusColor[route.status])}>{STATUS_LABEL[route.status]}</span></span>} onClose={onClose} width="1000px" solid>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px", marginBottom: "16px" }}>
        <div style={panelStyle}>
          <div style={smallMutedStyle}>Fecha · capacidad</div>
          <div style={{ marginTop: "6px", color: "var(--text-primary)" }}>{route.scheduled_date?.slice(0, 10)} · {route.capacity ?? "sin tope"}</div>
          <div style={{ ...smallMutedStyle, marginTop: "6px" }}>Inicio {fmtTime(route.started_at)} · fin {fmtTime(route.completed_at)}</div>
          <div style={{ ...smallMutedStyle, marginTop: "6px", fontFamily: "monospace", wordBreak: "break-all" }}>QR {route.qr_token}</div>
          <div style={{ ...smallMutedStyle, marginTop: "6px" }}>
            Destino: {route.warehouse_id ? (warehouses.find((w) => w.id === route.warehouse_id)?.name ?? `Warehouse ${route.warehouse_id}`) : "sin destino"}
          </div>
        </div>
        <div style={panelStyle}>
          <div style={smallMutedStyle}>Chofer</div>
          <DriverPicker drivers={drivers} value={driverId} onChange={setDriverId} disabled={!editable || busy} />
          {editable && suggestion ? (
            <div style={{ ...smallMutedStyle, marginTop: "8px", lineHeight: 1.5 }} data-testid="driver-suggestion">
              {suggestion.drivers.length ? (
                <>
                  Sugerido por zona:{" "}
                  {suggestion.drivers.slice(0, 3).map((d, i) => (
                    <span key={d.driver_id}>
                      {i ? " · " : ""}
                      <button type="button" onClick={() => setDriverId(String(d.driver_id))} disabled={busy}
                        style={{ background: "none", border: 0, padding: 0, cursor: "pointer", color: String(d.driver_id) === driverId ? "var(--text-primary)" : "var(--primary, #4f8cff)", fontWeight: 600, font: "inherit" }}>
                        {d.name}
                      </button>{" "}
                      ({d.count} de {suggestion.total}, {d.via.join(", ")})
                    </span>
                  ))}
                  {suggestion.without_driver ? <div>{suggestion.without_driver} envío(s) sin chofer habitual.</div> : null}
                  {route.driver_id === null && driverId ? <div>Preseleccionado: falta «Guardar chofer».</div> : null}
                </>
              ) : <>Ningún envío de este reparto cae en una zona o estantería con choferes habituales.</>}
            </div>
          ) : null}
          {editable ? <div style={{ marginTop: "8px" }}><Button variant="secondary" disabled={busy} onClick={() => act(() => req(`/v2/routes/${route.id}/driver`, { method: "PUT", body: { driver_id: driverId ? Number(driverId) : null } }))}>Guardar chofer</Button></div> : <div style={{ ...smallMutedStyle, marginTop: "6px" }}>{driverName(route.driver)}</div>}
        </div>
        {route.type === "DELIVERY" ? (
          <div style={panelStyle}>
            <div style={smallMutedStyle}>Control de carga</div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: "8px", alignItems: "end", marginTop: "6px" }}>
              <Input label="Bultos contados por el depósito" type="number" min={0} value={expected} onChange={(e) => setExpected(e.target.value)} disabled={!editable || busy} />
              {editable ? <Button variant="secondary" disabled={busy || expected === ""} onClick={() => act(() => req(`/v2/routes/${route.id}/expected-count`, { method: "PUT", body: { load_expected_count: Number(expected) } }))}>Guardar</Button> : null}
            </div>
            <div style={{ ...smallMutedStyle, marginTop: "6px" }}>
              Chofer confirmó: {route.load_confirmed_count ?? "todavía no"}{route.load_confirmed_count !== null && route.load_expected_count !== null && route.load_confirmed_count !== route.load_expected_count ? <span style={{ color: "var(--danger)" }}> · diferencia {route.load_confirmed_count - route.load_expected_count}</span> : null}
            </div>
          </div>
        ) : null}
      </div>

      {route.type === "DELIVERY" && (canOffer || canAdd || (offers && offers.offers.length > 0)) ? (
        <div style={{ ...panelStyle, marginBottom: "16px" }} data-testid="route-offers">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <div style={smallMutedStyle}>
              Ofertas{offers?.dispatch ? ` · ${OFFER_STATUS_LABEL[offers.dispatch.status] ?? offers.dispatch.status}${offers.dispatch.offer_expires_at && offers.dispatch.status === "OFFERING" ? ` hasta las ${fmtTime(offers.dispatch.offer_expires_at)}` : ""}` : ""}
            </div>
            <div style={{ display: "flex", gap: "8px" }}>
              {canOffer ? <Button variant="secondary" disabled={busy} onClick={() => setOffering(true)}>Ofrecer a…</Button> : null}
              {canAdd ? <Button variant="secondary" disabled={busy} onClick={() => setAdding(true)}>Sumar paquetes</Button> : null}
            </div>
          </div>
          {offers && offers.offers.length ? (
            <div style={{ marginTop: "8px", display: "grid", gap: "4px" }}>
              {offers.offers.map((o) => (
                <div key={o.id} style={{ display: "flex", gap: "10px", fontSize: "13px", color: "var(--text-primary)", flexWrap: "wrap" }}>
                  <span>{o.driver_name || `Chofer ${o.driver_id}`}</span>
                  <span style={smallMutedStyle}>{o.response ? `${OFFER_RESPONSE_LABEL[o.response] ?? o.response} ${fmtTime(o.responded_at)}` : `sin contestar · vence ${fmtTime(o.expires_at)}`}</span>
                </div>
              ))}
            </div>
          ) : canOffer ? <div style={{ ...smallMutedStyle, marginTop: "6px" }}>Se le ofrece a uno o más choferes: el primero que acepta se lo queda (como un Turbo).</div> : null}
        </div>
      ) : null}

      {route.stops.length ? (
        <div style={{ marginBottom: "16px" }}>
          <Button variant="secondary" onClick={() => setShowMap((v) => !v)}>{showMap ? "Ocultar mapa" : editable ? "Mapa y orden de las paradas" : "Ver en el mapa"}</Button>
          {showMap ? (
            <div style={{ marginTop: "10px" }}>
              <RoutePlanner items={plannerItems} warehouses={warehouses} editable={editable} busy={busy}
                defaultWarehouseId={route.warehouse_id} defaultEnd={route.type === "PICKUP" ? "start" : "free"}
                canOptimize={route.type !== "TURBO"} optimizeHint="en un Turbo cada retiro va antes de su entrega: el orden se arma a mano"
                searchAddress={searchAddress} streetRouting={streetRouting} homes={homes} assignedDriverId={driverId ? Number(driverId) : null} onOrder={reorder} onRemove={removeStopAt} validateOrder={validateOrder} />
            </div>
          ) : null}
        </div>
      ) : null}

      <div style={{ overflowX: "auto" }}>
        <table style={tableStyle}>
          <thead><tr><th style={thStyle}>#</th><th style={thStyle}>Parada</th><th style={thStyle}>Estado</th><th style={thStyle}>Corte</th><th style={thStyle}>Llegó</th><th style={thStyle}>Envíos</th></tr></thead>
          <tbody>
            {route.stops.map((s) => (
              <tr key={s.id}>
                <td style={tdStyle}>{s.sequence}</td>
                <td style={tdStyle}>
                  {s.type === "PICKUP" ? (
                    s.warehouse_id ? (
                      <><strong>Retiro</strong> · {s.warehouse_name ?? `Warehouse ${s.warehouse_id}`} <span style={smallMutedStyle}>(Dropoff)</span>
                        <div style={smallMutedStyle}>
                          {s.store_address ?? ""}
                          {s.latitude_snapshot != null && s.longitude_snapshot != null ? ` · (${s.latitude_snapshot.toFixed(5)}, ${s.longitude_snapshot.toFixed(5)})` : " · ⚠ sin coordenadas"}
                        </div></>
                    ) : (
                      <><strong>Retiro</strong> · {s.store_name ?? `tienda ${s.store_id}`}<div style={smallMutedStyle}>{s.store_address ?? ""}{s.window_snapshot && s.window_snapshot > 1 ? ` · pasada ${s.window_snapshot}` : ""}</div></>
                    )
                  ) : <><strong>Entrega</strong> · {s.address ?? "—"}<div style={smallMutedStyle}>CP {s.postal_code ?? "—"} · {s.receiver_name ?? ""}</div></>}
                </td>
                <td style={tdStyle}>{STOP_STATUS_LABEL[s.status] ?? s.status}</td>
                <td style={tdStyle}>{s.type === "PICKUP" && !s.warehouse_id ? (s.cutoff_snapshot ? s.cutoff_snapshot.slice(0, 5) : <span style={smallMutedStyle}>sin horario</span>) : "—"}</td>
                <td style={tdStyle}>{fmtTime(s.arrived_at)}{s.type === "PICKUP" && s.store_ready_at ? <div style={smallMutedStyle}>tienda lista {fmtTime(s.store_ready_at)}</div> : null}</td>
                <td style={tdStyle}>
                  {s.deliveries.length === 0 ? <span style={smallMutedStyle}>{s.type === "PICKUP" ? `${s.collected_count ?? 0} colectados` : "—"}</span> : s.deliveries.map((d) => (
                    <div key={d.delivery_id} style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "13px" }}>
                      <span style={{ fontFamily: "monospace" }}>{d.tracking ?? d.delivery_id}</span>
                      <span>{d.nombre_destinatario ?? ""}</span>
                      <span style={smallMutedStyle}>{OPS_LABEL[d.ops_status] ?? d.ops_status}{d.outcome ? ` · ${d.outcome}` : ""}</span>
                      {d.loaded_at ? <span style={smallMutedStyle} title={[d.loaded_by, d.load_warehouse_name].filter(Boolean).join(" · ")}>retirado {fmtTime(d.loaded_at)}{d.load_warehouse_name ? ` de ${d.load_warehouse_name}` : ""}</span> : null}
                      {editable && s.type === "DELIVERY" ? <Button variant="ghost" disabled={busy} onClick={() => act(() => req(`/v2/routes/${route.id}/stops/${s.id}/deliveries/${d.delivery_id}`, { method: "DELETE" }))}>quitar</Button> : null}
                    </div>
                  ))}
                  {s.type === "PICKUP" ? (
                    <div style={{ marginTop: "6px" }}>
                      <Button variant="ghost" onClick={() => verPendientes(s.id)}>
                        {pendingByStop[s.id] ? "Ocultar pendientes" : "Ver pendientes"}
                      </Button>
                      {pendingByStop[s.id] === "loading" ? <div style={smallMutedStyle}>Cargando…</div> : null}
                      {Array.isArray(pendingByStop[s.id]) ? (
                        (pendingByStop[s.id] as PendingItem[]).length === 0 ? (
                          <div style={smallMutedStyle}>Nada pendiente de retiro ahí.</div>
                        ) : (pendingByStop[s.id] as PendingItem[]).map((p) => (
                          <div key={p.delivery_id} style={{ ...smallMutedStyle, display: "flex", gap: "8px" }}>
                            <span style={{ fontFamily: "monospace" }}>{p.tracking ?? p.delivery_id}</span>
                            <span>{p.nombre_destinatario ?? ""}</span>
                            <span>{OPS_LABEL[p.ops_status] ?? p.ops_status}</span>
                          </div>
                        ))
                      ) : null}
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {error ? <div style={{ ...panelStyle, borderColor: "var(--danger)", color: "var(--danger)", marginTop: "12px" }}>{error}</div> : null}
      {notice ? <div style={{ ...panelStyle, marginTop: "12px" }} data-testid="route-left-notice">{notice}</div> : null}
      <div style={{ display: "flex", justifyContent: "space-between", gap: "10px", marginTop: "16px", flexWrap: "wrap" }}>
        <div style={smallMutedStyle}>{route.notes ?? ""}</div>
        <div style={{ display: "flex", gap: "10px" }}>
          {cancellable ? <Button variant="danger" disabled={busy} onClick={() => { if (window.confirm("¿Cancelar el recorrido? Lo que sigue en la estantería queda disponible; lo que ya tiene el chofer sigue con él hasta que un picker lo reciba.")) act(() => req(`/v2/routes/${route.id}/status`, { method: "PUT", body: { status: "CANCELLED" } })); }}>Cancelar recorrido</Button> : null}
          <Button variant="secondary" onClick={onClose}>Cerrar</Button>
        </div>
      </div>
      {offering ? (
        <OfferModal drivers={drivers} title={`Ofrecer el recorrido #${route.id}`} onClose={() => setOffering(false)}
          onSubmit={async (driverIds, minutes) => {
            await req(`/v2/routes/${route.id}/offer`, { method: "POST", body: { driver_ids: driverIds, expires_minutes: minutes } });
            setOffering(false); await load(); onChanged();
          }} />
      ) : null}
      {adding ? (
        <AddDeliveriesModal req={req} routeId={route.id} onClose={() => setAdding(false)}
          onAdded={async () => { setAdding(false); await load(); onChanged(); }} />
      ) : null}
    </Modal>
  );
}

const OFFER_STATUS_LABEL: Record<string, string> = { OFFERING: "en oferta", ASSIGNED: "tomado", EXPIRED: "nadie lo tomó", CANCELLED: "cancelado" };
const OFFER_RESPONSE_LABEL: Record<string, string> = { ACCEPTED: "aceptó", DECLINED: "rechazó", EXPIRED: "venció", SUPERSEDED: "lo tomó otro" };

// Elegir uno o más choferes y el plazo para contestar (el primero que acepta
// se lo queda, como un Turbo).
function OfferModal({ drivers, title, onClose, onSubmit, optional = false, submitLabel = "Ofrecer" }: {
  drivers: Driver[]; title: React.ReactNode; onClose: () => void;
  onSubmit: (driverIds: number[], minutes: number) => Promise<void>; optional?: boolean; submitLabel?: string;
}) {
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [minutes, setMinutes] = useState("30");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const visible = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? drivers.filter((d) => [d.first_name, d.last_name, d.username].filter(Boolean).join(" ").toLowerCase().includes(t)) : drivers;
  }, [drivers, q]);
  const toggle = (id: number) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const mins = Number(minutes);
  const valid = Number.isInteger(mins) && mins >= 1 && mins <= 1440 && (optional || picked.size > 0);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await onSubmit([...picked], mins); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose} width="560px" solid>
      <div style={{ display: "grid", gap: "10px" }}>
        <Input label="Buscar chofer" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Nombre, apellido o usuario" />
        <div style={{ maxHeight: "280px", overflowY: "auto", border: "1px solid var(--border)", borderRadius: "10px", padding: "6px 10px" }}>
          {visible.length === 0 ? <div style={smallMutedStyle}>Ningún chofer coincide.</div> : visible.map((d) => (
            <label key={d.id} style={{ display: "flex", gap: "8px", alignItems: "center", padding: "4px 0", fontSize: "13px", color: "var(--text-primary)", cursor: "pointer" }}>
              <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
              <span>{driverName(d)}</span><span style={smallMutedStyle}>{d.username}{d.vehiculo ? ` · ${d.vehiculo}` : ""}</span>
            </label>
          ))}
        </div>
        <div style={smallMutedStyle}>{picked.size ? `${picked.size} elegido(s): el primero que acepta se lo queda.` : optional ? "Sin choferes: el recorrido queda armado, sin ofrecer." : "Elegí al menos un chofer."}</div>
        <Input label="Plazo para contestar (minutos)" type="number" min={1} max={1440} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
        {error ? <div style={{ color: "var(--danger)", fontSize: "13px" }}>{error}</div> : null}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button variant="primary" disabled={!valid || busy} onClick={submit}>{busy ? "Enviando…" : submitLabel}</Button>
        </div>
      </div>
    </Modal>
  );
}

// Sumar paquetes a un reparto abierto: escaneando o pegando códigos (cualquier
// etiqueta) o eligiéndolos de lo que está en planta, de cualquier estantería
// o depósito.
function AddDeliveriesModal({ req, routeId, onClose, onAdded }: { req: (p: string, i?: any) => Promise<any>; routeId: number; onClose: () => void; onAdded: () => Promise<void> }) {
  const [codes, setCodes] = useState("");
  const [attachable, setAttachable] = useState<Attachable[]>([]);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    req("/v2/routes/attachable?type=DELIVERY").then((j) => setAttachable(j.deliveries ?? [])).catch((e) => setError(e.message));
  }, [req]);
  const lines = codes.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const visible = attachable.filter((d) => !filter || [d.tracking, d.nombre_destinatario, d.direccion, d.codigo_postal, d.shelf_code, d.warehouse_name].join(" ").toLowerCase().includes(filter.toLowerCase()));
  const toggle = (id: number) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await req(`/v2/routes/${routeId}/deliveries`, { method: "POST", body: { codes: lines, delivery_ids: [...picked] } });
      await onAdded();
    } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Sumar paquetes al recorrido #${routeId}`} onClose={onClose} width="760px" solid>
      <div style={{ display: "grid", gap: "10px" }}>
        <label style={{ ...smallMutedStyle, display: "grid", gap: "4px" }}>
          Escaneá o pegá los códigos, uno por línea (QR de ML o de LightData, LP…, tracking o LD:número)
          <textarea aria-label="Códigos" rows={4} value={codes} onChange={(e) => setCodes(e.target.value)}
            style={{ background: "transparent", color: "var(--text-primary)", border: "1px solid var(--border)", borderRadius: "10px", padding: "8px", font: "inherit", fontSize: "13px", fontFamily: "monospace" }} />
        </label>
        <div style={smallMutedStyle}>O elegilos de lo que está en planta · {attachable.length}</div>
        <Input label="Filtrar" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Tracking, destinatario, CP, estantería o depósito" />
        <div style={{ maxHeight: "260px", overflowY: "auto", border: "1px solid var(--border)", borderRadius: "10px", padding: "6px 10px" }}>
          {visible.length === 0 ? <div style={smallMutedStyle}>Nada para sumar.</div> : visible.map((d) => (
            <label key={d.id} style={{ display: "flex", gap: "8px", alignItems: "center", padding: "3px 0", fontSize: "13px", color: "var(--text-primary)", cursor: "pointer" }}>
              <input type="checkbox" checked={picked.has(d.id)} onChange={() => toggle(d.id)} />
              <span style={{ fontFamily: "monospace" }}>{d.tracking ?? d.id}</span>
              <span>{d.nombre_destinatario ?? ""}</span>
              <span style={smallMutedStyle}>CP {d.codigo_postal ?? "—"} · {d.shelf_code ?? "sin estantería"}{d.warehouse_name ? ` · ${d.warehouse_name}` : ""}</span>
            </label>
          ))}
        </div>
        <div style={smallMutedStyle}>Si el recorrido ya salió o está cargado, lo sumado sigue en su estantería hasta que el chofer lo escanea al retirarlo.</div>
        {error ? <div style={{ color: "var(--danger)", fontSize: "13px" }}>{error}</div> : null}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          <Button variant="primary" disabled={busy || (lines.length === 0 && picked.size === 0)} onClick={submit}>{busy ? "Sumando…" : `Sumar ${lines.length + picked.size || ""}`.trim()}</Button>
        </div>
      </div>
    </Modal>
  );
}

