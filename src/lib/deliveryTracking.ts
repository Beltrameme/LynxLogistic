// Seguimiento público y etiqueta de un envío NATIVO desde la WebApp (detalle
// de Envíos del panel y pantalla de etiquetas del vendedor). Ver
// server/current/delivery/trackingLinkService.js:
//   GET  /v2/deliveries/:id/tracking       -> solo lectura
//   POST /v2/deliveries/:id/tracking       -> habilita (código + token si faltan), idempotente
//   GET  /v2/deliveries/:id/label/preview  -> solo lectura
// Nada de esto marca la etiqueta como impresa ni cambia estados: imprimir o
// descargar desde acá es una vista administrativa, no la solicitud del vendedor.

import { authFetch } from "./authFetch";
import type { PackageLabel } from "./packageLabel";
import { LabelPrintFormat, buildPrintableHtml, labelSvgPages, openPrintWindow } from "./labelPrint";

export type PublicStatus =
  | "READY_TO_PRINT"
  | "TO_PICKUP"
  | "PICKED_UP"
  | "ASSIGNED"
  | "OUT_FOR_DELIVERY"
  | "FAILED_ATTEMPT"
  | "DELIVERED"
  | "CANCELLED";

// Mismo texto que ve el destinatario en /track/:token (PublicTracking.tsx).
export const PUBLIC_STATUS_LABEL: Record<PublicStatus, string> = {
  READY_TO_PRINT: "Pedido recibido",
  TO_PICKUP: "Listo para retirar",
  PICKED_UP: "Retirado por Lynx",
  ASSIGNED: "Asignado a reparto",
  OUT_FOR_DELIVERY: "En camino",
  FAILED_ATTEMPT: "Intento de entrega sin éxito",
  DELIVERED: "Entregado",
  CANCELLED: "Cancelado",
};

export type DeliveryTrackingInfo = {
  delivery_id: number;
  store_id: number | null;
  origin: "api" | "webapp";
  lynx_code: string | null;
  qr_payload: string | null;
  qr_svg: string | null;
  external_reference: string | null;
  ops_status: string | null;
  public_status: PublicStatus;
  tracking_enabled: boolean;
  tracking_configured: boolean;
  tracking_url: string | null;
  created?: { lynx_code: boolean; token: boolean };
};

export class TrackingRequestError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readJson(response: Response) {
  const json = await response.json().catch(() => ({} as any));
  if (!response.ok || json?.ok === false) {
    throw new TrackingRequestError(json?.error || `Error ${response.status}`, response.status, json?.code ?? null);
  }
  return json;
}

export async function fetchDeliveryTracking(deliveryId: number, token: string | null): Promise<DeliveryTrackingInfo> {
  const json = await readJson(await authFetch(`/v2/deliveries/${deliveryId}/tracking`, { token }));
  return json.tracking as DeliveryTrackingInfo;
}

export async function enableDeliveryTracking(deliveryId: number, token: string | null): Promise<DeliveryTrackingInfo> {
  const json = await readJson(await authFetch(`/v2/deliveries/${deliveryId}/tracking`, { token, method: "POST" }));
  return json.tracking as DeliveryTrackingInfo;
}

export async function fetchLabelPreview(deliveryId: number, token: string | null): Promise<PackageLabel> {
  const json = await readJson(await authFetch(`/v2/deliveries/${deliveryId}/label/preview`, { token }));
  return json.label as PackageLabel;
}

// SVG -> data URI para <img>: el navegador lo dibuja sin ejecutar nada de su
// contenido (más seguro que inyectarlo con dangerouslySetInnerHTML).
export function svgDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function printLabel(label: PackageLabel, format: LabelPrintFormat): void {
  const pages = labelSvgPages([label], format);
  openPrintWindow(buildPrintableHtml(format, pages, `Etiqueta ${label.code}`), { width: 700, height: 600 });
}

// Descarga el mismo documento imprimible (HTML autocontenido, una página por
// bulto) que arma la impresión -- se abre en cualquier navegador y desde ahí
// se imprime o se guarda como PDF.
export function downloadLabel(label: PackageLabel, format: LabelPrintFormat): void {
  const pages = labelSvgPages([label], format);
  const html = buildPrintableHtml(format, pages, `Etiqueta ${label.code}`);
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `etiqueta-${label.code}-${format}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // Respaldo para contextos sin Clipboard API (http, navegadores viejos).
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  if (!ok) throw new Error("No se pudo copiar. Seleccioná el link y copialo a mano.");
}
