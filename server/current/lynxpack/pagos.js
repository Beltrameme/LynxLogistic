// El cobro de una orden: abrir el pago en Mercado Pago y procesar lo que
// Mercado Pago cuente de vuelta. Es el segundo consumidor de la máquina de
// estados (el primero fue el despacho).
//
// La idempotencia acá tiene tres capas, y las tres son deliberadas:
//   1. Una sola preferencia por orden: reabrir el cobro (también después de
//      un rechazo) devuelve el mismo link, no abre otro.
//   2. Hacia Mercado Pago, la preferencia viaja con X-Idempotency-Key: un
//      reintento de red no crea dos preferencias.
//   3. Reprocesar el mismo webhook N veces no cambia nada: la fila del pago
//      se upserta por mp_payment_id y la transición de la orden es la
//      escritura condicional de service.js.
//
// Regla de oro (la invariante de la fase 3): acá se puede llegar a `pagada`
// y a `pago_rechazado`, y a `cancelada` solo cuando la plata vuelve
// (reembolso o contracargo) y el envío todavía no salió. Una orden pagada no
// se "despaga": la tabla de transiciones no tiene ese camino ni aunque el
// webhook llegue tarde, repetido o mentiroso.
//
// Lo que no se puede aplicar solo (un doble cobro, un monto distinto, un
// aprobado sobre una orden cancelada, un reembolso con el envío en camino,
// una disputa) deja una alerta en la fila del pago, en la misma transacción,
// y se avisa a Liquidaciones. La resuelve una persona desde el panel.

const mpReal = require("../../utils/mercadopago");
const service = require("./service");
const modo = require("./modo");

const { ESTADOS } = service;

// Vigencia de la cotización, en minutos (decisión de negocio, 24-ago-2026):
// pasado este tiempo la orden exige cotizar de nuevo antes de poder pagarse.
// Es una regla propia de LynxPack — Correo no informa vigencia (pedido C3).
const QUOTE_TTL_MINUTOS_DEFAULT = 30;

function quoteTtlMinutos() {
  const crudo = process.env.LYNXPACK_QUOTE_TTL_MINUTES;

  if (crudo === undefined || crudo === "") return QUOTE_TTL_MINUTOS_DEFAULT;

  const valor = Number(crudo);

  // 0 o negativo desactiva el control (útil en desarrollo).
  return Number.isFinite(valor) ? valor : QUOTE_TTL_MINUTOS_DEFAULT;
}

class CotizacionVencidaError extends Error {
  constructor(quoteId, minutos) {
    super(
      `La cotización ${quoteId} tiene más de ${minutos} minutos: hay que cotizar de nuevo antes de pagar`
    );
    this.name = "CotizacionVencidaError";
    this.quoteId = quoteId;
  }
}

// De los estados de un pago de Mercado Pago a los de nuestra tabla
// `lynxpack_payments` y al efecto sobre la orden. `fila: null` deja la fila
// como estaba (si es nueva, `pendiente`); `alerta` la marca para revisar.
const MAPA_ESTADOS = Object.freeze({
  approved: { fila: "aprobado", orden: ESTADOS.PAGADA },
  rejected: { fila: "rechazado", orden: ESTADOS.PAGO_RECHAZADO },
  cancelled: { fila: "cancelado", orden: ESTADOS.PAGO_RECHAZADO },
  pending: { fila: "pendiente", orden: null },
  in_process: { fila: "pendiente", orden: null },
  authorized: { fila: "pendiente", orden: null },
  // Una disputa abierta no desaprueba el pago. Antes bajaba la fila a
  // `pendiente` y liberaba el índice de "un aprobado por orden".
  in_mediation: { fila: null, orden: null, alerta: "en_disputa" },
  // La plata vuelve: si el envío no salió, la orden se cancela.
  refunded: { fila: "reembolsado", orden: ESTADOS.CANCELADA, alerta: "reembolsado" },
  charged_back: { fila: "contracargo", orden: ESTADOS.CANCELADA, alerta: "contracargo" },
});

// Un estado que Mercado Pago agregue mañana no se descarta: se guarda, sin
// tocar la fila si ya existía, y queda para que lo mire una persona.
const ESTADO_DESCONOCIDO = Object.freeze({ fila: null, orden: null, alerta: "estado_desconocido" });

// Lo que dice cada alerta, para el aviso y para el panel.
const ALERTAS = Object.freeze({
  doble_cobro: "Doble cobro: hay que devolver uno de los pagos",
  monto_distinto: "Pago por un monto distinto al de la orden",
  aprobado_sin_orden: "Pago aprobado sobre una orden que no lo puede usar",
  en_disputa: "El comprador abrió una disputa",
  reembolso_parcial: "Reembolso parcial",
  reembolsado: "Pago reembolsado",
  contracargo: "Contracargo",
  estado_desconocido: "Estado de pago desconocido",
  cobro_sin_despacho: "Cobro real con el despacho simulado: el envío no va a salir, hay que devolver el pago",
});

// Título de la preferencia: es lo que el comprador ve en el checkout. Va
// sin transportista ni producto (marca blanca: el cliente no sabe si lo
// lleva Correo o Andreani).
function tituloDelCobro(orderId) {
  return `Envío Wynflex #${orderId}`;
}

// El link de la orden: el último intento que tenga uno, en cualquier
// estado. Una orden tiene UNA preferencia; los intentos rechazados la usan
// y la dejan en filas que ya no están `iniciado`.
async function linkDeLaOrden(client, orderId) {
  const { rows } = await client.query(
    `SELECT * FROM public.lynxpack_payments
      WHERE order_id = $1 AND init_point IS NOT NULL
      ORDER BY id DESC LIMIT 1`,
    [orderId]
  );

  return rows[0] ?? null;
}

// Vuelve a poner en cobro una orden rechazada que reutiliza su link. Si otro
// pedido simultáneo ya lo hizo, no es un error.
async function reabrirRechazada(client, orden, { actorUserId, preferenceId }) {
  if (orden.status !== ESTADOS.PAGO_RECHAZADO) return;

  try {
    await service.cambiarEstado(client, {
      orderId: orden.id,
      hacia: ESTADOS.PAGO_PENDIENTE,
      motivo: "Reintento de pago tras rechazo",
      actorUserId: actorUserId ?? null,
      actor: actorUserId ? "usuario" : "sistema",
      metadata: { preferenceId },
    });
  } catch (error) {
    if (!(error instanceof service.TransicionInvalidaError) || error.desde !== ESTADOS.PAGO_PENDIENTE) {
      throw error;
    }
  }
}

// Abre (o devuelve) el cobro de una orden.
async function iniciarPago(client, { orderId, actorUserId }, deps = {}) {
  const mp = deps.mercadopago ?? mpReal;

  const completa = await service.obtenerOrden(client, orderId);

  if (!completa) {
    throw new service.OrdenNoEncontradaError(orderId);
  }

  const { orden } = completa;

  // Cobrables: recién cotizada, con el cobro ya abierto, o rechazada (el
  // rechazo admite reintento sobre la misma orden — decisión del 24-ago).
  const cobrables = [ESTADOS.COTIZADA, ESTADOS.PAGO_PENDIENTE, ESTADOS.PAGO_RECHAZADO];

  if (!cobrables.includes(orden.status)) {
    throw new service.TransicionInvalidaError(orden.status, ESTADOS.PAGO_PENDIENTE);
  }

  // Cobro y despacho en el mismo modo (modo.js): no se da un link que
  // terminaría en un alta que no sale o que paga Lynx. Va antes de la capa 1:
  // tampoco se vuelve a dar un link ya abierto.
  const habilitado = modo.puedeCobrar(orden.carrier ?? "correo", orden.delivered_type, deps.modo);

  if (!habilitado.ok) {
    throw new modo.ModoIncompatibleError(habilitado.motivo, habilitado.mensaje);
  }

  // La vigencia de la cotización se controla ANTES de abrir o reutilizar
  // cualquier cobro: un precio de hace más de N minutos no se cobra. Y la
  // preferencia vence cuando vence la cotización: antes este control solo
  // frenaba volver a dar el link, que seguía pagable en Mercado Pago.
  const ttl = quoteTtlMinutos();
  let venceEn = null;

  if (ttl > 0) {
    const cotizacion = await client.query(
      `SELECT created_at FROM public.lynxpack_quotes WHERE id = $1`,
      [orden.quote_id]
    );

    const creada = cotizacion.rows[0]?.created_at;

    if (creada && Date.now() - new Date(creada).getTime() > ttl * 60_000) {
      throw new CotizacionVencidaError(orden.quote_id, ttl);
    }

    if (creada) venceEn = new Date(new Date(creada).getTime() + ttl * 60_000);
  }

  // Capa 1: una sola preferencia por orden. Si la orden ya tiene link, se
  // devuelve ese, exista el estado que exista en la orden y en su fila.
  // Checkout Pro deja reintentar con otro medio dentro de la misma
  // preferencia; abrir otra después de un rechazo dejaba DOS links pagables
  // para la misma orden, y con ellos un segundo cobro. Antes de eso, dos
  // `/pagar` simultáneos sobre una orden `cotizada` ya habían dejado dos
  // intentos abiertos (órdenes 30 y 36 del ambiente de prueba).
  const existente = await linkDeLaOrden(client, orderId);

  if (existente) {
    await reabrirRechazada(client, orden, { actorUserId, preferenceId: existente.preference_id });

    return {
      reutilizado: true,
      initPoint: existente.init_point,
      preferenceId: existente.preference_id,
    };
  }

  const intentos = await client.query(
    `SELECT COUNT(*)::int AS n FROM public.lynxpack_payments WHERE order_id = $1`,
    [orderId]
  );

  // Capa 2: la clave hacia Mercado Pago identifica orden e intento.
  const preferencia = await mp.crearPreferencia({
    orderId,
    titulo: tituloDelCobro(orderId),
    amount: Number(orden.price_amount),
    currency: orden.price_currency,
    idempotencyKey: `lynxpack-orden-${orderId}-intento-${intentos.rows[0].n + 1}`,
    venceEn,
  });

  try {
    await client.query(
      `INSERT INTO public.lynxpack_payments
         (order_id, preference_id, init_point, status, amount, currency, raw)
       VALUES ($1, $2, $3, 'iniciado', $4, $5, $6)`,
      [
        orderId,
        preferencia.preferenceId,
        preferencia.initPoint,
        Number(orden.price_amount),
        orden.price_currency,
        JSON.stringify(preferencia.raw ?? null),
      ]
    );
  } catch (error) {
    // `ux_lynxpack_payments_abierto`: otro pedido simultáneo abrió el cobro
    // primero. La base es la que dirime la carrera; acá se devuelve el link
    // que ganó, que es lo mismo que hubiera devuelto la capa 1.
    if (error.code !== "23505") throw error;

    const gano = await linkDeLaOrden(client, orderId);

    if (!gano) throw error;

    return {
      reutilizado: true,
      initPoint: gano.init_point,
      preferenceId: gano.preference_id,
    };
  }

  // La transición sale recién acá: si crear la preferencia falló, la orden
  // queda donde estaba (`cotizada` o `pago_rechazado`) y se puede volver a
  // intentar sin ensuciar nada.
  if (orden.status !== ESTADOS.PAGO_PENDIENTE) {
    await service.cambiarEstado(client, {
      orderId,
      hacia: ESTADOS.PAGO_PENDIENTE,
      motivo:
        orden.status === ESTADOS.PAGO_RECHAZADO
          ? "Reintento de pago tras rechazo"
          : "Cobro iniciado",
      actorUserId: actorUserId ?? null,
      actor: actorUserId ? "usuario" : "sistema",
      metadata: { preferenceId: preferencia.preferenceId },
    });
  }

  return {
    reutilizado: false,
    initPoint: preferencia.initPoint,
    preferenceId: preferencia.preferenceId,
  };
}

// Cada escritura que puede chocar con un índice único va entre savepoints.
// Dentro de una transacción, un error de Postgres deja la transacción ABORTADA
// y toda consulta posterior falla con "current transaction is aborted": sin el
// savepoint, atajar el choque no serviría de nada, porque la recuperación
// tampoco podría escribir. Esto no hacía falta cuando cada consulta era su
// propia transacción; ahora que el pago y su transición se escriben juntos, sí.
async function intentarEscritura(client, nombre, ejecutar) {
  await client.query(`SAVEPOINT ${nombre}`);

  try {
    const resultado = await ejecutar();

    await client.query(`RELEASE SAVEPOINT ${nombre}`);

    return { ok: true, resultado };
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${nombre}`);

    if (error.code !== "23505") throw error;

    return { ok: false, constraint: error.constraint };
  }
}

// "Aprobado, uno solo por orden", el índice que denuncia un doble cobro.
const UX_APROBADO = "ux_lynxpack_payments_aprobado";

// Un SEGUNDO pago aprobado para una orden que ya tiene uno. La orden no se
// toca (ya está pagada por el otro) y esta fila NO queda aprobada: se guarda
// como evidencia marcada, y quien llama se entera por el status_detail.
async function evidenciaDeDuplicado(client, { orderId, pago }) {
  const { rows } = await client.query(
    `INSERT INTO public.lynxpack_payments
       (order_id, mp_payment_id, status, status_detail, amount, currency, raw)
     VALUES ($1, $2, 'pendiente', 'aprobado_duplicado', $3, $4, $5)
     RETURNING *`,
    [
      orderId,
      pago.id,
      Number(pago.amount ?? 0),
      pago.currency ?? "ARS",
      JSON.stringify(pago.raw ?? null),
    ]
  );

  return rows[0];
}

// El mismo caso, pero cuando la fila de ESE pago ya existe (llegó antes con
// otro estado y ahora vuelve aprobado). Se la marca sin cambiarle el estado:
// aprobarla es exactamente lo que el índice está impidiendo.
async function marcarDuplicadoExistente(client, { orderId, pago }) {
  const { rows } = await client.query(
    `UPDATE public.lynxpack_payments
        SET status_detail = 'aprobado_duplicado', raw = $3, updated_at = NOW()
      WHERE mp_payment_id = $1 AND order_id = $2
    RETURNING *`,
    [pago.id, orderId, JSON.stringify(pago.raw ?? null)]
  );

  return rows[0];
}

// Deja el pago escrito en `lynxpack_payments`: primero intenta actualizar la
// fila que ya conoce ese pago, después reclama el intento abierto, y si no,
// inserta. Los tres pasos pueden chocar con un índice único y los tres tienen
// que reaccionar igual: si el choque es "aprobado, uno solo por orden", es un
// doble cobro real y se registra como tal. Antes solo el INSERT lo atajaba, y
// un doble cobro que llegara por el camino del reclamo se iba como excepción.
//
// `filaEstado` null deja el estado de una fila existente como está (una
// disputa, un estado desconocido); una fila nueva entra como `pendiente`.
async function guardarPago(client, { orderId, pago, filaEstado }) {
  const filaNueva = filaEstado ?? "pendiente";
  const valores = [
    pago.id,
    filaEstado,
    pago.statusDetail,
    JSON.stringify(pago.raw ?? null),
    orderId,
  ];
  const valoresNuevos = [pago.id, filaNueva, ...valores.slice(2)];

  // 1. La fila que ya conoce este pago. También filtra por orden: un payment
  //    id pertenece a UNA orden, y si apareciera asociado a otra (no debería),
  //    tocarla sería corromper datos ajenos.
  const porId = await intentarEscritura(client, "lp_por_id", () =>
    client.query(
      `UPDATE public.lynxpack_payments
          SET status = COALESCE($2, status), status_detail = $3, raw = $4, updated_at = NOW()
        WHERE mp_payment_id = $1 AND order_id = $5
      RETURNING *`,
      valores
    )
  );

  if (porId.ok && porId.resultado.rows.length) return porId.resultado.rows[0];

  if (!porId.ok && porId.constraint === UX_APROBADO) {
    return marcarDuplicadoExistente(client, { orderId, pago });
  }

  // 2. Reclamar el intento que se abrió al dar el link de pago. Las
  //    condiciones van también afuera del subselect: con dos webhooks a la
  //    vez, los dos eligen la misma fila y el segundo espera el candado del
  //    primero; al soltarse, Postgres vuelve a mirar solo el WHERE de afuera.
  //    Con `id = (…)` solo, el segundo pisaba el pago que el primero acababa
  //    de guardar (LYNX-PAY-01). Así no reclama nada y su pago sigue al paso
  //    3, a una fila propia, donde los índices únicos deciden.
  const reclamo = await intentarEscritura(client, "lp_reclamo", () =>
    client.query(
      `UPDATE public.lynxpack_payments
          SET mp_payment_id = $1, status = $2, status_detail = $3, raw = $4,
              updated_at = NOW()
        WHERE id = (
          SELECT id FROM public.lynxpack_payments
           WHERE order_id = $5 AND mp_payment_id IS NULL AND status = 'iniciado'
           ORDER BY id DESC LIMIT 1
        )
          AND mp_payment_id IS NULL AND status = 'iniciado'
      RETURNING *`,
      valoresNuevos
    )
  );

  if (reclamo.ok && reclamo.resultado.rows.length) return reclamo.resultado.rows[0];

  if (!reclamo.ok && reclamo.constraint === UX_APROBADO) {
    return evidenciaDeDuplicado(client, { orderId, pago });
  }

  // 3. No había fila para este pago: se inserta.
  const insertado = await intentarEscritura(client, "lp_insert", () =>
    client.query(
      `INSERT INTO public.lynxpack_payments
         (order_id, mp_payment_id, status, status_detail, amount, currency, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        orderId,
        pago.id,
        filaNueva,
        pago.statusDetail,
        Number(pago.amount ?? 0),
        pago.currency ?? "ARS",
        JSON.stringify(pago.raw ?? null),
      ]
    )
  );

  if (insertado.ok) return insertado.resultado.rows[0];

  if (insertado.constraint === UX_APROBADO) {
    return evidenciaDeDuplicado(client, { orderId, pago });
  }

  // 4. Chocó por mp_payment_id: la carrera de dos webhooks idénticos. Ganó el
  //    otro; se lee su fila y listo (reescribirla no agregaría nada).
  const { rows } = await client.query(
    `SELECT * FROM public.lynxpack_payments
      WHERE mp_payment_id = $1 AND order_id = $2`,
    [pago.id, orderId]
  );

  return rows[0] ?? null;
}

// El corazón del webhook. Recibe SOLO el id: el estado se lee de vuelta de
// Mercado Pago, nunca del cuerpo de la notificación.
async function procesarPago(client, { paymentId }, deps = {}) {
  const mp = deps.mercadopago ?? mpReal;

  const pago = await mp.obtenerPago(paymentId);

  return aplicarPago(client, pago, deps);
}

// Deja la alerta en la fila del pago, dentro de la transacción del pago.
// Si la fila ya tenía ESA alerta (el mismo aviso reprocesado) no se toca: ni
// se reabre una ya resuelta ni se vuelve a avisar. Devuelve si es nueva.
async function marcarAlerta(client, fila, alerta) {
  if (!fila?.id || !alerta) return false;

  const { rows } = await client.query(
    `UPDATE public.lynxpack_payments
        SET alerta = $2, alerta_resuelta_at = NULL, alerta_resuelta_por = NULL, updated_at = NOW()
      WHERE id = $1 AND alerta IS DISTINCT FROM $2
    RETURNING id`,
    [fila.id, alerta]
  );

  return rows.length > 0;
}

// El aviso a Liquidaciones (y Admin Total), el mismo canal que los
// reportes operativos. Se requiere acá adentro: utils/notify abre el pool y
// carga web-push, y las pruebas de este archivo corren sin nada de eso.
function notificarAlerta({ orderId, paymentId, alerta }) {
  const { NotifyAdminsByProfile } = require("../../utils/notify");

  return NotifyAdminsByProfile(["LIQUIDACIONES", "ADMIN_TOTAL"], {
    type: "ALERTA",
    recipient: "ADMIN",
    title: "LynxPack: cobro a revisar",
    body: `Orden #${orderId} — ${ALERTAS[alerta] ?? alerta} (pago ${paymentId})`,
    data: { lynxpackOrderId: orderId, paymentId, alerta },
  }, { permissions: ["liquidaciones.ajustar", "liquidaciones.gestionar"] });
}

// Aplica a la orden un pago YA LEÍDO de Mercado Pago. Está separado para que
// el webhook haga el GET a Mercado Pago antes de pedirle una conexión al
// pool: con la conexión tomada mientras se espera a la red, un Mercado Pago
// lento (o una ráfaga de avisos falsos) dejaba sin conexiones al resto.
async function aplicarPago(client, pago, deps = {}) {
  const orderId = Number(pago.externalReference);

  if (!Number.isInteger(orderId) || orderId <= 0) {
    return {
      ok: false,
      accion: "descartado",
      motivo: `El pago ${pago.id} no referencia ninguna orden (external_reference: ${pago.externalReference})`,
    };
  }

  const completa = await service.obtenerOrden(client, orderId);

  if (!completa) {
    return {
      ok: false,
      accion: "descartado",
      motivo: `El pago ${pago.id} referencia la orden ${orderId}, que no existe`,
    };
  }

  const mapa = MAPA_ESTADOS[pago.status] ?? ESTADO_DESCONOCIDO;

  // Un "aprobado" por un monto distinto al congelado no paga la orden:
  // queda registrado y la orden no se mueve, para que lo mire una persona.
  const montoEsperado = Number(completa.orden.price_amount);
  const montoDistinto =
    mapa.orden === ESTADOS.PAGADA &&
    pago.amount !== null &&
    Number(pago.amount) !== montoEsperado;

  // La plata que vuelve mueve la orden solo si es la del pago que la pagó.
  // Devolver el SEGUNDO cobro de un doble cobro no cancela la orden.
  const devuelveElPagoDeLaOrden =
    mapa.orden === ESTADOS.CANCELADA && String(completa.orden.payment_id ?? "") === String(pago.id);

  // El pago y la transición de la orden se escriben JUNTOS. Antes eran dos
  // transacciones sueltas: un corte entre las dos dejaba el pago aprobado en
  // la tabla con la orden todavía en `pago_pendiente`. El reintento de Mercado
  // Pago lo terminaba arreglando, pero mientras tanto la orden mentía.
  //
  // Ojo con lo que NO se revierte: cuando la transición es inválida (un
  // webhook repetido o tardío) no hay error de SQL —el UPDATE condicional
  // afecta cero filas—, así que la transacción sigue sana y se COMMITEA
  // igual. Es lo que se quiere: el pago queda registrado como evidencia
  // aunque la orden no se mueva.
  await client.query("BEGIN");

  let resultado;
  let alertaNueva = false;

  try {
    const fila = await guardarPago(client, {
      orderId,
      pago,
      filaEstado: montoDistinto ? "pendiente" : mapa.fila,
    });

    // Un segundo pago aprobado para la misma orden es un doble cobro: la
    // orden no se toca (ya está pagada por el otro) y el motivo queda para
    // que una persona gestione la devolución.
    if (fila?.status_detail === "aprobado_duplicado") {
      resultado = {
        ok: false,
        accion: "doble_aprobado",
        alerta: "doble_cobro",
        motivo: `La orden ${orderId} ya tiene un pago aprobado y llegó OTRO aprobado (${pago.id}): hay que devolver uno`,
      };
    } else if (montoDistinto) {
      resultado = {
        ok: false,
        accion: "monto_distinto",
        alerta: "monto_distinto",
        motivo: `El pago ${pago.id} es por ${pago.amount} y la orden ${orderId} vale ${montoEsperado}: no se marca pagada`,
      };
    } else if (!mapa.orden) {
      resultado = mapa === ESTADO_DESCONOCIDO
        ? {
            ok: false,
            accion: "estado_desconocido",
            alerta: mapa.alerta,
            motivo: `Estado '${pago.status}' desconocido en el pago ${pago.id}: se guardó para revisar`,
          }
        : { ok: true, accion: "sin_transicion", estadoPago: pago.status, alerta: mapa.alerta };
    } else if (mapa.orden === ESTADOS.CANCELADA && !devuelveElPagoDeLaOrden) {
      // Un reembolso o contracargo de un pago que no es el de la orden (el
      // segundo de un doble cobro, uno por otro monto): se registra en su
      // fila y la orden sigue como estaba. El contracargo igual se avisa.
      resultado = {
        ok: true,
        accion: "sin_transicion",
        estadoPago: pago.status,
        alerta: pago.status === "charged_back" ? mapa.alerta : undefined,
      };
    } else {
      try {
        const orden = await service.cambiarEstado(client, {
          orderId,
          hacia: mapa.orden,
          motivo: `Mercado Pago: ${pago.status}${pago.statusDetail ? ` (${pago.statusDetail})` : ""}`,
          actor: "sistema",
          campos: mapa.orden === ESTADOS.PAGADA ? { payment_id: pago.id } : undefined,
          metadata: { paymentId: pago.id },
          // La transacción es de acá: cambiarEstado no abre la suya.
          enTransaccion: true,
        });

        // Pagada: el remitente de la tienda queda guardado para la próxima.
        if (mapa.orden === ESTADOS.PAGADA) await service.guardarRemitenteDeLaTienda(client, orden);

        // Plata de verdad con el despacho de ese transportista simulado (un
        // link abierto antes de cambiar el .env, o uno viejo que no vence):
        // la orden queda pagada, porque la plata entró, pero despacho.js no
        // la va a despachar. Que lo vea una persona y lo devuelva.
        const cobroSinDespacho =
          mapa.orden === ESTADOS.PAGADA &&
          pago.raw?.live_mode === true &&
          !modo.despachoReal(completa.orden.carrier ?? "correo", deps.modo);

        resultado = {
          ok: true,
          accion: "transicion",
          orden,
          hacia: mapa.orden,
          alerta: cobroSinDespacho
            ? "cobro_sin_despacho"
            : mapa.alerta ?? (pago.statusDetail === "partially_refunded" ? "reembolso_parcial" : undefined),
        };
      } catch (error) {
        if (!(error instanceof service.TransicionInvalidaError)) throw error;

        resultado = desenlaceSinTransicion({ pago, orderId, mapa, desde: error.desde });
      }
    }

    alertaNueva = await marcarAlerta(client, fila, resultado.alerta);

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }

  // El aviso sale recién con todo escrito, y nunca frena al webhook.
  if (alertaNueva) {
    const notificar = deps.notificar ?? notificarAlerta;

    Promise.resolve()
      .then(() => notificar({ orderId, paymentId: pago.id, alerta: resultado.alerta }))
      .catch((error) => console.error("❌ Error avisando un cobro a revisar de LynxPack:", error?.message ?? error));
  }

  return resultado;
}

// La transición que el pago pedía no aplica al estado de la orden.
function desenlaceSinTransicion({ pago, orderId, mapa, desde }) {
  const reembolsoParcial = pago.statusDetail === "partially_refunded" ? "reembolso_parcial" : undefined;

  // El reproceso o el webhook tardío: la orden ya está donde este pago
  // quería llevarla (o más adelante). No es un error, es idempotencia.
  if (desde === mapa.orden || (mapa.orden === ESTADOS.PAGADA && service.ESTADOS_CON_PAGO.includes(desde))) {
    // Un contracargo sobre una orden ya cancelada igual se avisa.
    const alerta = mapa.orden === ESTADOS.CANCELADA && pago.status === "charged_back" ? mapa.alerta : reembolsoParcial;

    return { ok: true, accion: "ya_procesado", estadoOrden: desde, alerta };
  }

  // Checkout Pro deja reintentar con otro medio en la misma preferencia: un
  // intento rechazado que llega después del aprobado no cambia nada.
  if (
    mapa.orden === ESTADOS.PAGO_RECHAZADO &&
    (service.ESTADOS_CON_PAGO.includes(desde) || desde === ESTADOS.CANCELADA)
  ) {
    return { ok: true, accion: "rechazo_tardio", estadoOrden: desde };
  }

  // Plata devuelta con el envío ya en camino o entregado: la orden no se
  // cancela (el envío existe) y queda para que lo resuelva una persona.
  if (mapa.orden === ESTADOS.CANCELADA) {
    return {
      ok: false,
      accion: "reembolso_con_envio",
      alerta: mapa.alerta,
      motivo: `El pago ${pago.id} de la orden ${orderId} volvió (${pago.status}) con la orden en '${desde}'`,
    };
  }

  // Un desenlace para una orden que está en otra historia (un aprobado sobre
  // una orden cancelada, o todavía cotizada). No se mueve nada: queda el
  // pago guardado y, si es plata cobrada, la alerta.
  return {
    ok: false,
    accion: "conflicto",
    alerta: mapa.orden === ESTADOS.PAGADA ? "aprobado_sin_orden" : undefined,
    motivo: `El pago ${pago.id} (${pago.status}) no aplica a la orden ${orderId} en estado '${desde}'`,
  };
}

module.exports = {
  iniciarPago,
  procesarPago,
  aplicarPago,
  MAPA_ESTADOS,
  ALERTAS,
  CotizacionVencidaError,
};
