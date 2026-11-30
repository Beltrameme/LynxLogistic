// Máquina de estados de las órdenes de LynxPack.
//
// Este es el ÚNICO módulo autorizado a cambiar `status`. Ninguna ruta escribe
// la columna directamente: si hace falta un estado nuevo, se agrega acá y a la
// tabla de transiciones, no en el lugar donde se necesita.
//
// La invariante que justifica todo el archivo: una vez aprobado el pago,
// ningún fallo posterior vuelve a cobrar. Por eso `envio_fallido` reintenta
// hacia `enviando` y nunca hacia el eje del dinero, y por eso el cambio de
// estado es una escritura condicional —un UPDATE con el estado esperado en el
// WHERE— y no un leer-y-después-escribir: dos webhooks simultáneos de Mercado
// Pago no pueden hacer avanzar dos veces la misma orden.
//
// Las funciones que tocan la base reciben el `client` desde afuera, para que
// quien llama decida la transacción. Este archivo no abre conexiones ni
// importa la configuración de la base: así la máquina de estados se puede
// probar sin Postgres.

const crypto = require("crypto");

const ESTADOS = {
  COTIZADA:       "cotizada",
  PAGO_PENDIENTE: "pago_pendiente",
  PAGADA:         "pagada",
  PAGO_RECHAZADO: "pago_rechazado",
  ENVIANDO:       "enviando",
  ENVIADA:        "enviada",
  ENVIO_FALLIDO:  "envio_fallido",
  CANCELADA:      "cancelada",
};

const ESTADO_INICIAL = ESTADOS.COTIZADA;

// Las transiciones, explícitas. Lo que no está acá, no se puede hacer.
const TRANSICIONES = Object.freeze({
  [ESTADOS.COTIZADA]:       [ESTADOS.PAGO_PENDIENTE],
  [ESTADOS.PAGO_PENDIENTE]: [ESTADOS.PAGADA, ESTADOS.PAGO_RECHAZADO],
  // `cancelada` sale de `pagada` por decisión propia, o porque Correo cancela
  // la preimposición a los 30 días. Qué pasa con el cobro en ese caso es una
  // decisión del negocio (pedido D5): acá solo se registra el cambio.
  [ESTADOS.PAGADA]:         [ESTADOS.ENVIANDO, ESTADOS.CANCELADA],
  [ESTADOS.ENVIANDO]:       [ESTADOS.ENVIADA, ESTADOS.ENVIO_FALLIDO],
  // El reintento del despacho, o cancelar devolviendo la plata (un reembolso
  // o contracargo de Mercado Pago, o «cancelar y reembolsar» de un ADMIN).
  // Nunca vuelve al eje del dinero.
  [ESTADOS.ENVIO_FALLIDO]:  [ESTADOS.ENVIANDO, ESTADOS.CANCELADA],
  // Un rechazo admite reintentar el pago sobre la MISMA orden (decisión de
  // negocio, 24-ago-2026): vuelve a `pago_pendiente`. Y como Checkout Pro
  // deja reintentar con otro medio dentro de la misma preferencia, el
  // aprobado puede llegar con la orden ya rechazada: `pagada` desde acá la
  // usa SOLO aplicarPago (pagos.js), con el pago leído de la API de Mercado
  // Pago y el monto controlado. Antes ese aprobado quedaba en "conflicto": la
  // plata cobrada y la orden sin pagar.
  [ESTADOS.PAGO_RECHAZADO]: [ESTADOS.PAGO_PENDIENTE, ESTADOS.PAGADA],
  // Enviada = el alta está hecha y hay etiqueta, pero el paquete puede no
  // haber entrado todavía al transportista. Un ADMIN la puede cancelar y
  // reembolsar después de anular el envío (Correo rechaza la anulación si
  // ya se impuso; Andreani se confirma a mano). Pedido del 4-nov para probar
  // en prod alta → etiqueta → cancelar.
  [ESTADOS.ENVIADA]:        [ESTADOS.CANCELADA],
  [ESTADOS.CANCELADA]:      [],
});

const ESTADOS_TERMINALES = Object.freeze(
  Object.keys(TRANSICIONES).filter((estado) => TRANSICIONES[estado].length === 0)
);

// A partir de acá el dinero ya se movió: ninguna transición puede volver a
// cobrar. Se usa en las pruebas para verificar la invariante sobre la tabla,
// en vez de confiar en haberla leído bien.
const ESTADOS_CON_PAGO = Object.freeze([
  ESTADOS.PAGADA,
  ESTADOS.ENVIANDO,
  ESTADOS.ENVIADA,
  ESTADOS.ENVIO_FALLIDO,
]);

class TransicionInvalidaError extends Error {
  constructor(desde, hacia) {
    const permitidas = transicionesDesde(desde);
    const detalle = permitidas.length
      ? `desde '${desde}' solo se puede pasar a: ${permitidas.join(", ")}`
      : `'${desde}' es un estado final: no admite cambios`;

    super(`Transición inválida: '${desde}' → '${hacia}'. ${detalle}`);

    this.name = "TransicionInvalidaError";
    this.desde = desde;
    this.hacia = hacia;
    this.permitidas = permitidas;
  }
}

class OrdenNoEncontradaError extends Error {
  constructor(orderId) {
    super(`No existe la orden ${orderId}`);
    this.name = "OrdenNoEncontradaError";
    this.orderId = orderId;
  }
}

function esEstado(valor) {
  return Object.prototype.hasOwnProperty.call(TRANSICIONES, valor);
}

function transicionesDesde(estado) {
  return esEstado(estado) ? TRANSICIONES[estado] : [];
}

function esTransicionValida(desde, hacia) {
  return transicionesDesde(desde).includes(hacia);
}

function esTerminal(estado) {
  return esEstado(estado) && TRANSICIONES[estado].length === 0;
}

// Huella del cuerpo del pedido, para detectar una clave de idempotencia
// reusada con otro contenido. Se ordenan las claves para que dos objetos
// equivalentes den la misma huella.
function huellaDePedido(valor) {
  return crypto.createHash("sha256").update(estabilizar(valor)).digest("hex");
}

function estabilizar(valor) {
  if (valor === null || typeof valor !== "object") {
    return JSON.stringify(valor ?? null);
  }

  if (Array.isArray(valor)) {
    return `[${valor.map(estabilizar).join(",")}]`;
  }

  const partes = Object.keys(valor)
    .sort()
    .map((clave) => `${JSON.stringify(clave)}:${estabilizar(valor[clave])}`);

  return `{${partes.join(",")}}`;
}

/* =========================
   Escrituras
   ========================= */

// Crea la orden y su bulto en una transacción. `datos.parcels` sale de la
// cotización, no del cliente: el precio y el bulto tienen que ser el mismo
// par que cotizó Correo.
async function crearOrden(client, datos) {
  await client.query("BEGIN");

  try {
    const { rows } = await client.query(
      `INSERT INTO public.lynxpack_orders (
         user_id, idempotency_key, request_fingerprint, quote_id,
         status, product_type, delivered_type,
         price_amount, price_currency, price_quoted_at,
         declared_value, postal_code_origin, postal_code_destination,
         sender, recipient, agency_id, carrier, store_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING *`,
      [
        datos.userId ?? null,
        datos.idempotencyKey,
        datos.requestFingerprint,
        datos.quoteId,
        ESTADO_INICIAL,
        datos.productType,
        datos.deliveredType,
        datos.priceAmount,
        datos.priceCurrency ?? "ARS",
        datos.priceQuotedAt ?? null,
        datos.declaredValue,
        datos.postalCodeOrigin,
        datos.postalCodeDestination,
        JSON.stringify(datos.sender),
        JSON.stringify(datos.recipient),
        datos.agencyId ?? null,
        datos.carrier ?? "correo",
        datos.storeId ?? null,
      ]
    );

    const orden = rows[0];

    // El remitente de la tienda NO se guarda acá: se guarda cuando la orden
    // se paga (guardarRemitenteDeLaTienda). Antes cualquier alta, aunque no
    // se pagara nunca, pisaba el remitente sugerido de la tienda.

    for (const bulto of datos.parcels) {
      await client.query(
        `INSERT INTO public.lynxpack_order_parcels (
           order_id, weight_g, height_cm, width_cm, length_cm,
           volume_cm3, aforo_kg, billable_kg
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          orden.id,
          bulto.weight,
          bulto.height,
          bulto.width,
          bulto.length,
          bulto.volumeCm3,
          bulto.aforoKg,
          bulto.billableKg,
        ]
      );
    }

    await registrarEvento(client, {
      orderId: orden.id,
      statusFrom: null,
      statusTo: ESTADO_INICIAL,
      reason: "Orden creada",
      actorUserId: datos.userId ?? null,
      actor: datos.userId ? "usuario" : "sistema",
      metadata: { quoteId: datos.quoteId },
    });

    await client.query("COMMIT");

    return orden;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Las únicas columnas que una transición puede escribir además del estado.
// Los nombres de `campos` se interpolan en el SQL (los valores no), así que
// esta lista es la barrera: una clave que venga de un request jamás debe
// llegar a la consulta. Agregar una columna acá es una decisión de código,
// no de datos.
const COLUMNAS_DE_TRANSICION = Object.freeze([
  "payment_id",
  "tracking_number",
  "external_order_id",
]);

// El único camino para mover una orden de estado.
//
// El UPDATE lleva el estado esperado en el WHERE: si otro proceso ya la movió,
// afecta cero filas y no se pisa nada. Recién ahí se lee el estado real para
// explicar el error.
// `enTransaccion` dice que la transacción la abrió quien llama: entonces acá
// no se hace BEGIN ni COMMIT, y un error se propaga para que el dueño de la
// transacción decida (es lo que permite que el pago y su transición se
// escriban juntos o no se escriban).
// `desde` acota los orígenes de la tabla a los que quien llama ya miró y con
// los que decidió (p. ej. un reintento de despacho que se permitió para
// `envio_fallido`): si la orden cambió en el medio, la escritura no aplica.
async function cambiarEstado(client, { orderId, hacia, motivo, actorUserId, actor, metadata, campos, enTransaccion, desde }) {
  if (!esEstado(hacia)) {
    throw new TransicionInvalidaError("desconocido", hacia);
  }

  const desconocidas = Object.keys(campos ?? {}).filter(
    (col) => !COLUMNAS_DE_TRANSICION.includes(col)
  );

  if (desconocidas.length) {
    throw new Error(
      `cambiarEstado no puede escribir: ${desconocidas.join(", ")}. ` +
        `Columnas permitidas: ${COLUMNAS_DE_TRANSICION.join(", ")}`
    );
  }

  // Los estados desde los que sí se puede llegar a `hacia`.
  const origenes = Object.keys(TRANSICIONES).filter(
    (origen) => TRANSICIONES[origen].includes(hacia) && (!desde || desde.includes(origen))
  );

  // Dueño de la transacción: si la abrió otro, acá no se abre ni se cierra.
  const propia = !enTransaccion;

  if (propia) await client.query("BEGIN");

  try {
    const extra = campos ?? {};
    const columnas = Object.keys(extra);
    const asignaciones = columnas.map((col, i) => `${col} = $${i + 4}`);

    const { rows } = await client.query(
      `UPDATE public.lynxpack_orders
          SET status = $1,
              status_reason = $2,
              updated_at = NOW()
              ${asignaciones.length ? "," + asignaciones.join(", ") : ""}
        WHERE id = $3
          AND status = ANY($${columnas.length + 4}::varchar[])
      RETURNING *`,
      [hacia, motivo ?? null, orderId, ...columnas.map((col) => extra[col]), origenes]
    );

    if (!rows.length) {
      const actual = await client.query(
        `SELECT status FROM public.lynxpack_orders WHERE id = $1`,
        [orderId]
      );

      if (propia) await client.query("ROLLBACK");

      if (!actual.rows.length) {
        throw new OrdenNoEncontradaError(orderId);
      }

      throw new TransicionInvalidaError(actual.rows[0].status, hacia);
    }

    const orden = rows[0];

    await registrarEvento(client, {
      orderId,
      // El estado del que se venía no se lee antes del UPDATE: se deduce de
      // que la escritura condicional aceptó. Si hay un solo origen posible,
      // era ese; si hay varios, se registra el conjunto en la metadata.
      statusFrom: origenes.length === 1 ? origenes[0] : null,
      statusTo: hacia,
      reason: motivo ?? null,
      actorUserId: actorUserId ?? null,
      actor: actor ?? (actorUserId ? "usuario" : "sistema"),
      metadata: origenes.length === 1 ? metadata : { ...(metadata ?? {}), origenesPosibles: origenes },
    });

    if (propia) await client.query("COMMIT");

    return orden;
  } catch (error) {
    if (
      propia &&
      !(error instanceof TransicionInvalidaError) &&
      !(error instanceof OrdenNoEncontradaError)
    ) {
      await client.query("ROLLBACK");
    }
    throw error;
  }
}

// El remitente de una tienda queda guardado para sugerirlo en su próxima
// orden (remitentes.js), recién con la orden pagada y en la misma
// transacción del pago. El propio de la empresa vive en el entorno.
async function guardarRemitenteDeLaTienda(client, orden) {
  if (!orden?.store_id) return;

  await client.query(
    `INSERT INTO public.lynxpack_senders (store_id, sender, updated_by, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (store_id) DO UPDATE SET sender = EXCLUDED.sender, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [orden.store_id, JSON.stringify(orden.sender), orden.user_id ?? null]
  );
}

async function registrarEvento(client, evento) {
  await client.query(
    `INSERT INTO public.lynxpack_order_events (
       order_id, status_from, status_to, reason, actor_user_id, actor, metadata
     ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      evento.orderId,
      evento.statusFrom ?? null,
      evento.statusTo,
      evento.reason ?? null,
      evento.actorUserId ?? null,
      evento.actor ?? "sistema",
      evento.metadata ? JSON.stringify(evento.metadata) : null,
    ]
  );
}

/* =========================
   Lecturas
   ========================= */

async function obtenerOrden(client, orderId) {
  const { rows } = await client.query(
    `SELECT * FROM public.lynxpack_orders WHERE id = $1`,
    [orderId]
  );

  if (!rows.length) {
    return null;
  }

  const parcels = await client.query(
    `SELECT * FROM public.lynxpack_order_parcels
      WHERE order_id = $1 ORDER BY id`,
    [orderId]
  );

  const events = await client.query(
    `SELECT * FROM public.lynxpack_order_events
      WHERE order_id = $1 ORDER BY created_at, id`,
    [orderId]
  );

  const payments = await client.query(
    `SELECT * FROM public.lynxpack_payments
      WHERE order_id = $1 ORDER BY id`,
    [orderId]
  );

  return {
    orden: rows[0],
    parcels: parcels.rows,
    events: events.rows,
    payments: payments.rows,
  };
}

async function buscarPorClaveDeIdempotencia(client, userId, idempotencyKey) {
  const { rows } = await client.query(
    `SELECT * FROM public.lynxpack_orders
      WHERE user_id IS NOT DISTINCT FROM $1 AND idempotency_key = $2`,
    [userId ?? null, idempotencyKey]
  );

  return rows[0] ?? null;
}

module.exports = {
  ESTADOS,
  ESTADO_INICIAL,
  ESTADOS_TERMINALES,
  ESTADOS_CON_PAGO,
  COLUMNAS_DE_TRANSICION,
  TRANSICIONES,
  TransicionInvalidaError,
  OrdenNoEncontradaError,
  esEstado,
  esTerminal,
  esTransicionValida,
  transicionesDesde,
  huellaDePedido,
  crearOrden,
  cambiarEstado,
  guardarRemitenteDeLaTienda,
  registrarEvento,
  obtenerOrden,
  buscarPorClaveDeIdempotencia,
};
