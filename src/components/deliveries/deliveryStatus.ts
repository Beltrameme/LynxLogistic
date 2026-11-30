// Estados de un envío en Lista de envíos. Son DOS cosas independientes:
//
//   · Estado Lynx (ops_status): el estado INTERNO de la operación de Lynx
//     (server/current/delivery/opsService.js). Es el que manda para los KPIs.
//   · Estado proveedor (status_ml): lo que informa el proveedor externo
//     (hoy Mercado Libre). Se muestra y se filtra tal cual; nunca se deriva
//     uno del otro.

export type StatusTone = "neutral" | "primary" | "success" | "warning" | "danger";

// Orden = orden del ciclo operativo (así se listan en el filtro).
export const OPS_STATUS_META: Record<string, { label: string; tone: StatusTone }> = {
  ENTERED: { label: "Ingresado", tone: "neutral" },
  COLLECTED: { label: "Colectado", tone: "primary" },
  ARRIVED_WAREHOUSE: { label: "En planta", tone: "primary" },
  SHELVED: { label: "En estantería", tone: "primary" },
  ASSIGNED_TO_ROUTE: { label: "Asignado a recorrido", tone: "warning" },
  OUT_FOR_DELIVERY: { label: "En camino", tone: "warning" },
  DELIVERED: { label: "Entregado", tone: "success" },
  NOT_DELIVERED: { label: "No entregado (en custodia)", tone: "danger" },
  CANCELLED: { label: "Cancelado", tone: "danger" },
};

export function opsStatusMeta(ops: string) {
  return OPS_STATUS_META[ops] ?? { label: ops || "—", tone: "neutral" as const };
}

/* ---------- KPIs (siempre por Estado Lynx) ----------
 * Mismo criterio que opsService.TERMINAL = {DELIVERED, CANCELLED}:
 *   · Entregados  = DELIVERED.
 *   · Cancelados  = CANCELLED (terminal: nunca cuenta como pendiente).
 *   · Pendientes  = todo estado NO terminal del ciclo: ENTERED, COLLECTED,
 *     ARRIVED_WAREHOUSE, SHELVED, ASSIGNED_TO_ROUTE, OUT_FOR_DELIVERY y
 *     NOT_DELIVERED (no entregado en custodia: vuelve a planta o se
 *     reintenta, la operación sigue abierta).
 *   · Sin estado Lynx = ops_status vacío o desconocido: no se lo inventa
 *     ni como pendiente ni como entregado; se informa aparte.
 */
export const KPI_DELIVERED = ["DELIVERED"] as const;
export const KPI_CANCELLED = ["CANCELLED"] as const;
export const KPI_PENDING = [
  "ENTERED",
  "COLLECTED",
  "ARRIVED_WAREHOUSE",
  "SHELVED",
  "ASSIGNED_TO_ROUTE",
  "OUT_FOR_DELIVERY",
  "NOT_DELIVERED",
] as const;

export type OpsKpis = { delivered: number; pending: number; cancelled: number; unknown: number };

export function countOpsKpis(rows: { ops_status: string }[]): OpsKpis {
  const delivered = new Set<string>(KPI_DELIVERED);
  const cancelled = new Set<string>(KPI_CANCELLED);
  const pending = new Set<string>(KPI_PENDING);
  const out: OpsKpis = { delivered: 0, pending: 0, cancelled: 0, unknown: 0 };
  for (const row of rows) {
    if (delivered.has(row.ops_status)) out.delivered += 1;
    else if (cancelled.has(row.ops_status)) out.cancelled += 1;
    else if (pending.has(row.ops_status)) out.pending += 1;
    else out.unknown += 1;
  }
  return out;
}

export const kpiDescription = (codes: readonly string[]) => codes.map((c) => opsStatusMeta(c).label).join(", ");

/* ---------- Estado del proveedor (status_ml) ---------- */

// Códigos de Mercado Libre. Datos viejos pueden traerlo ya traducido: se
// muestra tal cual.
export const ML_STATUS_LABEL: Record<string, string> = {
  to_be_agreed: "A convenir",
  pending: "Pendiente",
  handling: "En preparación",
  ready_to_ship: "Listo para enviar",
  shipped: "En camino",
  delivered: "Entregado",
  not_delivered: "No entregado",
  not_verified: "No verificado",
  cancelled: "Cancelado",
  closed: "Cerrado",
  error: "Error",
  active: "Activo",
  not_specified: "Sin especificar",
  stale_ready_to_ship: "Listo para enviar (sin movimiento)",
  stale_shipped: "En camino (sin movimiento)",
};

const lower = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim().toLowerCase());

// Clave estable para filtrar por estado del proveedor (sin mayúsculas/espacios).
export const providerStatusKey = (statusMl: string) => lower(statusMl);

// Etiqueta corta (opciones del filtro, CSV).
export function providerStatusShortLabel(statusMl: string) {
  if (!statusMl) return "—";
  return ML_STATUS_LABEL[lower(statusMl)] ?? statusMl;
}

// Etiqueta con el nombre del proveedor (tabla y detalle).
export function providerStatusLabel(statusMl: string) {
  if (!statusMl) return "—";
  return `Mercado Libre: ${providerStatusShortLabel(statusMl)}`;
}

/* ---------- Subestados del proveedor, en español, propios de Lynx ----------
 * Traducción PROPIA del código crudo de ML (substatus_ml), independiente de
 * lo que el backend haya escrito en substatus: hay casos reales en
 * producción donde esa traducción no llegó (quedó en inglés) o usa una
 * redacción distinta a la que Lynx quiere mostrar (p. ej. receiver_absent:
 * el backend lo tradujo como "Destinatario ausente", Lynx prefiere "Nadie
 * en domicilio"). Con esta tabla, el mismo código SIEMPRE cae en la misma
 * etiqueta, venga como venga desde la API.
 */
export const SUBSTATUS_LABEL: Record<string, string> = {
  receiver_absent: "Nadie en domicilio",
  rescheduled_by_meli: "Reprogramado por Mercado Libre",
  refunded: "Reembolsado",
  address_mismatch: "Dirección equivocada",
  not_visited: "No visitado",
  cost_exceeded: "Costo excedido",
  under_review: "En revisión",
  reviewed: "Revisado",
  fraudulent: "Fraudulento",
  waiting_for_payment: "Esperando pago del envío",
  shipment_paid: "Envío pagado",
  creating_route: "Ruta creada",
  manufacturing: "En fabricación",
  buffered: "Etiqueta diferida",
  creating_shipping_order: "Creando orden de envío",
  regenerating: "Regenerando etiqueta",
  waiting_for_label_generation: "Esperando etiqueta",
  invoice_pending: "Factura pendiente",
  waiting_for_return_confirmation: "Esperando confirmación de devolución",
  return_confirmed: "Devolución confirmada",
  agency_unavailable: "Agencia no disponible",
  ready_to_print: "Lista para imprimir",
  printed: "Etiqueta impresa",
  in_pickup_list: "En lista de retiro",
  ready_for_pkl_creation: "Lista para armar retiro",
  ready_for_pickup: "Lista para retirar",
  ready_for_dropoff: "Lista para despachar",
  picked_up: "Retirado",
  stale: "Sin movimiento",
  dropped_off: "Despachado en punto",
  delayed: "Demorado",
  claimed_me: "Reclamado por el comprador",
  waiting_for_last_mile_authorization: "Esperando autorización de última milla",
  rejected_in_hub: "Rechazado en centro",
  in_transit: "En tránsito",
  in_warehouse: "En depósito",
  ready_to_pack: "Listo para embalar",
  in_hub: "En centro de distribución",
  measures_ready: "Medidas y peso listos",
  waiting_for_carrier_authorization: "Esperando autorización del transportista",
  authorized_by_carrier: "Autorizado por el transportista",
  in_packing_list: "En lista de empaque",
  in_plp: "En PLP",
  on_hold: "En espera",
  packed: "Embalado",
  on_route_to_pickup: "En camino al retiro",
  picking_up: "Retirando",
  shipping_order_initialized: "Orden de envío iniciada",
  looking_for_driver: "Buscando conductor",
  waiting_for_withdrawal: "Esperando retiro",
  contact_with_carrier_required: "Contactar al transportista",
  reclaimed: "Reclamado",
  not_localized: "No localizado",
  forwarded_to_third: "Derivado a un tercero",
  soon_deliver: "Próximo a entregar",
  refused_delivery: "Entrega rechazada",
  bad_address: "Dirección incorrecta",
  changed_address: "Dirección modificada",
  negative_feedback: "Feedback negativo del comprador",
  need_review: "Requiere revisión",
  operator_intervention: "Requiere intervención del operador",
  retained: "Retenido",
  out_for_delivery: "En reparto",
  delivery_failed: "Entrega fallida",
  waiting_for_confirmation: "Esperando confirmación",
  at_the_door: "En la puerta del comprador",
  buyer_edt_limit_stale: "Plazo del comprador vencido",
  delivery_blocked: "Entrega bloqueada",
  awaiting_tax_documentation: "Esperando documentación impositiva",
  dangerous_area: "Zona peligrosa",
  buyer_rescheduled: "Reprogramado por el comprador",
  failover: "Derivado a otro operador",
  at_customs: "En aduana",
  delayed_at_customs: "Demorado en aduana",
  left_customs: "Salió de aduana",
  missing_sender_payment: "Falta pago del remitente",
  missing_sender_documentation: "Falta documentación del remitente",
  missing_recipient_documentation: "Falta documentación del destinatario",
  missing_recipient_payment: "Falta pago del destinatario",
  import_taxes_paid: "Impuestos de importación pagados",
  damaged: "Dañado",
  fulfilled_feedback: "Confirmado por el comprador",
  no_action_taken: "Sin reclamo del comprador",
  double_refund: "Doble reembolso",
  inferred: "Entrega inferida",
  returning_to_sender: "Devolviendo al vendedor",
  to_review: "Envío cerrado",
  destroyed: "Destruido",
  cancelled_measurement_exceeded: "Cancelado por exceder medidas",
  returned_to_hub: "Devuelto al centro",
  returned_to_agency: "Devuelto a la agencia",
  picked_up_for_return: "Retirado para devolución",
  returning_to_warehouse: "Devolviendo al depósito",
  returning_to_hub: "Devolviendo al centro",
  soon_to_be_returned: "Próximo a devolverse",
  return_failed: "Devolución fallida",
  in_storage: "En almacenamiento",
  pending_recovery: "Recupero pendiente",
  rejected_damaged: "Rechazado por daños",
  refunded_by_delay: "Reembolsado por demora",
  delayed_to_hub: "Demorado hacia el centro",
  shipment_stopped: "Envío detenido",
  stolen: "Robado",
  returned: "Devuelto",
  confiscated: "Confiscado",
  lost: "Paquete perdido",
  recovered: "Recuperado",
  returned_to_warehouse: "Devuelto al depósito",
  not_recovered: "No recuperado",
  detained_at_customs: "Retenido en aduana",
  detained_at_origin: "Retenido en origen",
  unclaimed: "No reclamado por el vendedor",
  import_tax_rejected: "Impuesto de importación rechazado",
  import_tax_expired: "Impuesto de importación vencido",
  rider_not_found: "Repartidor no encontrado",
  label_expired: "Etiqueta vencida",
  cancelled_manually: "Cancelado manualmente",
  return_expired: "Devolución vencida",
  return_session_expired: "Sesión de devolución vencida",
  unfulfillable: "No cumplible",
  closed_by_user: "Cerrado por cambio de tipo de envío",
  pack_splitted: "Paquete dividido",
  shipped_outside_me: "Enviado fuera de Mercado Envíos",
  shipped_outside_me_trusted: "Enviado fuera de Mercado Envíos (vendedor confiable)",
  inferred_shipped: "Envío inferido",
  service_unavailable: "Servicio no disponible",
  dismissed: "Descartado",
  time_expired: "Plazo vencido",
  pack_partially_cancelled: "Paquete parcialmente cancelado",
  rejected_manually: "Rechazado manualmente",
  closed_store: "Tienda cerrada",
  out_of_range: "Fuera de alcance",
};

// Texto que el backend puede haber escrito en `substatus` ANTES de esta
// normalización, con una redacción distinta a SUBSTATUS_LABEL: mismo
// subestado, no una opción nueva (ver auditoría: receiver_absent llegó
// traducido como "Destinatario ausente" en algunos registros).
const SUBSTATUS_LEGACY_TEXT: Record<string, string> = {
  "destinatario ausente": "receiver_absent",
  "direccion equivocada": "address_mismatch", // sin traducir tildes (dato viejo)
  "no visitado": "not_visited",
};

export const UNCLASSIFIED_PROVIDER_LABEL = "Estado del proveedor sin clasificar";

export type ProviderVisibleStatus = { key: string; label: string };

// "" para null/undefined/vacío, y para el string literal "null" que ML
// manda alguna vez como subestado (ver server/utils/ml/statusMap.js).
const cleanText = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const s = String(v).trim();
  return s && s.toLowerCase() !== "null" ? s : "";
};

const isTerminalProviderStatus = (statusMl: string) => {
  const n = lower(statusMl);
  return n.includes("delivered") || n.includes("entregado") || n.includes("cancel");
};

// Un código crudo de ME siempre llega en minúscula ("receiver_absent"); un
// dato viejo ya traducido por el backend siempre arranca con mayúscula
// ("Destinatario ausente", ver el comentario de ML_STATUS_LABEL). Sirve
// para no mostrar nunca un código técnico: si no empieza con mayúscula y no
// está en nuestra tabla ni en los alias, es un código que no conocemos
// todavía, no texto legible.
const looksAlreadyTranslated = (s: string) => /^[A-ZÀ-ÖØ-Þ]/.test(s);

// Resuelve el subestado visible. Prioriza substatus_ml (el crudo, estable)
// como identificador; substatus (lo que tradujo el backend) solo se usa
// como alternativa cuando no hay substatus_ml. Nunca se inventa una
// traducción: un código desconocido cae en UNCLASSIFIED_PROVIDER_LABEL,
// conservando el valor original en `key` para diagnóstico.
function resolveSubstatus(substatusMl: string, substatus: string): ProviderVisibleStatus | null {
  const identifier = substatusMl || substatus;
  if (!identifier) return null;

  const code = lower(identifier);
  if (SUBSTATUS_LABEL[code]) return { key: code, label: SUBSTATUS_LABEL[code] };

  const legacyCode = SUBSTATUS_LEGACY_TEXT[code];
  if (legacyCode) return { key: legacyCode, label: SUBSTATUS_LABEL[legacyCode] };

  if (looksAlreadyTranslated(identifier)) return { key: code, label: identifier };

  return { key: code, label: UNCLASSIFIED_PROVIDER_LABEL };
}

/* ---------- Estado visible del proveedor (status_ml + substatus) ----------
 * «Estado proveedor» en Lista de envíos mostraba solo status_ml y perdía el
 * subestado (p. ej. shipped + receiver_absent se veía igual que cualquier
 * "En camino"). Esta función decide el valor visible UNA sola vez por fila;
 * tabla, filtro y búsqueda lo consumen ya resuelto, nunca reclasifican por
 * su cuenta.
 *
 *   1. Sin status_ml -> no hay estado de proveedor (p. ej. LightData): se
 *      muestra y se filtra como el Estado Lynx (ops_status).
 *   2. status_ml terminal (delivered/cancelled, incluido ya traducido) ->
 *      manda ese estado; un subestado residual de antes de llegar a
 *      terminal no se muestra.
 *   3. Si no es terminal y hay un subestado -> se traduce con SUBSTATUS_LABEL
 *      (nunca se muestra el código crudo en inglés).
 *   4. Sin subestado -> se muestra el estado principal del proveedor.
 */
export function resolveProviderVisibleStatus(input: {
  statusMl?: string | null;
  substatus?: string | null;
  substatusMl?: string | null;
  opsStatus?: string | null;
}): ProviderVisibleStatus {
  const statusMl = cleanText(input.statusMl);

  if (!statusMl) {
    const opsKey = cleanText(input.opsStatus);
    return { key: lower(opsKey), label: opsStatusMeta(opsKey).label };
  }

  if (!isTerminalProviderStatus(statusMl)) {
    const sub = resolveSubstatus(cleanText(input.substatusMl), cleanText(input.substatus));
    if (sub) return sub;
  }

  return { key: lower(statusMl), label: providerStatusShortLabel(statusMl) };
}

// Tono del badge del estado del proveedor (por texto, porque pueden llegar
// códigos de ML, subestados traducidos o textos ya traducidos).
export function getStatusTone(status: string): StatusTone {
  const normalized = lower(status);

  // Antes que «entregado»: «no entregado» / not_delivered contienen esa palabra.
  if (
    normalized.includes("cancel") ||
    normalized.includes("returned") ||
    normalized.includes("fallid") || // fallido / fallida
    normalized.includes("ausente") ||
    normalized.includes("nadie en domicilio") ||
    normalized.includes("not_delivered") ||
    normalized.includes("no entregado")
  ) {
    return "danger";
  }
  if (normalized.includes("delivered") || normalized.includes("entregado") || normalized.includes("completed")) {
    return "success";
  }
  if (
    normalized.includes("ready") ||
    normalized.includes("pickup") ||
    normalized.includes("route") ||
    normalized.includes("camino") ||
    normalized.includes("handling") ||
    normalized.includes("assigned")
  ) {
    return "warning";
  }
  if (normalized.includes("pending") || normalized.includes("created")) return "primary";
  return "neutral";
}

/* ---------- Logística inversa (deliveries.reverse_kind) ---------- */

export const REVERSE_KIND_LABEL: Record<string, string> = {
  CAMBIO: "Cambio",
  RECUPERO: "Recupero",
  VA_Y_VUELVE: "Va y vuelve",
  OTRO: "Otro",
};
