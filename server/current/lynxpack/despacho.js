// El despacho de una orden: el primer consumidor real de la máquina de
// estados. Orquesta `pagada` → `enviando` → `enviada` | `envio_fallido`
// llamando a Paq.ar en el medio.
//
// El orden de los pasos no es casual: PRIMERO se mueve la orden a `enviando`
// (la escritura condicional de service.js) y RECIÉN DESPUÉS se llama a
// Correo. Si dos despachos de la misma orden llegan a la vez, el segundo
// muere en la transición —`enviando` no admite `enviando`— y a Correo llega
// una sola alta. Al revés (llamar a Correo y después marcar), los dos
// llamarían y habría dos envíos.
//
// El reintento es la misma función: `envio_fallido` → `enviando` está en la
// tabla de transiciones, así que despachar una orden fallida vuelve a
// intentar. Como el alta no manda trackingNumber (lo genera Correo), un alta
// que SÍ entró pero cuya respuesta se perdió puede duplicar el envío al
// reintentar — es la pregunta pendiente a Correo sobre idempotencia del
// alta; hasta tener respuesta, el reintento es una acción humana explícita,
// nunca automática. Desde la auditoría del 31-oct (P6f) lo hace solo un
// ADMIN, y si el fallo fue ambiguo (sin respuesta, 5xx, "aceptó sin
// número") tiene que confirmar que el alta no entró.

const correoReal = require("../../utils/correo");
const andreaniReal = require("../../utils/andreani");
const translate = require("../../utils/correo/translate");
const translateAndreani = require("../../utils/andreani/translate");
const service = require("./service");
const modo = require("./modo");
const { errorPublico, registrarYSanear } = require("../../utils/errores");

const { ESTADOS } = service;

// Documento del remitente para Andreani (opcional: Andreani, 21-oct). Es el
// del remitente de la orden; una orden sin tienda y sin documento es del
// despacho propio (o anterior a que el remitente fuera la tienda) y lleva el
// CUIT de la empresa, si está configurado.
function documentoDelRemitente(orden) {
  if (orden.sender?.document?.number) return orden.sender.document;
  if (orden.store_id == null && process.env.LYNXPACK_SENDER_DOC_NUMBER) {
    return { type: process.env.LYNXPACK_SENDER_DOC_TYPE || "CUIT", number: process.env.LYNXPACK_SENDER_DOC_NUMBER };
  }
  return null;
}

// El transportista de la orden decide a quién se le pide el alta y cómo se
// traduce. Una orden sin `carrier` es anterior a Andreani: Correo.
function adaptadorDe(orden, deps) {
  if (orden.carrier === "andreani") {
    const andreani = deps.andreani ?? andreaniReal;
    return {
      nombre: "Andreani",
      api: andreani,
      traducir: (o, parcels) =>
        translateAndreani.ordenAAndreani(o, parcels, {
          contrato: andreani.contratoDe(o.delivered_type),
          remitenteDocumento: documentoDelRemitente(o),
        }),
    };
  }
  const correo = deps.correo ?? correoReal;
  return {
    nombre: "Correo",
    api: correo,
    traducir: (o, parcels) =>
      translate.ordenAPaqar(o, parcels, {
        productCategory: process.env.PAQAR_PRODUCT_CATEGORY,
        sellerId: process.env.PAQAR_SELLER_ID,
      }),
  };
}

class ReintentoNoPermitidoError extends Error {
  constructor(orderId) {
    super(`El reintento del despacho de la orden ${orderId} lo hace un administrador de Lynx`);
    this.name = "ReintentoNoPermitidoError";
  }
}

class ConfirmacionRequeridaError extends Error {
  constructor(orderId) {
    super(
      `El intento anterior de despachar la orden ${orderId} pudo haber entrado en el transportista ` +
        `(no hubo respuesta clara). Verificá que el envío no exista y confirmá para reintentar.`
    );
    this.name = "ConfirmacionRequeridaError";
  }
}

// ¿El alta pudo haber entrado aunque falló? Sí, salvo que el transportista
// la haya rechazado (4xx): un corte, un 5xx o un "aceptó sin número" no
// dicen si quedó creada. Un fallo antes de llamar (la traducción) no lo es.
function falloAmbiguo(error) {
  const status = Number(error?.status);

  return !(status >= 400 && status < 500);
}

// Lo que el alta va a rechazar sí o sí, mirado ANTES de cobrar (P6b): la
// misma traducción del alta corrida sobre la orden en borrador. Devuelve el
// motivo para la pantalla, o null si se puede despachar.
function prevalidarDespacho(orden, parcels, deps = {}) {
  try {
    adaptadorDe(orden, deps).traducir(orden, parcels);
    return null;
  } catch (error) {
    return registrarYSanear(`La orden de ${orden.carrier ?? "correo"} no se podría despachar`, error);
  }
}

// El live_mode del pago de la orden, tal como lo contó Mercado Pago: true es
// plata de verdad, false es del sandbox. null si no se sabe (el simulador
// no lo trae).
async function liveModeDelPago(client, orderId, paymentId) {
  const { rows: [pago] } = await client.query(
    `SELECT raw->>'live_mode' AS live_mode FROM public.lynxpack_payments
      WHERE order_id = $1 AND mp_payment_id = $2 LIMIT 1`,
    [orderId, paymentId]
  );

  if (pago?.live_mode === "true") return true;
  if (pago?.live_mode === "false") return false;

  return null;
}

// `deps` existe para las pruebas: se le inyecta un Correo (o un Andreani)
// falso igual que service.js recibe el client de Postgres.
//
// `puedeReintentar` lo decide la ruta (un ADMIN con db_access) y
// `confirmoQueNoEntro` es la confirmación de quien reintenta tras un fallo
// ambiguo.
async function despacharOrden(client, { orderId, actorUserId, puedeReintentar = true, confirmoQueNoEntro = false }, deps = {}) {

  // 0. Plata de prueba no despacha de verdad (ver modo.js). Se mira el
  //    payment_id de la orden y no el modo de cobro de hoy: así aguanta
  //    aunque el .env cambie entre el pago y el despacho.
  const { rows: [previa] } = await client.query(
    `SELECT status, carrier, payment_id FROM public.lynxpack_orders WHERE id = $1`,
    [orderId]
  );

  if (previa && modo.pagoSimulado(previa.payment_id) && modo.despachoReal(previa.carrier ?? "correo", deps)) {
    throw new modo.ModoIncompatibleError(
      `La orden ${orderId} se pagó con el simulador de Mercado Pago (${previa.payment_id}) y el despacho es real`,
      "Esta orden se pagó en modo simulado: no se puede despachar de verdad."
    );
  }

  //    Y al revés: plata de verdad no se cambia por un rótulo SIM…. Un pago
  //    real (live_mode, según Mercado Pago) llega con el despacho simulado
  //    si se paga un link abierto antes de cambiar el .env, o uno viejo que
  //    no vence. La plata se devuelve con «cancelar y reembolsar».
  //    Lo mismo con un pago del sandbox (live_mode=false) y el despacho
  //    real: el id es numérico como el de uno real, así que pagoSimulado no
  //    lo ve, y el alta la pagaría Lynx.
  if (previa?.payment_id && !modo.pagoSimulado(previa.payment_id)) {
    const liveMode = await liveModeDelPago(client, orderId, previa.payment_id);
    const real = modo.despachoReal(previa.carrier ?? "correo", deps);

    if (liveMode === true && !real) {
      throw new modo.ModoIncompatibleError(
        `La orden ${orderId} se cobró de verdad (pago ${previa.payment_id}) y el despacho es simulado`,
        "Esta orden se cobró de verdad y el despacho no está habilitado en este ambiente: no se puede despachar. Avisale a quien administra el sistema."
      );
    }

    if (liveMode === false && real) {
      throw new modo.ModoIncompatibleError(
        `La orden ${orderId} se pagó en el sandbox de Mercado Pago (pago ${previa.payment_id}) y el despacho es real`,
        "Esta orden se pagó en modo de prueba: no se puede despachar de verdad."
      );
    }

    // Sin live_mode (la fila del pago no lo trae, o no está) no se sabe si
    // la plata es de verdad, y con el despacho real el alta la pagaría Lynx
    // (LYNX-PAY-04). Mercado Pago siempre lo manda: que lo mire una persona.
    if (liveMode === null && real) {
      throw new modo.ModoIncompatibleError(
        `La orden ${orderId} tiene el pago ${previa.payment_id} sin live_mode y el despacho es real`,
        "No se pudo confirmar que el cobro de esta orden sea de verdad: no se despacha. Revisá el pago en Mercado Pago."
      );
    }
  }

  // El reintento (desde `envio_fallido`) es de un ADMIN, y tras un fallo
  // ambiguo pide la confirmación de que el alta no entró: un alta duplicada
  // deja dos números y el rótulo equivocado.
  if (previa?.status === ESTADOS.ENVIO_FALLIDO) {
    if (!puedeReintentar) throw new ReintentoNoPermitidoError(orderId);

    const { rows: [ultimoFallo] } = await client.query(
      `SELECT metadata FROM public.lynxpack_order_events
        WHERE order_id = $1 AND status_to = 'envio_fallido'
        ORDER BY id DESC LIMIT 1`,
      [orderId]
    );

    if (ultimoFallo?.metadata?.ambiguo && !confirmoQueNoEntro) {
      throw new ConfirmacionRequeridaError(orderId);
    }
  }

  // 1. Reservar la orden. Si no estaba en `pagada` ni `envio_fallido`, esto
  //    corta con TransicionInvalidaError antes de tocar Correo. Desde el
  //    estado que se miró arriba: si cambió en el medio, no se despacha.
  await service.cambiarEstado(client, {
    orderId,
    hacia: ESTADOS.ENVIANDO,
    motivo: "Despacho iniciado",
    actorUserId: actorUserId ?? null,
    actor: actorUserId ? "usuario" : "sistema",
    desde: previa ? [previa.status] : undefined,
  });

  const completa = await service.obtenerOrden(client, orderId);
  const transportista = adaptadorDe(completa.orden, deps);

  let payload;
  let resultado;
  let llamado = false;

  try {
    payload = transportista.traducir(completa.orden, completa.parcels);

    llamado = true;
    resultado = await transportista.api.crearEnvio(payload);
  } catch (error) {
    // El fallo (de traducción o de Correo) queda en la orden y en su
    // historial; la función no tira: devolver el estado es el contrato.
    //
    // El motivo que se GUARDA es el saneado: `status_reason` viaja al
    // navegador en cada lectura de la orden, y el mensaje crudo de los
    // adaptadores lleva adentro la ruta de la API y el cuerpo con el que
    // contestó Correo. El detalle entero queda en los registros del proceso.
    const motivo = registrarYSanear(`Despacho fallido de la orden ${orderId}`, error);

    // Si el alta pudo haber entrado, el reintento lo va a pedir confirmado.
    const ambiguo = llamado && falloAmbiguo(error);

    let orden;

    try {
      orden = await service.cambiarEstado(client, {
        orderId,
        hacia: ESTADOS.ENVIO_FALLIDO,
        motivo,
        actor: "sistema",
        metadata: { ambiguo },
      });
    } catch (fallo) {
      // Si TAMBIÉN falla registrar el fallo (la base se cayó justo acá), la
      // orden se queda en `enviando`, que es un estado de paso: nadie vuelve
      // a pasar por esta función y reintentar el despacho contesta 409 para
      // siempre. Antes esto se iba como un 500 mudo; ahora se dice qué pasó y
      // cómo se sale.
      registrarYSanear(`No se pudo registrar el fallo de despacho de la orden ${orderId}`, fallo);

      throw errorPublico(
        `El despacho de la orden ${orderId} falló y no se pudo registrar: la orden quedó trabada en 'enviando'. ` +
          `Un ADMIN tiene que destrabarla (marcar-fallido) y verificar en Correo si el alta entró antes de reintentar.`
      );
    }

    return { ok: false, orden, error: motivo, ambiguo };
  }

  const orden = await service.cambiarEstado(client, {
    orderId,
    hacia: ESTADOS.ENVIADA,
    motivo: transportista.nombre === "Andreani" ? "Orden de envío creada en Andreani" : "Preimposición creada en Correo",
    actor: "sistema",
    campos: {
      tracking_number: resultado.trackingNumber,
      external_order_id: resultado.externalId,
    },
    metadata: {
      trackingNumber: resultado.trackingNumber,
      carrier: completa.orden.carrier ?? "correo",
      simulado: transportista.api.despachoSimulado
        ? transportista.api.despachoSimulado()
        : transportista.api.esSimulado
          ? transportista.api.esSimulado()
          : undefined,
    },
  });

  return { ok: true, orden, trackingNumber: resultado.trackingNumber };
}

// El rótulo de una orden ya despachada, como PDF listo para servir.
// El resultado de /labels es por elemento: acá se pide uno y se valida ESE.
async function rotuloDeOrden(client, { orderId }, deps = {}) {
  const completa = await service.obtenerOrden(client, orderId);

  if (!completa) {
    throw new service.OrdenNoEncontradaError(orderId);
  }

  const trackingNumber = completa.orden.tracking_number;

  if (!trackingNumber) {
    return {
      ok: false,
      error: "La orden todavía no tiene tracking number: despacharla primero",
    };
  }

  const transportista = adaptadorDe(completa.orden, deps);
  const [rotulo] = await transportista.api.etiquetas([{ trackingNumber }]);

  if (!rotulo || !rotulo.ok || !rotulo.fileBase64) {
    return {
      ok: false,
      error: `${transportista.nombre} no entregó el rótulo de ${trackingNumber}: ${rotulo?.detalle ?? "sin detalle"}`,
    };
  }

  return {
    ok: true,
    trackingNumber,
    fileName: rotulo.fileName ?? `${trackingNumber}.pdf`,
    pdf: Buffer.from(rotulo.fileBase64, "base64"),
  };
}

// El estado del envío en el transportista: { ok, trackingNumber, carrier,
// events } con los eventos del más viejo al más nuevo, como los da cada uno.
// Es una consulta: no cambia la orden (los estados propios unificados son
// el ticket 118).
async function seguimientoDeOrden(client, { orderId }, deps = {}) {
  const completa = await service.obtenerOrden(client, orderId);

  if (!completa) {
    throw new service.OrdenNoEncontradaError(orderId);
  }

  const trackingNumber = completa.orden.tracking_number;

  if (!trackingNumber) {
    return { ok: false, error: "La orden todavía no tiene tracking number: despacharla primero" };
  }

  const transportista = adaptadorDe(completa.orden, deps);

  try {
    const events = await transportista.api.seguimiento(trackingNumber);
    return { ok: true, trackingNumber, carrier: completa.orden.carrier ?? "correo", events };
  } catch (error) {
    return {
      ok: false,
      error: registrarYSanear(`${transportista.nombre} no informó el estado de ${trackingNumber}`, error),
    };
  }
}

module.exports = {
  seguimientoDeOrden,
  despacharOrden,
  rotuloDeOrden,
  prevalidarDespacho,
  ReintentoNoPermitidoError,
  ConfirmacionRequeridaError,
};
