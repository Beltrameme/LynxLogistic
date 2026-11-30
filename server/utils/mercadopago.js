// Adaptador de Mercado Pago para LynxPack: creación del cobro (preferencia
// de Checkout Pro), lectura de pagos y validación de la firma del webhook.
//
// Sin MP_ACCESS_TOKEN corre en MODO SIMULADO: las preferencias y los pagos
// se fabrican en memoria con la forma real de la API, y el desenlace se
// decide con `simularResultado()` (expuesto por la ruta /simular-pago). Es
// el mismo criterio que PAQAR_API_KEY vacío en el despacho: probar todo el
// flujo sin URL pública ni credenciales, y conectar de verdad completando
// el .env.
//
// Regla que este archivo defiende: el webhook NUNCA se cree lo que dice el
// cuerpo de la notificación. De ahí solo se toma el id; el estado del pago
// se lee siempre de vuelta de la API (obtenerPago). En modo simulado, del
// almacén simulado — mismo contrato.

const crypto = require("crypto");
const dotenv = require("dotenv");

dotenv.config();

const BASE_URL = process.env.MP_BASE_URL || "https://api.mercadopago.com";

function accessToken() {
  return process.env.MP_ACCESS_TOKEN || "";
}

function esSimulado() {
  return !accessToken();
}

// Aviso al arrancar. Con credenciales reales y sin secreto, el webhook
// rechaza TODAS las notificaciones (falla cerrado, ver validarFirmaWebhook):
// es lo correcto, pero el efecto es que los pagos no se confirman nunca y las
// órdenes quedan en `pago_pendiente` con el cliente ya cobrado. Eso tiene que
// verse en los registros al arrancar y no descubrirse por un reclamo.
if (accessToken() && !process.env.MP_WEBHOOK_SECRET) {
  console.warn(
    "⚠ Mercado Pago: hay MP_ACCESS_TOKEN pero falta MP_WEBHOOK_SECRET. " +
      "El webhook va a rechazar todas las notificaciones y los pagos no se van a confirmar."
  );
}

// Cuánto se espera a Mercado Pago antes de cortar (lo mismo que hace
// utils/ml/client.js con Mercado Libre). Sin tope, un Mercado Pago colgado
// dejaba colgado el webhook, y con él lo que estuviera esperando detrás.
// Se lee en cada llamada, como el token.
const MP_TIMEOUT_MS_DEFAULT = 10_000;

function timeoutMs() {
  return Number(process.env.MP_TIMEOUT_MS) || MP_TIMEOUT_MS_DEFAULT;
}

function errorDeConexion(error) {
  const causa =
    error?.cause?.code || error?.cause?.message || error?.name || error?.message || "sin detalle";

  return new Error(`No se pudo conectar con Mercado Pago (${causa})`, { cause: error });
}

async function fetchConDetalle(url, options) {
  try {
    return await fetch(url, options);
  } catch (error) {
    throw errorDeConexion(error);
  }
}

async function request(path, { method = "GET", body, idempotencyKey } = {}) {
  const headers = {
    Authorization: `Bearer ${accessToken()}`,
    "Content-Type": "application/json",
  };

  // La idempotencia hacia Mercado Pago: reintentar el mismo POST con la
  // misma clave no crea dos preferencias.
  if (idempotencyKey) headers["X-Idempotency-Key"] = idempotencyKey;

  // El corte vale también para leer el cuerpo: Mercado Pago puede mandar los
  // encabezados y quedarse callado.
  const response = await fetchConDetalle(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs()),
  });

  const text = await response.text().catch((error) => {
    throw errorDeConexion(error);
  });

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detalle = data?.message || data?.error || text || `HTTP ${response.status}`;

    // El código viaja en el error: el webhook distingue "ese pago no existe"
    // (404, no se reintenta) de una falla transitoria (5xx, sí).
    throw Object.assign(new Error(`Mercado Pago ${path} respondió ${response.status}: ${detalle}`), { status: response.status });
  }

  return data;
}

/* =========================
   Modo simulado
   ========================= */

// pagos simulados: id → objeto con la forma de GET /v1/payments/:id
const pagosSimulados = new Map();
let secuenciaSimulada = 0;

// La marca del arranque hace únicos los ids entre reinicios del proceso: la
// base persiste y el contador no; sin esto, el SIMPAY-1 de hoy pisaría la
// fila del SIMPAY-1 de ayer.
const ARRANQUE = Date.now().toString(36).toUpperCase();

const ESTADOS_SIMULABLES = Object.freeze({
  aprobado: "approved",
  rechazado: "rejected",
  pendiente: "pending",
});

// Fabrica el pago con el desenlace pedido, como si el comprador hubiera
// terminado el checkout. Devuelve el id para pasárselo al mismo camino que
// recorre el webhook real.
function simularResultado({ orderId, resultado, amount }) {
  const status = ESTADOS_SIMULABLES[resultado];

  if (!status) {
    throw new Error(
      `Resultado '${resultado}' desconocido: se esperaba ${Object.keys(ESTADOS_SIMULABLES).join(", ")}`
    );
  }

  secuenciaSimulada += 1;

  const id = `SIMPAY-${ARRANQUE}-${secuenciaSimulada}`;

  pagosSimulados.set(id, {
    id,
    status,
    status_detail: `simulado_${resultado}`,
    external_reference: String(orderId),
    transaction_amount: Number(amount),
    currency_id: "ARS",
    date_created: new Date().toISOString(),
    simulado: true,
  });

  return id;
}

function _reiniciarSimulado() {
  pagosSimulados.clear();
  secuenciaSimulada = 0;
}

/* =========================
   Preferencias y pagos
   ========================= */

// Abre el cobro: una preferencia de Checkout Pro cuyo precio es el monto
// congelado en la orden. `externalReference` lleva nuestro id de orden: es
// lo que permite, cuando llega el webhook, saber de qué orden se trata.
// "2026-10-31T14:30:00.000-03:00": la forma de las fechas en los ejemplos
// de Mercado Pago, en hora argentina (UTC-3, sin horario de verano).
function fechaParaMp(fecha) {
  const enArgentina = new Date(new Date(fecha).getTime() - 3 * 60 * 60 * 1000);

  return enArgentina.toISOString().replace("Z", "-03:00");
}

async function crearPreferencia({
  orderId,
  titulo,
  amount,
  currency,
  idempotencyKey,
  venceEn,
}) {
  if (esSimulado()) {
    return {
      preferenceId: `SIMPREF-${orderId}-${Date.now()}`,
      initPoint: `simulado://mercadopago/checkout/orden/${orderId}`,
      raw: { simulado: true },
    };
  }

  const notificationUrl = process.env.MP_NOTIFICATION_URL || null;

  const body = {
    items: [
      {
        title: titulo,
        quantity: 1,
        unit_price: Number(amount),
        currency_id: currency || "ARS",
      },
    ],
    external_reference: String(orderId),
    metadata: { lynxpack_order_id: orderId },
    // Cobro inmediato: el pago sale aprobado o rechazado, sin quedar
    // pendiente (como el efectivo, que se acredita días después).
    binary_mode: true,
  };

  // El link vence con la cotización. Sin esto seguía pagable para siempre: el
  // control de los 30 minutos solo frenaba volver a pedirlo.
  if (venceEn) {
    body.expires = true;
    body.expiration_date_to = fechaParaMp(venceEn);
  }

  if (notificationUrl) body.notification_url = notificationUrl;

  // A dónde vuelve el comprador cuando termina el checkout. Sin esto queda
  // varado en Mercado Pago después de pagar. `auto_return` solo se manda si
  // hay URL: Mercado Pago rechaza la preferencia si se declara sin back_urls.
  const backUrl = process.env.MP_BACK_URL || "";

  if (backUrl) {
    body.back_urls = { success: backUrl, failure: backUrl, pending: backUrl };
    body.auto_return = "approved";
  }

  const data = await request("/checkout/preferences", {
    method: "POST",
    body,
    idempotencyKey,
  });

  return {
    preferenceId: data.id,
    // sandbox_init_point existe, pero con credenciales de test el init_point
    // normal ya abre el checkout de prueba.
    initPoint: data.init_point,
    raw: data,
  };
}

// El estado real de un pago, leído de la API (o del almacén simulado).
// Es la única fuente que el procesamiento del webhook acepta.
//
// Los ids de pago de Mercado Pago son numéricos. El webhook es público: un
// id con otra forma no sale a la API (en modo real) y se trata como un pago
// que no existe, que el webhook contesta con 200 sin tocar la base.
async function obtenerPago(paymentId) {
  if (!esSimulado() && !/^\d{1,20}$/.test(String(paymentId ?? ""))) {
    throw Object.assign(
      new Error(`'${String(paymentId ?? "").slice(0, 40)}' no es un id de pago de Mercado Pago`),
      { status: 404 }
    );
  }

  const data = esSimulado()
    ? pagosSimulados.get(String(paymentId))
    : await request(`/v1/payments/${encodeURIComponent(paymentId)}`);

  if (!data) {
    throw Object.assign(new Error(`Mercado Pago no conoce el pago ${paymentId}`), { status: 404 });
  }

  return {
    id: String(data.id),
    status: data.status,
    statusDetail: data.status_detail ?? null,
    externalReference: data.external_reference ?? null,
    amount: data.transaction_amount ?? null,
    currency: data.currency_id ?? null,
    raw: data,
  };
}

// Devuelve un pago entero (POST /v1/payments/{id}/refunds sin monto). Lo
// usa «cancelar y reembolsar» de un ADMIN; nunca es automático. La clave de
// idempotencia es por orden: repetir el pedido (un corte, un doble clic) no
// devuelve dos veces. En modo simulado marca el pago simulado como
// reembolsado.
async function reembolsar(paymentId, { idempotencyKey } = {}) {
  if (esSimulado()) {
    const pago = pagosSimulados.get(String(paymentId));

    if (pago) pago.status = "refunded";

    return { id: `SIMREF-${paymentId}`, status: "approved", simulado: true };
  }

  if (!/^\d{1,20}$/.test(String(paymentId ?? ""))) {
    throw Object.assign(new Error(`'${String(paymentId ?? "").slice(0, 40)}' no es un id de pago de Mercado Pago`), {
      status: 404,
    });
  }

  const data = await request(`/v1/payments/${encodeURIComponent(paymentId)}/refunds`, {
    method: "POST",
    body: {},
    idempotencyKey,
  });

  return { id: data?.id != null ? String(data.id) : null, status: data?.status ?? null, raw: data };
}

/* =========================
   Firma del webhook
   ========================= */

// Mercado Pago firma cada notificación: header `x-signature` con `ts` y
// `v1`, donde v1 = HMAC-SHA256 del manifiesto "id:<dataId>;request-id:
// <xRequestId>;ts:<ts>;" con la clave secreta del webhook. Sin
// MP_WEBHOOK_SECRET configurado no hay contra qué validar: se acepta y se
// deja constancia en el log (para el sandbox alcanza; en producción el
// secreto tiene que estar).
function validarFirmaWebhook({ xSignature, xRequestId, dataId }) {
  const secreto = process.env.MP_WEBHOOK_SECRET || "";

  if (!secreto) {
    // En modo simulado no hay webhook de verdad que validar: se acepta para
    // poder recorrer el flujo entero sin credenciales ni URL pública.
    if (esSimulado()) {
      return { valida: true, motivo: "sin secreto configurado, pero en modo simulado" };
    }

    // Con credenciales reales cargadas, no. Un webhook que mueve órdenes al
    // estado `pagada` sin poder verificar quién lo mandó es un endpoint
    // público de escritura. Que la firma sea opcional estaba bien mientras la
    // ruta no pudiera cobrar nada; ahora falla cerrado y lo dice.
    return {
      valida: false,
      motivo:
        "falta MP_WEBHOOK_SECRET: con credenciales reales de Mercado Pago el webhook no se acepta sin firma",
    };
  }

  const partes = Object.fromEntries(
    String(xSignature ?? "")
      .split(",")
      .map((parte) => parte.trim().split("=", 2))
      .filter((par) => par.length === 2)
  );

  if (!partes.ts || !partes.v1) {
    return { valida: false, motivo: "x-signature sin ts o v1" };
  }

  // El manifiesto es literal de la documentación de MP; el id va en
  // minúsculas cuando es alfanumérico.
  const manifiesto = `id:${String(dataId ?? "").toLowerCase()};request-id:${xRequestId ?? ""};ts:${partes.ts};`;

  const esperada = crypto
    .createHmac("sha256", secreto)
    .update(manifiesto)
    .digest("hex");

  const recibida = String(partes.v1);

  const iguales =
    esperada.length === recibida.length &&
    crypto.timingSafeEqual(Buffer.from(esperada), Buffer.from(recibida));

  return iguales
    ? { valida: true, motivo: "firma verificada" }
    : { valida: false, motivo: "la firma no coincide" };
}

module.exports = {
  esSimulado,
  crearPreferencia,
  obtenerPago,
  reembolsar,
  validarFirmaWebhook,
  simularResultado,
  ESTADOS_SIMULABLES,
  _reiniciarSimulado,
};
