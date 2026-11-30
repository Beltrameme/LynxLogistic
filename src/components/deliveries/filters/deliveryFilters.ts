// Filtros de Lista de envíos: modelo y reglas puras (sin React).
//
// Reparto del trabajo:
//   · Tipo de fecha + Desde/Hasta los aplica el BACKEND (/v2/deliveries con
//     date_type/date_from/date_to): es lo que acota cuánto se descarga.
//   · Todo lo demás se aplica acá sobre lo que trajo ese rango.
//
// Semántica: OR dentro de cada filtro de selección múltiple (Estado Lynx =
// Entregado O En camino) y AND entre filtros (… Y Estado proveedor = Listo
// para enviar). Un filtro vacío no restringe nada.

import { formatDayKey, getArgentinaDateKey } from "../deliveryDates";
import { opsStatusMeta, REVERSE_KIND_LABEL } from "../deliveryStatus";

export type DateType = "sistema" | "colecta" | "asignacion";
export const DATE_TYPE_LABEL: Record<DateType, string> = {
  sistema: "Fecha sistema",
  colecta: "Fecha colecta",
  asignacion: "Fecha asignación",
};
export const DATE_TYPES = Object.keys(DATE_TYPE_LABEL) as DateType[];

export type MatchMode = "contains" | "exact" | "startsWith";
export const MATCH_MODE_LABEL: Record<MatchMode, string> = {
  contains: "Contiene",
  exact: "Exacto",
  startsWith: "Empieza con",
};

export type AssignedFilter = "all" | "yes" | "no";
export const ASSIGNED_LABEL: Record<AssignedFilter, string> = { all: "Todos", yes: "Sí", no: "No" };

// Logística inversa: "" = todos, "any" = con cualquier solicitud, "none" =
// sin solicitud, o un tipo puntual (CAMBIO, RECUPERO, VA_Y_VUELVE, OTRO).
export type ReverseFilter = "" | "any" | "none" | string;

export type TurboFilter = "" | "yes" | "no";

// Valor de las opciones "Sin …" de los multiselect (envío sin ese dato).
export const NONE = "__none__";

export type DeliveryFilters = {
  dateType: DateType;
  dateFrom: string;
  dateTo: string;
  opsStatuses: string[];      // ops_status (o NONE)
  providerStatuses: string[]; // row.provider_visible_key (resolveProviderVisibleStatus) (o NONE)
  storeIds: string[];         // store_id como texto (o NONE)
  tracking: string;
  trackingMode: MatchMode;
  mlId: string;
  mlIdMode: MatchMode;
  assigned: AssignedFilter;
  driverIds: string[];        // solo cuenta con assigned = "yes"
  origen: string;             // "" = todos
  tipoEnvio: string;          // "" = todos
  turbo: TurboFilter;
  reverse: ReverseFilter;
  destinatario: string;
  direccion: string;
  localidad: string;
  codigoPostal: string;
  observaciones: string;
  search: string;
};

export function emptyFilters(today: string = getArgentinaDateKey()): DeliveryFilters {
  return {
    dateType: "sistema",
    dateFrom: today,
    dateTo: today,
    opsStatuses: [],
    providerStatuses: [],
    storeIds: [],
    tracking: "",
    trackingMode: "contains",
    mlId: "",
    mlIdMode: "contains",
    assigned: "all",
    driverIds: [],
    origen: "",
    tipoEnvio: "",
    turbo: "",
    reverse: "",
    destinatario: "",
    direccion: "",
    localidad: "",
    codigoPostal: "",
    observaciones: "",
    search: "",
  };
}

// Asignado condicional: el chofer solo tiene sentido con «Sí». Al pasar a
// Todos/No se limpia para no dejar un filtro contradictorio escondido.
export function setAssigned(filters: DeliveryFilters, assigned: AssignedFilter): DeliveryFilters {
  return { ...filters, assigned, driverIds: assigned === "yes" ? filters.driverIds : [] };
}

// Lo mínimo que necesita un envío para poder filtrarse.
export type FilterableDelivery = {
  id: number;
  tracking: string;
  id_venta_ml: string;
  store_id: number | null;
  store_name: string;
  account_name: string;
  ops_status: string;
  provider_status: string;
  // Estado visible de «Estado proveedor» ya resuelto (ver
  // resolveProviderVisibleStatus en deliveryStatus.ts): subestado si
  // corresponde, o el fallback a Estado Lynx sin proveedor. Tabla y filtro
  // usan estos dos campos, nunca reclasifican por su cuenta.
  provider_visible_key: string;
  provider_visible_label: string;
  assigned_driver_id: number | null; // chofer EFECTIVO (relación real de asignación)
  chofer: string;
  origen: string;
  tipo_envio: string;
  is_turbo: boolean;
  reverse_kind: string;
  nombre_destinatario: string;
  direccion: string;
  localidad: string;
  provincia: string;
  codigo_postal: string;
  comentario_destino: string;
  aditional_notes: string;
};

const norm = (v: unknown) => (v === null || v === undefined ? "" : String(v)).trim().toLowerCase();
// Los campos sin dato vienen como "—" desde la vista: no cuentan como texto.
const value = (v: unknown) => {
  const s = norm(v);
  return s === "—" ? "" : s;
};

export function textMatches(field: unknown, query: string, mode: MatchMode = "contains") {
  const q = norm(query);
  if (!q) return true;
  const f = value(field);
  if (mode === "exact") return f === q;
  if (mode === "startsWith") return f.startsWith(q);
  return f.includes(q);
}

const inSet = (selected: string[], v: string) => selected.length === 0 || selected.includes(v || NONE);

export function matchesFilters(row: FilterableDelivery, f: DeliveryFilters): boolean {
  if (!inSet(f.opsStatuses, row.ops_status)) return false;
  if (!inSet(f.providerStatuses, row.provider_visible_key)) return false;
  if (!inSet(f.storeIds, row.store_id === null ? "" : String(row.store_id))) return false;

  if (!textMatches(row.tracking, f.tracking, f.trackingMode)) return false;
  if (!textMatches(row.id_venta_ml, f.mlId, f.mlIdMode)) return false;

  const assigned = row.assigned_driver_id !== null;
  if (f.assigned === "yes" && !assigned) return false;
  if (f.assigned === "no" && assigned) return false;
  if (f.assigned === "yes" && f.driverIds.length && !f.driverIds.includes(String(row.assigned_driver_id))) return false;

  if (f.origen && row.origen !== f.origen) return false;
  if (f.tipoEnvio && row.tipo_envio !== f.tipoEnvio) return false;
  if (f.turbo === "yes" && !row.is_turbo) return false;
  if (f.turbo === "no" && row.is_turbo) return false;

  const reverse = value(row.reverse_kind).toUpperCase();
  if (f.reverse === "any" && !reverse) return false;
  if (f.reverse === "none" && reverse) return false;
  if (f.reverse && f.reverse !== "any" && f.reverse !== "none" && reverse !== f.reverse) return false;

  if (!textMatches(row.nombre_destinatario, f.destinatario)) return false;
  if (!textMatches(row.direccion, f.direccion)) return false;
  if (!textMatches(row.localidad, f.localidad)) return false;
  if (!textMatches(row.codigo_postal, f.codigoPostal)) return false;
  if (f.observaciones && !textMatches(`${value(row.comentario_destino)} ${value(row.aditional_notes)}`, f.observaciones)) {
    return false;
  }

  if (f.search) {
    const haystack = [
      row.id,
      row.tracking,
      row.id_venta_ml,
      row.store_name,
      row.account_name,
      row.nombre_destinatario,
      row.direccion,
      row.codigo_postal,
      row.localidad,
      row.provincia,
      row.chofer,
      opsStatusMeta(row.ops_status).label,
      row.provider_visible_label,
      row.tipo_envio,
    ]
      .map(value)
      .join(" ");
    if (!haystack.includes(norm(f.search))) return false;
  }

  return true;
}

/* ---------- Resumen de filtros aplicados ---------- */

export type FilterChip = { key: string; label: string; clear: (f: DeliveryFilters) => DeliveryFilters };

export type ChipLookups = {
  storeName: (id: string) => string;
  driverName: (id: string) => string;
  // Mismo mapa clave->etiqueta que arma el filtro (provider_visible_key ->
  // provider_visible_label): un chip no puede inventar su propio texto.
  providerStatusName: (key: string) => string;
};

const listLabel = (values: string[], label: (v: string) => string, max = 2) => {
  const names = values.map(label);
  return names.length > max ? `${names.slice(0, max).join(", ")} +${names.length - max}` : names.join(", ");
};

export function activeFilterChips(f: DeliveryFilters, lookups: ChipLookups): FilterChip[] {
  const chips: FilterChip[] = [];
  const base = emptyFilters();
  const push = (key: string, label: string, clear: (x: DeliveryFilters) => DeliveryFilters) => chips.push({ key, label, clear });

  // La fecha siempre se muestra (siempre hay un rango, o "todo el historial");
  // quitarla vuelve a Hoy, nunca a "sin fechas".
  const range =
    f.dateFrom && f.dateTo && f.dateFrom === f.dateTo
      ? formatDayKey(f.dateFrom)
      : f.dateFrom || f.dateTo
        ? `${f.dateFrom ? formatDayKey(f.dateFrom) : "…"} – ${f.dateTo ? formatDayKey(f.dateTo) : "…"}`
        : "todo el historial";
  push("date", `${DATE_TYPE_LABEL[f.dateType]}: ${range}`, (x) => ({ ...x, dateFrom: base.dateFrom, dateTo: base.dateTo }));

  const noneOr = (fn: (v: string) => string, noneLabel: string) => (v: string) => (v === NONE ? noneLabel : fn(v));

  if (f.opsStatuses.length) {
    push("ops", `Estado Lynx: ${listLabel(f.opsStatuses, noneOr((v) => opsStatusMeta(v).label, "Sin estado"))}`, (x) => ({ ...x, opsStatuses: [] }));
  }
  if (f.providerStatuses.length) {
    push("provider", `Proveedor: ${listLabel(f.providerStatuses, noneOr(lookups.providerStatusName, "Sin estado"))}`, (x) => ({ ...x, providerStatuses: [] }));
  }
  if (f.storeIds.length) {
    push("stores", `Tiendas: ${listLabel(f.storeIds, noneOr(lookups.storeName, "Sin tienda"))}`, (x) => ({ ...x, storeIds: [] }));
  }
  if (f.tracking) {
    push("tracking", `Tracking ${MATCH_MODE_LABEL[f.trackingMode].toLowerCase()}: ${f.tracking}`, (x) => ({ ...x, tracking: "" }));
  }
  if (f.mlId) {
    push("mlId", `ID ML ${MATCH_MODE_LABEL[f.mlIdMode].toLowerCase()}: ${f.mlId}`, (x) => ({ ...x, mlId: "" }));
  }
  if (f.assigned !== "all") {
    const drivers = f.assigned === "yes" && f.driverIds.length ? ` · ${listLabel(f.driverIds, lookups.driverName)}` : "";
    push("assigned", `Asignado: ${ASSIGNED_LABEL[f.assigned]}${drivers}`, (x) => setAssigned(x, "all"));
  }
  if (f.origen) push("origen", `Origen: ${f.origen}`, (x) => ({ ...x, origen: "" }));
  if (f.tipoEnvio) push("tipoEnvio", `Tipo envío: ${f.tipoEnvio}`, (x) => ({ ...x, tipoEnvio: "" }));
  if (f.turbo) push("turbo", `Turbo: ${f.turbo === "yes" ? "Sí" : "No"}`, (x) => ({ ...x, turbo: "" }));
  if (f.reverse) {
    const label = f.reverse === "any" ? "Con solicitud" : f.reverse === "none" ? "Sin solicitud" : REVERSE_KIND_LABEL[f.reverse] ?? f.reverse;
    push("reverse", `Logística inversa: ${label}`, (x) => ({ ...x, reverse: "" }));
  }
  const textChip = (key: keyof DeliveryFilters, label: string) => {
    const v = f[key];
    if (typeof v === "string" && v) push(String(key), `${label}: ${v}`, (x) => ({ ...x, [key]: "" }));
  };
  textChip("destinatario", "Destinatario");
  textChip("direccion", "Dirección");
  textChip("localidad", "Localidad");
  textChip("codigoPostal", "CP");
  textChip("observaciones", "Observaciones");
  textChip("search", "Búsqueda");

  return chips;
}

// Cuántos filtros de la sección avanzada tienen valor (para el contador del
// encabezado cuando está cerrada).
export function advancedActiveCount(f: DeliveryFilters): number {
  return [f.origen, f.tipoEnvio, f.turbo, f.reverse, f.destinatario, f.direccion, f.localidad, f.codigoPostal, f.observaciones].filter(Boolean).length;
}

export function sameFilters(a: DeliveryFilters, b: DeliveryFilters) {
  return JSON.stringify(a) === JSON.stringify(b);
}
