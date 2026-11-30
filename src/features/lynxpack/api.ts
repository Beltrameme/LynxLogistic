import { authFetch } from "../../lib/authFetch";
import {
  Agency,
  Carrier,
  DeliveredType,
  OrderDetail,
  OrderPerson,
  OrderSummary,
  PaymentAlert,
  QuoteHistoryItem,
  QuoteMode,
  RateResult,
  SenderOptions,
  SenderStoreDetail,
  TrackingEvent,
} from "./types";

// Misma clave que usa AuthContext para guardar la sesión.
const AUTH_TOKEN_KEY = "auth_token";

function getAuthToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch (error) {
    console.error("No se pudo leer auth_token desde localStorage", error);
    return null;
  }
}

export type QuoteParams = {
  postalCodeOrigin: string;
  postalCodeDestination: string;
  deliveredType: DeliveredType;
  weight: number;
  height: number;
  width: number;
  length: number;
  declaredValue?: number;
  mode?: QuoteMode;
  label?: string;
};

export type QuoteResponse = {
  id: string | null;
  createdAt: string;
  validTo: string | null;
  rates: RateResult[];
  // Correo responde 200 con la lista vacía cuando no ofrece servicio para ese
  // bulto: no es un error, pero tampoco es una cotización.
  sinTarifas: boolean;
  volumeCm3?: number;
  aforoKg?: number;
  billableKg?: number;
  customerId?: string;
  carrierErrors?: Partial<Record<Carrier, string>>;
  declaredValue?: number;
};

export type QuoteHistoryPage = {
  total: number;
  quotes: QuoteHistoryItem[];
};

// Cotiza contra nuestro backend, que es quien habla con MiCorreo.
// Las credenciales de Correo viven en el servidor: el navegador no las conoce.
export async function quoteRates({
  postalCodeOrigin,
  postalCodeDestination,
  deliveredType,
  weight,
  height,
  width,
  length,
  declaredValue,
  mode,
  label,
}: QuoteParams): Promise<QuoteResponse> {
  const response = await authFetch("/v2/lynxpack/quotes", {
    method: "POST",
    json: true,
    token: getAuthToken(),
    body: JSON.stringify({
      postalCodeOrigin,
      postalCodeDestination,
      deliveredType,
      declaredValue,
      mode,
      label,
      dimensions: { weight, height, width, length },
    }),
  });

  let data: any = null;

  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data?.ok) {
    throw new Error(
      data?.error || `No se pudo cotizar (HTTP ${response.status})`
    );
  }

  return {
    id: data.id ?? null,
    createdAt: data.createdAt ?? new Date().toISOString(),
    validTo: data.validTo ?? null,
    rates: Array.isArray(data.rates) ? data.rates : [],
    sinTarifas: Boolean(data.sinTarifas),
    volumeCm3: data.volumeCm3,
    aforoKg: data.aforoKg,
    billableKg: data.billableKg,
    customerId: data.customerId,
    carrierErrors: data.carrierErrors ?? undefined,
    declaredValue: data.declaredValue ?? undefined,
  };
}

// Trae el historial guardado. Antes vivía en memoria y se perdía al recargar;
// ahora es lo que respalda el precio que se le cotizó a un cliente.
export async function fetchQuoteHistory({
  limit = 50,
  offset = 0,
}: { limit?: number; offset?: number } = {}): Promise<QuoteHistoryPage> {
  const response = await authFetch(
    `/v2/lynxpack/quotes?limit=${limit}&offset=${offset}`,
    { token: getAuthToken() }
  );

  let data: any = null;

  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok || !data?.ok) {
    throw new Error(
      data?.error || `No se pudo leer el historial (HTTP ${response.status})`
    );
  }

  return {
    total: Number(data.total) || 0,
    quotes: Array.isArray(data.quotes) ? data.quotes : [],
  };
}

/* =========================
   Órdenes, cobro y despacho (fases 3-6)
   ========================= */

async function parseJson(response: Response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function throwIfError(response: Response, data: any, fallback: string) {
  if (!response.ok || !data?.ok) {
    const error = new Error(data?.error || `${fallback} (HTTP ${response.status})`);
    (error as any).codigo = data?.codigo;
    (error as any).status = response.status;
    throw error;
  }
}

// `crypto.randomUUID()` solo existe en contexto seguro (https, o localhost):
// servida por http desde una IP, la llamada tira TypeError y crear una orden
// fallaba con un mensaje que no explicaba nada. La clave solo tiene que ser
// única por pedido, así que el respaldo alcanza de sobra.
function claveDeIdempotencia(): string {
  const cripto = globalThis.crypto as Crypto | undefined;

  if (typeof cripto?.randomUUID === "function") return cripto.randomUUID();

  const azar =
    typeof cripto?.getRandomValues === "function"
      ? Array.from(cripto.getRandomValues(new Uint8Array(16)))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("")
      : Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);

  return `lp-${Date.now().toString(36)}-${azar}`;
}

export type CreateOrderParams = {
  quoteId: number;
  carrier: Carrier;
  productType: string;
  deliveredType: "D" | "S";
  // Sale de la cotización; si se manda, tiene que ser el mismo (si no, 409).
  declaredValue?: number;
  recipient: OrderPerson;
  agencyId?: string;
  // Remitente: una tienda (storeId + sender) o el propio de la empresa
  // (ownSender, solo ADMIN).
  storeId?: number;
  ownSender?: boolean;
  sender?: OrderPerson;
};

// Las tiendas que pueden figurar como remitente, cada una con su remitente
// sugerido, y el propio de la empresa (solo para un ADMIN).
// Las localidades de un CP en el padrón del transportista (Andreani). Con
// `padron` false no hay lista: la localidad se escribe.
export async function fetchLocalities(
  postalCode: string,
  carrier: Carrier
): Promise<{ padron: boolean; localities: string[] }> {
  const parametros = new URLSearchParams({ postalCode, carrier });
  const response = await authFetch(`/v2/lynxpack/localities?${parametros.toString()}`, {
    token: getAuthToken(),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudieron consultar las localidades");

  return {
    padron: Boolean(data.padron),
    localities: Array.isArray(data.localities) ? data.localities : [],
  };
}

// El remitente sugerido de una tienda (solo de una que quien pregunta puede
// usar; si no, 404).
export async function fetchSenderStore(storeId: number): Promise<SenderStoreDetail> {
  const response = await authFetch(`/v2/lynxpack/senders/${storeId}`, { token: getAuthToken() });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo leer el remitente de la tienda");

  return data.store as SenderStoreDetail;
}

export async function fetchSenderOptions(): Promise<SenderOptions> {
  const response = await authFetch("/v2/lynxpack/senders", { token: getAuthToken() });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudieron leer los remitentes");

  return {
    stores: Array.isArray(data.stores) ? data.stores : [],
    own: data.own ?? null,
  };
}

// El alta exige una clave de idempotencia: un doble clic o un reintento de
// red devuelven la misma orden en vez de crear dos.
export async function createOrder(params: CreateOrderParams): Promise<OrderDetail> {
  const response = await authFetch("/v2/lynxpack/orders", {
    method: "POST",
    json: true,
    token: getAuthToken(),
    headers: { "Idempotency-Key": claveDeIdempotencia() },
    body: JSON.stringify(params),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo crear la orden");

  return data.order as OrderDetail;
}

export async function fetchOrder(orderId: string): Promise<OrderDetail> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}`, {
    token: getAuthToken(),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo leer la orden");

  return data.order as OrderDetail;
}

// El estado del envío en el transportista (Correo o Andreani). Es una
// consulta: no cambia la orden.
export async function fetchTracking(orderId: string): Promise<TrackingEvent[]> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}/seguimiento`, {
    token: getAuthToken(),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo consultar el estado del envío");

  return Array.isArray(data.events) ? (data.events as TrackingEvent[]) : [];
}

export async function fetchOrders({
  limit = 25,
  offset = 0,
}: { limit?: number; offset?: number } = {}): Promise<{ total: number; orders: OrderSummary[] }> {
  const response = await authFetch(
    `/v2/lynxpack/orders?limit=${limit}&offset=${offset}`,
    { token: getAuthToken() }
  );

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudieron listar las órdenes");

  return {
    total: Number(data.total) || 0,
    orders: Array.isArray(data.orders) ? data.orders : [],
  };
}

export type PayOrderResult = {
  initPoint: string;
  simulado: boolean;
  order: OrderDetail;
};

// Abre el cobro (o devuelve el mismo link si ya estaba abierto). Si la
// cotización tiene más de 30 minutos, el servidor contesta 409 con
// codigo="cotizacion_vencida": hay que cotizar de nuevo.
export async function payOrder(orderId: string): Promise<PayOrderResult> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}/pagar`, {
    method: "POST",
    json: true,
    token: getAuthToken(),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo abrir el cobro");

  return {
    initPoint: data.initPoint,
    simulado: Boolean(data.simulado),
    order: data.order as OrderDetail,
  };
}

export type SimulatedOutcome = "aprobado" | "rechazado" | "pendiente";

// Solo existe sin credenciales reales de Mercado Pago: decide el desenlace
// del pago como si el comprador hubiera terminado el checkout.
export async function simulatePayment(
  orderId: string,
  resultado: SimulatedOutcome
): Promise<OrderDetail> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}/simular-pago`, {
    method: "POST",
    json: true,
    token: getAuthToken(),
    body: JSON.stringify({ resultado }),
  });

  const data = await parseJson(response);

  // Un doble aprobado o un conflicto contestan ok=false pero con la orden:
  // se muestra el estado real, no un error.
  if (!response.ok || (!data?.ok && !data?.order)) {
    throwIfError(response, data, "No se pudo simular el pago");
  }

  return data.order as OrderDetail;
}

// `confirmoQueNoEntro`: tras un fallo ambiguo (sin respuesta del
// transportista) el servidor contesta 409 con codigo="confirmar_alta" hasta
// que quien reintenta confirma que el alta no entró.
export async function dispatchOrder(
  orderId: string,
  { confirmoQueNoEntro = false }: { confirmoQueNoEntro?: boolean } = {}
): Promise<{ ok: boolean; error?: string; order: OrderDetail }> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}/despachar`, {
    method: "POST",
    json: true,
    token: getAuthToken(),
    body: JSON.stringify({ confirmoQueNoEntro }),
  });

  const data = await parseJson(response);

  // 502 = el despacho falló y la orden quedó en envio_fallido: no es una
  // excepción, es un estado que la pantalla muestra con su motivo.
  if (response.status === 502 && data?.order) {
    return { ok: false, error: data.error, order: data.order as OrderDetail };
  }

  throwIfError(response, data, "No se pudo despachar la orden");

  return { ok: true, order: data.order as OrderDetail };
}

// Cancela una orden pagada, enviada (antes de que el paquete entre al
// transportista) o con el despacho fallido, y le devuelve el pago al cliente.
// Solo un ADMIN que opera LynxPack, con motivo escrito. Andreani no anula por
// API: `anuladoEnAndreani` es la confirmación de que el paquete no se entrega.
export async function cancelAndRefund(
  orderId: string,
  motivo: string,
  { anuladoEnAndreani = false }: { anuladoEnAndreani?: boolean } = {}
): Promise<OrderDetail> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}/cancelar-y-reembolsar`, {
    method: "POST",
    json: true,
    token: getAuthToken(),
    body: JSON.stringify(anuladoEnAndreani ? { motivo, anuladoEnAndreani: true } : { motivo }),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo cancelar y reembolsar la orden");

  return data.order as OrderDetail;
}

// El rótulo llega como PDF con autenticación: se baja como blob y se abre en
// una pestaña (un <a href> directo no llevaría el token).
export async function openLabel(orderId: string): Promise<void> {
  const response = await authFetch(`/v2/lynxpack/orders/${orderId}/etiqueta`, {
    token: getAuthToken(),
  });

  if (!response.ok) {
    const data = await parseJson(response);
    throw new Error(data?.error || `No se pudo obtener el rótulo (HTTP ${response.status})`);
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);

  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// `postalCode` es el CP de la cotización: el backend devuelve solo las
// sucursales de ese código postal, que son las únicas con las que el alta de
// la orden va a aceptar el precio cotizado.
export async function fetchAgencies(
  stateId?: string,
  postalCode?: string,
  carrier: Carrier = "correo"
): Promise<Agency[]> {
  const parametros = new URLSearchParams();

  if (stateId) parametros.set("stateId", stateId);
  if (postalCode) parametros.set("postalCode", postalCode);
  if (carrier !== "correo") parametros.set("carrier", carrier);

  const sufijo = parametros.toString() ? `?${parametros.toString()}` : "";
  const response = await authFetch(`/v2/lynxpack/agencies${sufijo}`, {
    token: getAuthToken(),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudieron consultar las sucursales");

  return Array.isArray(data.agencies) ? data.agencies : [];
}

// Cobros a revisar: pagos que el webhook no pudo aplicar solo (doble cobro,
// monto distinto, reembolsos, contracargos, disputas). Los pide quien tiene
// db_access o finance_access; para el resto, el servidor contesta 403.
export async function fetchPaymentAlerts(): Promise<PaymentAlert[]> {
  const response = await authFetch("/v2/lynxpack/orders/alertas", {
    token: getAuthToken(),
  });

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudieron listar los cobros a revisar");

  return Array.isArray(data.alertas) ? data.alertas : [];
}

export async function resolvePaymentAlert(orderId: string, paymentId: string): Promise<PaymentAlert> {
  const response = await authFetch(
    `/v2/lynxpack/orders/${orderId}/alertas/${paymentId}/resolver`,
    { method: "POST", json: true, token: getAuthToken() }
  );

  const data = await parseJson(response);
  throwIfError(response, data, "No se pudo marcar resuelta la alerta");

  return data.alerta as PaymentAlert;
}
