const express = require("express");
const router = express.Router();
const { allowRoles } = require("../../auth/roles");
const { can, hasAny } = require("../../auth/permissions");
const { medidasDeBulto } = require("../../utils/packaging");
const { pool } = require("../../config/database");
const service = require("./service");
const despacho = require("./despacho");
const quotes = require("./quotes");
const pagos = require("./pagos");
const modo = require("./modo");
const mercadopago = require("../../utils/mercadopago");
const correo = require("../../utils/correo");
const transportistas = require("../../utils/transportistas");
const andreani = require("../../utils/andreani");
const { normalizarDocumento } = require("../../utils/andreani/translate");
const { mismoCp } = require("../../utils/correo/cp");
const { codigoDeProvincia } = require("../../utils/correo/translate");
const { registrarYSanear } = require("../../utils/errores");
const remitentes = require("./remitentes");
const padron = require("./padron");

// Respuesta al pedido D1 (24-ago-2026): cotizan y cobran ADMIN y SELLER.
// El SELLER opera sus propias órdenes y paga desde su cuenta; el ADMIN puede
// generar la cotización para un tercero y compartirle el link de pago (el QR
// es ese mismo link, dibujado por la pantalla). El cobro presencial por
// POSNET queda para más adelante.
const ROLES_LYNXPACK = ["ADMIN", "SELLER"];

// El ADMIN ve y opera todo; el SELLER, solo lo suyo. Para un ajeno se
// contesta 404 —no 403— para no confirmar que la orden existe.
function esPropia(req, orden) {
  return req.user?.rol === "ADMIN" || orden.user_id === req.user?.id;
}

const IDEMPOTENCY_MIN = 8;
const IDEMPOTENCY_MAX = 120;
const DELIVERED_TYPES = ["D", "S"];

function esTextoConContenido(valor) {
  return typeof valor === "string" && valor.trim().length > 0;
}

function parsePositivo(valor, campo, errores) {
  if (valor === undefined || valor === null || valor === "") {
    errores.push(`Falta ${campo}`);
    return null;
  }

  const numero = Number(valor);

  if (!Number.isFinite(numero) || numero <= 0) {
    errores.push(`${campo} debe ser un número mayor a cero`);
    return null;
  }

  return numero;
}

// El remitente propio de la empresa se puede sobrescribir en un envío puntual
// (pedido D3). Solo se usa cuando Lynx despacha por su cuenta: el envío de
// una tienda sale con la tienda como remitente (ver remitentes.js).
function combinarRemitente(override) {
  const base = remitentes.remitentePropio();

  if (!override || typeof override !== "object") {
    return base;
  }

  return {
    ...base,
    ...override,
    address: { ...base.address, ...(override.address ?? {}) },
  };
}

// Persona: lo que hace falta para que Correo pueda entregar y avisar. La forma
// exacta que pide Paq.ar se arma en la capa de traducción (fase 5); acá se
// guarda una instantánea del dato tal como se cargó.
function validarPersona(persona, quien, errores, { conDireccion }) {
  if (!persona || typeof persona !== "object") {
    errores.push(`Falta ${quien}`);
    return;
  }

  for (const campo of ["name", "phone", "email"]) {
    if (!esTextoConContenido(persona[campo])) {
      errores.push(`Falta ${campo} en ${quien}`);
    }
  }

  if (!conDireccion) {
    return;
  }

  const direccion = persona.address;

  if (!direccion || typeof direccion !== "object") {
    errores.push(`Falta la dirección de ${quien}`);
    return;
  }

  for (const campo of ["street", "number", "city", "province", "postalCode"]) {
    if (!esTextoConContenido(String(direccion[campo] ?? ""))) {
      errores.push(`Falta ${campo} en la dirección de ${quien}`);
    }
  }
}

// La provincia se valida ACÁ y no en el despacho. Antes, un "Bs As" pasaba
// el alta, se cobraba la orden y recién al despachar Correo rechazaba la
// traducción: quedaba una orden paga que no se podía enviar y no hay forma de
// corregirle el destinatario. Ahora falla antes de que haya plata de por medio.
function validarProvincia(direccion, quien, errores) {
  const provincia = String(direccion?.province ?? "").trim();

  // Que falte ya lo informa validarPersona: acá solo se valida lo que hay.
  if (!provincia) return;

  try {
    codigoDeProvincia(provincia);
  } catch (error) {
    errores.push(`${quien}: ${error.message}`);
  }
}

// De dónde sale el remitente. "store": una tienda (storeId; un SELLER con una
// sola tienda puede no mandarlo y se resuelve en la ruta). "own": el propio
// de la empresa, solo ADMIN. Un ADMIN que no manda ninguno de los dos queda
// en "own", que es como funcionaba antes de este cambio.
function origenDelRemitente(body, rol, errores) {
  const storeIdCrudo = body?.storeId;
  const storeId = storeIdCrudo === undefined || storeIdCrudo === null || storeIdCrudo === "" ? null : Number(storeIdCrudo);
  const ownSender = body?.ownSender === true;

  if (storeId !== null && !(Number.isInteger(storeId) && storeId > 0)) {
    errores.push("La tienda remitente no es válida");
  }

  if (storeId !== null && ownSender) {
    errores.push("Elegí una tienda como remitente o el remitente propio, no los dos");
  }

  if (ownSender && rol !== "ADMIN") {
    errores.push("Solo un administrador despacha con el remitente propio de la empresa");
  }

  if (ownSender || (rol === "ADMIN" && storeId === null)) {
    return { source: "own", storeId: null };
  }

  return { source: "store", storeId };
}

function validarAlta(body, headers, { rol = null } = {}) {
  const errores = [];

  const idempotencyKey = String(headers["idempotency-key"] ?? "").trim();

  if (
    idempotencyKey.length < IDEMPOTENCY_MIN ||
    idempotencyKey.length > IDEMPOTENCY_MAX
  ) {
    errores.push(
      `El header Idempotency-Key es obligatorio y debe tener entre ${IDEMPOTENCY_MIN} y ${IDEMPOTENCY_MAX} caracteres`
    );
  }

  const quoteId = parsePositivo(body?.quoteId, "el id de la cotización", errores);

  if (quoteId !== null && !Number.isInteger(quoteId)) {
    errores.push("El id de la cotización debe ser un número entero");
  }

  const deliveredType = body?.deliveredType;

  // Sin `carrier` es Correo: así sigue funcionando quien llama como antes.
  const carrier = body?.carrier ?? "correo";

  if (!transportistas.esCarrier(carrier)) {
    errores.push(`El transportista debe ser uno de: ${transportistas.CARRIERS.join(", ")}`);
  }

  if (!DELIVERED_TYPES.includes(deliveredType)) {
    errores.push(
      `El tipo de entrega debe ser uno de: ${DELIVERED_TYPES.join(", ")}`
    );
  }

  if (!esTextoConContenido(body?.productType)) {
    errores.push("Falta el tipo de producto");
  }

  // El valor declarado es obligatorio (pedido D2: sin él, la indemnización
  // de Correo tiene tope en el décuplo de las tasas), pero desde la auditoría
  // del 31-oct (P2) sale de la cotización: el pedido puede no mandarlo, y si
  // lo manda tiene que ser el mismo (se controla con la cotización a mano).
  const declaredValue =
    body?.declaredValue === undefined || body?.declaredValue === null || body?.declaredValue === ""
      ? null
      : parsePositivo(body.declaredValue, "el valor declarado", errores);

  // A domicilio hace falta la dirección; a sucursal o locker alcanza con los
  // datos personales más el identificador de la sucursal.
  const aDomicilio = deliveredType === "D";

  validarPersona(body?.recipient, "el destinatario", errores, { conDireccion: aDomicilio });

  if (aDomicilio) {
    validarProvincia(body?.recipient?.address, "el destinatario", errores);
  }

  // El de una tienda viene completo del formulario; el propio se completa con
  // el de la empresa.
  const origen = origenDelRemitente(body, rol, errores);
  let remitente = origen.source === "own" ? combinarRemitente(body?.sender) : body?.sender;

  validarPersona(remitente, "el remitente", errores, { conDireccion: true });
  validarProvincia(remitente?.address, "el remitente", errores);

  // El documento del remitente es opcional (Andreani, 21-oct: el CUIT del
  // remitente no es obligatorio). Si viene, tiene que ser válido.
  if (remitente && typeof remitente === "object" && remitente.document) {
    const documento = normalizarDocumento(remitente.document);

    if (!documento) {
      errores.push("El documento del remitente tiene que ser un DNI de 7 u 8 dígitos, o un CUIT/CUIL de 11");
    } else {
      remitente = { ...remitente, document: documento };
    }
  }

  const agencyId = body?.agencyId ?? null;

  if (!aDomicilio && !esTextoConContenido(agencyId)) {
    errores.push("Falta la sucursal o locker de entrega");
  }

  // El documento del destinatario es OPCIONAL (Andreani, 21-oct: solo hace
  // falta si se pide validar la identidad en la entrega). Si viene, tiene que
  // ser válido: se valida ACÁ, antes de cobrar, por el mismo motivo que la
  // provincia. Correo no lo usa.
  let recipient = body?.recipient;

  if (carrier === "andreani" && body?.recipient?.document?.number) {
    const documento = normalizarDocumento(body.recipient.document);

    if (!documento) {
      errores.push("El documento del destinatario tiene que ser un DNI de 7 u 8 dígitos, o un CUIT/CUIL de 11");
    } else {
      recipient = { ...body.recipient, document: documento };
    }
  } else if (recipient && typeof recipient === "object" && "document" in recipient) {
    const { document: _vacio, ...sinDocumento } = recipient;
    recipient = sinDocumento;
  }

  return {
    errores,
    valor: {
      idempotencyKey,
      quoteId,
      carrier,
      productType: esTextoConContenido(body?.productType) ? body.productType.trim() : null,
      deliveredType,
      declaredValue,
      recipient,
      sender: remitente,
      senderSource: origen.source,
      storeId: origen.storeId,
      agencyId: aDomicilio ? null : String(agencyId).trim(),
    },
  };
}

// Un fallo inesperado. El detalle entero va a los registros del proceso y al
// navegador va el mensaje fijo de la ruta... salvo que el error venga marcado
// como público: esos llevan un texto escrito para quien está usando la
// pantalla (qué dato corregir, o que la orden quedó trabada y hay que
// destrabarla), y perderlo detrás de un "no se pudo" deja a la persona sin
// saber qué pasó ni qué hacer.
function responderFallo(res, contexto, error, mensajeFijo) {
  const detalle = registrarYSanear(contexto, error);

  return res.status(500).json({
    ok: false,
    error: error?.publico ? detalle : mensajeFijo,
  });
}

// Lo que se le devuelve a quien pregunta por una orden. `status` manda: el
// resto es contexto.
function ordenAJson({ orden, parcels, events, payments }) {
  // El link de pago sale solo mientras se puede cobrar: la orden en
  // pago_pendiente y el cobro habilitado en este ambiente (modo.js), lo
  // mismo que pide /pagar. Antes el detalle devolvía el link de cualquier
  // intento, y el panel lo abría o lo compartía aunque /pagar contestara
  // 409: un link vivo se pagaba igual.
  const linkVigente =
    orden.status === service.ESTADOS.PAGO_PENDIENTE &&
    modo.puedeCobrar(orden.carrier ?? "correo", orden.delivered_type).ok;

  return {
    id: String(orden.id),
    status: orden.status,
    statusReason: orden.status_reason ?? undefined,
    // Qué se puede hacer a continuación, según la máquina de estados. Evita
    // que la pantalla tenga que repetir la tabla de transiciones.
    nextStates: service.transicionesDesde(orden.status),
    isFinal: service.esTerminal(orden.status),
    quoteId: String(orden.quote_id),
    carrier: orden.carrier ?? "correo",
    productType: orden.product_type,
    deliveredType: orden.delivered_type,
    price: {
      amount: Number(orden.price_amount),
      currency: orden.price_currency,
      // Cuándo fijó Correo ese precio. Es evidencia, no un vencimiento.
      quotedAt: orden.price_quoted_at,
    },
    declaredValue: Number(orden.declared_value),
    postalCodeOrigin: orden.postal_code_origin,
    postalCodeDestination: orden.postal_code_destination,
    sender: orden.sender,
    // null = despacho propio de la empresa (o una orden anterior a que el
    // remitente fuera la tienda).
    storeId: orden.store_id ?? null,
    recipient: orden.recipient,
    agencyId: orden.agency_id ?? undefined,
    paymentId: orden.payment_id ?? undefined,
    trackingNumber: orden.tracking_number ?? undefined,
    externalOrderId: orden.external_order_id ?? undefined,
    createdAt: orden.created_at,
    updatedAt: orden.updated_at,
    parcels: (parcels ?? []).map((bulto) => ({
      id: String(bulto.id),
      weight: bulto.weight_g,
      height: bulto.height_cm,
      width: bulto.width_cm,
      length: bulto.length_cm,
      volumeCm3: Number(bulto.volume_cm3),
      aforoKg: Number(bulto.aforo_kg),
      billableKg: Number(bulto.billable_kg),
      trackingNumber: bulto.tracking_number ?? undefined,
    })),
    events: (events ?? []).map((evento) => ({
      id: String(evento.id),
      from: evento.status_from ?? undefined,
      to: evento.status_to,
      reason: evento.reason ?? undefined,
      actor: evento.actor,
      actorUserId: evento.actor_user_id ?? undefined,
      metadata: evento.metadata ?? undefined,
      createdAt: evento.created_at,
    })),
    payments: (payments ?? []).map((pago) => ({
      id: String(pago.id),
      mpPaymentId: pago.mp_payment_id ?? undefined,
      status: pago.status,
      statusDetail: pago.status_detail ?? undefined,
      amount: Number(pago.amount),
      currency: pago.currency,
      initPoint: linkVigente ? pago.init_point ?? undefined : undefined,
      alerta: pago.alerta ?? undefined,
      alertaResueltaAt: pago.alerta_resuelta_at ?? undefined,
      createdAt: pago.created_at,
    })),
  };
}

// listado de órdenes — el ADMIN ve todas; el SELLER, las suyas. El filtro es
// del servidor, no de la pantalla.
router.get("/", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const limite = Math.min(Number(req.query.limit) > 0 ? Number(req.query.limit) : 25, 100);
  const desde = Number(req.query.offset) > 0 ? Number(req.query.offset) : 0;
  const soloPropias = req.user?.rol !== "ADMIN";

  const client = await pool.connect();

  try {
    const { rows } = await client.query(
      `SELECT id, user_id, status, status_reason, carrier, product_type, delivered_type,
              price_amount, price_currency, postal_code_destination, agency_id,
              tracking_number, created_at, updated_at
         FROM public.lynxpack_orders
        ${soloPropias ? "WHERE user_id = $3" : ""}
        ORDER BY created_at DESC, id DESC
        LIMIT $1 OFFSET $2`,
      soloPropias ? [limite, desde, req.user.id] : [limite, desde]
    );

    const total = await client.query(
      `SELECT count(*)::int AS total FROM public.lynxpack_orders
        ${soloPropias ? "WHERE user_id = $1" : ""}`,
      soloPropias ? [req.user.id] : []
    );

    return res.status(200).json({
      ok: true,
      total: total.rows[0].total,
      limit: limite,
      offset: desde,
      orders: rows.map((orden) => ({
        id: String(orden.id),
        status: orden.status,
        statusReason: orden.status_reason ?? undefined,
        nextStates: service.transicionesDesde(orden.status),
        isFinal: service.esTerminal(orden.status),
        carrier: orden.carrier ?? "correo",
        productType: orden.product_type,
        deliveredType: orden.delivered_type,
        price: { amount: Number(orden.price_amount), currency: orden.price_currency },
        postalCodeDestination: orden.postal_code_destination,
        agencyId: orden.agency_id ?? undefined,
        trackingNumber: orden.tracking_number ?? undefined,
        createdAt: orden.created_at,
        updatedAt: orden.updated_at,
      })),
    });
  } catch (error) {
    return responderFallo(res, "Error listando órdenes", error, "No se pudieron listar las órdenes");
  } finally {
    client.release();
  }
});

// Cobros a revisar: pagos que el webhook no pudo aplicar solo (doble cobro,
// monto distinto, aprobado sobre una orden cancelada, reembolsos,
// contracargos, disputas). Es plata: los ven quienes operan LynxPack
// (db_access) y Liquidaciones (finance_access), que es a quien se avisa.
// Un SELLER, nunca.
// Cobros a revisar: hoy los ven quien opera LynxPack (db_access) o quien ve
// liquidaciones (finance_access); se conserva con los dos permisos.
const PERMISO_COBROS = can("liquidaciones.ver", "liquidaciones.gestionar");
const PERMISO_COBROS_RESOLVER = can("liquidaciones.ajustar", "liquidaciones.gestionar");

function alertaAJson(fila) {
  return {
    paymentId: String(fila.id),
    orderId: String(fila.order_id),
    mpPaymentId: fila.mp_payment_id ?? undefined,
    status: fila.status,
    statusDetail: fila.status_detail ?? undefined,
    amount: Number(fila.amount),
    currency: fila.currency,
    alerta: fila.alerta,
    descripcion: pagos.ALERTAS[fila.alerta] ?? fila.alerta,
    resueltaAt: fila.alerta_resuelta_at ?? undefined,
    updatedAt: fila.updated_at,
    orderStatus: fila.order_status,
    orderPrice: Number(fila.price_amount),
  };
}

// ?todas=1 incluye las ya resueltas.
router.get("/alertas", PERMISO_COBROS, async (req, res) => {
  const todas = req.query.todas === "1";

  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.order_id, p.mp_payment_id, p.status, p.status_detail, p.amount,
              p.currency, p.alerta, p.alerta_resuelta_at, p.updated_at,
              o.status AS order_status, o.price_amount
         FROM public.lynxpack_payments p
         JOIN public.lynxpack_orders o ON o.id = p.order_id
        WHERE p.alerta IS NOT NULL AND ($1::boolean OR p.alerta_resuelta_at IS NULL)
        ORDER BY p.updated_at DESC, p.id DESC
        LIMIT 100`,
      [todas]
    );

    return res.status(200).json({ ok: true, alertas: rows.map(alertaAJson) });
  } catch (error) {
    return responderFallo(res, "Error listando cobros a revisar", error, "No se pudieron listar los cobros a revisar");
  }
});

// Marcar resuelta la alerta de un pago (la devolución, si hacía falta, ya se
// hizo). Queda quién y cuándo.
router.post("/:id/alertas/:pagoId/resolver", PERMISO_COBROS_RESOLVER, async (req, res) => {
  const id = Number(req.params.id);
  const pagoId = Number(req.params.pagoId);

  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(pagoId) || pagoId <= 0) {
    return res.status(400).json({ ok: false, error: "Id inválido" });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE public.lynxpack_payments p
          SET alerta_resuelta_at = NOW(), alerta_resuelta_por = $3
         FROM public.lynxpack_orders o
        WHERE p.id = $2 AND p.order_id = $1 AND o.id = p.order_id
          AND p.alerta IS NOT NULL AND p.alerta_resuelta_at IS NULL
      RETURNING p.id, p.order_id, p.mp_payment_id, p.status, p.status_detail, p.amount,
                p.currency, p.alerta, p.alerta_resuelta_at, p.updated_at,
                o.status AS order_status, o.price_amount`,
      [id, pagoId, req.user?.id ?? null]
    );

    if (!rows.length) {
      return res.status(404).json({ ok: false, error: "Ese pago no tiene una alerta abierta" });
    }

    return res.status(200).json({ ok: true, alerta: alertaAJson(rows[0]) });
  } catch (error) {
    return responderFallo(res, "Error resolviendo un cobro a revisar", error, "No se pudo marcar resuelta la alerta");
  }
});

// alta de orden
router.post("/", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const { errores, valor } = validarAlta(req.body, req.headers, { rol: req.user?.rol });

  if (errores.length) {
    return res.status(400).json({ ok: false, error: errores.join(". ") });
  }

  // La idempotencia se apoya en el indice unico (user_id, idempotency_key), y
  // Postgres considera distintos dos NULL: sin autor, dos altas con la misma
  // clave entrarian las dos. La columna es NOT NULL y aca se corta antes.
  const userId = req.user?.id ?? null;

  if (!userId) {
    return res.status(401).json({ ok: false, error: "El token no identifica al usuario" });
  }
  // La huella es del pedido, no de la clave: reusar una clave con otro cuerpo
  // es un error del cliente y se contesta 409, no se le devuelve la orden vieja
  // como si fuera la que pidió.
  const requestFingerprint = service.huellaDePedido({
    quoteId: valor.quoteId,
    carrier: valor.carrier,
    productType: valor.productType,
    deliveredType: valor.deliveredType,
    declaredValue: valor.declaredValue,
    recipient: valor.recipient,
    sender: valor.sender,
    senderSource: valor.senderSource,
    storeId: valor.storeId,
    agencyId: valor.agencyId,
  });

  const client = await pool.connect();

  try {
    const yaExiste = await service.buscarPorClaveDeIdempotencia(
      client,
      userId,
      valor.idempotencyKey
    );

    if (yaExiste) {
      return responderOrdenExistente(res, client, yaExiste, requestFingerprint);
    }

    // La cotización tiene que ser propia: el ADMIN parte de cualquiera, el
    // SELLER solo de las suyas. Sin este filtro, probando ids se podían crear
    // órdenes a partir de cotizaciones ajenas (y leer sus datos en la
    // respuesta). Es el mismo criterio que el historial de cotizaciones.
    const soloPropias = req.user?.rol !== "ADMIN";

    const cotizacion = await client.query(
      `SELECT * FROM public.lynxpack_quotes
        WHERE id = $1 ${soloPropias ? "AND user_id = $2" : ""}`,
      soloPropias ? [valor.quoteId, userId] : [valor.quoteId]
    );

    if (!cotizacion.rows.length) {
      return res.status(404).json({ ok: false, error: "No existe esa cotización" });
    }

    const quote = cotizacion.rows[0];

    if (quote.error) {
      return res.status(409).json({
        ok: false,
        error: "Esa cotización falló: no tiene precio del que partir",
      });
    }

    // El precio sale de la cotización guardada, nunca del cuerpo del pedido.
    // Es la razón por la que la fase 2 persiste las tarifas.
    const tarifa = (quote.rates ?? []).find(
      (rate) =>
        transportistas.carrierDe(rate) === valor.carrier &&
        rate.productType === valor.productType &&
        rate.deliveredType === valor.deliveredType
    );

    if (!tarifa) {
      const ofrecidas = (quote.rates ?? [])
        .map((rate) => `${transportistas.carrierDe(rate)}:${rate.productType}/${rate.deliveredType}`)
        .join(", ");

      return res.status(409).json({
        ok: false,
        error: ofrecidas
          ? `Esa cotización no ofrece ${valor.carrier}:${valor.productType}/${valor.deliveredType}. Ofrece: ${ofrecidas}`
          : "Esa cotización no devolvió ninguna tarifa",
      });
    }

    if (!Number.isFinite(Number(tarifa.price))) {
      return res.status(409).json({
        ok: false,
        error: "La tarifa guardada no tiene un precio utilizable",
      });
    }

    // El valor declarado sale de la cotización (P2): en Andreani el seguro es
    // un porcentaje de ese valor, así que el precio congelado lo incluye. Si
    // el pedido manda otro valor, es otro precio: hay que cotizarlo.
    const declaradoCotizado = quote.declared_value != null ? Number(quote.declared_value) : null;
    let declaredValue;

    if (declaradoCotizado !== null) {
      if (valor.declaredValue !== null && Number(valor.declaredValue) !== declaradoCotizado) {
        return res.status(409).json({
          ok: false,
          error:
            `La cotización es con un valor declarado de $ ${declaradoCotizado.toLocaleString("es-AR")} ` +
            `y la orden pide $ ${Number(valor.declaredValue).toLocaleString("es-AR")}: cotizá con ese valor.`,
        });
      }

      declaredValue = declaradoCotizado;
    } else if (valor.carrier === "andreani") {
      // Una cotización sin valor declarado (masiva, o de antes): el precio
      // de Andreani no incluye el seguro de este envío.
      return res.status(409).json({
        ok: false,
        error: "Esa cotización no tiene valor declarado y en Andreani cambia el precio: cotizá de nuevo con el valor declarado.",
      });
    } else {
      // Correo no usa el valor para cotizar (respondió el 19-oct): con una
      // cotización sin valor vale el del pedido, con el mismo tope.
      const errores = [];
      declaredValue = quotes.parseValorDeclarado(valor.declaredValue, { obligatorio: true }, errores);

      if (errores.length) {
        return res.status(400).json({ ok: false, error: errores.join(". ") });
      }
    }

    // La tienda remitente: la elegida, o la única del SELLER. El SELLER solo
    // puede usar las suyas; para una ajena se contesta 404, como con las
    // órdenes, para no confirmar que existe.
    let storeId = valor.storeId;
    let sender = valor.sender;

    if (valor.senderSource === "store") {
      if (storeId === null && req.user?.rol === "SELLER") {
        storeId = await remitentes.unicaTiendaDelSeller(client, userId);
      }

      if (storeId === null) {
        return res.status(400).json({ ok: false, error: "Elegí la tienda que envía: es el remitente del envío" });
      }

      if (!(await remitentes.puedeUsarTienda(client, req.user, storeId))) {
        return res.status(404).json({ ok: false, error: "No existe esa tienda" });
      }

      // Quién firma el envío sale de la ficha de la tienda (T8): la razón
      // social y el CUIT, no lo que diga el formulario.
      const identidad = await remitentes.identidadDeLaTienda(client, req.user, storeId);

      if (!identidad?.name) {
        return res.status(409).json({
          ok: false,
          error: "La ficha de la tienda no tiene razón social: pedile a Lynx que la complete antes de enviar",
        });
      }

      const { document: _escrito, ...delFormulario } = valor.sender ?? {};
      sender = {
        ...delFormulario,
        name: identidad.name,
        ...(identidad.document ? { document: identidad.document } : {}),
      };
    }

    // El paquete sale de la dirección del remitente, y el precio se cotizó
    // desde un CP de origen: si no coinciden, el precio es de otro envío.
    // Mismo criterio que el CP de destino, más abajo.
    const cpRemitente = String(sender?.address?.postalCode ?? "").trim();

    if (!mismoCp(cpRemitente, quote.postal_code_origin)) {
      return res.status(409).json({
        ok: false,
        error:
          `El remitente está en el código postal ${cpRemitente || "(vacío)"} y la cotización sale de ${quote.postal_code_origin}. ` +
          `Cotizá desde el código postal del remitente antes de crear la orden.`,
      });
    }

    // El destino cotizado y el destino de la orden tienen que ser el mismo, o
    // el precio es de otro envío. Vale para las DOS modalidades: a domicilio
    // manda el CP del destinatario, y a sucursal manda el CP de la sucursal
    // —que hay que preguntarle a Correo, porque el navegador no es fuente de
    // verdad de dónde queda—. Sin este control se cotizaba a un CP cercano y
    // se retiraba en una sucursal del otro extremo del país al mismo precio.
    if (valor.deliveredType === "D") {
      const cpDestino = String(valor.recipient?.address?.postalCode ?? "").trim();

      if (!mismoCp(cpDestino, quote.postal_code_destination)) {
        return res.status(409).json({
          ok: false,
          error: `El destinatario está en el código postal ${cpDestino} y la cotización es para ${quote.postal_code_destination}`,
        });
      }
    } else {
      let sucursal;
      const nombreCarrier = valor.carrier === "andreani" ? "Andreani" : "Correo";

      try {
        sucursal = valor.carrier === "andreani"
          ? await andreani.buscarSucursal(valor.agencyId, { postalCode: quote.postal_code_destination })
          : await correo.buscarSucursal(valor.agencyId);
      } catch (error) {
        // Sin poder verificar la sucursal no se crea la orden: es preferible
        // que el alta espere a cobrar el precio de otro destino.
        return res.status(502).json({
          ok: false,
          error: registrarYSanear(`No se pudo verificar la sucursal en ${nombreCarrier}`, error),
        });
      }

      if (!sucursal) {
        return res.status(409).json({
          ok: false,
          error: `${nombreCarrier} no conoce la sucursal ${valor.agencyId}`,
        });
      }

      // Correo la devuelve con la forma de Paq.ar; Andreani, ya traducida.
      const cpSucursal = sucursal.location?.zip_code ?? sucursal.zipCode ?? null;

      // El listado devuelve el CPA completo ("B1846ZAA") y la cotización, los
      // cuatro dígitos ("1846"): la comparación es por el núcleo numérico.
      if (!mismoCp(cpSucursal, quote.postal_code_destination)) {
        return res.status(409).json({
          ok: false,
          error:
            `La sucursal ${valor.agencyId} está en el código postal ${cpSucursal ?? "desconocido"} ` +
            `y la cotización es para ${quote.postal_code_destination}. ` +
            `Cotizá a ese código postal antes de crear la orden.`,
        });
      }
    }

    // La localidad tiene que existir en el padrón del transportista para ese
    // CP (P6c): Andreani rechaza el alta si no. Se mira acá, antes de cobrar,
    // para el destinatario a domicilio y para el remitente (el alta manda
    // origen.postal), y queda el nombre como lo escribe el padrón. Sin poder
    // verificarlo, no se crea la orden (como con la sucursal).
    let recipient = valor.recipient;
    const direcciones = [
      ["remitente", sender?.address, (address) => { sender = { ...sender, address }; }],
      ...(valor.deliveredType === "D"
        ? [["destinatario", recipient?.address, (address) => { recipient = { ...recipient, address }; }]]
        : []),
    ];

    for (const [quien, direccion, reemplazar] of direcciones) {
      let control;

      try {
        control = await padron.verificarLocalidad(valor.carrier, direccion?.postalCode, direccion?.city);
      } catch (error) {
        return res.status(502).json({
          ok: false,
          error: registrarYSanear("No se pudo verificar la localidad en Andreani", error),
        });
      }

      if (!control.ok) {
        const opciones = control.localidades.slice(0, 10).join(", ");

        return res.status(409).json({
          ok: false,
          codigo: "localidad_fuera_de_padron",
          error:
            `La localidad del ${quien} («${direccion?.city ?? ""}») no está en el padrón de Andreani para el CP ` +
            `${direccion?.postalCode ?? ""}.${opciones ? ` Las del CP son: ${opciones}.` : ""}`,
        });
      }

      if (control.localidad !== direccion?.city) reemplazar({ ...direccion, city: control.localidad });
    }

    // El bulto lo define la cotización, no el cliente: el precio y las medidas
    // tienen que ser el mismo par que cotizó Correo. La tabla admite varios
    // bultos porque Paq.ar los acepta, pero cotizar un envío multibulto exige
    // una cotización por bulto y eso todavía no existe.
    const dimensiones = {
      weight: quote.weight_g,
      height: quote.height_cm,
      width: quote.width_cm,
      length: quote.length_cm,
    };

    // Lo que haría fallar el despacho se mira ANTES de crear la orden, y con
    // eso antes de cobrar (P6b): una orden paga que el transportista rechaza
    // no tiene salida limpia. Primero, que cobro y despacho estén en el mismo
    // modo y completos (modo.js); después, la traducción del alta sobre la
    // orden en borrador.
    const habilitado = modo.puedeCobrar(valor.carrier, valor.deliveredType);

    if (!habilitado.ok) {
      console.warn(`⚠ LynxPack: alta rechazada antes de cobrar. ${habilitado.motivo}.`);
      return res.status(409).json({ ok: false, error: habilitado.mensaje, codigo: "cobro_deshabilitado" });
    }

    const noSeDespacharia = despacho.prevalidarDespacho(
      {
        id: 0,
        carrier: valor.carrier,
        product_type: valor.productType,
        delivered_type: valor.deliveredType,
        declared_value: declaredValue,
        agency_id: valor.agencyId,
        sender: valor.sender,
        recipient: valor.recipient,
        created_at: new Date(),
      },
      [{ weight_g: dimensiones.weight, height_cm: dimensiones.height, width_cm: dimensiones.width, length_cm: dimensiones.length }]
    );

    if (noSeDespacharia) {
      return res.status(409).json({ ok: false, error: noSeDespacharia, codigo: "no_se_despacharia" });
    }

    const orden = await service.crearOrden(client, {
      userId,
      idempotencyKey: valor.idempotencyKey,
      requestFingerprint,
      quoteId: valor.quoteId,
      carrier: valor.carrier,
      productType: valor.productType,
      deliveredType: valor.deliveredType,
      priceAmount: Number(tarifa.price),
      priceQuotedAt: quote.valid_to,
      declaredValue,
      postalCodeOrigin: quote.postal_code_origin,
      postalCodeDestination: quote.postal_code_destination,
      sender,
      storeId,
      recipient,
      agencyId: valor.agencyId,
      parcels: [{ ...dimensiones, ...medidasDeBulto(dimensiones) }],
    });

    const completa = await service.obtenerOrden(client, orden.id);

    return res.status(201).json({
      ok: true,
      idempotent: false,
      message: "Orden creada",
      order: ordenAJson(completa),
    });
  } catch (error) {
    // Dos altas simultáneas con la misma clave: la base rechaza la segunda por
    // el índice único. Es el caso que la restricción existe para atajar.
    if (error.code === "23505") {
      const existente = await service.buscarPorClaveDeIdempotencia(
        client,
        userId,
        valor.idempotencyKey
      );

      if (existente) {
        return responderOrdenExistente(res, client, existente, requestFingerprint);
      }
    }

    return responderFallo(res, "Error creando la orden", error, "No se pudo crear la orden");
  } finally {
    client.release();
  }
});

async function responderOrdenExistente(res, client, existente, requestFingerprint) {
  if (existente.request_fingerprint !== requestFingerprint) {
    return res.status(409).json({
      ok: false,
      error:
        "Esa clave de idempotencia ya se usó para otro pedido. Usá una clave nueva.",
    });
  }

  const completa = await service.obtenerOrden(client, existente.id);

  return res.status(200).json({
    ok: true,
    idempotent: true,
    message: "La orden ya existía: se devuelve la misma",
    order: ordenAJson(completa),
  });
}

// abrir el cobro de una orden: cotizada → pago_pendiente + link de pago.
// Volver a llamar con el cobro ya abierto devuelve el MISMO link (capa 1 de
// idempotencia); el desenlace lo trae el webhook, nunca esta ruta.
router.post("/:id/pagar", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const client = await pool.connect();

  try {
    const previa = await service.obtenerOrden(client, id);

    if (!previa || !esPropia(req, previa.orden)) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    const resultado = await pagos.iniciarPago(client, {
      orderId: id,
      actorUserId: req.user?.id ?? null,
    });

    const completa = await service.obtenerOrden(client, id);

    return res.status(200).json({
      ok: true,
      message: resultado.reutilizado
        ? "El cobro ya estaba abierto: se devuelve el mismo link"
        : "Cobro abierto",
      initPoint: resultado.initPoint,
      // Solo si además está encendida la simulación: si no, el panel no ofrece
      // botones para decidir el pago.
      simulado: mercadopago.esSimulado() && modo.simulacionHabilitada(),
      order: ordenAJson(completa),
    });
  } catch (error) {
    if (error instanceof service.OrdenNoEncontradaError) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    // La cotización venció (regla de los 30 minutos): no es un error del
    // sistema, es un "volvé a cotizar".
    if (error instanceof pagos.CotizacionVencidaError) {
      return res.status(409).json({ ok: false, error: error.message, codigo: "cotizacion_vencida" });
    }

    if (error instanceof service.TransicionInvalidaError) {
      return res.status(409).json({ ok: false, error: error.message });
    }

    // Cobro y despacho en distinto modo (modo.js): el detalle, que nombra la
    // configuración, va a los registros; a la pantalla, el aviso.
    if (error instanceof modo.ModoIncompatibleError) {
      console.warn(`⚠ LynxPack: cobro de la orden ${id} rechazado. ${error.message}`);
      return res.status(409).json({ ok: false, error: error.mensaje, codigo: "cobro_deshabilitado" });
    }

    return responderFallo(res, "Error abriendo el cobro", error, "No se pudo abrir el cobro");
  } finally {
    client.release();
  }
});

// SOLO en modo simulado (sin MP_ACCESS_TOKEN): decide el desenlace del pago
// como si el comprador hubiera terminado el checkout, y lo procesa por el
// MISMO camino que recorre el webhook real. Con credenciales cargadas la
// ruta no existe: contesta 404.
router.post("/:id/simular-pago", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  if (!modo.simulacionHabilitada() || modo.modoDeCobro() !== "simulado") {
    return res.status(404).json({ ok: false, error: "La simulación de pagos está apagada en este servidor" });
  }

  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const resultado = String(req.body?.resultado ?? "");

  if (!(resultado in mercadopago.ESTADOS_SIMULABLES)) {
    return res.status(400).json({
      ok: false,
      error: `resultado debe ser uno de: ${Object.keys(mercadopago.ESTADOS_SIMULABLES).join(", ")}`,
    });
  }

  const client = await pool.connect();

  try {
    const completa = await service.obtenerOrden(client, id);

    if (!completa || !esPropia(req, completa.orden)) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    // Con el despacho de ese transportista en real, un pago simulado
    // terminaría en un alta de verdad que paga Lynx (modo.js).
    if (!modo.puedeSimularPago(completa.orden.carrier ?? "correo")) {
      return res.status(404).json({
        ok: false,
        error: "Solo disponible con el cobro y el despacho en modo simulado",
      });
    }

    const paymentId = mercadopago.simularResultado({
      orderId: id,
      resultado,
      amount: Number(completa.orden.price_amount),
    });

    const procesado = await pagos.procesarPago(client, { paymentId });
    const releida = await service.obtenerOrden(client, id);

    return res.status(200).json({
      ok: procesado.ok,
      accion: procesado.accion,
      motivo: procesado.motivo,
      order: ordenAJson(releida),
    });
  } catch (error) {
    return responderFallo(res, "Error simulando el pago", error, "No se pudo simular el pago");
  } finally {
    client.release();
  }
});

// despachar una orden: pagada|envio_fallido → enviando → enviada|envio_fallido.
// La misma ruta sirve para el reintento (la máquina de estados decide si se
// puede). Un fallo del despacho NO es un 500: la orden queda en
// `envio_fallido` con el motivo y se contesta 502 con ese estado.
router.post("/:id/despachar", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const client = await pool.connect();

  try {
    const previa = await service.obtenerOrden(client, id);

    if (!previa || !esPropia(req, previa.orden)) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    // El reintento de un despacho fallido es de Lynx (P6f): un ADMIN que
    // opera LynxPack. El vendedor despacha lo pagado, no reintenta.
    const puedeReintentar =
      req.user?.rol === "ADMIN" && (await hasAny(req.user, "envios.lynxpack"));

    const resultado = await despacho.despacharOrden(client, {
      orderId: id,
      actorUserId: req.user?.id ?? null,
      puedeReintentar,
      confirmoQueNoEntro: req.body?.confirmoQueNoEntro === true,
    });

    const completa = await service.obtenerOrden(client, id);

    if (!resultado.ok) {
      return res.status(502).json({
        ok: false,
        error: resultado.error,
        ambiguo: resultado.ambiguo,
        order: ordenAJson(completa),
      });
    }

    return res.status(200).json({
      ok: true,
      message: "Orden despachada",
      order: ordenAJson(completa),
    });
  } catch (error) {
    if (error instanceof service.OrdenNoEncontradaError) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    if (error instanceof service.TransicionInvalidaError) {
      return res.status(409).json({ ok: false, error: error.message });
    }

    if (error instanceof modo.ModoIncompatibleError) {
      console.warn(`⚠ LynxPack: despacho de la orden ${id} rechazado. ${error.message}`);
      return res.status(409).json({ ok: false, error: error.mensaje, codigo: "despacho_deshabilitado" });
    }

    if (error instanceof despacho.ReintentoNoPermitidoError) {
      return res.status(409).json({ ok: false, error: error.message, codigo: "reintento_de_lynx" });
    }

    if (error instanceof despacho.ConfirmacionRequeridaError) {
      return res.status(409).json({ ok: false, error: error.message, codigo: "confirmar_alta" });
    }

    return responderFallo(res, "Error despachando la orden", error, "No se pudo despachar la orden");
  } finally {
    client.release();
  }
});

// destrabar una orden que quedó en `enviando`.
//
// `enviando` es un estado de paso: se entra al reservar la orden y se sale
// cuando Correo contesta. Si el proceso se cae en el medio —o si falla
// también la escritura del fallo— nadie vuelve a pasar por ahí y la orden
// queda trabada: `enviando → enviando` no es una transición válida, así que
// reintentar el despacho contesta 409 para siempre. La transición de salida
// existe en la tabla; lo que faltaba era algo que la disparara.
//
// Es una acción de ADMIN y pide un motivo escrito a propósito. ⚠ El alta en
// Correo pudo haber entrado igual (es la pregunta de idempotencia pendiente):
// después de destrabar hay que verificar en Correo antes de reintentar el
// despacho, o se despacha dos veces.
router.post("/:id/marcar-fallido", can("envios.lynxpack"), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const motivo = String(req.body?.motivo ?? "").trim();

  if (motivo.length < 5) {
    return res.status(400).json({
      ok: false,
      error: "Hay que escribir el motivo por el que se destraba la orden",
    });
  }

  const client = await pool.connect();

  try {
    const previa = await service.obtenerOrden(client, id);

    if (!previa) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    if (previa.orden.status !== service.ESTADOS.ENVIANDO) {
      return res.status(409).json({
        ok: false,
        error: `Esto solo destraba una orden en 'enviando'; esta está en '${previa.orden.status}'`,
      });
    }

    await service.cambiarEstado(client, {
      orderId: id,
      hacia: service.ESTADOS.ENVIO_FALLIDO,
      motivo: `Destrabada a mano: ${motivo}`,
      actorUserId: req.user?.id ?? null,
      actor: "usuario",
      // No se sabe si el alta entró: el reintento pide confirmarlo (P6f).
      metadata: { destrabadaAMano: true, ambiguo: true },
    });

    const completa = await service.obtenerOrden(client, id);

    return res.status(200).json({
      ok: true,
      message:
        "Orden destrabada. Verificá en Correo si el alta entró antes de reintentar el despacho.",
      order: ordenAJson(completa),
    });
  } catch (error) {
    if (error instanceof service.TransicionInvalidaError) {
      return res.status(409).json({ ok: false, error: error.message });
    }

    return responderFallo(res, "Error destrabando la orden", error, "No se pudo destrabar la orden");
  } finally {
    client.release();
  }
});

// Cancelar una orden pagada que no se va a despachar (el transportista la
// rechaza, o se decidió no mandarla) y devolverle la plata al cliente (P6b).
// Es una acción de ADMIN que opera LynxPack, con motivo escrito: los
// reembolsos los aprueba una persona, nunca son automáticos.
//
// Todo pasa con la orden bloqueada (SELECT … FOR UPDATE): un despacho que
// llegue en el medio espera y después no encuentra la orden en `pagada`. Es
// la única ruta que habla con Mercado Pago con una conexión tomada, a
// propósito: el reembolso y la cancelación no se pueden separar. Si Mercado
// Pago falla, no se cambia nada; si falla la base después del reembolso,
// repetir la acción no devuelve dos veces (la clave de idempotencia es por
// orden) y termina de cancelarla.
const CANCELABLES = [service.ESTADOS.PAGADA, service.ESTADOS.ENVIO_FALLIDO, service.ESTADOS.ENVIADA];

// Además de operar LynxPack (la puerta del módulo), pide su propio permiso.
router.post("/:id/cancelar-y-reembolsar", can("envios.lynxpack_reembolsar"), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const motivo = String(req.body?.motivo ?? "").trim();

  if (motivo.length < 5) {
    return res.status(400).json({
      ok: false,
      error: "Hay que escribir el motivo por el que se cancela y se reembolsa la orden",
    });
  }

  const client = await pool.connect();
  let enCurso = false;

  try {
    await client.query("BEGIN");
    enCurso = true;

    const { rows: [orden] } = await client.query(
      `SELECT id, status, carrier, tracking_number, payment_id
         FROM public.lynxpack_orders WHERE id = $1 FOR UPDATE`,
      [id]
    );

    if (!orden) {
      await client.query("ROLLBACK");
      enCurso = false;
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    if (!CANCELABLES.includes(orden.status) || !orden.payment_id) {
      await client.query("ROLLBACK");
      enCurso = false;
      return res.status(409).json({
        ok: false,
        error: `Solo se cancela y reembolsa una orden pagada, enviada o con el despacho fallido; esta está en '${orden.status}'`,
      });
    }

    // El envío que haya quedado en el transportista se anula ANTES de
    // devolver la plata. Correo: PATCH /orders/{tn}/cancel (si el paquete ya
    // se impuso, Correo lo rechaza, el error sube y no se reembolsa nada).
    // Andreani: la anulación por API no está documentada en lo público; un
    // alta que no se despacha no se cobra y Andreani la borra a los 30 días
    // (21-oct). Por eso el ADMIN tiene que confirmar, a sabiendas, que el
    // paquete no se entrega a Andreani (`anuladoEnAndreani: true`).
    let anulacion = null;

    if (orden.tracking_number) {
      if ((orden.carrier ?? "correo") === "andreani") {
        if (req.body?.anuladoEnAndreani !== true) {
          await client.query("ROLLBACK");
          enCurso = false;
          return res.status(409).json({
            ok: false,
            code: "ANDREANI_CONFIRMAR",
            error:
              `La orden tiene el envío ${orden.tracking_number} en Andreani. Andreani no anula por API: ` +
              `confirmá que el paquete NO se entrega en una sucursal (si no se despacha, no se cobra y se borra solo a los 30 días).`,
          });
        }
        anulacion = "andreani_confirmada_a_mano";
      } else {
        await correo.cancelarEnvio(orden.tracking_number);
        anulacion = "correo_cancelada";
      }
    }

    const reembolso = await mercadopago.reembolsar(orden.payment_id, {
      idempotencyKey: `lynxpack-reembolso-orden-${id}`,
    });

    await client.query(
      `UPDATE public.lynxpack_payments
          SET status = 'reembolsado', status_detail = 'reembolso_lynx', updated_at = NOW()
        WHERE order_id = $1 AND mp_payment_id = $2 AND status = 'aprobado'`,
      [id, orden.payment_id]
    );

    await service.cambiarEstado(client, {
      orderId: id,
      hacia: service.ESTADOS.CANCELADA,
      motivo: `Cancelada y reembolsada: ${motivo}`,
      actorUserId: req.user?.id ?? null,
      actor: "usuario",
      metadata: { reembolso: reembolso.id, paymentId: orden.payment_id, anulacion, trackingNumber: orden.tracking_number ?? null },
      enTransaccion: true,
      desde: [orden.status],
    });

    await client.query("COMMIT");
    enCurso = false;

    const completa = await service.obtenerOrden(client, id);

    return res.status(200).json({
      ok: true,
      message: "Orden cancelada y pago reembolsado",
      order: ordenAJson(completa),
    });
  } catch (error) {
    if (enCurso) await client.query("ROLLBACK").catch(() => {});

    return res.status(502).json({
      ok: false,
      error: registrarYSanear(`No se pudo cancelar y reembolsar la orden ${id}`, error),
    });
  } finally {
    client.release();
  }
});

// el rótulo en PDF de una orden ya despachada
router.get("/:id/etiqueta", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const client = await pool.connect();

  try {
    const previa = await service.obtenerOrden(client, id);

    if (!previa || !esPropia(req, previa.orden)) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    const rotulo = await despacho.rotuloDeOrden(client, { orderId: id });

    if (!rotulo.ok) {
      return res.status(502).json({ ok: false, error: rotulo.error });
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${rotulo.fileName.replace(/[^\w.\-]/g, "_")}"`
    );

    return res.status(200).send(rotulo.pdf);
  } catch (error) {
    if (error instanceof service.OrdenNoEncontradaError) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    return responderFallo(res, "Error obteniendo el rótulo", error, "No se pudo obtener el rótulo");
  } finally {
    client.release();
  }
});

// el estado del envío en el transportista (Correo: /tracking; Andreani: trazas)
router.get("/:id/seguimiento", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const client = await pool.connect();

  try {
    const previa = await service.obtenerOrden(client, id);

    if (!previa || !esPropia(req, previa.orden)) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    const seguimiento = await despacho.seguimientoDeOrden(client, { orderId: id });

    if (!seguimiento.ok) {
      return res.status(502).json({ ok: false, error: seguimiento.error });
    }

    return res.status(200).json(seguimiento);
  } catch (error) {
    if (error instanceof service.OrdenNoEncontradaError) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    return responderFallo(res, "Error consultando el seguimiento", error, "No se pudo consultar el estado del envío");
  } finally {
    client.release();
  }
});

// estado consolidado de una orden
router.get("/:id", allowRoles(...ROLES_LYNXPACK), async (req, res) => {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de orden inválido" });
  }

  const client = await pool.connect();

  try {
    const completa = await service.obtenerOrden(client, id);

    if (!completa || !esPropia(req, completa.orden)) {
      return res.status(404).json({ ok: false, error: "No existe esa orden" });
    }

    return res.status(200).json({ ok: true, order: ordenAJson(completa) });
  } catch (error) {
    return responderFallo(res, "Error leyendo la orden", error, "No se pudo leer la orden");
  } finally {
    client.release();
  }
});

module.exports = router;

module.exports.validarAlta = validarAlta;
