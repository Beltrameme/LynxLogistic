// Tipos del contrato de GET /v1/performance/admin. Reflejan 1:1 el DTO que
// arma server/legacy/performance/performance.service.js — si cambia el
// backend, actualizar acá.

export type PerformancePeriodKey = "previous_day" | "current_week" | "previous_week" | "custom";

// Universo de envío (Flex normal / Flex Turbo / No Flex) — dimensión
// separada del resultado operacional (delivered/delayed/...). El backend es
// la fuente de verdad: el frontend solo elige el filtro (ver
// server/legacy/performance/performance.shipping.js).
export type ShippingType = "all" | "flex" | "turbo" | "non_flex";

export type ShippingDistribution = {
  flexNormal: number;
  flexTurbo: number;
  nonFlex: number;
  unknown: number;
  total: number;
};

export type PerformancePeriod = {
  key: PerformancePeriodKey;
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD
  label: string;
};

export type BelowTargetMetric = {
  count: number | null;
  thresholdDefined: boolean;
  reason: string | null;
};

export type PerformanceSummary = {
  total: number;
  before21: number;
  before21Rate: number;
  after21: number;
  after21Rate: number;
  deliveredWithoutReliableHour: number;
  driversBelowTarget: BelowTargetMetric;
  clientsBelowTarget: BelowTargetMetric;
};

// SLA general del día CERRADO (reemplaza la vieja semántica
// correct/incorrect — ver informe de la iteración de SLA). `rate` y
// `elite.rate` comparten el mismo denominador: `eligible`, nunca el total
// bruto. Nadie/Reprogramado/Cancelado/Rechazado/En curso/Unknown/día-actual
// quedan siempre afuera de numerador y denominador.
export type SlaSummary = {
  eligible: number;
  ok: number;
  failed: number;
  rate: number;
  excludedCurrentDay: { date: string | null; count: number };
};

export type EliteSummary = {
  count: number;
  rate: number; // mismo denominador que SlaSummary.rate (eligible)
};

export type TimingSummary = {
  deliveredElite: number;
  deliveredOnTime: number;
  deliveredLate: number;
  confirmedDelayed: number;
};

export type AbsentSummary = { before21: number; after21: number; total: number };
export type RescheduledSummary = { before21: number; after21: number; total: number };
export type ExcludedSummary = { cancelled: number; rejected: number };

// "Sin resultado final disponible" — nunca se convierten en LATE (ver
// auditoría de cierre legacy: los snapshots manual-load no tienen forma de
// actualizarse después). `currentDayNotClosed` es el día de hoy, que
// siempre queda afuera del SLA aunque su operationalStatus sea DELIVERED.
export type PendingSummary = {
  inProgress: number;
  unknown: number;
  currentDayNotClosed: number;
  total: number;
};

// Performance es exclusivamente operacional: NO contiene precio, tarifa,
// bonus monetario ni ninguna otra dependencia financiera (boundary
// arquitectónico explícito — ver informe de la iteración). Eso vive en
// Financials/Liquidaciones, un dominio/pantalla separado.
export type PerformanceDriverRow = {
  cadete: string;
  deliveries: number;
  delivered: number;
  before21: number;
  after21: number;
  before21Rate: number;
  incidents: number;
  // incidentsFlex/incidentsOther (ver auditoría "LYNX — Auditoría integral
  // pre-liquidación", sección 3): el mismo `incidents` de siempre, partido
  // por origen (Directo/TN nunca participan de Elite) — nunca una
  // reclasificación nueva. `incidents` se mantiene por compatibilidad.
  incidentsFlex: number;
  incidentsOther: number;
  delayed: number;
};

export type PerformanceClientRow = {
  client: string;
  deliveries: number;
  delivered: number;
  deliveredRate: number;
  before21: number;
  before21Rate: number;
  incidents: number;
};

export type PerformanceZoneRow = {
  zone: string;
  deliveries: number;
  delivered: number;
  deliveredRate: number;
  before21: number;
  before21Rate: number;
  incidents: number;
};

export type PerformanceDataQuality = {
  rowsFetchedInWindow: number;
  rowsInPeriod: number;
  unparseableDatesInWindow: number;
  unknownShippingUniverse: number;
  unknownShippingUniverseExamples: { numero_tracking: string | null; origen: string | null; metodo_envio: string | null }[];
  unknownStatusCount: number;
  unknownStatusExamples: { numero_tracking: string | null; estado: string | null; estado_ml: string | null }[];
  suggestedQueries: string[];
};

// Desglose operacional granular — dimensión SEPARADA de antes/después de 21
// (cada categoría trae su propio corte before21/after21, pero "antes/después
// de 21" para un estado no-entregado significa "hora del último estado", no
// "hora de entrega"). Ver server/legacy/performance/performance.statusBreakdown.js.
export type StatusBreakdownBucket = {
  count: number;
  before21: number;
  after21: number;
  withoutHour: number;
  rate: number;
};

export type StatusBreakdown = {
  delivered: StatusBreakdownBucket;
  absent: StatusBreakdownBucket;
  rescheduled: StatusBreakdownBucket;
  delayed: StatusBreakdownBucket;
  cancelled: StatusBreakdownBucket;
  rejected: StatusBreakdownBucket;
  inProgress: StatusBreakdownBucket;
  unknown: StatusBreakdownBucket;
};

export type StatusDetailGroup = keyof StatusBreakdown | "incorrect" | "other";

export type StatusDetailRow = {
  numero_tracking: string | null;
  cliente: string | null;
  cadete: string | null;
  estado: string | null;
  fecha_estado: string | null;
  zona: string | null;
  origen: string | null;
};

export type StatusDetail = {
  group: StatusDetailGroup;
  total: number;
  limit: number;
  offset: number;
  rows: StatusDetailRow[];
};

// Grupos del drill-down SLA (sección 12): cada uno es un subconjunto EXACTO
// (no aproximado) — "ok" es la unión elite+onTime, para la card "SLA correcto".
export type SlaDetailGroup =
  | "elite"
  | "onTime"
  | "ok"
  | "late"
  | "absentBefore21"
  | "absentAfter21"
  | "rescheduledBefore21"
  | "rescheduledAfter21"
  | "cancelled"
  | "rejected"
  | "pending";

export type SlaDetail = {
  group: SlaDetailGroup;
  total: number;
  limit: number;
  offset: number;
  rows: StatusDetailRow[];
};

export type AdminPerformanceResponse = {
  ok: boolean;
  error?: string;
  period: PerformancePeriod;
  shippingType: ShippingType;
  shippingDistribution: ShippingDistribution;
  summary: PerformanceSummary;
  sla: SlaSummary;
  elite: EliteSummary;
  timing: TimingSummary;
  absent: AbsentSummary;
  rescheduled: RescheduledSummary;
  excluded: ExcludedSummary;
  pending: PendingSummary;
  statusBreakdown: StatusBreakdown;
  statusDetail?: StatusDetail;
  slaDetail?: SlaDetail;
  drivers: PerformanceDriverRow[];
  clients: PerformanceClientRow[];
  zones: PerformanceZoneRow[];
  dataQuality: PerformanceDataQuality;
};
