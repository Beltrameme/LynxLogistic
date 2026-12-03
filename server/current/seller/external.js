const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const { pool } = require("../../config/database");
const {getPostalCodes, resolvePrice} = require("../tariff")
const geo = require("../delivery/geoService")
const { toPoint } = require("../zones/polygon")
const labels = require("../delivery/labelService")
const {
  esTextoConContenido, accountBelongsToStore, normalizeCantidadBultos, normalizeImporteCobranza,
  exceedsMaxLength, isValidPhoneIfProvided, isValidLatitudeIfProvided, isValidLongitudeIfProvided,
  isReservedTipoEnvio,
} = require("../delivery/intakeValidation")
const { cancelByStore, CancelError } = require("../delivery/cancelService")
const { rateLimitMiddlewareForExternalIdentity: rateLimitMiddleware } = require("../delivery/rateLimitService")
const { listServicesForStore, resolveEnabledService } = require("../delivery/serviceCatalog")
const { computePromise, persistPromise, getPersistedPromise, getPersistedPromisesBulk, toPublicPromiseJson } = require("../delivery/promiseService")
const { QuoteError, buildOptions, consumeQuote, priceFor, priceForTurbo, priceForCommitment, turboReasonText } = require("../delivery/quoteService")
const { safeDispatchWithPool } = require("../turbo/dispatchWithPool")
const { isAttempted, lastDeliveryOutcomeSql } = require("../delivery/attempt")
const { publicStatusOf } = require("../delivery/publicStatus")
const { enqueueWebhookRecompute } = require("../delivery/webhookQueue")
const { ensureTrackingToken, activeTrackingTokensBulk, buildTrackingUrl, regenerateTrackingToken } = require("../delivery/trackingToken")
const { TRACE_DRIVER_JOIN, TRACE_DRIVER_COLUMNS, driverName, loadTimeline, timelineJson } = require("../delivery/deliveryTrace")

// Fase 0.5-C: límite de tamaño de payload propio de esta API, sin tocar el
// `express.json({limit:'50mb'})` global de index.js (compartido con otros
// endpoints que sí necesitan payloads grandes, como la carga de Excel) --
// un envío real nunca necesita más que unos pocos KB; 100KB deja margen
// amplio sin heredar el límite de 50mb pensado para otra cosa.
const MAX_EXTERNAL_PAYLOAD_BYTES = 100 * 1024;
router.use((req, res, next) => {
  const contentLength = Number(req.headers["content-length"] || 0);
  if (contentLength > MAX_EXTERNAL_PAYLOAD_BYTES) {
    return res.status(413).json({ ok: false, error: "El cuerpo de la solicitud es demasiado grande" });
  }
  next();
});

// External API 2.0 -- modelo Account (aprobado por el usuario,
// 2026-11-17). verifyExternalIdentity (auth/middleware.js) deja o bien
// req.account (identidad nueva) o bien req.store (identidad legacy,
// idéntico a como funcionaba siempre) -- esta es la única función que
// lee cuál de las dos hay, en todo este router. accountId sale null para
// el camino legacy, nunca se inventa uno.
function resolveIdentity(req) {
  if (req.account) {
    return { storeId: req.account.store_id, accountId: req.account.account_id, nombreFantasia: req.account.nombre_fantasia };
  }
  return { storeId: req.store.store_id, accountId: null, nombreFantasia: req.store.nombre_fantasia };
}

const IDEMPOTENCY_HEADER = "idempotency-key";

// Fingerprint del cuerpo semántico del alta (ver cierre de Fase 0, auditoría
// "LYNX — Master Plan: External API 2.0"): la Idempotency-Key protege contra
// reintentos del MISMO pedido, nunca contra reusar la clave para un pedido
// DISTINTO -- antes de esto, una Idempotency-Key repetida con otro
// destinatario/dirección devolvía el envío viejo sin avisar. Solo los campos
// que el cliente controla (nunca precio/tier, que los resuelve Lynx). Orden
// fijo -> JSON.stringify estable -> mismo hash para el mismo contenido.
const LEGACY_FINGERPRINT_FIELDS = [
  "account_id", "nombre_destinatario", "telefono_destinatario", "comentario_destino",
  "direccion", "codigo_postal", "localidad", "provincia",
  "delivery_latitude", "delivery_longitude", "aditional_notes", "tipo_envio",
  "external_reference", "cantidad_bultos", "importe_cobranza",
];
// Auditoría 28-nov (B13): también el servicio y la cotización. La misma
// clave con TURBO en vez de STANDARD, o con otra cotización, es un pedido
// distinto (409), no un reintento.
const IDEMPOTENCY_FINGERPRINT_FIELDS = [...LEGACY_FINGERPRINT_FIELDS, "service_code", "quote_id"];

function fingerprintOf(body, fields) {
  const normalized = {};
  for (const field of fields) {
    const v = body?.[field];
    normalized[field] = v === undefined ? null : v;
  }
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function computeIdempotencyFingerprint(body) {
  return fingerprintOf(body, IDEMPOTENCY_FINGERPRINT_FIELDS);
}

// Envíos creados antes de sumar service_code/quote_id guardaron la huella
// vieja: un reintento con el mismo cuerpo no tiene que dar 409 por eso.
function legacyIdempotencyFingerprint(body) {
  return fingerprintOf(body, LEGACY_FINGERPRINT_FIELDS);
}

// Forma única de la respuesta de un Delivery para el cliente externo —
// la usan GET /deliveries/:id, la respuesta de alta idempotente repetida,
// y el 200 que devuelve el índice único de idempotencia ante una carrera
// real (ver POST /deliveries más abajo). Nunca se construye a mano en
// más de un lugar.
// accountId (nullable): External API 2.0, modelo Account -- cuando viene
// seteado, aísla también por Account (un Delivery de la Account B nunca
// es visible/operable desde la Account A, aunque compartan Store). null
// = camino Store Token legacy, sin ningún cambio de comportamiento.
async function obtenerDeliveryExterno(db, deliveryId, storeId, accountId = null) {
  const { rows } = await db.query(
    `SELECT d.id, d.lynx_code, d.account_id, d.nombre_destinatario, d.telefono_destinatario,
            d.direccion, d.codigo_postal, d.postal_code_norm, d.localidad, d.provincia,
            d.cantidad_bultos, d.external_reference, d.tipo_envio, d.idempotency_fingerprint,
            ds.status, ds.substatus, ds.assigned_at, ds.pickup_at, ds.completed_at,
            ds.ops_status, ds.label_printed_at, ds.geo_status, ds.status_ml,
            ${lastDeliveryOutcomeSql("d.id")} AS last_delivery_outcome,
            ds.fecha_wynflex, ds.created_at, ds.updated_at,
            df.precio_cliente, df.importe_cobranza,
            ${TRACE_DRIVER_COLUMNS}
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.delivery_financials df ON df.delivery_id = d.id
       ${TRACE_DRIVER_JOIN}
      WHERE d.id = $1 AND d.store_id = $2 AND ($3::bigint IS NULL OR d.account_id = $3)`,
    [deliveryId, storeId, accountId]
  );
  return rows[0] ?? null;
}

// Reintento con la misma Idempotency-Key: compara el fingerprint persistido
// contra el del request actual (computeIdempotencyFingerprint).
//  - Coincide -> reintento legítimo, se devuelve el existente tal cual.
//  - NULL en la fila (creada antes de este cambio, política de compatibilidad
//    para registros sin fingerprint) -> no hay con qué comparar; se preserva
//    el comportamiento de siempre (se trata como reintento legítimo) y se
//    completa el fingerprint ahora, para que un reintento FUTURO con un
//    payload distinto sí se detecte.
//  - No coincide -> conflicto real: la misma clave se está reusando para un
//    pedido distinto. Nunca se crea ni se modifica nada.
async function resolveIdempotentRetry(existingId, storeId, fingerprint, accountId = null, legacyFingerprint = null) {
  const row = await obtenerDeliveryExterno(pool, existingId, storeId, accountId);
  if (!row) return { conflict: false, row: null };
  if (row.idempotency_fingerprint == null) {
    await pool.query(
      `UPDATE public.deliveries SET idempotency_fingerprint = $2 WHERE id = $1`,
      [existingId, fingerprint]
    );
    return { conflict: false, row };
  }
  if (row.idempotency_fingerprint !== fingerprint && row.idempotency_fingerprint !== legacyFingerprint) {
    return { conflict: true, row: null };
  }
  return { conflict: false, row };
}

// Catálogo público estable de estados (ver auditoría "LYNX -- Master Plan:
// External API 2.0", sección C): `status`/`substatus` son columnas legacy
// que nadie escribe nunca (quedan siempre NULL salvo que un admin use
// PUT /:id/status a mano) -- el estado real vive en `ops_status`
// (opsService.js), con máquina de estados y locks correctos. Se mapea a un
// catálogo cerrado en vez de exponer `ops_status` crudo para no filtrar
// vocabulario interno (ARRIVED_WAREHOUSE/SHELVED, por ejemplo, son detalle
// de depósito que no le importa a un integrador externo).
//
// Fase 5 (Webhooks salientes): publicStatusOf()/PUBLIC_STATUS_MAP se
// extrajeron a delivery/publicStatus.js -- único lugar que define la regla,
// reutilizado también por opsService.js/delivery.js/el poller de Mercado
// Libre/LightData/el worker de webhooks. Mismo comportamiento de siempre,
// sin ningún cambio: esto es solo dónde vive el código.

// Unifica el superset de campos entre el 201 del alta y el 200 del reintento
// idempotente (ver auditoría "LYNX -- Master Plan: External API 2.0",
// sección F: antes tenían formas distintas -- el alta plana con `deliveryID`
// y sin `delivery`, el reintento envuelto en `delivery` y sin estos campos
// planos). Aditivo en los dos sentidos: ningún campo existente se quita.
// `tier` no se incluye acá porque no se persiste -- recalcularlo en el
// reintento duplicaría la resolución de tarifa sin necesidad real.
// Respuesta de un alta repetida (misma Idempotency-Key): los mismos campos
// planos que el 201 del alta (deliveryID, lynx_code, label_url...) más
// `delivery`. Antes solo traía `delivery`, y un cliente que leía deliveryID
// del alta lo perdía justo en el reintento (auditoría 28-nov, B17).
function replayBody(row, promise, trackingToken, storeId) {
  const delivery = deliveryAJson(row, trackingToken);
  return {
    ok: true,
    message: "Delivery ya creado con esta Idempotency-Key",
    deliveryID: Number(row.id),
    store_id: Number(storeId),
    account_id: row.account_id != null ? Number(row.account_id) : null,
    lynx_code: row.lynx_code ?? null,
    ...flatCompatFields(row),
    label_url: `/v2/store/external/deliveries/${row.id}/label`,
    price: delivery.price ?? null,
    external_reference: row.external_reference ?? null,
    telefono_destinatario: row.telefono_destinatario ?? null,
    provincia: row.provincia ?? null,
    cantidad_bultos: row.cantidad_bultos ?? null,
    importe_cobranza: delivery.importe_cobranza ?? null,
    promise,
    tracking_url: buildTrackingUrl(trackingToken),
    delivery,
  };
}

function flatCompatFields(row) {
  return {
    geo_status: row.geo_status ?? null,
    qr_payload: row.lynx_code ? labels.qrPayload(row.lynx_code) : null,
    currency: "ARS",
  };
}

// Fase 6 (Tracking público): `tracking_url` se arma acá a partir del token
// ya resuelto por el caller (ensureTrackingToken/ensureTrackingTokensBulk)
// -- esta función se mantiene pura/síncrona, nunca hace su propia consulta.
// null si el Delivery todavía no tiene token resuelto en esta respuesta, o
// si PUBLIC_TRACKING_BASE_URL no está configurado (ver trackingToken.js).
function deliveryAJson(row, trackingToken = null) {
  return {
    id: row.id,
    lynx_code: row.lynx_code,
    account_id: row.account_id,
    tracking_url: buildTrackingUrl(trackingToken),
    // `status`/`substatus` quedan por compatibilidad con integradores
    // existentes -- nunca fueron la fuente de verdad, y siguen sin serlo.
    // `public_status` es el estado real, derivado de `ops_status`.
    status: row.status,
    substatus: row.substatus,
    public_status: publicStatusOf(
      row.ops_status,
      row.label_printed_at,
      isAttempted({ lastOutcome: row.last_delivery_outcome, statusMl: row.status_ml })
    ),
    label_printed_at: row.label_printed_at,
    nombre_destinatario: row.nombre_destinatario,
    telefono_destinatario: row.telefono_destinatario,
    direccion: row.direccion,
    codigo_postal: row.postal_code_norm ?? row.codigo_postal,
    localidad: row.localidad,
    provincia: row.provincia,
    cantidad_bultos: row.cantidad_bultos,
    tipo_envio: row.tipo_envio,
    price: row.precio_cliente != null ? Number(row.precio_cliente) : null,
    importe_cobranza: row.importe_cobranza != null ? Number(row.importe_cobranza) : null,
    external_reference: row.external_reference,
    label_url: row.lynx_code ? `/v2/store/external/deliveries/${row.id}/label` : null,
    // Nombre de pila del chofer, recién cuando el envío salió a reparto
    // (ver deliveryTrace.js). null si todavía no salió o no se conoce.
    driver_name: driverName(row),
    assigned_at: row.assigned_at,
    pickup_at: row.pickup_at,
    completed_at: row.completed_at,
    fecha_wynflex: row.fecha_wynflex,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

//traer tarifas store externa
router.get("/tariffs", rateLimitMiddleware("read"), async (req, res) => {
  const { storeId: store_id } = resolveIdentity(req);

  let client;
  try {
    client = await pool.connect();
    // Tarifa EN VIVO desde store_data, nunca la congelada en el JWT al
    // momento de generar el token -- mismo criterio que POST /quote (ver
    // auditoría "LYNX -- Auditoría External API contra PRODUCCIÓN": un token
    // viejo con tarifa_id:null en el payload bloqueaba este endpoint aunque
    // la Store ya tuviera tarifa asignada).
    const storeRow = await client.query(
      `SELECT tarifa_id FROM public.store_data WHERE id = $1`, [store_id]
    );
    const tarifa_id = storeRow.rows[0]?.tarifa_id ?? null;

    if (!tarifa_id) {
      client.release();
      return res.status(404).json({ ok: false, error: "Esta tienda no tiene tarifa asignada" });
    }

    const tariff = await client.query(
      `SELECT * FROM public.tariffs WHERE id = $1`, [tarifa_id]
    );
    if (!tariff.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Tarifa no encontrada" });
    }
    const postal_codes = await getPostalCodes(client, tarifa_id);
    client.release();
    res.status(200).json({
      ok: true,
      tariff: { ...tariff.rows[0], postal_codes },
    });
  } catch (error) {
    client?.release?.();
    return sendExternalError(res, error, "GET /tariffs");
  }
});

// Servicios logísticos habilitados para esta Store (Fase 1.1, Service
// Catalog). Solo lista lo que está dispatch_ready=TRUE en el catálogo Y
// habilitado para esta Store en store_services -- un servicio futuro
// (TURBO/SAME_DAY/NEXT_DAY/PICKUP_POINT) nunca aparece acá hasta que esté
// implementado, habilitado y probado en su propia fase, aunque ya exista
// como fila en el catálogo.
router.get("/services", rateLimitMiddleware("read"), async (req, res) => {
  const { storeId: store_id } = resolveIdentity(req);
  try {
    const services = await listServicesForStore(pool, store_id);
    res.status(200).json({ ok: true, services });
  } catch (error) {
    return sendExternalError(res, error, "GET /services");
  }
});

// Accounts disponibles para crear Deliveries con este Store Token (ver
// auditoría "LYNX — External API / Store-Account", A2). Nunca expone
// tokens/secretos/credenciales -- solo lo que el integrador necesita para
// elegir el account_id correcto en POST /deliveries.
router.get("/accounts", rateLimitMiddleware("read"), async (req, res) => {
  const { storeId: store_id } = resolveIdentity(req);

  try {
    const result = await pool.query(
      `SELECT a.id, a.display_name AS name, a.provider
         FROM public.account_data a
         JOIN public.store_has_accounts sha ON sha.account_id = a.id
        WHERE sha.store_id = $1 AND a.active = TRUE
          AND a.provider IS DISTINCT FROM 'lightdata' -- cuenta interna de la integración
        ORDER BY a.display_name`,
      [store_id]
    );
    return res.status(200).json({ ok: true, accounts: result.rows });
  } catch (error) {
    return sendExternalError(res, error, "GET /accounts");
  }
});

// Cotización server-side por código postal (ver auditoría "LYNX --
// Auditoría API Externa Lynx V1"): el integrador manda un CP y recibe
// cobertura + precio, sin necesitar conocer tariff_postal_codes/Zones.
// La tarifa sale de store_data EN VIVO (nunca del tarifa_id congelado en
// el JWT al momento de generar el token -- si un admin cambia la tarifa
// de la Store después, este endpoint ya lo refleja sin reemitir token).
router.post("/quote", rateLimitMiddleware("quote"), async (req, res) => {
  const { storeId: store_id } = resolveIdentity(req);
  const postalCode = geo.normalizePostalCode(req.body?.postal_code);

  if (!postalCode) {
    return res.status(400).json({ ok: false, error: "El código postal es inválido" });
  }

  // Coordenadas opcionales (mismos nombres que el alta): si vienen y la
  // configuración cobra por polígono, cotiza igual que va a cobrar el alta.
  // Inválidas o vacías = sin coordenadas, igual que en el alta: la cotización
  // nunca rechaza lo que el alta acepta.
  const point = toPoint(req.body?.delivery_latitude, req.body?.delivery_longitude);
  const lat = point ? point[0] : null;
  const lng = point ? point[1] : null;

  let client;
  try {
    client = await pool.connect();

    const storeRow = await client.query(
      `SELECT tarifa_id FROM public.store_data WHERE id = $1`,
      [store_id]
    );
    const tariffId = storeRow.rows[0]?.tarifa_id ?? null;

    if (!tariffId) {
      client.release();
      return res.status(404).json({ ok: false, error: "Esta tienda no tiene tarifa asignada" });
    }

    const resultado = await resolvePrice(client, tariffId, postalCode, { lat, lng });
    client.release();

    return res.status(200).json({ ok: true, ...resultado });
  } catch (error) {
    client?.release?.();
    return sendExternalError(res, error, "POST /quote");
  }
});

// Delivery Options (Fase 2): qué servicios están REALMENTE disponibles
// para un destino, con precio y promesa -- distingue elegibles de
// inelegibles y por qué. Reutiliza resolvePrice()/computePromise()/
// Service Catalog vía quoteService.buildOptions(), nunca los duplica.
// Cada opción elegible persiste una cotización (quote_id) que
// POST /deliveries puede confirmar sin recalcular nada -- ver §4 del
// diseño de Fase 2.
router.post("/delivery-options", rateLimitMiddleware("quote"), async (req, res) => {
  const { storeId: store_id, accountId } = resolveIdentity(req);
  const { postal_code, delivery_latitude, delivery_longitude, service_codes } = req.body ?? {};

  try {
    const result = await buildOptions(pool, {
      storeId: store_id,
      accountId,
      postalCode: postal_code,
      lat: delivery_latitude,
      lng: delivery_longitude,
      serviceCodes: Array.isArray(service_codes)
        ? service_codes.map((c) => String(c).trim().toUpperCase())
        : null,
    });
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof QuoteError) {
      return res.status(error.statusCode).json({ ok: false, error: error.message });
    }
    return sendExternalError(res, error, "POST /delivery-options");
  }
});

//traer deliveries store externa
const LIST_DEFAULT_LIMIT = 500;
const LIST_MAX_LIMIT = 1000;
const encodeListCursor = (c) => Buffer.from(JSON.stringify(c)).toString("base64url");
function parseListPage(query = {}) {
  let limit = LIST_DEFAULT_LIMIT;
  if (query.limit !== undefined && query.limit !== "") {
    limit = Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) {
      return { error: `limit debe ser un entero entre 1 y ${LIST_MAX_LIMIT}` };
    }
  }
  let cursor = null;
  if (esTextoConContenido(query.cursor)) {
    try {
      const c = JSON.parse(Buffer.from(String(query.cursor), "base64url").toString("utf8"));
      const okF = c.f === null || (typeof c.f === "string" && !Number.isNaN(Date.parse(c.f.replace(" ", "T"))));
      if (!Number.isInteger(c.id) || c.id <= 0 || !okF) throw new Error("cursor");
      cursor = { f: c.f, id: c.id };
    } catch {
      return { error: "cursor inválido" };
    }
  }
  return { limit, cursor };
}

router.get("/deliveries", rateLimitMiddleware("read"), async (req, res) => {
  const { storeId: store_id, accountId, nombreFantasia: nombre_fantasia } = resolveIdentity(req);
  // Filtro opcional por la referencia propia del cliente (ver FASE 9 de
  // la auditoría) -- omitido, el list funciona exactamente como siempre.
  const externalReference = esTextoConContenido(req.query?.external_reference)
    ? String(req.query.external_reference).trim()
    : null;
  // Paginación (auditoría 28-nov): antes devolvía TODA la historia en cada
  // llamada. `limit` (1..1000, 500 por defecto) y `cursor` (el next_cursor
  // de la página anterior). Un integrador que no los manda recibe la
  // primera página con el mismo orden de siempre.
  const page = parseListPage(req.query);
  if (page.error) return res.status(400).json({ ok: false, error: page.error });

  let client;
  try {
    client = await pool.connect();
    // Fase 7.3 (certificación de contrato): ANTES este listado devolvía la
    // fila cruda de `deliveries`/`delivery_status` (sin public_status, sin
    // promise, sin price, sin label_url) -- un integrador tenía que volver
    // a pedir GET /deliveries/:id por cada fila solo para saber su estado.
    // Misma selección de columnas que obtenerDeliveryExterno() (una sola
    // fila), para que deliveryAJson() calcule exactamente el mismo
    // public_status que ya devuelven POST /deliveries y GET /deliveries/:id.
    //
    // External API 2.0 (modelo Account): con accountId resuelto por auth,
    // el listado se aísla también por Account (nunca ve Deliveries de otra
    // Account de la misma Store) -- con el camino legacy (accountId null)
    // el comportamiento es IDÉNTICO al de siempre, toda la Store.
    const params = [store_id, accountId];
    const filters = [];
    if (externalReference) {
      params.push(externalReference);
      filters.push(`AND d.external_reference = $${params.length}`);
    }
    if (page.cursor) {
      params.push(page.cursor.id);
      const idP = `$${params.length}`;
      if (page.cursor.f == null) {
        filters.push(`AND ds.fecha_wynflex IS NULL AND d.id < ${idP}`);
      } else {
        params.push(page.cursor.f);
        const fP = `$${params.length}::timestamp`;
        filters.push(`AND (ds.fecha_wynflex < ${fP} OR (ds.fecha_wynflex = ${fP} AND d.id < ${idP}) OR ds.fecha_wynflex IS NULL)`);
      }
    }
    params.push(page.limit + 1);
    const limitP = `$${params.length}`;
    const result = await client.query(
      `SELECT d.id, d.lynx_code, d.account_id, d.nombre_destinatario, d.telefono_destinatario,
              d.direccion, d.codigo_postal, d.postal_code_norm, d.localidad, d.provincia,
              d.cantidad_bultos, d.external_reference, d.tipo_envio, d.idempotency_fingerprint,
              ds.status, ds.substatus, ds.assigned_at, ds.pickup_at, ds.completed_at,
              ds.ops_status, ds.label_printed_at, ds.geo_status, ds.status_ml,
              ${lastDeliveryOutcomeSql("d.id")} AS last_delivery_outcome,
              ds.fecha_wynflex, ds.fecha_wynflex::text AS fecha_cursor, ds.created_at, ds.updated_at,
              df.precio_cliente, df.importe_cobranza,
              ${TRACE_DRIVER_COLUMNS}
         FROM public.deliveries d
         LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
         LEFT JOIN public.delivery_financials df ON df.delivery_id = d.id
         ${TRACE_DRIVER_JOIN}
        WHERE d.store_id = $1 AND ($2::bigint IS NULL OR d.account_id = $2)
        ${filters.join("\n        ")}
        ORDER BY ds.fecha_wynflex DESC NULLS LAST, d.id DESC
        LIMIT ${limitP}`,
      params
    );
    const hasMore = result.rows.length > page.limit;
    const rows = hasMore ? result.rows.slice(0, page.limit) : result.rows;
    const last = rows[rows.length - 1];
    const nextCursor = hasMore && last ? encodeListCursor({ f: last.fecha_cursor, id: Number(last.id) }) : null;

    const ids = rows.map((r) => r.id);
    // Solo LEE los tokens que ya existen (auditoría 28-nov: un GET no
    // escribe). Los envíos de la API lo tienen desde el alta; el resto sale
    // con tracking_url null hasta que se habilite su seguimiento.
    const tokenById = await activeTrackingTokensBulk(client, ids);
    // Misma razón que ensureTrackingTokensBulk: una sola query para las N
    // filas, nunca N round-trips (ver auditoría de performance, sección 11).
    const promiseByDeliveryId = await getPersistedPromisesBulk(client, ids);
    client.release();

    return res.status(200).json({
      ok: true,
      message: `Deliveries de tienda ${nombre_fantasia}`,
      store_id,
      has_more: hasMore,
      next_cursor: nextCursor,
      deliveries: rows.map((r) => {
        const persistedPromise = promiseByDeliveryId.get(r.id) ?? null;
        return {
          // Mismos campos (y mismos nombres) que ya devuelven POST /deliveries
          // y GET /deliveries/:id -- price/importe_cobranza salen de
          // deliveryAJson() porque la query ya trae df.precio_cliente/
          // df.importe_cobranza con esos nombres.
          ...deliveryAJson(r, tokenById.get(r.id)),
          promise: persistedPromise ? toPublicPromiseJson(persistedPromise.service_code, persistedPromise) : null,
        };
      }),
    });
  } catch (error) {
    console.error("❌ Error obteniendo deliveries:", error);
    client?.release?.();
    // Fase 8.1: el único 500 de todo este router -- un error inesperado
    // (DB caída, etc.) nunca debe devolverle a un integrador externo el
    // mensaje crudo de la excepción (puede traer nombres de tabla/columna
    // internos). El detalle real queda en el log de arriba.
    return res.status(500).json({ ok: false, error: "No se pudieron obtener los envíos en este momento" });
  }
});

// Errores inesperados hacia el integrador (auditoría 28-nov, B11): los de la
// aplicación con un código 4xx (validación, cotización, etiqueta...) muestran
// su mensaje; cualquier otro (base de datos, bug) sale como 500 genérico y el
// detalle queda solo en el log: el texto crudo de Postgres trae nombres de
// tablas, columnas y constraints.
function sendExternalError(res, error, where) {
  console.error(`❌ ${where}:`, error);
  const status = Number(error?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return res.status(status).json({ ok: false, error: error.message });
  }
  return res.status(500).json({ ok: false, error: "No se pudo completar la operación en este momento" });
}

// Repetición idempotente: el envío que ya creó esta Idempotency-Key, o null.
// Misma huella = 200 con ese envío; huella distinta = 409.
async function replayByIdempotencyKey({ store_id, accountIdNum, idempotencyKey, idempotencyFingerprint, idempotencyLegacyFingerprint, authAccountId }) {
  if (!idempotencyKey) return null;
  const existing = await pool.query(
    `SELECT id FROM public.deliveries WHERE store_id = $1 AND account_id IS NOT DISTINCT FROM $2 AND idempotency_key = $3`,
    [store_id, accountIdNum, idempotencyKey]
  );
  if (!existing.rows.length) return null;
  const { conflict, row } = await resolveIdempotentRetry(existing.rows[0].id, store_id, idempotencyFingerprint, authAccountId, idempotencyLegacyFingerprint);
  if (conflict) {
    return { status: 409, body: { ok: false, error: "Esta Idempotency-Key ya se usó para un envío distinto: no se creó ni se modificó nada" } };
  }
  const persistedPromise = await getPersistedPromise(pool, row.id);
  const promise = persistedPromise ? toPublicPromiseJson(persistedPromise.service_code, persistedPromise) : null;
  const trackingToken = await ensureTrackingToken(pool, row.id);
  return { status: 200, body: replayBody(row, promise, trackingToken, store_id) };
}

//crear delivery store externa
router.post("/deliveries", rateLimitMiddleware("create"), async (req, res) => {
  const { storeId: store_id, accountId: authAccountId, nombreFantasia: nombre_fantasia } = resolveIdentity(req);

  const {
    account_id, nombre_destinatario, telefono_destinatario, comentario_destino,
    direccion, codigo_postal, localidad, provincia,
    delivery_latitude, delivery_longitude,
    aditional_notes, tipo_envio, external_reference,
    cantidad_bultos, importe_cobranza, service_code, quote_id,
  } = req.body ?? {};

  // Fase 1.1/1.3 (Service Catalog + Promise Engine): sin service_code, el
  // comportamiento es IDÉNTICO al de antes de esta fase -- STANDARD es el
  // servicio por default, el único dispatch_ready hoy. Nunca rompe a un
  // integrador que nunca mandó (ni va a mandar) este campo.
  const serviceCodeNorm = esTextoConContenido(service_code)
    ? String(service_code).trim().toUpperCase()
    : "STANDARD";

  // Fase 2.3: quote_id es completamente opcional -- sin él, el comportamiento
  // es IDÉNTICO al de Fase 1 (resolvePrice/computePromise en vivo).
  const quoteIdNorm = esTextoConContenido(quote_id) ? String(quote_id).trim() : null;

  const method = "external";
  const origen = "tienda";

  // Esta puerta guardaba el codigo postal tal como venia y nada mas: sin
  // normalizar no hay estanteria que le toque (todo caia en «Sin clasificar»)
  // y sin `tipo_envio` el envio no se podia distinguir de ningun otro canal.
  // Misma regla que el alta manual y que el escaner de planta.
  const g = geo.geoFieldsFor(
    { codigo_postal, direccion, delivery_latitude, delivery_longitude },
    { source: "store", actor: `store:${store_id}` }
  );
  // La tienda puede declarar su canal (turbo, por ejemplo); si no dice nada es
  // un envio comun. Lo que NO puede es quedar en NULL como hasta ahora.
  const canal = String(tipo_envio ?? "").trim() || "otro";

  // Validación mínima (ver auditoría "LYNX — Auditoría API Externa Lynx
  // V1", FASE 4): solo lo que el dominio ya necesita para operar —
  // destinatario, dirección y un CP que normalice a algo real. No se
  // inventan requisitos que el alta manual tampoco exige.
  //
  // Idempotency-Key SÍ es obligatoria (decisión de producto confirmada
  // 06/10 — reemplaza la versión opcional de la implementación previa):
  // sin ella, un POST duplicado por timeout/reintento crea un segundo
  // Delivery sin ninguna protección real.
  const idempotencyKey = esTextoConContenido(req.headers[IDEMPOTENCY_HEADER])
    ? String(req.headers[IDEMPOTENCY_HEADER]).trim()
    : null;
  const idempotencyFingerprint = computeIdempotencyFingerprint(req.body);
  const idempotencyLegacyFingerprint = legacyIdempotencyFingerprint(req.body);

  // account_id: camino legacy (Store Token) lo exige en el body, sin
  // cambios (ver chequeo contra store_has_accounts más abajo). External
  // API 2.0 (modelo Account): es OPCIONAL -- si no viene, se usa la
  // identidad ya autenticada; si viene, tiene que coincidir con ella
  // (nunca se permite que el body "elija" otra Account distinta de la
  // que autenticó la request).
  const accountIdBodyRaw = esTextoConContenido(account_id) || typeof account_id === "number" ? Number(account_id) : null;
  if (authAccountId != null && accountIdBodyRaw != null && accountIdBodyRaw !== authAccountId) {
    return res.status(400).json({ ok: false, error: "account_id no coincide con la Account autenticada" });
  }
  const accountIdNum = authAccountId != null ? authAccountId : accountIdBodyRaw;
  const accountIdValido = Number.isInteger(accountIdNum) && accountIdNum > 0;

  // cantidad_bultos/importe_cobranza: reglas compartidas con el alta
  // manual Admin/Seller (ver intakeValidation.js) -- no se duplican acá.
  const { value: cantidadBultosNum, valid: cantidadBultosValida } = normalizeCantidadBultos(cantidad_bultos);
  const { value: importeCobranzaNum, valid: importeCobranzaValido } = normalizeImporteCobranza(importe_cobranza);

  const telefonoDestinatario = esTextoConContenido(telefono_destinatario)
    ? String(telefono_destinatario).trim()
    : null;
  const provinciaDestino = esTextoConContenido(provincia) ? String(provincia).trim() : null;

  const errores = [];
  if (!accountIdValido) errores.push("Falta account_id o es inválido");
  if (!esTextoConContenido(nombre_destinatario)) errores.push("Falta nombre_destinatario");
  if (!esTextoConContenido(direccion)) errores.push("Falta direccion");
  if (!g.postal_code_norm) errores.push("El código postal es inválido");
  if (!idempotencyKey) errores.push("El header Idempotency-Key es obligatorio");
  if (!cantidadBultosValida) errores.push("cantidad_bultos debe ser un entero entre 1 y 100");
  if (!importeCobranzaValido) errores.push("importe_cobranza debe ser un número entre 0 y 9999999999.99");

  // Fase 0.5-C: formato/rango de los campos opcionales y largo máximo según
  // la columna real de `deliveries` -- ver intakeValidation.js.
  if (!isValidPhoneIfProvided(telefono_destinatario)) errores.push("telefono_destinatario tiene un formato inválido");
  if (!isValidLatitudeIfProvided(delivery_latitude)) errores.push("delivery_latitude está fuera de rango");
  if (!isValidLongitudeIfProvided(delivery_longitude)) errores.push("delivery_longitude está fuera de rango");
  if (exceedsMaxLength("nombre_destinatario", nombre_destinatario)) errores.push("nombre_destinatario es demasiado largo (máximo 255 caracteres)");
  if (exceedsMaxLength("comentario_destino", comentario_destino)) errores.push("comentario_destino es demasiado largo (máximo 255 caracteres)");
  if (exceedsMaxLength("direccion", direccion)) errores.push("direccion es demasiado larga (máximo 255 caracteres)");
  if (exceedsMaxLength("aditional_notes", aditional_notes)) errores.push("aditional_notes es demasiado largo (máximo 255 caracteres)");
  if (exceedsMaxLength("localidad", localidad)) errores.push("localidad es demasiado larga (máximo 255 caracteres)");
  if (exceedsMaxLength("provincia", provincia)) errores.push("provincia es demasiado larga (máximo 255 caracteres)");
  if (exceedsMaxLength("telefono_destinatario", telefono_destinatario)) errores.push("telefono_destinatario es demasiado largo (máximo 40 caracteres)");
  if (exceedsMaxLength("external_reference", external_reference)) errores.push("external_reference es demasiado larga (máximo 500 caracteres)");

  // Integración con el MVP operativo (Problema C): 'flex' es la marca real de
  // un envío que llegó por la logística propia de Mercado Libre -- un
  // integrador externo nunca puede declararla, porque un Delivery de External
  // API jamás pasó por ahí. Sin este chequeo, cualquier Store podría mandar
  // tipo_envio:"flex" y contaminar custodia/recepción/Liquidaciones Flex con
  // un envío que no es de ML (ver intakeValidation.js para el detalle).
  if (isReservedTipoEnvio(tipo_envio)) errores.push(`tipo_envio "${tipo_envio}" está reservado y no puede declararse por External API`);

  if (errores.length) {
    return res.status(400).json({ ok: false, error: errores.join("; ") });
  }

  const externalReference = esTextoConContenido(external_reference)
    ? String(external_reference).trim()
    : null;

  let client;
  try {
    client = await pool.connect();

    // Reintento con la misma clave: se devuelve el Delivery que ya existe,
    // nunca se crea un segundo. El índice único de la migración es el
    // resguardo real contra la carrera (ver catch de abajo); esta lectura
    // solo cubre el camino feliz sin carrera. Scopeado también por
    // account_id (ver migración) -- dos Accounts de la misma Store pueden
    // usar la misma Idempotency-Key sin pisarse.
    if (idempotencyKey) {
      const previo = await client.query(
        `SELECT id FROM public.deliveries WHERE store_id = $1 AND account_id = $2 AND idempotency_key = $3`,
        [store_id, accountIdNum, idempotencyKey]
      );
      if (previo.rows.length) {
        client.release();
        const { conflict, row } = await resolveIdempotentRetry(previo.rows[0].id, store_id, idempotencyFingerprint, authAccountId, idempotencyLegacyFingerprint);
        if (conflict) {
          return res.status(409).json({
            ok: false,
            error: "Esta Idempotency-Key ya se usó para un envío distinto: no se creó ni se modificó nada",
          });
        }
        // Reintento: la misma promesa de la primera respuesta, nunca
        // recalculada -- null si el Delivery es anterior a Fase 1.3.
        const persistedPromise = await getPersistedPromise(pool, row.id);
        const promise = persistedPromise ? toPublicPromiseJson(persistedPromise.service_code, persistedPromise) : null;
        const trackingToken = await ensureTrackingToken(pool, row.id);
        return res.status(200).json(replayBody(row, promise, trackingToken, store_id));
      }
    }

    // account_id SIEMPRE se valida. Camino Account (authAccountId seteado):
    // ya la validó verifyExternalIdentity al autenticar (hash de token,
    // activa, con Store operativa) -- no hace falta una segunda consulta,
    // y el chequeo de arriba ya garantiza que accountIdNum===authAccountId.
    // Camino legacy (Store Token): sin cambios, contra store_has_accounts.
    const cuentaOk = authAccountId != null ? true : await accountBelongsToStore(client, store_id, accountIdNum);
    if (!cuentaOk) {
      client.release();
      return res.status(400).json({ ok: false, error: "account_id inválido para esta tienda" });
    }

    // Fase 1.1: el servicio tiene que existir en el catálogo, estar
    // dispatch_ready (implementado/habilitado/probado) Y estar habilitado
    // para ESTA Store -- un servicio futuro nunca se acepta en silencio,
    // sin importar qué diga store_services. Se resuelve siempre (con o sin
    // quote_id): consumeQuote también necesita service.id para validar que
    // la cotización corresponde a este mismo servicio.
    const service = await resolveEnabledService(client, store_id, serviceCodeNorm);
    if (!service) {
      client.release();
      return res.status(400).json({
        ok: false,
        error: `El servicio '${serviceCodeNorm}' no está disponible para esta tienda`,
      });
    }

    // Fase 3: is_turbo se DERIVA del servicio ya validado -- nunca se lee
    // del body, nunca lo decide el cliente. Solo es true si se pidió
    // explícitamente service_code:"TURBO" y ese servicio está dispatch_
    // ready (resolveEnabledService ya lo exige arriba) -- un alta sin
    // service_code sigue siendo STANDARD, is_turbo=false, exactamente
    // igual que antes de esta fase.
    const isTurbo = service.code === "TURBO";

    // Fase 2.3: con quote_id, precio y promesa se resuelven adentro de la
    // transacción (consumeQuote) a partir del snapshot ya persistido --
    // nunca se llama resolvePrice()/computePromise() en este camino, así
    // que un cambio de tarifa entre la cotización y el alta no afecta lo
    // que termina pagando el integrador. Sin quote_id, el camino es
    // idéntico al de Fase 1: resolución en vivo.
    let tariffId = null;
    let cotizacion = null;
    let computedPromise = null;

    if (!quoteIdNorm) {
      // store_id siempre sale del token, nunca del body — ver auth/middleware.js.
      // La tarifa se lee EN VIVO de store_data (no del tarifa_id del JWT).
      // Fase 3: también se trae latitude/longitude -- priceForTurbo() los
      // necesita para el radio de 8km, igual que buildOptions().
      const storeRow = await client.query(
        `SELECT tarifa_id, latitude, longitude FROM public.store_data WHERE id = $1`,
        [store_id]
      );
      tariffId = storeRow.rows[0]?.tarifa_id ?? null;

      if (!tariffId) {
        client.release();
        return res.status(404).json({ ok: false, error: "Esta tienda no tiene tarifa asignada" });
      }

      // Fase 3: TURBO cotiza por price_turbo + radio propio de la Store,
      // nunca por CP (ver quoteService.priceForTurbo -- el radio nunca
      // supera el techo global que ya usa el despacho real). Fase 4:
      // SAME_DAY/NEXT_DAY cotizan por tier × price_multiplier de
      // store_services (ver quoteService.priceForCommitment). Los tres
      // branches son exactamente los mismos que ya usa
      // quoteService.evaluateOption(), reutilizados acá sin duplicar la
      // lógica de precio/cobertura.
      const isCommitmentService = isTurbo ? false : serviceCodeNorm === "SAME_DAY" || serviceCodeNorm === "NEXT_DAY";
      cotizacion = isTurbo
        ? await priceForTurbo(client, {
            tariffId, storeLat: storeRow.rows[0]?.latitude ?? null, storeLng: storeRow.rows[0]?.longitude ?? null,
            lat: delivery_latitude, lng: delivery_longitude, storeRadiusKm: service.turbo_radius_km,
          })
        : isCommitmentService
        ? await priceForCommitment(client, {
            tariffId, postalCode: g.postal_code_norm, lat: delivery_latitude, lng: delivery_longitude,
            priceMultiplier: service.price_multiplier, eligibleTiers: service.eligible_tiers,
          })
        : await priceFor(client, { serviceCode: serviceCodeNorm, tariffId, postalCode: g.postal_code_norm, lat: delivery_latitude, lng: delivery_longitude });

      if (!cotizacion.covered) {
        client.release();
        const error = isTurbo
          ? turboReasonText(cotizacion)
          : isCommitmentService && cotizacion.reason === "no_tariff"
          ? `Esta tienda no tiene tarifa configurada para ${serviceCodeNorm}`
          : isCommitmentService && cotizacion.reason === "no_eligible_tiers"
          ? `Esta tienda no configuró zonas de cobertura para ${serviceCodeNorm}`
          : isCommitmentService && cotizacion.reason === "tier_not_eligible"
          ? `Esta tienda no ofrece ${serviceCodeNorm} para esa zona`
          : "Sin cobertura para ese código postal";
        return res.status(422).json({ ok: false, error, covered: false, postal_code: g.postal_code_norm });
      }

      // Fase 1.3: cálculo puro, todavía sin escribir nada. Si no se puede
      // prometer y el servicio lo exige (requires_promise), se rechaza ACÁ
      // -- antes de crear nada -- en vez de crear un Delivery con un
      // compromiso de tiempo que Lynx no puede garantizar.
      computedPromise = await computePromise(client, {
        serviceCode: serviceCodeNorm,
        storeId: store_id,
        accountId: authAccountId,
        purchaseAt: new Date(),
        serviceId: service.id,
      });
      if (!computedPromise.available && service.requires_promise) {
        client.release();
        return res.status(422).json({
          ok: false,
          error: `No se puede calcular una promesa de entrega para el servicio '${serviceCodeNorm}' en este momento: ${computedPromise.reason}`,
        });
      }
    }

    await client.query("BEGIN");

    if (quoteIdNorm) {
      // Mismas coordenadas normalizadas que usó buildOptions() al cotizar
      // (toPoint): si no se normalizaran igual acá, una representación
      // distinta de "las mismas coordenadas" podría no matchear en el
      // WHERE de consumeQuote por una comparación de tipos, no por ser
      // realmente un destino distinto.
      const altaPoint = toPoint(delivery_latitude, delivery_longitude);
      let quoteRow;
      try {
        quoteRow = await consumeQuote(client, quoteIdNorm, {
          storeId: store_id,
          accountId: authAccountId,
          serviceId: service.id,
          postalCodeNorm: g.postal_code_norm,
          lat: altaPoint ? altaPoint[0] : null,
          lng: altaPoint ? altaPoint[1] : null,
          serviceCode: service.code,
        });
      } catch (err) {
        await client.query("ROLLBACK");
        client.release();
        if (err instanceof QuoteError) {
          // Dos reintentos simultáneos con la misma Idempotency-Key y la misma
          // cotización: el que pierde se encuentra la cotización ya usada (la
          // consumió el otro, que ya hizo COMMIT). Es el mismo pedido: se
          // devuelve el envío que creó el otro, no un 409 que lleve a
          // cotizar de nuevo y duplicar.
          const replay = await replayByIdempotencyKey({ store_id, accountIdNum, idempotencyKey, idempotencyFingerprint, idempotencyLegacyFingerprint, authAccountId });
          if (replay) return res.status(replay.status).json(replay.body);
          return res.status(err.statusCode).json({ ok: false, error: err.message });
        }
        throw err;
      }
      cotizacion = { price: Number(quoteRow.price), currency: quoteRow.currency, tier: quoteRow.tier, covered: true };
      // Fase 8: el `rule_snapshot` persistido junto a la cotización original
      // (persistQuote, en el momento en que se cotizó) ya trae `outcome`
      // (SAME_DAY|NEXT_DAY) cuando corresponde -- se propaga tal cual para
      // que persistPromise() lo vuelva a guardar con el Delivery y
      // toPublicPromiseJson() lo muestre igual que en el camino sin
      // quote_id, nunca un cálculo nuevo.
      computedPromise = quoteRow.promised_date
        ? {
            available: true, promised_date: quoteRow.promised_date,
            promised_window_from: quoteRow.promised_window_from, promised_window_to: quoteRow.promised_window_to,
            deadline_at: quoteRow.deadline_at,
            kind: quoteRow.rule_snapshot?.outcome ? "delivery" : undefined,
            outcome: quoteRow.rule_snapshot?.outcome ?? null,
            rule_snapshot: quoteRow.rule_snapshot,
          }
        : { available: false, reason: quoteRow.rule_snapshot?.reason ?? null };
    }

    const result = await client.query(
      `INSERT INTO public.deliveries
       (method, nombre_fantasia, nombre_destinatario, telefono_destinatario, comentario_destino,
        direccion, codigo_postal, postal_code_norm, localidad, provincia, origen,
        delivery_latitude, delivery_longitude, aditional_notes, store_id, account_id, tipo_envio,
        cantidad_bultos, idempotency_key, external_reference, idempotency_fingerprint, is_turbo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) RETURNING id`,
      [
        method, nombre_fantasia, nombre_destinatario, telefonoDestinatario, comentario_destino,
        direccion, codigo_postal, g.postal_code_norm, localidad, provinciaDestino, origen,
        delivery_latitude, delivery_longitude, aditional_notes,  store_id, accountIdNum, canal,
        cantidadBultosNum, idempotencyKey, externalReference, idempotencyFingerprint, isTurbo,
      ]
    );

    const deliveryID = result.rows[0].id;

    await client.query(
      `INSERT INTO public.delivery_status
         (delivery_id, updated_by, fecha_wynflex, geo_status, geo_source, geo_resolved_at, geo_resolved_by)
       VALUES ($1,$2,NOW(),$3,$4,$5,$6)`,
      [deliveryID, `store:${store_id}`, g.geo_status, g.geo_source, g.geo_resolved_at, g.geo_resolved_by]
    );

    // El precio nunca lo decide el cliente: se persiste exactamente lo que
    // devolvió resolvePrice() arriba, sin leer ningún campo de precio del
    // body (el destructuring de más arriba ni lo incluye). importe_cobranza
    // sí lo declara el cliente -- es plata que el chofer tiene que cobrarle
    // al destinatario, no una cotización de Lynx.
    await client.query(
      `INSERT INTO public.delivery_financials (delivery_id, precio_cliente, importe_cobranza) VALUES ($1,$2,$3)`,
      [deliveryID, cotizacion.price, importeCobranzaNum]
    );

    // La etiqueta se genera aca mismo: el vendedor recibe el codigo en la
    // respuesta del alta y la imprime mientras arma el paquete, sin tener que
    // entrar al panel. Si no la imprime, la planta la reimprime igual.
    const code = await labels.ensureCode(client, deliveryID);

    // Fase 1.3: se escribe SIEMPRE (disponible o no) en la misma
    // transacción del alta -- la fila queda inmutable desde este momento.
    await persistPromise(client, deliveryID, service.id, computedPromise);

    // Fase 5 (Webhooks salientes): encola el recálculo -- last_notified_
    // public_status arranca NULL, así que el worker lo interpreta como
    // "nunca se notificó nada de este Delivery" y emite 'delivery.created',
    // nunca 'delivery.status_changed' (ver webhookEvents.eventTypeFor).
    await enqueueWebhookRecompute(client, deliveryID);

    // Fase 6 (Tracking público): el token se genera UNA vez, en la misma
    // transacción del alta -- nunca más tarde, para que la primera
    // respuesta ya pueda incluir tracking_url si la configuración pública
    // está disponible.
    const trackingToken = await ensureTrackingToken(client, deliveryID);

    await client.query("COMMIT");
    client.release();

    // Fase 3: activación del despacho -- SIEMPRE después del COMMIT (nunca
    // dentro de la transacción del alta, mismo criterio que ya usa el
    // poller de ML con este mismo dispatchWithPool). Si esto falla por lo
    // que sea (caída, timeout), el Delivery YA se creó con éxito -- nunca
    // se propaga como error de esta respuesta; recoverPendingDispatches
    // (turboJob.js, cada 15s) es la red de seguridad real, no esta llamada.
    if (isTurbo) {
      safeDispatchWithPool(pool, { deliveryId: deliveryID }, { actor: `store:${store_id}` }).catch((err) => {
        console.error(`❌ Error activando despacho Turbo para delivery ${deliveryID}:`, err?.message ?? err);
      });
    }

    // `delivery` con el shape canónico (deliveryAJson), aditivo: todos los
    // campos planos de siempre se mantienen abajo sin cambios -- ver
    // flatCompatFields/unificación en la auditoría de Fase 0, sección F.
    const freshRow = await obtenerDeliveryExterno(pool, deliveryID, store_id, authAccountId);

    return res.status(201).json({
      ok: true,
      message: "Delivery creado Exitosamente",
      deliveryID,
      store_id,
      account_id: accountIdNum,
      lynx_code: code,
      qr_payload: labels.qrPayload(code),
      // Corrige el bug confirmado en auditoría: el endpoint viejo
      // (/v2/deliveries/:id/label.svg) exige JWT de usuario ADMIN/SELLER
      // y rechaza el Store Token con 403 — este sí lo acepta.
      label_url: `/v2/store/external/deliveries/${deliveryID}/label`,
      geo_status: g.geo_status,
      tier: cotizacion.tier,
      price: cotizacion.price,
      currency: cotizacion.currency,
      external_reference: externalReference,
      telefono_destinatario: telefonoDestinatario,
      provincia: provinciaDestino,
      cantidad_bultos: cantidadBultosNum,
      importe_cobranza: importeCobranzaNum,
      promise: toPublicPromiseJson(serviceCodeNorm, computedPromise),
      tracking_url: buildTrackingUrl(trackingToken),
      delivery: freshRow ? deliveryAJson(freshRow, trackingToken) : null,
    });
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch { /* conexión rota: ya no hay qué deshacer */ }
    client?.release?.();

    if (error.code === "23505") {
      const constraint = String(error.constraint ?? "");

      // Carrera real: otra request con la misma (store_id, account_id,
      // idempotency_key) ganó la inserción entre la lectura previa y este
      // INSERT. Se busca esa fila y se devuelve — nunca un segundo Delivery.
      if (constraint.includes("idempotency_key") && idempotencyKey) {
        try {
          const replay = await replayByIdempotencyKey({ store_id, accountIdNum, idempotencyKey, idempotencyFingerprint, idempotencyLegacyFingerprint, authAccountId });
          if (replay) return res.status(replay.status).json(replay.body);
        } catch { /* sin fila que devolver: sigue al error de abajo */ }
      }

      if (constraint.includes("external_reference")) {
        return res.status(409).json({
          ok: false,
          error: "external_reference ya utilizada por otro envío de esta tienda",
        });
      }
    }

    return sendExternalError(res, error, "POST /deliveries");
  }
});

// consultar un delivery puntual de la store
router.get("/deliveries/:id", rateLimitMiddleware("read"), async (req, res) => {
  const { storeId: store_id, accountId } = resolveIdentity(req);
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de envío inválido" });
  }

  try {
    const row = await obtenerDeliveryExterno(pool, id, store_id, accountId);

    if (!row) {
      // 404 también si el delivery existe pero es de otra Store — nunca
      // se confirma su existencia (ver FASE 6/16 de la auditoría).
      return res.status(404).json({ ok: false, error: "No existe ese envío" });
    }

    // Fase 4: la promesa persistida (service_code/pickup/delivery_commitment)
    // tiene que poder reconsultarse, no solo verse una vez en el alta --
    // mismo armado que ya usa el reintento idempotente de POST /deliveries,
    // nunca recalculado (getPersistedPromise lee la fila inmutable, nunca
    // vuelve a llamar computePromise). null para Deliveries anteriores a
    // Fase 1.3 (sin fila en delivery_promises) -- compatibilidad, no un error.
    const persistedPromise = await getPersistedPromise(pool, id);
    const promise = persistedPromise ? toPublicPromiseJson(persistedPromise.service_code, persistedPromise) : null;
    // Fase 6: backfill perezoso para Deliveries anteriores a esta fase --
    // nunca un token nuevo si ya tenía uno (ensureTrackingToken relee antes
    // de insertar).
    const trackingToken = await ensureTrackingToken(pool, id);

    // Recorrido con horarios: los mismos pasos que la página de seguimiento
    // (y que los webhooks). Solo acá, no en el listado: es una consulta por envío.
    const delivery = deliveryAJson(row, trackingToken);
    delivery.timeline = timelineJson(await loadTimeline(pool, id), {
      public_status: delivery.public_status, at: row.updated_at ?? row.created_at,
    });

    return res.status(200).json({ ok: true, promise, delivery });
  } catch (error) {
    return sendExternalError(res, error, "GET /deliveries/:id");
  }
});

// etiqueta de un delivery puntual de la store — reutiliza labelService
// (el mismo generador que usa /v2/deliveries/:id/label.svg) sin tocarlo.
//
// Comportamiento de siempre si no se manda `format` (o es ""): un único
// SVG (?bulto=N elige cuál), exactamente como antes de este cambio --
// ningún integrador existente ve una diferencia.
//
// `?format=thermal` / `?format=a4` (nuevo, ver "LYNX — A4 no funciona /
// endpoint de etiqueta para integradores"): documento HTML descargable
// listo para imprimir con TODOS los bultos del envío incluidos
// automáticamente (nunca uno solo) -- mismo lynx_code/QR en todos, porque
// sale del mismo labelFor() de siempre. Nunca un tercer formato: son los
// dos únicos que un integrador externo necesita hoy (ver auditoría); algo
// excepcional se resuelve adentro de Lynx, no acá.
const LABEL_FORMATS = ["thermal", "a4"];

router.get("/deliveries/:id/label", rateLimitMiddleware("read"), async (req, res) => {
  const { storeId: store_id, accountId } = resolveIdentity(req);
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de envío inválido" });
  }

  const formatParam = esTextoConContenido(req.query.format) ? String(req.query.format).trim() : null;
  if (formatParam && !LABEL_FORMATS.includes(formatParam)) {
    return res.status(400).json({ ok: false, error: `format inválido. Valores aceptados: ${LABEL_FORMATS.join(", ")}` });
  }

  try {
    // El chequeo de propiedad va en el WHERE, no comparando en JS: evita
    // cualquier problema de tipos entre el store_id numérico del token y
    // el store_id bigint de la tabla.
    const check = await pool.query(
      `SELECT id FROM public.deliveries WHERE id = $1 AND store_id = $2 AND ($3::bigint IS NULL OR account_id = $3)`,
      [id, store_id, accountId]
    );

    if (!check.rows.length) {
      return res.status(404).json({ ok: false, error: "No existe ese envío" });
    }

    const label = await labels.labelFor(pool, id);
    // Etapa C: la primera vez que el integrador baja la etiqueta, el envío
    // pasa a TO_PICKUP (una sola vez, con un solo webhook).
    await labels.markFirstRequest(pool, id);

    if (!formatParam) {
      const svgs = label.svgs ?? [label.svg];
      const bulto = Math.min(Math.max(Number(req.query.bulto) || 1, 1), svgs.length);
      return res.type("image/svg+xml").send(svgs[bulto - 1]);
    }

    const pages = formatParam === "a4" ? (label.a4Cells?.length ? label.a4Cells : label.svgs ?? [label.svg]) : label.svgs ?? [label.svg];
    const html = labels.buildDownloadableDocument(pages, formatParam, `Etiqueta ${label.code}`);
    res.setHeader("Content-Disposition", `attachment; filename="etiqueta-${label.code}-${formatParam}.html"`);
    return res.type("text/html").send(html);
  } catch (error) {
    return sendExternalError(res, error, "GET /deliveries/:id/label");
  }
});

// Cancelación lógica del propio envío (Fase 0, ver cancelService.js para el
// diseño completo de la regla y la concurrencia). Solo mientras siga
// ENTERED -- cualquier otro estado significa que Lynx ya tiene el paquete
// físicamente, por cualquier vía, y requiere el procedimiento operativo de
// devolución/incidencia, no una cancelación lógica self-service.
router.post("/deliveries/:id/cancel", rateLimitMiddleware("cancel"), async (req, res) => {
  const { storeId: store_id, accountId } = resolveIdentity(req);
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de envío inválido" });
  }

  const reason = esTextoConContenido(req.body?.reason) ? String(req.body.reason).trim() : null;

  try {
    // External API 2.0 (modelo Account): cancelByStore solo sabe de
    // storeId (no se toca cancelService.js) -- el aislamiento por Account
    // se verifica ACÁ, antes de llamarlo, con el mismo 404 genérico que ya
    // usa el resto de este router para "no existe o es de otra Account".
    if (accountId != null) {
      const propio = await obtenerDeliveryExterno(pool, id, store_id, accountId);
      if (!propio) {
        return res.status(404).json({ ok: false, error: "No existe ese envío" });
      }
    }
    await cancelByStore(pool, id, store_id, { actor: `store:${store_id}`, reason });
    const row = await obtenerDeliveryExterno(pool, id, store_id, accountId);
    const trackingToken = await ensureTrackingToken(pool, id);
    return res.status(200).json({ ok: true, delivery: deliveryAJson(row, trackingToken) });
  } catch (error) {
    if (error instanceof CancelError) {
      return res.status(error.statusCode).json({ ok: false, error: error.message });
    }
    return sendExternalError(res, error, "POST /deliveries/:id/cancel");
  }
});

// Regeneración de enlace de tracking (Fase 6, sección 13 -- "revocación"):
// si un enlace se filtró, la Store puede invalidarlo y emitir uno nuevo.
// El anterior deja de resolver de inmediato. Mismo chequeo de ownership
// que el resto de este router (obtenerDeliveryExterno scopea por store_id).
router.post("/deliveries/:id/tracking/regenerate", rateLimitMiddleware("cancel"), async (req, res) => {
  const { storeId: store_id, accountId } = resolveIdentity(req);
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "Id de envío inválido" });
  }

  try {
    const row = await obtenerDeliveryExterno(pool, id, store_id, accountId);
    if (!row) {
      return res.status(404).json({ ok: false, error: "No existe ese envío" });
    }
    const trackingToken = await regenerateTrackingToken(pool, id);
    return res.status(200).json({ ok: true, tracking_url: buildTrackingUrl(trackingToken) });
  } catch (error) {
    return sendExternalError(res, error, "POST /deliveries/:id/tracking/regenerate");
  }
});

module.exports = router;
