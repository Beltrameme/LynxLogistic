// CSV de Lista de envíos: se arma en el navegador con las filas filtradas.
//
// Las fechas se exportan en hora argentina (dd/mm/aaaa hh:mm). Una fecha que
// el envío no tiene queda VACÍA: nunca se completa con otra (p. ej. sin
// asignación no se pone la fecha de sistema).

import { formatDate } from "./deliveryDates";
import { opsStatusMeta, providerStatusShortLabel, REVERSE_KIND_LABEL } from "./deliveryStatus";

export type CsvDelivery = {
  id: number;
  tracking: string;
  id_venta_ml: string;
  store_name: string;
  account_name: string;
  ops_status: string;
  provider_status: string;
  fecha_sistema: string;
  fecha_colecta: string;
  ultima_asignacion_at: string;
  asignaciones: number;
  fecha_venta: string;
  nombre_destinatario: string;
  direccion: string;
  codigo_postal: string;
  localidad: string;
  provincia: string;
  chofer: string;
  origen: string;
  tipo_envio: string;
  is_turbo: boolean;
  reverse_kind: string;
};

const dash = (v: string) => (v === "—" ? "" : v);
const date = (v: string) => (v ? formatDate(v) : "");

const COLUMNS: [string, (row: CsvDelivery) => string | number][] = [
  ["id", (r) => r.id],
  ["tracking", (r) => dash(r.tracking)],
  ["id_venta_ml", (r) => dash(r.id_venta_ml)],
  ["tienda", (r) => dash(r.store_name)],
  ["cuenta", (r) => dash(r.account_name)],
  ["estado_lynx", (r) => (r.ops_status ? opsStatusMeta(r.ops_status).label : "")],
  ["estado_lynx_codigo", (r) => r.ops_status],
  ["estado_proveedor", (r) => (r.provider_status ? providerStatusShortLabel(r.provider_status) : "")],
  ["estado_proveedor_codigo", (r) => r.provider_status],
  ["fecha_sistema", (r) => date(r.fecha_sistema)],
  ["fecha_colecta", (r) => date(r.fecha_colecta)],
  ["fecha_ultima_asignacion", (r) => date(r.ultima_asignacion_at)],
  ["asignaciones", (r) => (r.ultima_asignacion_at ? r.asignaciones : "")],
  ["fecha_venta", (r) => date(r.fecha_venta)],
  ["nombre_destinatario", (r) => dash(r.nombre_destinatario)],
  ["direccion", (r) => dash(r.direccion)],
  ["codigo_postal", (r) => dash(r.codigo_postal)],
  ["localidad", (r) => dash(r.localidad)],
  ["provincia", (r) => dash(r.provincia)],
  ["chofer", (r) => dash(r.chofer)],
  ["origen", (r) => dash(r.origen)],
  ["tipo_envio", (r) => dash(r.tipo_envio)],
  ["turbo", (r) => (r.is_turbo ? "Sí" : "No")],
  ["logistica_inversa", (r) => (r.reverse_kind ? REVERSE_KIND_LABEL[r.reverse_kind] ?? r.reverse_kind : "")],
];

const cell = (v: string | number) => `"${String(v ?? "").replace(/"/g, '""')}"`;

export function buildDeliveriesCsv(rows: CsvDelivery[]): string {
  return [COLUMNS.map(([h]) => cell(h)).join(","), ...rows.map((row) => COLUMNS.map(([, get]) => cell(get(row))).join(","))].join("\n");
}
