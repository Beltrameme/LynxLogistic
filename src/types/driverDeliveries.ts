export type DriverDeliveryRow = {
  numero_tracking?: string | number;
  direccion?: string;
  estado?: string;
  nombre_fantasia?: string;
  precio_chofer?: string | number;
  porcentaje_chofer?: string | number;
  fecha_colecta?: string;
  fecha_estado?: string;
  [key: string]: unknown;
};

export type DriverDeliveryEnrichedRow = DriverDeliveryRow & {
  _bruto_envio: number;
  _porcentaje_comision: number;
  _comision_envio: number;
  _neto_envio: number;
  _bonus_candidate: number;
  _colecta_day: string;
  _late_after_23: boolean;
  BONUS: number;
  _penalized_day: boolean;
};

export type DriverDeliveriesSummary = {
  totalEnvios: number;
  brutoTotal: number;
  comisionTotal: number;
  netoTotal: number;
  bonusTotal: number;
  totalACobrar: number;
  penalizedDays: string[];
};

export type DriverDeliveryCardItem = {
  key: string;
  row: DriverDeliveryEnrichedRow;
  direccion: string;
  estado: string;
  nombre: string;
  bruto: number;
  porcentajeComision: number;
  comision: number;
  neto: number;
  bonus: number;
};

export type DriverStatusBreakdown = {
  delivered: number;
  pending: number;
  penalized: number;
  total: number;
};

export type DriverBonusByDayItem = {
  day: string;
  bonus: number;
};

export type DriverAnalyticsSummary = {
  status: DriverStatusBreakdown;
  bonusByDay: DriverBonusByDayItem[];
};