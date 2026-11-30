import React, { useEffect, useMemo, useRef, useState } from "react";
import Card from "../components/ui/Card";
import Button from "../components/ui/Button";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";
import { printPackageLabel } from "../lib/packageLabel";
import OpsHistoryPanel from "../components/admin/delivery/OpsHistoryPanel";
import ReverseLogisticsPanel from "../components/admin/delivery/ReverseLogisticsPanel";
import LabelQrCell, { useLabelQrs } from "../components/deliveries/LabelQrCell";
import DeliveryMlDataPanel from "../components/admin/delivery/DeliveryMlDataPanel";
import DeliveryTrackingPanel from "../components/deliveries/DeliveryTrackingPanel";
import { deliveryDriverLabel } from "../components/deliveries/deliveryDriver";
import { RefreshCw } from "lucide-react";
import {
  formatDate,
  getArgentinaDateKey,
  normalizeDateInput,
} from "../components/deliveries/deliveryDates";
import {
  countOpsKpis,
  getStatusTone,
  KPI_CANCELLED,
  KPI_DELIVERED,
  KPI_PENDING,
  kpiDescription,
  ML_STATUS_LABEL,
  OPS_STATUS_META,
  opsStatusMeta,
  resolveProviderVisibleStatus,
  StatusTone,
} from "../components/deliveries/deliveryStatus";
import { buildDeliveriesCsv } from "../components/deliveries/deliveryCsv";
import {
  activeFilterChips,
  DateType,
  matchesFilters,
  NONE,
} from "../components/deliveries/filters/deliveryFilters";
import DeliveryFiltersPanel, {
  DeliveryFilterOptions,
} from "../components/deliveries/filters/DeliveryFiltersPanel";
import { useDeliveryFilters } from "../components/deliveries/filters/useDeliveryFilters";
import { useFilterStyles } from "../components/deliveries/filters/filterStyles";

type DeliveryRaw = {
  id?: number;
  driver_id?: number | null;
  seller_id?: number | null;
  store_id?: number | null;
  account_id?: number | null;
  account_name?: string | null;
  account_nombre?: string | null;
  account_nombre_fantasia?: string | null;
  accountName?: string | null;
  account?: string | null;
  id_venta_ml?: string | null;
  tracking?: number | string | null;
  cadete?: string | null;
  nombre_fantasia?: string | null;
  nombre_destinatario?: string | null;
  telefono_destinatario?: string | null;
  email_destinatario?: string | null;
  comentario_destino?: string | null;
  direccion?: string | null;
  codigo_postal?: string | null;
  localidad?: string | null;
  provincia?: string | null;
  origen?: string | null;
  tipo_envio?: string | null;
  is_turbo?: boolean | null;
  status?: string | null;
  status_ml?: string | null;
  // Subestado del proveedor: substatus ya viene traducido por el backend
  // (server/utils/ml/statusMap.js); substatus_ml es el crudo de ML.
  substatus?: string | null;
  substatus_ml?: string | null;
  // Estado INTERNO de Lynx (opsService) y fechas que calcula el backend
  // (deliveryDates.js). status_ml es el estado del PROVEEDOR: nunca se deriva
  // uno del otro.
  ops_status?: string | null;
  fecha_sistema?: string | null;
  collected_at?: string | null;
  collected_source?: string | null;
  ultima_asignacion_at?: string | null;
  asignaciones?: number | null;
  updated_by?: string | null;
  fecha_wynflex?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  total?: number | string | null;
  precio_cliente?: number | string | null;
  precio_chofer?: number | string | null;
  assigned_driver_id?: number | string | null;
  assigned_driver_user_id?: number | string | null;
  assigned_driver_username?: string | null;
  assigned_driver_first_name?: string | null;
  assigned_driver_last_name?: string | null;
  assigned_driver_name?: string | null;
  assigned_driver_vehicle?: string | null;
  assigned_driver_plate?: string | null;
  effective_driver_id?: number | string | null;
  effective_driver_source?: string | null;
  effective_driver_first_name?: string | null;
  effective_driver_last_name?: string | null;
  fecha_venta?: string | null;
  sale_date?: string | null;
  date_created?: string | null;
  order_date?: string | null;
  fecha_colecta?: string | null;
  collection_date?: string | null;
  ml_created_at?: string | null;
  reverse_kind?: string | null;
  aditional_notes?: string | null;
};

type DeliveryStatusRaw = {
  delivery_id?: number;
  status?: string | null;
  status_ml?: string | null;
  substatus?: string | null;
  substatus_ml?: string | null;
  updated_by?: string | null;
  fecha_wynflex?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

type DeliveryFinancialRaw = {
  delivery_id?: number;
  total?: number | string | null;
  precio_cliente?: number | string | null;
  precio_chofer?: number | string | null;
};

type DeliveriesResponse = {
  ok?: boolean;
  error?: string;
  delivery?: DeliveryRaw[] | DeliveryRaw;
  deliveries?: DeliveryRaw[] | DeliveryRaw;
  status?: DeliveryStatusRaw[] | DeliveryStatusRaw;
  financials?: DeliveryFinancialRaw[] | DeliveryFinancialRaw;
  data?: DeliveryRaw[] | DeliveryRaw;
  result?: DeliveryRaw[] | DeliveryRaw;
};

type StoreRaw = {
  id?: number | string;
  nombre_fantasia?: string;
  nombreFantasia?: string;
  name?: string;
};

type StoresResponse = {
  ok?: boolean;
  error?: string;
  stores?: StoreRaw[];
  data?: StoreRaw[];
  result?: StoreRaw[];
};

type UserRaw = {
  id?: number | string;
  user_id?: number | string;
  driver_id?: number | string;
  driverDataId?: number | string;
  driver_data_id?: number | string;
  username?: string | null;
  name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  rol?: string | null;
  role?: string | null;
  vehicle_type?: string | null;
  vehicleType?: string | null;
  vehicle_plate?: string | null;
  vehiclePlate?: string | null;
  patente?: string | null;
  driver_data?: {
    id?: number | string;
    vehicle_type?: string | null;
    vehicleType?: string | null;
    vehicle_plate?: string | null;
    vehiclePlate?: string | null;
    patente?: string | null;
  } | null;
};

type UsersResponse = {
  ok?: boolean;
  error?: string;
  usuarios?: UserRaw[];
  users?: UserRaw[];
  data?: UserRaw[];
  result?: UserRaw[];
};

type DriverRaw = {
  id?: number | string;
  user_id?: number | string;
  vehiculo?: string | null;
  vehicle_type?: string | null;
  vehicleType?: string | null;
  patente?: string | null;
  vehicle_plate?: string | null;
  vehiclePlate?: string | null;
};

type DriversResponse = {
  ok?: boolean;
  error?: string;
  drivers?: DriverRaw[];
  driver?: DriverRaw[] | DriverRaw;
  data?: DriverRaw[];
  result?: DriverRaw[];
};

type DriverOption = {
  id: number;
  userId: number | null;
  label: string;
  displayName: string;
};

type DeliveryView = {
  id: number;
  driver_id: number | null;
  seller_id: number | null;
  store_id: number | null;
  account_id: number | null;
  account_name: string;
  store_name: string;
  id_venta_ml: string;
  tracking: string;
  origen: string;
  nombre_destinatario: string;
  direccion: string;
  codigo_postal: string;
  localidad: string;
  provincia: string;
  zona_entrega: string;
  tipo_envio: string;
  is_turbo: boolean;
  chofer: string;
  // Chofer EFECTIVO (misma regla que la columna Chofer: recorrido abierto,
  // Baúl, quien lo entregó o la asignación manual). Es la relación real de
  // asignación que usa el filtro «Asignado».
  assigned_driver_id: number | null;
  effective_driver_source: string | null | undefined;
  reverse_kind: string;
  aditional_notes: string;
  status: string;
  ops_status: string;      // estado interno de Lynx (crudo)
  provider_status: string; // estado del proveedor (status_ml, crudo); "" si no hay
  // Estado visible de «Estado proveedor» ya resuelto una sola vez
  // (resolveProviderVisibleStatus en deliveryStatus.ts): subestado si
  // corresponde, o el fallback a Estado Lynx sin proveedor. La tabla, el
  // filtro y la búsqueda lo consumen tal cual, nunca reclasifican.
  provider_visible_key: string;
  provider_visible_label: string;
  status_updated_by: string;
  fecha_sistema: string;
  ultima_asignacion_at: string;
  asignaciones: number;
  fecha_wynflex: string;
  fecha_venta: string;
  fecha_venta_real: string; // solo fechas de venta reales (CSV); "" si no hay
  fecha_colecta: string;
  updated_at: string;
  precio_cliente: number | null;
  precio_chofer: number | null;
  telefono_destinatario: string;
  email_destinatario: string;
  comentario_destino: string;
};

type StoreOption = { id: string; name: string };

const pageWrapStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "16px",
};

const headerRowStyle: React.CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: "16px",
  flexWrap: "wrap",
};

const titleStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "28px",
  fontWeight: 800,
  color: "var(--text-primary)",
  letterSpacing: "-0.03em",
};

// Franja de KPIs: una línea, discreta, para que la tabla siga mandando.
const kpiStripStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "stretch",
  gap: "6px",
  flexWrap: "wrap",
};

const kpiItemStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "baseline",
  gap: "8px",
  padding: "6px 12px",
  borderRadius: "10px",
  border: "1px solid var(--border)",
  background: "var(--surface)",
  cursor: "help",
};

const kpiItemLabelStyle: React.CSSProperties = {
  fontSize: "11px",
  fontWeight: 600,
  color: "var(--text-secondary)",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};

const kpiItemValueStyle: React.CSSProperties = {
  fontSize: "18px",
  fontWeight: 800,
  color: "var(--text-primary)",
  fontVariantNumeric: "tabular-nums",
};

// La tabla vive dentro de una Card que ya tiene borde: sin borde propio.
const tableWrapStyle: React.CSSProperties = {
  overflowX: "auto",
  background: "var(--surface)",
};

const tableStyle: React.CSSProperties = {
  width: "100%",
  borderCollapse: "separate",
  borderSpacing: 0,
  minWidth: "1060px",
};

const thStyle: React.CSSProperties = {
  textAlign: "left",
  padding: "14px 12px",
  color: "var(--text-secondary)",
  fontSize: "12px",
  fontWeight: 700,
  borderBottom: "1px solid var(--border)",
  background: "var(--surface-alt)",
  whiteSpace: "nowrap",
  textTransform: "uppercase",
  letterSpacing: "0.06em",
};

const tdStyle: React.CSSProperties = {
  padding: "14px 12px",
  color: "var(--text-primary)",
  fontSize: "14px",
  borderBottom: "1px solid var(--border)",
  verticalAlign: "middle",
};

const mutedTextStyle: React.CSSProperties = {
  color: "var(--text-secondary)",
  fontSize: "12px",
};

const labelStyle: React.CSSProperties = {
  display: "block",
  width: "100%",
};

const labelTextStyle: React.CSSProperties = {
  display: "block",
  fontSize: "12px",
  fontWeight: 700,
  marginBottom: "8px",
  color: "var(--text-secondary)",
  textTransform: "uppercase",
  letterSpacing: "0.08em",
};

const selectBaseStyle: React.CSSProperties = {
  width: "100%",
  minHeight: "46px",
  padding: "0 14px",
  borderRadius: "16px",
  border: "1px solid var(--border)",
  outline: "none",
  background: "var(--surface)",
  color: "var(--text-primary)",
  fontSize: "14px",
};

const bulkAssignBarStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-end",
  justifyContent: "space-between",
  gap: "12px",
  padding: "14px 16px",
  borderBottom: "1px solid var(--border)",
  flexWrap: "wrap",
  background: "var(--surface)",
};

const bottomPaginationStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "12px",
  padding: "14px 16px",
  borderTop: "1px solid var(--border)",
  flexWrap: "wrap",
};

const checkboxStyle: React.CSSProperties = {
  width: "16px",
  height: "16px",
  cursor: "pointer",
  accentColor: "var(--primary)",
};

const paginationButtonStyle: React.CSSProperties = {
  minHeight: "36px",
  padding: "0 12px",
  borderRadius: "12px",
  border: "1px solid var(--border)",
  background: "var(--surface-alt)",
  color: "var(--text-primary)",
  cursor: "pointer",
};

const paginationButtonDisabledStyle: React.CSSProperties = {
  opacity: 0.45,
  cursor: "not-allowed",
};

const emptyStateStyle: React.CSSProperties = {
  padding: "32px 20px",
  textAlign: "center",
  color: "var(--text-secondary)",
  fontSize: "14px",
};

function safeString(value: unknown) {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function safeLower(value: unknown) {
  return safeString(value).toLowerCase();
}

function resolveSaleDate(delivery: DeliveryRaw) {
  return (
    safeString(delivery.fecha_venta) ||
    safeString(delivery.sale_date) ||
    safeString(delivery.date_created) ||
    safeString(delivery.order_date) ||
    safeString(delivery.created_at) ||
    safeString(delivery.fecha_wynflex) ||
    safeString(delivery.updated_at)
  );
}

// Solo fechas de VENTA reales (sin caer en created_at/updated_at, que no son
// la venta). Para el CSV: si no hay, queda vacía.
function resolveRealSaleDate(delivery: DeliveryRaw) {
  return (
    safeString(delivery.fecha_venta) ||
    safeString(delivery.sale_date) ||
    safeString(delivery.date_created) ||
    safeString(delivery.order_date) ||
    safeString(delivery.ml_created_at)
  );
}

// Chofer asignado = el mismo que muestra la columna Chofer: el EFECTIVO
// (effective_driver_*) cuando el backend lo manda; con un backend anterior,
// la asignación manual. Un `cadete` de texto (legacy, sin id) no cuenta como
// asignación: no hay relación real con un chofer.
function resolveAssignedDriverId(delivery: DeliveryRaw): number | null {
  const toId = (v: unknown) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  if (delivery.effective_driver_source !== undefined) return toId(delivery.effective_driver_id);
  return toId(delivery.driver_id) ?? toId(delivery.assigned_driver_id);
}

function resolveCollectionDate(delivery: DeliveryRaw) {
  return (
    safeString(delivery.collected_at) ||
    safeString(delivery.fecha_colecta) ||
    safeString(delivery.collection_date)
  );
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isNaN(value) ? null : value;
  const normalized = String(value).replace(/\./g, "").replace(",", ".");
  const parsed = Number(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

function toArray<T>(value: T[] | T | undefined | null): T[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return [value];
  return [];
}

function extractDeliveryRows(payload: DeliveriesResponse): DeliveryRaw[] {
  if (Array.isArray(payload.deliveries)) return payload.deliveries;
  if (Array.isArray(payload.delivery)) return payload.delivery;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.result)) return payload.result;
  if (payload.deliveries && typeof payload.deliveries === "object") {
    return [payload.deliveries];
  }
  if (payload.delivery && typeof payload.delivery === "object") {
    return [payload.delivery];
  }
  return [];
}

function toStoreArray(payload: StoresResponse): StoreRaw[] {
  return payload.stores || payload.data || payload.result || [];
}

function toUserArray(payload: UsersResponse): UserRaw[] {
  return payload.usuarios || payload.users || payload.data || payload.result || [];
}

function toDriverArray(payload: DriversResponse): DriverRaw[] {
  if (Array.isArray(payload.drivers)) return payload.drivers;
  if (Array.isArray(payload.driver)) return payload.driver;
  if (payload.driver && typeof payload.driver === "object") return [payload.driver];
  return payload.data || payload.result || [];
}

function normalizeStoreName(store: StoreRaw) {
  return store.nombre_fantasia || store.nombreFantasia || store.name || "—";
}

function resolveAccountName(delivery: DeliveryRaw) {
  return (
    safeString(delivery.account_name) ||
    safeString(delivery.account_nombre_fantasia) ||
    safeString(delivery.account_nombre) ||
    safeString(delivery.accountName) ||
    safeString(delivery.account) ||
    // En el listado viejo este campo venía funcionando visualmente como cuenta/integración.
    safeString(delivery.nombre_fantasia) ||
    ""
  );
}

function normalizeUserName(user: UserRaw) {
  const fullName = [safeString(user.first_name), safeString(user.last_name)]
    .filter(Boolean)
    .join(" ")
    .trim();

  return (
    fullName ||
    safeString(user.name) ||
    safeString(user.username) ||
    `Usuario ${user.id ?? "—"}`
  );
}

function getDriverOptionId(user: UserRaw): number | null {
  const value =
    user.driver_id ??
    user.driverDataId ??
    user.driver_data_id ??
    user.driver_data?.id ??
    user.id;

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function getUserId(user: UserRaw): number | null {
  const parsed = Number(user.user_id ?? user.id);
  return Number.isFinite(parsed) ? parsed : null;
}

function isDriverUser(user: UserRaw) {
  const normalizedRole = safeLower(user.rol || user.role);
  return (
    normalizedRole.includes("driver") ||
    normalizedRole.includes("chofer") ||
    Boolean(user.driver_id || user.driver_data_id || user.driver_data?.id)
  );
}

function normalizeDriverOption(user: UserRaw): DriverOption | null {
  const id = getDriverOptionId(user);
  if (!id) return null;

  const vehicleType =
    safeString(user.vehicle_type) ||
    safeString(user.vehicleType) ||
    safeString(user.driver_data?.vehicle_type) ||
    safeString(user.driver_data?.vehicleType);

  const vehiclePlate =
    safeString(user.vehicle_plate) ||
    safeString(user.vehiclePlate) ||
    safeString(user.patente) ||
    safeString(user.driver_data?.vehicle_plate) ||
    safeString(user.driver_data?.vehiclePlate) ||
    safeString(user.driver_data?.patente);

const displayName = normalizeUserName(user);

return {
  id,
  userId: getUserId(user),
  displayName,
  label: displayName,
};
}

function normalizeDriverRaw(
  driver: DriverRaw,
  usersById: Map<string, UserRaw>,
): DriverOption | null {
  const id = Number(driver.id);
  if (!Number.isFinite(id)) return null;

  const userId =
    driver.user_id !== null && driver.user_id !== undefined
      ? Number(driver.user_id)
      : null;

  const user = userId !== null ? usersById.get(String(userId)) : undefined;

  const vehicleType =
    safeString(driver.vehiculo) ||
    safeString(driver.vehicle_type) ||
    safeString(driver.vehicleType);

  const vehiclePlate =
    safeString(driver.patente) ||
    safeString(driver.vehicle_plate) ||
    safeString(driver.vehiclePlate);

const displayName = user ? normalizeUserName(user) : `Driver ${id}`;

return {
  id,
  userId: userId !== null && Number.isFinite(userId) ? userId : null,
  displayName,
  label: displayName,
};
}

function uniqueDriverOptions(drivers: DriverOption[]) {
  const byId = new Map<number, DriverOption>();

  drivers.forEach((driver) => {
    if (!byId.has(driver.id)) byId.set(driver.id, driver);
  });

  return Array.from(byId.values()).sort((a, b) => a.label.localeCompare(b.label));
}

function badgeStyle(tone: StatusTone): React.CSSProperties {
  const palette = {
    neutral: {
      background: "rgba(255,255,255,0.06)",
      color: "var(--text-primary)",
      border: "1px solid var(--border)",
    },
    primary: {
      background: "var(--primary-soft)",
      color: "var(--text-primary)",
      border: "1px solid var(--border)",
    },
    success: {
      background: "rgba(107,162,125,0.14)",
      color: "var(--success)",
      border: "1px solid rgba(107,162,125,0.24)",
    },
    warning: {
      background: "rgba(200,144,52,0.14)",
      color: "var(--warning)",
      border: "1px solid rgba(200,144,52,0.24)",
    },
    danger: {
      background: "rgba(185,100,95,0.14)",
      color: "var(--danger)",
      border: "1px solid rgba(185,100,95,0.24)",
    },
  };

  return {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minHeight: "30px",
    padding: "0 12px",
    borderRadius: "999px",
    fontSize: "12px",
    fontWeight: 700,
    whiteSpace: "nowrap",
    ...palette[tone],
  };
}

function formatCurrency(value: number | null) {
  if (value === null) return "—";
  return new Intl.NumberFormat("es-AR", {
    style: "currency",
    currency: "ARS",
    maximumFractionDigits: 0,
  }).format(value);
}

function DriverCombobox({
  label,
  value,
  drivers,
  disabled,
  placeholder = "Buscar driver...",
  onChange,
}: {
  label?: string;
  value: string;
  drivers: DriverOption[];
  disabled?: boolean;
  placeholder?: string;
  onChange: (driverId: string) => void;
}) {
  const selectedDriver = drivers.find((driver) => String(driver.id) === value);
  const [query, setQuery] = useState(selectedDriver?.label || "");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const currentDriver = drivers.find((driver) => String(driver.id) === value);
    setQuery(currentDriver?.label || "");
  }, [drivers, value]);

  const visibleDrivers = useMemo(() => {
    const normalizedQuery = safeLower(query);
    if (!normalizedQuery) return drivers.slice(0, 40);

    return drivers
      .filter((driver) => safeLower(driver.label).includes(normalizedQuery))
      .slice(0, 40);
  }, [drivers, query]);

  const selectDriver = (driver: DriverOption) => {
    onChange(String(driver.id));
    setQuery(driver.label);
    setOpen(false);
  };

  return (
    <label style={labelStyle}>
      {label ? <span style={labelTextStyle}>{label}</span> : null}

      <div style={{ position: "relative", width: "100%" }}>
        <input
          value={query}
          disabled={disabled}
          placeholder={drivers.length ? placeholder : "Sin drivers"}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            if (!event.target.value) onChange("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setOpen(false);
          }}
          style={{
            ...selectBaseStyle,
            minHeight: "42px",
            borderRadius: "14px",
            background: "var(--surface)",
            color: "var(--text-primary)",
            cursor: disabled ? "not-allowed" : "text",
            opacity: disabled ? 0.68 : 1,
          }}
        />

        {open && !disabled ? (
          <div
            style={{
              position: "absolute",
              zIndex: 20,
              left: 0,
              right: 0,
              top: "calc(100% + 6px)",
              maxHeight: "240px",
              overflowY: "auto",
              border: "1px solid var(--border)",
              borderRadius: "14px",
              background: "var(--surface-alt)",
              boxShadow: "var(--shadow-lg)",
              padding: "6px",
            }}
          >
            {visibleDrivers.length ? (
              visibleDrivers.map((driver) => (
                <button
                  key={driver.id}
                  type="button"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    selectDriver(driver);
                  }}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    border: "none",
                    borderRadius: "10px",
                    background:
                      String(driver.id) === value
                        ? "var(--primary-soft)"
                        : "transparent",
                    color: "var(--text-primary)",
                    padding: "10px 12px",
                    cursor: "pointer",
                    fontSize: "13px",
                  }}
                >
                  {driver.label}
                </button>
              ))
            ) : (
              <div style={{ ...mutedTextStyle, padding: "10px 12px" }}>
                Sin resultados
              </div>
            )}
          </div>
        ) : null}
      </div>
    </label>
  );
}

export default function Deliveries() {
  const { token, permissions } = useAuth();
  // Asignar chofer pide envios.asignar (el servidor también).
  const puedeAsignar = !!permissions?.includes("envios.asignar");
  // Logística inversa: mismo permiso que el servidor (envios.devoluciones).
  const canReverse = !!permissions?.includes("envios.devoluciones");

  const [deliveries, setDeliveries] = useState<DeliveryView[]>([]);
  const [drivers, setDrivers] = useState<DriverOption[]>([]);
  const [stores, setStores] = useState<StoreOption[]>([]);
  const [selectedDeliveryIds, setSelectedDeliveryIds] = useState<Set<number>>(
    () => new Set(),
  );
  const [bulkDriverId, setBulkDriverId] = useState("");
  const [bulkAssigning, setBulkAssigning] = useState(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedRow, setSelectedRow] = useState<DeliveryView | null>(null);
  const [pageSize, setPageSize] = useState<number>(20);
  const [currentPage, setCurrentPage] = useState<number>(1);

  // Refresco manual: vuelve a consultar sin tapar la tabla con «Cargando».
  const [refreshing, setRefreshing] = useState(false);

  // Filtros: se aplican solos (selectores al instante, textos y fechas con
  // debounce) y viven en la URL. Sin parámetros arranca en "Hoy" (fecha
  // operativa AR) -- nunca sin filtro -- para no descargar el historial
  // completo; un rango incompleto pide confirmación (checkDateRange).
  const filters = useDeliveryFilters();
  const appliedFilters = filters.applied;
  useFilterStyles();

  // Evita que una respuesta vieja (de un filtro de fecha ya reemplazado)
  // pise a la más nueva si llega tarde -- solo se aplica la última
  // solicitud en vuelo.
  const loadRequestRef = useRef(0);

  const loadData = async (
    dateFrom: string,
    dateTo: string,
    dateType: DateType,
    { silent = false }: { silent?: boolean } = {},
  ) => {
    const requestId = ++loadRequestRef.current;
    if (silent) setRefreshing(true);
    else setLoading(true);
    setError(null);

    try {
      const deliveriesParams = new URLSearchParams();
      deliveriesParams.set("date_type", dateType);
      if (dateFrom) deliveriesParams.set("date_from", dateFrom);
      if (dateTo) deliveriesParams.set("date_to", dateTo);
      const deliveriesQuery = deliveriesParams.toString();
      const deliveriesUrl = deliveriesQuery
        ? `/v2/deliveries?${deliveriesQuery}`
        : "/v2/deliveries";

      // Tiendas y choferes: solo los nombres (GET /v2/deliveries/options). Antes
      // se pedían las listas completas de tiendas, usuarios y choferes, y sin
      // las casillas de datos y de usuarios la pantalla no cargaba.
      const [deliveriesRes, optionsRes] = await Promise.all([
        authFetch(deliveriesUrl, { token }),
        authFetch("/v2/deliveries/options", { token }),
      ]);

      if (requestId !== loadRequestRef.current) return;

      const deliveriesJson: DeliveriesResponse = await deliveriesRes
        .json()
        .catch(() => ({}));
      const optionsJson: any = await optionsRes.json().catch(() => ({}));

      if (!deliveriesRes.ok || deliveriesJson?.ok === false) {
        throw new Error(deliveriesJson?.error || "No se pudieron cargar los envíos");
      }

      if (!optionsRes.ok || optionsJson?.ok === false) {
        throw new Error(optionsJson?.error || "No se pudieron cargar las tiendas y los choferes");
      }

      const optionDrivers: any[] = Array.isArray(optionsJson.drivers) ? optionsJson.drivers : [];
      const storesJson: StoresResponse = { stores: optionsJson.stores ?? [] };
      const usersJson: UsersResponse = {
        users: optionDrivers.map((d) => ({ id: d.user_id, username: d.username, first_name: d.first_name, last_name: d.last_name })),
      };
      const driversJson: DriversResponse = { drivers: optionDrivers };

      const users = toUserArray(usersJson);
      const usersById = new Map<string, UserRaw>();

      users.forEach((user) => {
        if (user.id !== null && user.id !== undefined) {
          usersById.set(String(user.id), user);
        }
      });

      const driverOptionsFromDrivers = toDriverArray(driversJson)
        .map((driver) => normalizeDriverRaw(driver, usersById))
        .filter((driver): driver is DriverOption => Boolean(driver));

      const driverOptionsFromUsers = users
        .filter(isDriverUser)
        .map(normalizeDriverOption)
        .filter((driver): driver is DriverOption => Boolean(driver));

      const driverOptions = uniqueDriverOptions(
        driverOptionsFromDrivers.length
          ? driverOptionsFromDrivers
          : driverOptionsFromUsers,
      );

      setDrivers(driverOptions);

      const storesMap = new Map<string, string>();
      const normalizedStores = toStoreArray(storesJson);

      normalizedStores.forEach((store) => {
        if (store?.id !== null && store?.id !== undefined) {
          storesMap.set(String(store.id), normalizeStoreName(store));
        }
      });

      // Tiendas por store_id (la Store es la unidad logística; dos tiendas
      // con el mismo nombre no se mezclan).
      setStores(
        Array.from(storesMap.entries())
          .filter(([, name]) => name && name !== "—")
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );

      const deliveryRows = extractDeliveryRows(deliveriesJson);
      const statusRows = toArray(deliveriesJson.status);
      const financialRows = toArray(deliveriesJson.financials);

      const statusesByDeliveryId = new Map<number, DeliveryStatusRaw[]>();

      statusRows.forEach((status) => {
        const deliveryId = Number(status.delivery_id);
        if (!Number.isFinite(deliveryId)) return;

        const list = statusesByDeliveryId.get(deliveryId) || [];
        list.push(status);
        statusesByDeliveryId.set(deliveryId, list);
      });

      const financialByDeliveryId = new Map<number, DeliveryFinancialRaw>();

      financialRows.forEach((financial) => {
        const deliveryId = Number(financial.delivery_id);
        if (!Number.isFinite(deliveryId)) return;

        financialByDeliveryId.set(deliveryId, financial);
      });

      const backendIsFlattened =
        deliveryRows.length > 0 &&
        deliveryRows.some(
          (row) =>
            row.status !== undefined ||
            row.status_ml !== undefined ||
            row.precio_cliente !== undefined ||
            row.precio_chofer !== undefined ||
            row.total !== undefined,
        );

      const merged = deliveryRows
        .filter((delivery) => Number.isFinite(Number(delivery.id)))
        .map((delivery) => {
          const id = Number(delivery.id);
          const statuses = statusesByDeliveryId.get(id) || [];
          const latestStatus = statuses[statuses.length - 1];
          const financial = financialByDeliveryId.get(id);

          const resolvedAccountName = resolveAccountName(delivery);

          const resolvedStoreName =
            storesMap.get(String(delivery.store_id ?? "")) ||
            "—";

          const status = backendIsFlattened
            ? safeString(delivery.status_ml) ||
              safeString(delivery.status) ||
              "Sin estado"
            : safeString(latestStatus?.status_ml) ||
              safeString(latestStatus?.status) ||
              "Sin estado";

          const providerStatusMl = backendIsFlattened
            ? safeString(delivery.status_ml)
            : safeString(latestStatus?.status_ml);
          const providerSubstatus = backendIsFlattened
            ? safeString(delivery.substatus)
            : safeString(latestStatus?.substatus);
          const providerSubstatusMl = backendIsFlattened
            ? safeString(delivery.substatus_ml)
            : safeString(latestStatus?.substatus_ml);
          const providerVisible = resolveProviderVisibleStatus({
            statusMl: providerStatusMl,
            substatus: providerSubstatus,
            substatusMl: providerSubstatusMl,
            opsStatus: safeString(delivery.ops_status),
          });

          return {
            id,
            driver_id:
  delivery.driver_id !== null && delivery.driver_id !== undefined
    ? Number(delivery.driver_id)
    : delivery.assigned_driver_id !== null && delivery.assigned_driver_id !== undefined
      ? Number(delivery.assigned_driver_id)
      : null,
            seller_id:
              delivery.seller_id !== null && delivery.seller_id !== undefined
                ? Number(delivery.seller_id)
                : null,
            store_id:
              delivery.store_id !== null && delivery.store_id !== undefined
                ? Number(delivery.store_id)
                : null,
            account_id:
              delivery.account_id !== null && delivery.account_id !== undefined
                ? Number(delivery.account_id)
                : null,
            account_name: resolvedAccountName ||
              (delivery.account_id !== null && delivery.account_id !== undefined
                ? `Cuenta #${delivery.account_id}`
                : "—"),
            store_name: resolvedStoreName,
            id_venta_ml: safeString(delivery.id_venta_ml) || "—",
            tracking: safeString(delivery.tracking) || "—",
            origen: safeString(delivery.origen) || "—",
            nombre_destinatario: safeString(delivery.nombre_destinatario) || "—",
            direccion: safeString(delivery.direccion) || "—",
            codigo_postal: safeString(delivery.codigo_postal) || "—",
            // Localidad es la localidad; la provincia va aparte (antes se
            // mostraba la provincia en esta columna).
            localidad: safeString(delivery.localidad) || "—",
            provincia: safeString(delivery.provincia) || "—",
            zona_entrega: "",
            tipo_envio: safeString(delivery.tipo_envio) || "—",
            is_turbo: Boolean(delivery.is_turbo),
            chofer: deliveryDriverLabel(delivery, driverOptions),
            assigned_driver_id: resolveAssignedDriverId(delivery),
            effective_driver_source: delivery.effective_driver_source,
            reverse_kind: safeString(delivery.reverse_kind).toUpperCase(),
            aditional_notes: safeString(delivery.aditional_notes),
            status,
            ops_status: safeString(delivery.ops_status),
            provider_status: providerStatusMl,
            provider_visible_key: providerVisible.key,
            provider_visible_label: providerVisible.label,
            fecha_sistema: safeString(delivery.fecha_sistema) || safeString(delivery.fecha_wynflex),
            ultima_asignacion_at: safeString(delivery.ultima_asignacion_at),
            asignaciones: Number(delivery.asignaciones ?? 0),
            status_updated_by: backendIsFlattened
              ? safeString(delivery.updated_by) || "—"
              : safeString(latestStatus?.updated_by) || "—",
            fecha_wynflex: backendIsFlattened
              ? safeString(delivery.fecha_wynflex)
              : safeString(latestStatus?.fecha_wynflex),
            fecha_venta: resolveSaleDate(delivery),
            fecha_venta_real: resolveRealSaleDate(delivery),
            fecha_colecta: resolveCollectionDate(delivery),
            updated_at: backendIsFlattened
              ? safeString(delivery.updated_at)
              : safeString(latestStatus?.updated_at),
            precio_cliente: backendIsFlattened
              ? toNumber(delivery.precio_cliente)
              : toNumber(financial?.precio_cliente),
            precio_chofer: backendIsFlattened
              ? toNumber(delivery.precio_chofer)
              : toNumber(financial?.precio_chofer),
            telefono_destinatario: safeString(delivery.telefono_destinatario),
            email_destinatario: safeString(delivery.email_destinatario),
            comentario_destino: safeString(delivery.comentario_destino),
          };
        });

      setDeliveries(
        merged.sort((a, b) => {
          const dateA = normalizeDateInput(a.fecha_venta || a.fecha_wynflex || a.updated_at);
          const dateB = normalizeDateInput(b.fecha_venta || b.fecha_wynflex || b.updated_at);

          if (dateA && dateB && dateA !== dateB) return dateB.localeCompare(dateA);
          if (dateA && !dateB) return -1;
          if (!dateA && dateB) return 1;

          return b.id - a.id;
        }),
      );
    } catch (err) {
      if (requestId !== loadRequestRef.current) return;
      setError(err instanceof Error ? err.message : "Error cargando envíos");
    } finally {
      if (requestId === loadRequestRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  // «Actualizar envíos»: misma consulta (tipo de fecha, rango y filtros), sin
  // limpiar la selección ni la página. Deshabilitado mientras hay una
  // consulta en curso; si igual se pisaran, gana la última (loadRequestRef).
  const refreshData = () => {
    if (loading || refreshing) return;
    loadData(appliedFilters.dateFrom, appliedFilters.dateTo, appliedFilters.dateType, { silent: true });
  };

  useEffect(() => {
    loadData(appliedFilters.dateFrom, appliedFilters.dateTo, appliedFilters.dateType);
  }, [token, appliedFilters.dateFrom, appliedFilters.dateTo, appliedFilters.dateType]);

  // Opciones de los filtros. Estado Lynx: el ciclo completo de opsService.
  // Estado proveedor: las mismas claves/etiquetas VISIBLES que la columna
  // (resolveProviderVisibleStatus: subestado si corresponde, o el fallback a
  // Estado Lynx sin proveedor), más los códigos conocidos de ML como
  // opciones siempre disponibles aunque hoy no haya ningún envío así. Las
  // opciones «Sin …» son envíos sin ese dato.
  const filterOptions = useMemo<DeliveryFilterOptions>(() => {
    const providerOptions = new Map<string, string>(Object.entries(ML_STATUS_LABEL));
    deliveries.forEach((row) => {
      if (row.provider_visible_key) providerOptions.set(row.provider_visible_key, row.provider_visible_label);
    });

    const driverOptions = new Map<string, string>();
    drivers.forEach((driver) => driverOptions.set(String(driver.id), driver.displayName));
    // Un chofer efectivo que no vino en /v2/drivers igual se puede elegir.
    deliveries.forEach((row) => {
      if (row.assigned_driver_id !== null && !driverOptions.has(String(row.assigned_driver_id))) {
        driverOptions.set(String(row.assigned_driver_id), row.chofer && row.chofer !== "—" ? row.chofer : `Chofer #${row.assigned_driver_id}`);
      }
    });

    const distinct = (values: string[]) =>
      Array.from(new Set(values.filter((v) => v && v !== "—"))).sort((a, b) => a.localeCompare(b));

    return {
      opsStatuses: [
        ...Object.entries(OPS_STATUS_META).map(([value, meta]) => ({ value, label: meta.label })),
        { value: NONE, label: "Sin estado Lynx" },
      ],
      providerStatuses: [
        ...Array.from(providerOptions.entries())
          .map(([value, label]) => ({ value, label }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        { value: NONE, label: "Sin estado del proveedor" },
      ],
      stores: [
        ...stores.map((store) => ({ value: store.id, label: store.name })),
        { value: NONE, label: "Sin tienda" },
      ],
      drivers: Array.from(driverOptions.entries())
        .map(([value, label]) => ({ value, label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      origenes: distinct(deliveries.map((row) => row.origen)),
      tiposEnvio: distinct(deliveries.map((row) => row.tipo_envio)),
    };
  }, [deliveries, drivers, stores]);

  // Fechas: las filtra el backend (date_type + date_from/date_to). El resto,
  // matchesFilters: OR dentro de cada selección múltiple, AND entre filtros.
  const filteredRows = useMemo(
    () => deliveries.filter((row) => matchesFilters(row, appliedFilters)),
    [deliveries, appliedFilters],
  );

  const filterChips = useMemo(() => {
    const storeNames = new Map(filterOptions.stores.map((o) => [o.value, o.label]));
    const driverNames = new Map(filterOptions.drivers.map((o) => [o.value, o.label]));
    const providerStatusNames = new Map(filterOptions.providerStatuses.map((o) => [o.value, o.label]));
    return activeFilterChips(appliedFilters, {
      storeName: (id) => storeNames.get(id) ?? `Tienda #${id}`,
      driverName: (id) => driverNames.get(id) ?? `Chofer #${id}`,
      providerStatusName: (key) => providerStatusNames.get(key) ?? key,
    });
  }, [appliedFilters, filterOptions]);

  // KPIs por Estado Lynx (ver deliveryStatus.ts: qué estados entran en cada uno).
  const totalRows = deliveries.length;
  const visibleRows = filteredRows.length;
  const kpis = useMemo(() => countOpsKpis(filteredRows), [filteredRows]);

  const totalPages = useMemo(() => {
    if (pageSize === 0) return 1;
    return Math.max(1, Math.ceil(filteredRows.length / pageSize));
  }, [filteredRows.length, pageSize]);

  const paginatedRows = useMemo(() => {
    if (pageSize === 0) return filteredRows;
    const start = (currentPage - 1) * pageSize;
    return filteredRows.slice(start, start + pageSize);
  }, [filteredRows, currentPage, pageSize]);

  // QR de la etiqueta de ML de los envíos de esta página (se vuelven a pedir
  // cada vez que la lista se recarga).
  const labelQrs = useLabelQrs(paginatedRows.map((row) => row.id), token, deliveries);

  const paginationStart =
    filteredRows.length === 0
      ? 0
      : pageSize === 0
        ? 1
        : (currentPage - 1) * pageSize + 1;

  const paginationEnd =
    pageSize === 0
      ? filteredRows.length
      : Math.min(currentPage * pageSize, filteredRows.length);

  useEffect(() => {
    setCurrentPage(1);
    setSelectedDeliveryIds(new Set());
  }, [appliedFilters, pageSize]);

  useEffect(() => {
    if (currentPage > totalPages) setCurrentPage(totalPages);
  }, [currentPage, totalPages]);

  const visibleSelectedCount = useMemo(
    () => paginatedRows.filter((row) => selectedDeliveryIds.has(row.id)).length,
    [paginatedRows, selectedDeliveryIds],
  );

  const selectedRowsCount = selectedDeliveryIds.size;

  const allVisibleRowsSelected =
    paginatedRows.length > 0 && visibleSelectedCount === paginatedRows.length;

  const toggleDeliverySelection = (deliveryId: number) => {
    setSelectedDeliveryIds((prev) => {
      const next = new Set(prev);

      if (next.has(deliveryId)) next.delete(deliveryId);
      else next.add(deliveryId);

      return next;
    });
  };

  const toggleCurrentPageSelection = () => {
    setSelectedDeliveryIds((prev) => {
      const next = new Set(prev);

      if (allVisibleRowsSelected) {
        paginatedRows.forEach((row) => next.delete(row.id));
      } else {
        paginatedRows.forEach((row) => next.add(row.id));
      }

      return next;
    });
  };

  const assignDriverRequest = async (deliveryId: number, driverId: number) => {
    const response = await authFetch(`/v2/deliveries/${deliveryId}/driver`, {
      method: "PUT",
      token,
      json: true,
      body: JSON.stringify({ driverId }),
    });

    const json = await response.json().catch(() => ({}));

    if (!response.ok || json?.ok === false) {
      throw new Error(json?.error || "No se pudo asignar el driver");
    }
  };

  // PUT /:id/driver escribe la asignación MANUAL (deliveries.driver_id). El
  // chofer efectivo (columna Chofer y filtro «Asignado») solo cambia si el
  // envío no está en un recorrido abierto, en el Baúl o entregado por
  // recorrido: en esos casos manda el recorrido, igual que al recargar.
  const updateAssignedDriverLocally = (deliveryIds: number[], driverId: number) => {
    const selectedDriver = drivers.find((driver) => driver.id === driverId);
    const nextDriverName = selectedDriver?.displayName || "Driver asignado";
    const deliveryIdSet = new Set(deliveryIds);
    const routeGoverned = (source: string | null | undefined) =>
      source === "ROUTE" || source === "BAUL" || source === "ROUTE_DELIVERED";

    const apply = (delivery: DeliveryView): DeliveryView =>
      routeGoverned(delivery.effective_driver_source)
        ? { ...delivery, driver_id: driverId }
        : {
            ...delivery,
            driver_id: driverId,
            chofer: nextDriverName,
            assigned_driver_id: driverId,
            effective_driver_source:
              delivery.effective_driver_source === undefined ? undefined : "LEGACY",
          };

    setDeliveries((prev) =>
      prev.map((delivery) => (deliveryIdSet.has(delivery.id) ? apply(delivery) : delivery)),
    );

    setSelectedRow((prev) => (prev && deliveryIdSet.has(prev.id) ? apply(prev) : prev));
  };

  const handleBulkAssignDriver = async () => {
    const driverId = Number(bulkDriverId);
    if (!Number.isFinite(driverId) || !selectedRowsCount) return;

    const deliveryIds = Array.from(selectedDeliveryIds);

    setBulkAssigning(true);
    setError(null);

    try {
      await Promise.all(
        deliveryIds.map((deliveryId) => assignDriverRequest(deliveryId, driverId)),
      );

      updateAssignedDriverLocally(deliveryIds, driverId);
      setSelectedDeliveryIds(new Set());
      setBulkDriverId("");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Error asignando driver a los envíos seleccionados",
      );
    } finally {
      setBulkAssigning(false);
    }
  };

  // CSV de lo filtrado (todas las páginas). Fechas en hora argentina; una
  // fecha que el envío no tiene queda vacía (ver deliveryCsv.ts).
  const exportCsv = () => {
    const content = buildDeliveriesCsv(
      filteredRows.map((row) => ({ ...row, fecha_venta: row.fecha_venta_real })),
    );

    const blob = new Blob(["\ufeff" + content], {
      type: "text/csv;charset=utf-8;",
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = `lynx-envios-${getArgentinaDateKey()}.csv`;
    link.click();

    URL.revokeObjectURL(url);
  };

  return (
    <div style={pageWrapStyle}>
      <div style={headerRowStyle}>
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <h1 style={titleStyle}>Envíos</h1>
          <button
            type="button"
            className={`lx-icon-btn${loading || refreshing ? " is-spinning" : ""}`}
            onClick={refreshData}
            disabled={loading || refreshing}
            title="Actualizar envíos"
            aria-label="Actualizar envíos"
            aria-busy={loading || refreshing}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>

        {/* KPIs por Estado Lynx. Cada uno documenta en su tooltip qué estados
            incluye (ver deliveryStatus.ts). */}
        <div style={kpiStripStyle} aria-label="Indicadores">
          {[
            { label: "Cargados", value: totalRows, title: "Envíos del rango de fechas consultado (antes de los demás filtros)." },
            { label: "Visibles", value: visibleRows, title: "Envíos que cumplen todos los filtros aplicados." },
            { label: "Entregados", value: kpis.delivered, title: `Estado Lynx: ${kpiDescription(KPI_DELIVERED)}.` },
            { label: "Pendientes", value: kpis.pending, title: `Estado Lynx no terminal: ${kpiDescription(KPI_PENDING)}. No incluye cancelados.` },
            { label: "Cancelados", value: kpis.cancelled, title: `Estado Lynx: ${kpiDescription(KPI_CANCELLED)} (terminal, no cuenta como pendiente).` },
            ...(kpis.unknown
              ? [{ label: "Sin estado Lynx", value: kpis.unknown, title: "Envíos sin estado interno de Lynx: no se cuentan ni como pendientes ni como entregados." }]
              : []),
          ].map((kpi) => (
            <div key={kpi.label} style={kpiItemStyle} title={kpi.title}>
              <span style={kpiItemLabelStyle}>{kpi.label}</span>
              <span style={kpiItemValueStyle}>{loading ? "…" : kpi.value}</span>
            </div>
          ))}
        </div>
      </div>

      <DeliveryFiltersPanel
        draft={filters.draft}
        onChange={filters.update}
        onFlush={filters.flush}
        busy={filters.pending || loading || refreshing}
        chips={filterChips}
        options={filterOptions}
        notice={filters.notice}
        exportDisabled={!filteredRows.length}
        onConfirmNotice={filters.confirmNotice}
        onDismissNotice={filters.dismissNotice}
        onRemoveChip={filters.removeChip}
        onToday={filters.today}
        onClear={filters.reset}
        onExport={exportCsv}
      />

      <Card style={{ padding: "0", overflow: "visible" }}>
        <div style={puedeAsignar ? bulkAssignBarStyle : { display: "none" }}>
          <div
            style={{
              display: "flex",
              alignItems: "flex-end",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ minWidth: "360px" }}>
              <DriverCombobox
                label="Asignación de driver"
                value={bulkDriverId}
                drivers={drivers}
                disabled={bulkAssigning || !drivers.length || !selectedRowsCount}
                placeholder="Buscar driver..."
                onChange={setBulkDriverId}
              />
            </div>

            <Button
              variant="primary"
              onClick={handleBulkAssignDriver}
              disabled={
                bulkAssigning ||
                !selectedRowsCount ||
                !bulkDriverId ||
                !drivers.length
              }
            >
              {bulkAssigning
                ? "Asignando..."
                : selectedRowsCount
                  ? `Asignar a ${selectedRowsCount} envío${
                      selectedRowsCount === 1 ? "" : "s"
                    }`
                  : "Seleccioná envíos"}
            </Button>

            {selectedRowsCount ? (
              <Button
                variant="ghost"
                onClick={() => setSelectedDeliveryIds(new Set())}
                disabled={bulkAssigning}
              >
                Limpiar selección
              </Button>
            ) : null}
          </div>

          <div style={{ color: "var(--text-secondary)", fontSize: "13px" }}>
            {selectedRowsCount
              ? `${selectedRowsCount} seleccionado${
                  selectedRowsCount === 1 ? "" : "s"
                }`
              : "Seleccioná uno o varios envíos desde la tabla"}
          </div>
        </div>

        {loading ? (
          <div style={emptyStateStyle}>Cargando envíos...</div>
        ) : error ? (
          <div style={{ ...emptyStateStyle, color: "var(--danger)" }}>
            {error}
          </div>
        ) : !filteredRows.length ? (
          <div style={emptyStateStyle}>
            No hay envíos para los filtros seleccionados.
          </div>
        ) : (
          <div style={tableWrapStyle}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={{ ...thStyle, width: "48px" }}>
                    <input
                      type="checkbox"
                      checked={allVisibleRowsSelected}
                      onChange={toggleCurrentPageSelection}
                      onClick={(event) => event.stopPropagation()}
                      style={checkboxStyle}
                      aria-label="Seleccionar envíos visibles"
                    />
                  </th>
                  <th style={{ ...thStyle, width: "70px" }}>QR</th>
                  <th style={thStyle}>Tracking</th>
                  <th style={thStyle}>Tienda</th>
                  <th style={thStyle}>Comprador</th>
                  <th style={thStyle}>Dirección</th>
                  <th style={thStyle}>CP</th>
                  <th style={thStyle}>Localidad</th>
                  <th style={thStyle}>Zona de entrega</th>
                  <th style={thStyle}>Chofer asignado</th>
                  <th style={thStyle}>Estado Lynx</th>
                  <th style={thStyle}>Estado proveedor</th>
                </tr>
              </thead>

              <tbody>
                {paginatedRows.map((row) => (
                  <tr
                    key={row.id}
                    onClick={() => setSelectedRow(row)}
                    style={{
                      cursor: "pointer",
                      transition: "background var(--transition-base)",
                    }}
                    onMouseEnter={(event) => {
                      event.currentTarget.style.background =
                        "var(--surface-alt)";
                    }}
                    onMouseLeave={(event) => {
                      event.currentTarget.style.background = "transparent";
                    }}
                  >
                    <td
                      style={tdStyle}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={selectedDeliveryIds.has(row.id)}
                        onChange={() => toggleDeliverySelection(row.id)}
                        style={checkboxStyle}
                        aria-label={`Seleccionar envío ${row.id}`}
                      />
                    </td>

                    <td style={tdStyle}>
                      <LabelQrCell qr={labelQrs[row.id]} tracking={row.tracking} />
                    </td>

                    <td style={tdStyle}>
                      <div style={{ fontWeight: 700 }}>{row.tracking || "—"}</div>
                      <div style={mutedTextStyle}>#{row.id}</div>
                    </td>

                    <td style={tdStyle}>
                      <div style={{ fontWeight: 700 }}>
                        {row.store_name || "—"}
                      </div>
                    </td>

                    <td style={tdStyle}>{row.nombre_destinatario || "—"}</td>
                    <td style={tdStyle}>{row.direccion || "—"}</td>
                    <td style={tdStyle}>{row.codigo_postal || "—"}</td>
                    <td style={tdStyle}>
                      <div>{row.localidad || "—"}</div>
                      {row.provincia && row.provincia !== "—" ? (
                        <div style={mutedTextStyle}>{row.provincia}</div>
                      ) : null}
                    </td>

                    <td style={tdStyle}>
                      <span style={badgeStyle("neutral")}>
                        {row.zona_entrega || "—"}
                      </span>
                    </td>

                    <td style={tdStyle}>
                      {row.chofer && row.chofer !== "—" ? (
                        <span style={badgeStyle("primary")}>{row.chofer}</span>
                      ) : (
                        <span style={badgeStyle("neutral")}>Sin asignar</span>
                      )}
                    </td>

                    <td style={tdStyle}>
                      {/* Estado interno de Lynx: solo ops_status, nunca el texto comercial. */}
                      <span style={badgeStyle(opsStatusMeta(row.ops_status).tone)}>
                        {opsStatusMeta(row.ops_status).label}
                      </span>
                    </td>

                    <td style={tdStyle}>
                      {/* Estado visible del proveedor: subestado si corresponde
                          (p. ej. "Destinatario ausente"), o el estado Lynx como
                          fallback si el envío no tiene estado de proveedor. */}
                      <span style={badgeStyle(getStatusTone(row.provider_visible_label))}>
                        {row.provider_visible_label}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {!loading && !error && filteredRows.length ? (
          <div style={bottomPaginationStyle}>
            <label style={{ ...labelStyle, width: "160px" }}>
              <span style={labelTextStyle}>Mostrar</span>
              <select
                value={pageSize === 0 ? "all" : String(pageSize)}
                onChange={(event) => {
                  const value = event.target.value;
                  setPageSize(value === "all" ? 0 : Number(value));
                }}
                style={{ ...selectBaseStyle, minHeight: "42px" }}
              >
                <option value="10">10</option>
                <option value="20">20</option>
                <option value="50">50</option>
                <option value="100">100</option>
                <option value="all">Todos</option>
              </select>
            </label>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "10px",
                flexWrap: "wrap",
                color: "var(--text-secondary)",
                fontSize: "13px",
              }}
            >
              <span>
                Mostrando {paginationStart}–{paginationEnd} de{" "}
                {filteredRows.length}
              </span>

              <button
                type="button"
                onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
                disabled={pageSize === 0 || currentPage <= 1}
                style={{
                  ...paginationButtonStyle,
                  ...(pageSize === 0 || currentPage <= 1
                    ? paginationButtonDisabledStyle
                    : {}),
                }}
              >
                Anterior
              </button>

              <span>
                Página {pageSize === 0 ? 1 : currentPage} de {totalPages}
              </span>

              <button
                type="button"
                onClick={() =>
                  setCurrentPage((prev) => Math.min(totalPages, prev + 1))
                }
                disabled={pageSize === 0 || currentPage >= totalPages}
                style={{
                  ...paginationButtonStyle,
                  ...(pageSize === 0 || currentPage >= totalPages
                    ? paginationButtonDisabledStyle
                    : {}),
                }}
              >
                Siguiente
              </button>
            </div>
          </div>
        ) : null}
      </Card>

      {selectedRow ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 100,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
            background: "rgba(0,0,0,0.65)",
          }}
        >
          <div
            style={{ position: "absolute", inset: 0 }}
            onClick={() => setSelectedRow(null)}
          />

          <Card
            style={{
              position: "relative",
              width: "100%",
              maxWidth: "760px",
              maxHeight: "85vh",
              overflowY: "auto",
            }}
          >
            <div style={headerRowStyle}>
              <div>
                <h2 style={{ margin: 0, color: "var(--text-primary)" }}>
                  Envío #{selectedRow.id}
                </h2>
                <div style={mutedTextStyle}>{selectedRow.store_name}</div>
              </div>

              <div style={{ display: "flex", gap: "8px" }}>
                {/* Etiqueta propia: la usa el bulto que no vino de Mercado
                    Libre y llego sin nada pegado. Si el envio ya tiene codigo,
                    reimprime ese mismo. */}
                <Button
                  variant="secondary"
                  onClick={async () => {
                    setError(null);
                    try {
                      await printPackageLabel(selectedRow.id, { token });
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "No se pudo imprimir la etiqueta");
                    }
                  }}
                >
                  Imprimir etiqueta
                </Button>

                <Button variant="ghost" onClick={() => setSelectedRow(null)}>
                  Cerrar
                </Button>
              </div>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: "14px",
                marginTop: "18px",
              }}
            >
              {[
                ["Tracking", selectedRow.tracking],
                ["ID venta ML", selectedRow.id_venta_ml],
                ["Estado Lynx", opsStatusMeta(selectedRow.ops_status).label],
                ["Estado proveedor", selectedRow.provider_visible_label],
                ["Store", selectedRow.store_name],
                ["Cuenta / integración", selectedRow.account_name || (selectedRow.account_id ? `Cuenta #${selectedRow.account_id}` : "—")],
                ["Fecha sistema", formatDate(selectedRow.fecha_sistema)],
                ["Fecha de colecta", formatDate(selectedRow.fecha_colecta)],
                ["Última asignación", selectedRow.ultima_asignacion_at
                  ? `${formatDate(selectedRow.ultima_asignacion_at)}${selectedRow.asignaciones > 1 ? ` · reasignado (${selectedRow.asignaciones})` : ""}`
                  : "—"],
                ["Fecha de venta", formatDate(selectedRow.fecha_venta)],
                ["Comprador", selectedRow.nombre_destinatario],
                ["Dirección", selectedRow.direccion],
                ["CP", selectedRow.codigo_postal],
                ["Localidad", selectedRow.localidad],
                ["Chofer", selectedRow.chofer],
                ["Teléfono", selectedRow.telefono_destinatario],
                ["Email", selectedRow.email_destinatario],
                ["Precio cliente", formatCurrency(selectedRow.precio_cliente)],
                ["Precio chofer", formatCurrency(selectedRow.precio_chofer)],
              ].map(([label, value]) => (
                <div
                  key={label}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: "16px",
                    background: "var(--surface-alt)",
                    padding: "14px",
                  }}
                >
                  <div style={labelTextStyle}>{label}</div>
                  <div>{value || "—"}</div>
                </div>
              ))}

              <div
                style={{
                  gridColumn: "1 / -1",
                  border: "1px solid var(--border)",
                  borderRadius: "16px",
                  background: "var(--surface-alt)",
                  padding: "14px",
                }}
              >
                <div style={labelTextStyle}>Comentario destino</div>
                <div>{selectedRow.comentario_destino || "—"}</div>
              </div>

              {/* Solo se muestra para envíos nativos de Lynx (ML/LightData: no aparece). */}
              <DeliveryTrackingPanel deliveryId={selectedRow.id} token={token} />
              <OpsHistoryPanel deliveryId={selectedRow.id} token={token} />
              {canReverse ? <ReverseLogisticsPanel deliveryId={selectedRow.id} token={token} /> : null}
              <DeliveryMlDataPanel deliveryId={selectedRow.id} token={token} />
            </div>
          </Card>
        </div>
      ) : null}
    </div>
  );
}