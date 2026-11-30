const express = require("express");
const router = express.Router();
const {pool} = require("../../config/database");
const {allowRoles, requireAdminPermit, requireProfile, PROFILES, sellerOwnsStore, driverOwnsDelivery} = require("../../auth/roles");
const { can, canOr, canIfAdmin, hasAny } = require("../../auth/permissions");
const http = require("../../utils/http")
const reverse = require("./reverseService")
const {NotifyUser, NotifyAllAdmins, NotifyStoreSellers} = require("../../utils/notify");
const {saveDelivery, updateDeliveryMLStatus} = require("../../utils/mercadolibre")
const scan = require("../scan/resolveScan")
const DriverClaim = require("../driver/claim")
const geo = require("./geoService")
const labels = require("./labelService")
const labelQr = require("./labelQrService")
const shelves = require("../warehouse/shelfService")
const geocode = require("./geocoding/geocodeService")
const batchGeo = require("./geocoding/batchGeocodeService")
const { resolvePrice } = require("../tariff")
const { esTextoConContenido, accountBelongsToStore, normalizeCantidadBultos, normalizeImporteCobranza } = require("./intakeValidation")
const { EFFECTIVE_DRIVER_JOIN, EFFECTIVE_DRIVER_COLUMNS } = require("./effectiveDriver")
const deliveryDates = require("./deliveryDates")
const { ensureTrackingToken, buildTrackingUrl } = require("./trackingToken")
const trackingLink = require("./trackingLinkService")
const manualState = require("./manualStateService")

// Alta manual (Admin/Seller) -- ver "LYNX — unificación External API/
// Admin/Seller". Antes creaba un Delivery "pelado" (sin store_id/
// account_id/precio) y el frontend tenía que pegarle a dos PUT más
// después (/:id/store, /:id/account) para completarlo -- sin
// atomicidad, y esos dos PUT exigen user_access, que un SELLER nunca
// tiene, así que un Seller jamás podía terminar de cargar un envío.
// Ahora Store+Account van en el mismo POST, en la misma transacción que
// el Delivery, el precio y el lynx_code -- mismo contrato de salida que
// POST /v2/store/external/deliveries, mismas reglas (cuenta pertenece a
// store, cantidad_bultos/importe_cobranza, CP con cobertura), via
// intakeValidation.js -- nunca copiadas. Los PUT /:id/store y /:id/
// account NO se tocan (pueden tener otros consumidores, ver aprobación).
router.post("/", allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.cargar"), async (req, res) => {
  const {
    store_id, account_id,
    nombre_destinatario, telefono_destinatario, comentario_destino,
    direccion, codigo_postal, localidad, provincia,
    delivery_latitude, delivery_longitude, aditional_notes, tipo_envio,
    cantidad_bultos, importe_cobranza, external_reference, is_turbo,
  } = req.body ?? {};

  const method = "manual";
  const origen = "particular";

  const storeIdNum = Number(store_id);
  const storeIdValido = Number.isInteger(storeIdNum) && storeIdNum > 0;
  const accountIdNum = Number(account_id);
  const accountIdValido = Number.isInteger(accountIdNum) && accountIdNum > 0;

  const { value: cantidadBultosNum, valid: cantidadBultosValida } = normalizeCantidadBultos(cantidad_bultos);
  const { value: importeCobranzaNum, valid: importeCobranzaValido } = normalizeImporteCobranza(importe_cobranza);

  const errores = [];
  if (!storeIdValido) errores.push("Falta store_id o es inválido");
  if (!accountIdValido) errores.push("Falta account_id o es inválido");
  if (!esTextoConContenido(nombre_destinatario)) errores.push("Falta nombre_destinatario");
  if (!esTextoConContenido(direccion)) errores.push("Falta direccion");
  if (!cantidadBultosValida) errores.push("cantidad_bultos debe ser un entero entre 1 y 100");
  if (!importeCobranzaValido) errores.push("importe_cobranza debe ser un número entre 0 y 9999999999.99");

  if (errores.length) {
    return res.status(400).json({ ok: false, error: errores.join("; ") });
  }

  let client;
  try {
    client = await pool.connect();

    // SELLER: solo puede cargar en una Store que le pertenezca (ver
    // seller_has_stores / sellerOwnsStore, el mismo guard que ya usan
    // labelForRequest y las rutas de /v2/stores/:id/account). ADMIN no
    // tiene esta restricción -- puede elegir cualquier Store.
    if (req.user.rol === "SELLER") {
      const propio = await sellerOwnsStore(client, req.user.id, storeIdNum);
      if (!propio) {
        client.release();
        return res.status(403).json({ ok: false, error: "Ese store no es tuyo" });
      }
    }

    // account_id SIEMPRE se valida contra store_has_accounts -- nunca se
    // confía en lo que mande el frontend (misma regla que External API).
    const cuentaOk = await accountBelongsToStore(client, storeIdNum, accountIdNum);
    if (!cuentaOk) {
      client.release();
      return res.status(400).json({ ok: false, error: "account_id inválido para esta tienda" });
    }

    const storeRow = await client.query(
      `SELECT nombre_fantasia, tarifa_id FROM public.store_data WHERE id = $1`,
      [storeIdNum]
    );
    if (!storeRow.rows.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Store no encontrada" });
    }
    const { nombre_fantasia: storeNombreFantasia, tarifa_id: tariffId } = storeRow.rows[0];

    if (!tariffId) {
      client.release();
      return res.status(404).json({ ok: false, error: "Esta tienda no tiene tarifa asignada" });
    }

    // Misma regla que el alta desde Mercado Libre, el escáner de planta y la
    // migración: cuatro dígitos legibles o nada, y la marca de geolocalización.
    const g = geo.geoFieldsFor(
      { codigo_postal, direccion, delivery_latitude, delivery_longitude },
      { source: "manual", actor: req.user.username }
    );
    if (!g.postal_code_norm) {
      client.release();
      return res.status(400).json({ ok: false, error: "El código postal es inválido" });
    }

    // El precio NUNCA lo manda el cliente -- mismo resolver que External
    // API y que POST /quote, mismo criterio de "sin cobertura -> no se
    // crea nada".
    const cotizacion = await resolvePrice(client, tariffId, g.postal_code_norm, { lat: delivery_latitude, lng: delivery_longitude });
    if (!cotizacion.covered) {
      client.release();
      return res.status(422).json({
        ok: false, error: "Sin cobertura para ese código postal",
        covered: false, postal_code: g.postal_code_norm,
      });
    }

    // Tipo de envío: mismo criterio que External API, nunca NULL silencioso.
    const canal = String(tipo_envio ?? "").trim() || "otro";
    const telefonoDestinatario = esTextoConContenido(telefono_destinatario) ? String(telefono_destinatario).trim() : null;
    const externalReference = esTextoConContenido(external_reference) ? String(external_reference).trim() : null;

    await client.query("BEGIN");

    const result = await client.query(
      `INSERT INTO public.deliveries
       (method, nombre_fantasia, nombre_destinatario, telefono_destinatario, comentario_destino,
        direccion, codigo_postal, postal_code_norm, localidad, provincia, origen,
        delivery_latitude, delivery_longitude, aditional_notes, tipo_envio, is_turbo,
        store_id, account_id, cantidad_bultos, external_reference)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
      [method, storeNombreFantasia, nombre_destinatario, telefonoDestinatario, comentario_destino,
       direccion, codigo_postal, g.postal_code_norm, localidad, provincia, origen,
       delivery_latitude, delivery_longitude, aditional_notes, canal, Boolean(is_turbo),
       storeIdNum, accountIdNum, cantidadBultosNum, externalReference]
    );
    const deliveryID = result.rows[0].id;

    await client.query(
      `INSERT INTO public.delivery_status
         (delivery_id, updated_by, fecha_wynflex, geo_status, geo_source, geo_resolved_at, geo_resolved_by)
       VALUES ($1,$2,NOW(),$3,$4,$5,$6)`,
      [deliveryID, req.user.username, g.geo_status, g.geo_source, g.geo_resolved_at, g.geo_resolved_by]
    );

    await client.query(
      `INSERT INTO public.delivery_financials (delivery_id, precio_cliente, importe_cobranza) VALUES ($1,$2,$3)`,
      [deliveryID, cotizacion.price, importeCobranzaNum]
    );

    // Mismo generador de siempre -- nunca uno nuevo.
    const code = await labels.ensureCode(client, deliveryID);

    // Seguimiento público: todo envío nativo nace con su token, en la misma
    // transacción del alta -- igual que la External API (external.js). Antes
    // el alta del panel no lo creaba y el envío quedaba sin link.
    const trackingToken = await ensureTrackingToken(client, deliveryID);

    await client.query("COMMIT");
    client.release();

    res.status(201).json({
      ok: true,
      message: "Delivery creado Exitosamente",
      deliveryID,
      store_id: storeIdNum,
      account_id: accountIdNum,
      lynx_code: code,
      qr_payload: labels.qrPayload(code),
      tracking_url: buildTrackingUrl(trackingToken),
      tier: cotizacion.tier,
      price: cotizacion.price,
      currency: cotizacion.currency,
      cantidad_bultos: cantidadBultosNum,
      importe_cobranza: importeCobranzaNum,
      external_reference: externalReference,
    });
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();

    if (error.code === "23505" && String(error.constraint ?? "").includes("external_reference")) {
      return res.status(409).json({ ok: false, error: "external_reference ya utilizada por otro envío de esta tienda" });
    }

    console.error("❌ Error creando delivery:", error);
    res.status(400).json({ok: false, error: error.message});
  }
});

// Envíos → Lista de envíos. date_type (sistema | colecta | asignacion,
// default sistema) + date_from/date_to (opcionales, YYYY-MM-DD, días
// completos en hora AR): el filtro se aplica ACÁ con la definición única de
// cada fecha (deliveryDates.js); la pantalla no vuelve a filtrar fechas. Un
// envío sin esa fecha no aparece. Sin date_from/date_to no se filtra nada
// (se preserva la opción "Todos" explícita).
// Estado: ops_status es el estado INTERNO de Lynx; status_ml, el del
// proveedor (Mercado Libre). Se devuelven los dos, sin derivar uno del otro.
// Envíos por permisos: ver, editar y asignar (db_access conserva ver y editar;
// user_access, asignar). Cargar y las etiquetas no cambian.
router.get("/", can("envios.ver"), async (req, res) => {
  let client;
  try {
    const { date_from, date_to } = req.query;
    const dateType = req.query.date_type || "sistema";
    if (!deliveryDates.DATE_TYPES.includes(dateType)) return res.status(400).json({ ok: false, error: "date_type inválido: sistema, colecta o asignacion" });
    for (const v of [date_from, date_to]) {
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return res.status(400).json({ ok: false, error: "fecha inválida: se espera AAAA-MM-DD" });
    }
    const params = [];
    const where = deliveryDates.dateRangeConditions(dateType, { from: date_from || null, to: date_to || null }, params);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    client = await pool.connect();
    const result = await client.query(
      `SELECT d.*, ds.status, ds.substatus, ds.status_ml, ds.substatus_ml, ds.ops_status, ds.updated_by, ds.updated_at, ds.assigned_at, ds.pickup_at, ds.completed_at, ds.fecha_wynflex,
              ${deliveryDates.SISTEMA_SQL} AS fecha_sistema, ds.collected_at, ds.collected_source,
              df.costo_envio, df.total, df.precio_cliente, df.precio_chofer,
              df.porcentaje_chofer, df.neto_chofer, df.ganancia, df.descuento, df.ganancia_real,
              ${EFFECTIVE_DRIVER_COLUMNS}, ${deliveryDates.ASSIGNMENT_COLUMNS}
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.delivery_financials df ON df.delivery_id = d.id
       ${EFFECTIVE_DRIVER_JOIN}
       ${deliveryDates.ASSIGNMENT_JOIN}
       ${whereSql}`,
      params
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Deliveries", deliveries: result.rows});
  } catch (error) {
    console.error("❌ Error obteniendo deliveries:", error);
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

/* ------------------------------------------------------------------
 * IMPRESIÓN DE ETIQUETAS LYNX (Admin → Envíos → Impresión de etiquetas)
 * ------------------------------------------------------------------
 * Candidato a etiqueta propia Lynx = tracking IS NULL. Ese es el mismo
 * criterio ya usado en /:id/ml-refresh más abajo y en los tests de
 * integración de labelService: tracking lo pone Mercado Libre al dar de
 * alta el envío (ver utils/mercadolibre.js) -- un envío SIN tracking
 * nunca vino de ahí, así que es justamente el universo que necesita
 * etiqueta propia (LPxxxxxxxxN). LynxPack no entra en este criterio por
 * construcción: no escribe en public.deliveries en absoluto.
 *
 * Registradas ANTES de GET/PUT/DELETE "/:id" (más abajo) a propósito:
 * Express resuelve por orden de registro, y "/labels" es un solo
 * segmento -- si quedara después, "/:id" lo capturaría primero con
 * id="labels".
 */
const { LYNX_LABEL_CANDIDATE } = labels;

// db_access sigue siendo exclusivo de ADMIN (ver auth/roles.js,
// CAPABILITY_PROFILES) -- un SELLER nunca tiene esa capacidad, así que no
// alcanza con requireAdminPermit("db_access") solo. Esta es la
// "adaptación mínima" pedida: ADMIN pasa exactamente por el mismo chequeo
// de siempre (ni se afloja ni se evita), un SELLER autenticado entra
// directo y el handler es quien lo limita a sus propias Stores -- ver
// sellerStoreScope() más abajo, mismo patrón que labelForRequest() ya
// usa para /:id/label.
const labelsAdmin = can("envios.cargar");
function labelsAccess(req, res, next) {
  if (req.user?.rol === "SELLER") return next();
  return labelsAdmin(req, res, next);
}

// Deliveries de las Stores que este Seller tiene vinculadas (seller_has_
// stores) -- mismo criterio de propiedad que sellerOwnsStore(), pero para
// listar/filtrar en lote en vez de chequear una Store puntual. ADMIN
// nunca llama esto (ve todo, sin restricción, igual que siempre).
async function sellerStoreScope(db, userId) {
  const { rows } = await db.query(
    `SELECT shs.store_id FROM public.seller_has_stores shs
       JOIN public.seller_data sd ON sd.id = shs.seller_id
      WHERE sd.user_id = $1`,
    [userId]
  );
  return rows.map((r) => Number(r.store_id));
}

// Tiendas y choferes para la Lista de envíos, Carga y Etiquetas: solo nombres
// (y la categoría de la tienda, que Carga muestra en el selector). Las listas
// completas (/v2/stores, /v2/users, /v2/drivers) siguen pidiendo su casilla.
router.get("/options", can("envios.ver", "envios.cargar"), async (_req, res) => {
  try {
    const [stores, drivers] = await Promise.all([
      pool.query(`SELECT id::int AS id, nombre_fantasia, categoria FROM public.store_data ORDER BY nombre_fantasia`),
      pool.query(
        `SELECT d.id::int AS id, d.user_id::int AS user_id, u.username, u.first_name, u.last_name, d.vehiculo
           FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
          ORDER BY u.first_name, u.last_name, u.username`
      ),
    ]);
    return res.json({ ok: true, stores: stores.rows, drivers: drivers.rows });
  } catch (err) {
    console.error("❌ GET /v2/deliveries/options", err);
    return res.status(500).json({ ok: false, error: "No se pudieron cargar las tiendas y los choferes" });
  }
});

router.get("/labels", labelsAccess, async (req, res) => {
  const { date_from, date_to, store_id, printed, q_code, q_destinatario, q_cp, q_estado } = req.query;

  const where = [LYNX_LABEL_CANDIDATE];
  const params = [];

  if (req.user.rol === "SELLER") {
    const ownStoreIds = await sellerStoreScope(pool, req.user.id);
    // Lista vacía -> d.store_id = ANY('{}') no matchea nada, nunca ve
    // Deliveries ajenos ni rompe la query.
    params.push(ownStoreIds);
    where.push(`d.store_id = ANY($${params.length}::bigint[])`);
  }

  if (date_from) {
    params.push(date_from);
    where.push(`ds.fecha_wynflex >= $${params.length}`);
  }
  if (date_to) {
    params.push(date_to);
    where.push(`ds.fecha_wynflex < $${params.length}::date + interval '1 day'`);
  }
  if (store_id) {
    params.push(store_id);
    where.push(`d.store_id = $${params.length}`);
  }
  if (printed === "true") where.push(`ds.label_printed_at IS NOT NULL`);
  if (printed === "false") where.push(`ds.label_printed_at IS NULL`);
  if (q_code) {
    params.push(`%${q_code}%`);
    where.push(`(d.lynx_code ILIKE $${params.length} OR d.tracking ILIKE $${params.length})`);
  }
  if (q_destinatario) {
    params.push(`%${q_destinatario}%`);
    where.push(`d.nombre_destinatario ILIKE $${params.length}`);
  }
  if (q_cp) {
    params.push(`%${q_cp}%`);
    where.push(`(d.postal_code_norm ILIKE $${params.length} OR d.codigo_postal::text ILIKE $${params.length})`);
  }
  if (q_estado) {
    params.push(`%${q_estado}%`);
    where.push(`ds.status ILIKE $${params.length}`);
  }

  try {
    // Tope de 500 filas: pensado como cola operativa del día/semana, no
    // como reporte histórico completo -- sin paginación en este MVP.
    const result = await pool.query(
      `SELECT d.id, d.lynx_code, d.store_id, d.nombre_fantasia, d.nombre_destinatario,
              d.direccion, d.localidad, d.codigo_postal, d.postal_code_norm,
              ds.status, ds.fecha_wynflex, ds.label_printed_at
         FROM public.deliveries d
         LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
        WHERE ${where.join(" AND ")}
        ORDER BY ds.fecha_wynflex DESC, d.id DESC
        LIMIT 500`,
      params
    );
    res.status(200).json({ ok: true, deliveries: result.rows });
  } catch (error) {
    console.error("❌ Error listando etiquetas:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Genera (o recupera, ensureCode es idempotente) la etiqueta de cada id.
// YA NO marca label_printed_at acá (ver bug corregido, "LYNX — cambio
// mínimo External API/etiquetas"): antes se marcaba en este mismo POST,
// es decir ANTES de que el frontend confirmara que la ventana de
// impresión se abrió de verdad (si el navegador bloqueaba el popup, el
// envío quedaba "impreso" sin haberse impreso nunca). Ahora marcar es un
// paso aparte -- ver POST /labels/mark-printed más abajo, que el
// frontend llama recién después de abrir la ventana con éxito.
router.post("/labels/print", labelsAccess, async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

  if (!ids.length) {
    return res.status(400).json({ ok: false, error: "Falta la lista de ids a imprimir" });
  }

  let client;
  try {
    client = await pool.connect();

    // Un Delivery de otra Store ni siquiera entra a `valid` -- queda
    // contado en `skipped` exactamente igual que un id de Mercado Libre,
    // nunca con un error distinto que revele que existe.
    const sellerFilter = req.user.rol === "SELLER" ? await sellerStoreScope(client, req.user.id) : null;
    const valid = await client.query(
      sellerFilter
        ? `SELECT d.id FROM public.deliveries d WHERE d.id = ANY($1::int[]) AND ${LYNX_LABEL_CANDIDATE} AND d.store_id = ANY($2::bigint[])`
        : `SELECT d.id FROM public.deliveries d WHERE d.id = ANY($1::int[]) AND ${LYNX_LABEL_CANDIDATE}`,
      sellerFilter ? [ids, sellerFilter] : [ids]
    );
    const validIds = valid.rows.map((r) => r.id);

    if (!validIds.length) {
      client.release();
      return res.status(404).json({ ok: false, error: "Ninguno de los envíos es válido para etiqueta Lynx" });
    }

    const result = [];
    for (const id of validIds) {
      result.push(await labels.labelFor(client, id));
    }

    client.release();
    res.status(200).json({ ok: true, labels: result, skipped: ids.length - validIds.length });
  } catch (error) {
    console.error("❌ Error generando lote de etiquetas:", error);
    try { client?.release?.(); } catch {}
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Marca label_printed_at -- separado de /labels/print a propósito (ver
// comentario arriba): el frontend llama esto solo después de confirmar
// que la ventana de impresión se abrió. Reimprimir un envío ya impreso
// sigue permitido, solo actualiza la marca a la fecha de este print.
router.post("/labels/mark-printed", labelsAccess, async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];

  if (!ids.length) {
    return res.status(400).json({ ok: false, error: "Falta la lista de ids a marcar" });
  }

  // Fase 5 (Webhooks salientes): imprimir la etiqueta cambia public_status
  // (READY_TO_PRINT -> TO_PICKUP) SIN pasar por opsService -- se encola la
  // marca liviana en la MISMA transacción que la propia marca de impresión,
  // nunca como una escritura separada que podría perderse.
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const sellerFilter = req.user.rol === "SELLER" ? await sellerStoreScope(client, req.user.id) : null;
    // Solo la PRIMERA impresión deja fecha y aviso (auditoría 28-nov, B9):
    // reimprimir se sigue permitiendo y cuenta como impreso, pero no pisa la
    // fecha (antes, reimprimir después de colectado producía un TO_PICKUP
    // posterior al PICKED_UP).
    const nuevos = await client.query(
      `SELECT delivery_id::int AS delivery_id FROM public.delivery_status
        WHERE delivery_id = ANY($1::int[]) AND label_printed_at IS NULL FOR UPDATE`,
      [ids]
    );
    const result = await client.query(
      sellerFilter
        ? `UPDATE public.delivery_status SET label_printed_at = COALESCE(label_printed_at, NOW())
            WHERE delivery_id = ANY($1::int[])
              AND delivery_id IN (SELECT d.id FROM public.deliveries d WHERE ${LYNX_LABEL_CANDIDATE} AND d.store_id = ANY($2::bigint[]))
            RETURNING delivery_id::int AS delivery_id`
        : `UPDATE public.delivery_status SET label_printed_at = COALESCE(label_printed_at, NOW())
            WHERE delivery_id = ANY($1::int[])
              AND delivery_id IN (SELECT d.id FROM public.deliveries d WHERE ${LYNX_LABEL_CANDIDATE})
            RETURNING delivery_id::int AS delivery_id`,
      sellerFilter ? [ids, sellerFilter] : [ids]
    );
    const markedIds = result.rows.map((r) => r.delivery_id);
    const nuevosSet = new Set(nuevos.rows.map((r) => r.delivery_id));
    const firstTime = markedIds.filter((id) => nuevosSet.has(id));
    if (firstTime.length) {
      await client.query(
        `INSERT INTO public.delivery_webhook_pending (delivery_id)
           SELECT UNNEST($1::int[]) ON CONFLICT (delivery_id) DO NOTHING`,
        [firstTime]
      );
    }
    await client.query("COMMIT");
    res.status(200).json({ ok: true, marked: markedIds });
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    console.error("❌ Error marcando etiquetas impresas:", error);
    res.status(400).json({ ok: false, error: error.message });
  } finally {
    client?.release?.();
  }
});

/* ------------------------------------------------------------------
 * ESTADO DE ENVÍOS (Etapa B): cambio manual de estado de los nativos.
 * ------------------------------------------------------------------
 * Ver manualStateService.js. Listar y previsualizar no escriben; aplicar va
 * envío por envío, cada uno en su transacción, por opsService.transition().
 */
function sendManualStateError(res, err, where) {
  if (err instanceof manualState.ManualStateError) {
    return res.status(err.statusCode).json({ ok: false, error: err.message });
  }
  console.error(`❌ ${where}:`, err.message);
  return res.status(500).json({ ok: false, error: "No se pudo procesar el cambio de estado" });
}

router.get("/states", can("envios.estado"), async (req, res) => {
  try {
    return res.json({ ok: true, ...(await manualState.list(pool, req.query)) });
  } catch (err) {
    return sendManualStateError(res, err, "GET /v2/deliveries/states");
  }
});

router.post("/states/preview", can("envios.estado"), async (req, res) => {
  try {
    return res.json({ ok: true, ...(await manualState.preview(pool, req.body ?? {})) });
  } catch (err) {
    return sendManualStateError(res, err, "POST /v2/deliveries/states/preview");
  }
});

router.post("/states/transition", can("envios.estado"), async (req, res) => {
  try {
    return res.json({ ok: true, ...(await manualState.apply(pool, req.body ?? {}, req.user)) });
  } catch (err) {
    return sendManualStateError(res, err, "POST /v2/deliveries/states/transition");
  }
});

router.post("/states/unlink", can("envios.estado"), async (req, res) => {
  try {
    return res.json({ ok: true, ...(await manualState.unlinkTwin(pool, req.body ?? {}, req.user)) });
  } catch (err) {
    return sendManualStateError(res, err, "POST /v2/deliveries/states/unlink");
  }
});

router.post("/scan",allowRoles("ADMIN", "DRIVER"), canIfAdmin("envios.cargar"), async (req, res) => {
  // Colecta con el texto crudo del escaneo: cualquier etiqueta (ML, LightData
  // o Lynx) por el resolvedor único. Sin `qr`, el camino de siempre.
  if (req.body?.qr !== undefined && req.body?.qr !== null) {
    try {
      const found = await scan.resolveScan(pool, req.body.qr, { deps: { saveDelivery, updateDeliveryMLStatus } });
      return res.status(200).json({ success: true, ok: true, delivery_id: found.deliveryId, via: found.via });
    } catch (err) {
      if (scan.sendScanError(res, err)) return;
      console.log("scan error:", err);
      return res.status(400).json({ success: false, error: err.message });
    }
  }
  const senderId= req.body.sender_id;
  const shippingId = req.body.shipping_id;
  if (!senderId) { const e = new Error('senderId is required'); e.statusCode = 400; throw e; }
  if (!shippingId) { const e = new Error('shippingId is required'); e.statusCode = 400; throw e; }
  try {
    await saveDelivery(senderId,shippingId)
    return res.status(200).json({ success: true }); 
  } catch (error) {
    console.log("scan error:", error);
    res.status(400).json({ success: false, error: error.message });
  }
});

// «Asignarme» de la app: ahora es lo mismo que escanear el paquete (aceptarlo
// y retirarlo, POST /v2/driver/claim). Antes escribía deliveries.driver_id con
// un objeto en vez del número y fallaba siempre; tampoco usaba recorridos.
// Queda como alias mientras haya apps viejas.
router.put("/self-assign", allowRoles("DRIVER"), (req, res) => {
  const b = req.body ?? {};
  return DriverClaim.claimByScan(req, res, b.qr ?? b.code ?? b.shippingId ?? b.shipping_id ?? b.tracking);
});

// Plata que no ve cada rol en el detalle de un envío: el SELLER ve lo que
// paga, no el margen de Lynx ni lo del chofer; el DRIVER ve lo suyo, no el
// precio al cliente ni el margen. El ADMIN ve todo.
const DELIVERY_HIDDEN_FIELDS = {
  SELLER: ["ganancia", "ganancia_real", "precio_chofer", "porcentaje_chofer", "neto_chofer"],
  DRIVER: ["costo_envio", "total", "precio_cliente", "descuento", "ganancia", "ganancia_real"],
};
// Un interno que entra al detalle solo por el depósito (sin ver envíos, que
// es donde ya se ven los importes en la lista) no ve plata (auditoría 19-nov, RUT-08).
const DELIVERY_MONEY_FIELDS = ["costo_envio", "total", "precio_cliente", "precio_chofer", "porcentaje_chofer", "neto_chofer", "ganancia", "descuento", "ganancia_real"];

// QR de la etiqueta de ML que imprimió la tienda (labelQrService), de los
// envíos que se ven en una página de Lista de envíos: ?ids=1,2,3 (hasta 100).
// Solo vienen los que tienen QR guardado, con el dibujo en SVG. Va antes de
// /:id para que «label-qr» no se tome como un id.
router.get("/label-qr", can("envios.ver"), async (req, res) => {
  const ids = String(req.query.ids ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length || ids.length > 100 || !ids.every((s) => /^\d{1,12}$/.test(s))) {
    return res.status(400).json({ ok: false, error: "ids tiene que ser una lista de 1 a 100 ids separados por coma" });
  }
  try {
    res.status(200).json({ ok: true, qrs: await labelQr.forDeliveries(pool, ids.map(Number)) });
  } catch (error) {
    console.error("❌ Error trayendo QR de etiquetas:", error);
    res.status(500).json({ ok: false, error: "No se pudieron traer los QR de las etiquetas" });
  }
});

router.get("/:id", allowRoles("ADMIN", "SELLER", "DRIVER"), canIfAdmin("envios.ver", "deposito.ver"), async (req, res) => {
  const deliveryId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT d.*, ds.status, ds.substatus, ds.status_ml, ds.substatus_ml, ds.ops_status, ds.updated_by, ds.updated_at, ds.assigned_at, ds.pickup_at, ds.completed_at, ds.fecha_wynflex,
              ds.collected_at, ds.collected_source,
              df.costo_envio, df.total, df.precio_cliente, df.precio_chofer,
              df.porcentaje_chofer, df.neto_chofer, df.ganancia, df.descuento, df.ganancia_real,
              du.first_name AS driver_first_name, du.last_name AS driver_last_name, du.phone AS driver_phone,
              dd.vehiculo AS driver_vehiculo, dd.patente AS driver_patente,
              sd.nombre_fantasia AS store_nombre_fantasia, sd.categoria AS store_categoria, sd.tarifa_id AS store_tarifa_id,
              ${EFFECTIVE_DRIVER_COLUMNS}
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
       LEFT JOIN public.delivery_financials df ON df.delivery_id = d.id
       LEFT JOIN public.driver_data dd ON dd.id = d.driver_id
       LEFT JOIN public.users du ON du.id = dd.user_id
       LEFT JOIN public.store_data sd ON sd.id = d.store_id
       ${EFFECTIVE_DRIVER_JOIN}
       WHERE d.id = $1`,
      [deliveryId]
    );
    if (!result.rows.length) {
      client.release();
      return res.status(404).json({ok: false, error: "Delivery no encontrado"});
    }
    // Un SELLER ve solo los envíos de sus tiendas y un DRIVER solo los que le
    // tocaron (antes cualquiera recorría los ids y se llevaba destinatario,
    // márgenes y el teléfono del chofer).
    let propio = true;
    if (req.user.rol === "SELLER") {
      const storeId = result.rows[0].store_id;
      propio = !!storeId && await sellerOwnsStore(client, req.user.id, storeId);
    } else if (req.user.rol === "DRIVER") {
      propio = await driverOwnsDelivery(client, req.user.id, deliveryId);
    }
    client.release();
    if (!propio) {
      return res.status(403).json({ok: false, error: "Ese envío no es tuyo"});
    }

    const row = result.rows[0];
    const {
      driver_first_name, driver_last_name, driver_phone, driver_vehiculo, driver_patente,
      store_nombre_fantasia, store_categoria, store_tarifa_id,
      ...delivery
    } = row;

    delivery.driver = delivery.driver_id ? {
      id: delivery.driver_id,
      first_name: driver_first_name,
      last_name: driver_last_name,
      phone: driver_phone,
      vehiculo: driver_vehiculo,
      patente: driver_patente,
    } : null;

    delivery.store = delivery.store_id ? {
      id: delivery.store_id,
      nombre_fantasia: store_nombre_fantasia,
      categoria: store_categoria,
      tarifa_id: store_tarifa_id,
    } : null;

    for (const campo of DELIVERY_HIDDEN_FIELDS[req.user.rol] ?? []) delete delivery[campo];
    if (req.user.rol === "ADMIN" && !(await hasAny(req.user, "envios.ver"))) {
      for (const campo of DELIVERY_MONEY_FIELDS) delete delivery[campo];
    }
    // El teléfono del chofer es para Lynx, no para la tienda.
    if (req.user.rol === "SELLER" && delivery.driver) delete delivery.driver.phone;

    res.status(200).json({ok: true, message: `Trayendo Delivery ID: ${deliveryId}`, delivery});
  } catch (error) {
    console.error("❌ Error obteniendo delivery:", error);
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

// Datos de Mercado Libre de un Delivery (tabla delivery_ml_data): dirección
// estructurada, promesa de entrega, bultos, demoras, costos, etc.
// Por defecto NO trae los crudos (raw_shipment / raw_order: incluyen datos del
// comprador y pagos); se piden con ?raw=true.
// 404 si el Delivery no existe, o si existe pero no tiene datos de ML (no vino
// de ML, o el poller todavía no lo refrescó).
router.get("/:id/ml-data", can("envios.ver"), async (req, res) => {
  const deliveryId = Number(req.params.id);
  if (!Number.isInteger(deliveryId)) return res.status(400).json({ ok: false, error: "ID inválido" });
  const withRaw = req.query.raw === "true";
  try {
    const { rows } = await pool.query(
      `SELECT d.id,
              CASE WHEN $2::boolean THEN to_jsonb(m)
                   ELSE to_jsonb(m) - 'raw_shipment' - 'raw_order' END AS ml_data
         FROM public.deliveries d
         LEFT JOIN public.delivery_ml_data m ON m.delivery_id = d.id
        WHERE d.id = $1`,
      [deliveryId, withRaw]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: "Delivery no encontrado" });
    if (!rows[0].ml_data) return res.status(404).json({ ok: false, error: "El Delivery no tiene datos de Mercado Libre" });
    res.status(200).json({ ok: true, message: `Trayendo datos de ML del Delivery ID: ${deliveryId}`, ml_data: rows[0].ml_data });
  } catch (error) {
    console.error("❌ Error obteniendo datos de ML del delivery:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

router.delete("/:id", can("envios.editar"), async (req, res) => {
  const deliveryId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(`DELETE FROM public.deliveries WHERE id = $1`, [deliveryId]);
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Delivery: ${deliveryId}`});
  } catch (error) {
    console.error("❌ Error eliminando delivery:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.put("/:id", can("envios.editar"), async (req, res) => {
  const deliveryId = req.params.id;
  const {
    razon_social, nombre_fantasia, nombre_destinatario, comentario_destino,
    direccion, codigo_postal, localidad, provincia,
    delivery_latitude, delivery_longitude, costo, aditional_notes, tipo_envio
  } = req.body;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.deliveries
       SET razon_social=$2, nombre_fantasia=$3, nombre_destinatario=$4, comentario_destino=$5,
           direccion=$6, codigo_postal=$7, localidad=$8, provincia=$9,
           delivery_latitude=$10, delivery_longitude=$11, costo=$12,
           aditional_notes=$13, tipo_envio=$14
       WHERE id=$1`,
      [deliveryId, razon_social, nombre_fantasia, nombre_destinatario, comentario_destino,
       direccion, codigo_postal, localidad, provincia,
       delivery_latitude, delivery_longitude, costo, aditional_notes, tipo_envio]
    );
    await client.query(
      `UPDATE public.delivery_status SET updated_by=$2, updated_at=NOW() WHERE delivery_id=$1`,
      [deliveryId, req.user.username]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: "Delivery actualizado Exitosamente"});
  } catch (error) {
    console.error("❌ Error actualizando delivery:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.put("/:id/status", can("envios.editar"), async (req, res) => {
  const deliveryId = req.params.id;
  const {status, assigned_at, pickup_at, completed_at} = req.body;

  let client;
  try {
    // Esta ruta solo reescribe el texto del estado, sin evento ni webhook:
    // un nativo se cambia desde Estado de envíos (Etapa B), que sí los deja.
    if (await manualState.isNative(pool, deliveryId)) {
      return res.status(409).json({ ok: false, error: "Los envíos nativos se cambian desde Envíos → Estado de envíos" });
    }
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.delivery_status
       SET status=$2, updated_by=$3, updated_at=NOW(),
           assigned_at = COALESCE($4, assigned_at),
           pickup_at   = COALESCE($5, pickup_at),
           completed_at= COALESCE($6, completed_at)
       WHERE delivery_id=$1`,
      [deliveryId, status, req.user.username, assigned_at ?? null, pickup_at ?? null, completed_at ?? null]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Estado de delivery ${deliveryId} actualizado a: ${status}`});
  } catch (error) {
    console.error("❌ Error actualizando delivery status:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.put("/:id/financials", can("envios.editar"), async (req, res) => {
  const deliveryId = req.params.id;
  const {
    costo_envio, total, precio_cliente, precio_chofer,
    porcentaje_chofer, neto_chofer, ganancia, descuento, ganancia_real
  } = req.body;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.delivery_financials
       SET costo_envio=$2, total=$3, precio_cliente=$4, precio_chofer=$5,
           porcentaje_chofer=$6, neto_chofer=$7, ganancia=$8, descuento=$9, ganancia_real=$10
       WHERE delivery_id=$1`,
      [deliveryId, costo_envio, total, precio_cliente, precio_chofer,
       porcentaje_chofer, neto_chofer, ganancia, descuento, ganancia_real]
    );
    await client.query(
      `UPDATE public.delivery_status SET updated_by=$2, updated_at=NOW() WHERE delivery_id=$1`,
      [deliveryId, req.user.username]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Finanzas de delivery ${deliveryId} actualizadas`});
  } catch (error) {
    console.error("❌ Error actualizando delivery financials:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.put("/:id/driver", can("envios.asignar"), async (req, res) => {
  const deliveryId = req.params.id;
  const {driverId} = req.body;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.deliveries SET driver_id=$2 WHERE id=$1`,
      [deliveryId, driverId]
    );
    await client.query(
      `UPDATE public.delivery_status
       SET updated_by=$2, updated_at=NOW(), assigned_at=NOW(),
           assignment_response=NULL, assignment_responded_at=NULL
       WHERE delivery_id=$1`,
      [deliveryId, req.user.username]
    );
    const deliveryInfo = await client.query(
      `SELECT d.tracking, d.nombre_fantasia, d.direccion, d.localidad,
              dd.user_id AS driver_user_id,
              st.direccion AS tienda_direccion, st.codigo_postal AS tienda_cp
         FROM public.deliveries d
         LEFT JOIN public.driver_data dd ON dd.id = $2
         LEFT JOIN public.store_data st ON st.id = d.store_id
        WHERE d.id = $1`,
      [deliveryId, driverId]
    );
    await client.query("COMMIT");
    client.release();
    client = null;

    const info = deliveryInfo.rows[0];
    if (info?.driver_user_id) {
      const message = {
        type: 'ASIGNACION',
        recipient: 'DRIVER',
        title: 'Nuevo envío asignado',
        body: `Se te asignó el envío ${info.tracking ?? deliveryId}${info.nombre_fantasia ? ` de ${info.nombre_fantasia}` : ''}. Revisá los detalles y confirmá si lo aceptás.`,
        data: {
          deliveryId: Number(deliveryId),
          tracking: info.tracking,
          tienda: info.nombre_fantasia,
          tienda_direccion: info.tienda_direccion ?? null,
          tienda_cp: info.tienda_cp ?? null,
          direccion: info.direccion,
          localidad: info.localidad,
        }
      };
      try {
        await NotifyUser(info.driver_user_id, message);
      } catch (notifError) {
        console.error('Driver assignment notify error:', notifError);
      }
    }

    res.status(200).json({ok: true, message: `Driver ${driverId} asignado a delivery ${deliveryId}`});
  } catch (error) {
    console.error("❌ Error asignando driver:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.delete("/:id/driver", can("envios.asignar"), async (req, res) => {
  const deliveryId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.deliveries SET driver_id=NULL WHERE id=$1`,
      [deliveryId]
    );
    await client.query(
      `UPDATE public.delivery_status SET updated_by=$2, updated_at=NOW() WHERE delivery_id=$1`,
      [deliveryId, req.user.username]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Driver desasignado de delivery ${deliveryId}`});
  } catch (error) {
    console.error("❌ Error desasignando driver:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.post("/:id/assignment-response", allowRoles("DRIVER"), async (req, res) => {
  const deliveryId = req.params.id;
  const {response} = req.body;

  if (!["accepted", "rejected"].includes(response)) {
    return res.status(400).json({ok: false, error: "response debe ser 'accepted' o 'rejected'"});
  }

  let client;
  try {
    client = await pool.connect();

    const check = await client.query(
      `SELECT d.id, d.driver_id, d.store_id, d.tracking, d.nombre_fantasia, dd.user_id AS driver_user_id
         FROM public.deliveries d
         LEFT JOIN public.driver_data dd ON dd.id = d.driver_id
        WHERE d.id = $1`,
      [deliveryId]
    );

    if (!check.rows.length) {
      client.release();
      return res.status(404).json({ok: false, error: "Delivery no encontrado"});
    }

    const delivery = check.rows[0];

    if (!delivery.driver_id || Number(delivery.driver_user_id) !== Number(req.user.id)) {
      client.release();
      return res.status(403).json({ok: false, error: "Este delivery no está asignado a tu usuario"});
    }

    await client.query("BEGIN");
    await client.query(
      `UPDATE public.delivery_status
       SET assignment_response=$2, assignment_responded_at=NOW(),
           updated_by=$3, updated_at=NOW()
       WHERE delivery_id=$1`,
      [deliveryId, response, req.user.username]
    );

    if (response === "rejected") {
      await client.query(
        `UPDATE public.deliveries SET driver_id=NULL WHERE id=$1`,
        [deliveryId]
      );
    }

    const driverInfo = await client.query(
      `SELECT u.first_name, u.last_name, u.phone, dd.vehiculo, dd.patente
         FROM public.driver_data dd
         INNER JOIN public.users u ON u.id = dd.user_id
        WHERE dd.id = $1`,
      [delivery.driver_id]
    );

    await client.query("COMMIT");
    client.release();
    client = null;

    const driver = driverInfo.rows[0] || {};
    const driverName = [driver.first_name, driver.last_name].filter(Boolean).join(" ") || req.user.username;
    const trackingLabel = delivery.tracking ?? deliveryId;

    const adminMessage = {
      type: 'ASIGNACION_RESPUESTA',
      recipient: 'ADMIN',
      title: response === "accepted" ? "Envío aceptado por el driver" : "Envío rechazado por el driver",
      body: response === "accepted"
        ? `${driverName} aceptó el envío ${trackingLabel}`
        : `${driverName} rechazó el envío ${trackingLabel} y fue desasignado`,
      data: {
        deliveryId: Number(deliveryId),
        tracking: delivery.tracking,
        response,
        driverName,
      }
    };

    try {
      await NotifyAllAdmins(adminMessage);
    } catch (notifError) {
      console.error('Assignment response admin notify error:', notifError);
    }

    if (response === "accepted" && delivery.store_id) {
      const sellerMessage = {
        type: 'DRIVER_ASIGNADO',
        recipient: 'SELLER',
        title: 'Driver asignado a tu envío',
        body: `${driverName} aceptó el envío ${trackingLabel}`,
        data: {
          deliveryId: Number(deliveryId),
          tracking: delivery.tracking,
          driver: {
            nombre: driverName,
            telefono: driver.phone ?? null,
            vehiculo: driver.vehiculo ?? null,
            patente: driver.patente ?? null,
          },
        }
      };

      try {
        await NotifyStoreSellers(delivery.store_id, sellerMessage);
      } catch (notifError) {
        console.error('Assignment response seller notify error:', notifError);
      }
    }

    res.status(200).json({ok: true, message: `Respuesta de asignación registrada: ${response}`});
  } catch (error) {
    console.error("❌ Error registrando respuesta de asignación:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.put("/:id/store", can("envios.asignar"), async (req, res) => {
  const deliveryId = req.params.id;
  const {storeId} = req.body;  

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.deliveries SET store_id=$2 WHERE id=$1`,
      [deliveryId, storeId]
    );
    await client.query(
      `UPDATE public.delivery_status SET updated_by=$2, updated_at=NOW() WHERE delivery_id=$1`,
      [deliveryId, req.user.username]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Store ${storeId} asignada a delivery ${deliveryId}`});
  } catch (error) {
    console.error("❌ Error asignando store:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

router.put("/:id/account", can("envios.asignar"), async (req, res) => {
  const deliveryId = req.params.id;
  const {accountId} = req.body; 
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.deliveries SET account_id=$2 WHERE id=$1`,
      [deliveryId, accountId]
    );
    await client.query(
      `UPDATE public.delivery_status SET updated_by=$2, updated_at=NOW() WHERE delivery_id=$1`,
      [deliveryId, req.user.username]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Account ${accountId} asignada a delivery ${deliveryId}`});
  } catch (error) {
    console.error("❌ Error asignando account:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ok: false, error: error.message});
  }
});

/* =====================================================================
   Geolocalización · PR 3, etapa 3.1

   Dos anomalías distintas, como definió Nico el 9 de septiembre:
     · pendiente de geolocalización → Lynx no sabe dónde va el paquete;
     · CP no catalogado             → sabe dónde va, falta la fila en el
                                      catálogo geográfico.
   Ninguna frena la operación: el paquete se estantea y sale a reparto igual.
   Las pantallas de depósito piden warehouse_access, nunca el rol.
   ===================================================================== */

function geoFail(res, err) {
  if (err instanceof geo.GeoError) return res.status(err.statusCode).json({ ok: false, error: err.message });
  console.error("❌ /v2/deliveries geo", err);
  return res.status(500).json({ ok: false, error: "Error resolviendo la geolocalización" });
}

// Ejecuta fn(client) en una transacción y responde con el resultado.
async function geoTx(res, fn) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    client.release();
    client = null;
    return res.status(200).json({ ok: true, ...out });
  } catch (err) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    return geoFail(res, err);
  }
}

// Bandeja de pendientes de geolocalización.
router.get("/geo/pending", can("deposito.ubicaciones"), async (req, res) => {
  try {
    res.json({ ok: true, deliveries: await geo.listPending(pool, { limit: req.query.limit }) });
  } catch (err) { geoFail(res, err); }
});

// Códigos postales que faltan en el catálogo, con cuántos envíos arrastra cada
// uno. No son pendientes de geolocalización: es la otra lista.
router.get("/geo/unknown-postal", can("deposito.ubicaciones"), async (_req, res) => {
  try {
    res.json({ ok: true, postal_codes: await geo.listUnknownPostalCodes(pool) });
  } catch (err) { geoFail(res, err); }
});

// Agrega un código al catálogo geográfico. No toca tarifas ni cobertura Flex:
// eso lo carga quien define tarifas, después de cruzar con Mercado Libre.
router.post("/geo/postal-codes", can("deposito.ubicaciones"), (req, res) =>
  geoTx(res, async (client) => ({ code: await geo.addPostalCode(client, req.body?.code) }))
);

// Búsqueda asistida de direcciones para la herramienta de resolución manual.
// Devuelve candidatos ya normalizados al contrato de Lynx (geocodeService),
// nunca la respuesta cruda del proveedor. El geocoder propone; confirmar es
// una acción aparte del operador (PUT /:id/geo).
// También lo usa Recorridos para ubicar el inicio o el fin de un reparto.
router.get("/geo/search", can("deposito.ubicaciones", "recorridos.gestionar", "tiendas.gestionar", "depositos.gestionar"), async (req, res) => {
  try {
    const candidates = await geocode.searchAddress({
      direccion: req.query.direccion,
      codigoPostal: req.query.codigo_postal,
      localidad: req.query.localidad,
      provincia: req.query.provincia,
    });
    res.json({ ok: true, candidates });
  } catch (err) {
    if (err instanceof geocode.GeocodeError) return res.status(err.statusCode).json({ ok: false, error: err.message });
    console.error("❌ /v2/deliveries/geo/search", err);
    res.status(500).json({ ok: false, error: "Error buscando la dirección" });
  }
});

// Procesamiento masivo, paso 1: geocodifica los pendientes (hasta un límite)
// y devuelve un preview con el conteo por confianza (misma
// evaluateGeocodeCandidate() que la resolución individual). NO escribe nada
// en la base — el preview queda guardado en memoria bajo un previewId para
// que /geo/batch/confirm lo aplique sin volver a geocodificar.
router.post("/geo/batch/preview", can("deposito.ubicaciones"), async (req, res) => {
  try {
    const out = await batchGeo.runPreview(pool, { limit: req.body?.limit, actor: req.user.username });
    res.json({ ok: true, ...out });
  } catch (err) {
    if (err instanceof geocode.GeocodeError) return res.status(err.statusCode).json({ ok: false, error: err.message });
    console.error("❌ /v2/deliveries/geo/batch/preview", err);
    res.status(500).json({ ok: false, error: "Error evaluando los pendientes" });
  }
});

// Procesamiento masivo, paso 2: confirma EXCLUSIVAMENTE los candidatos de
// confianza alta (🟢) de un preview ya evaluado — nunca vuelve a consultar
// al geocoder. Cada envío se re-verifica pending justo antes de escribirlo
// (SELECT ... FOR UPDATE dentro de su propia transacción corta), así que si
// otro operador ya lo resolvió a mano entre el preview y esta confirmación,
// se saltea sin pisar nada y queda reportado aparte.
router.post("/geo/batch/confirm", can("deposito.ubicaciones"), async (req, res) => {
  try {
    const out = await batchGeo.runConfirm(pool, {
      previewId: req.body?.preview_id, deliveryIds: req.body?.delivery_ids, actor: req.user.username,
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    if (err instanceof geocode.GeocodeError) return res.status(err.statusCode).json({ ok: false, error: err.message });
    console.error("❌ /v2/deliveries/geo/batch/confirm", err);
    res.status(500).json({ ok: false, error: "Error confirmando el lote" });
  }
});

// Resolución manual desde la bandeja: pin en el mapa, confirmado desde Lynx.
// confirmed_postal_code es opcional y nunca pisa codigo_postal (el original
// tal cual llegó) — ver Fase 2. Si el envío ya está estanteado, se informa
// (nunca se mueve solo) si la nueva ubicación lo deja "fuera de lugar".
// Logística inversa (B2): coordinación pide que el chofer traiga algo de
// vuelta. GET: la solicitud, lo que declaró el chofer, lo que recibió el
// picker y el historial de cambios. PUT { kind: CAMBIO|RECUPERO|VA_Y_VUELVE|OTRO|null, note? }:
// marca, cambia o quita (kind null). Idempotente; 409 si ya se recibió.
const coordination = can("envios.devoluciones");
const reverseFail = (res, err) => http.sendError(res, err, { where: "/v2/deliveries/:id/reverse-logistics", message: "Error en la logística inversa", fields: ["code"] });
router.get("/:id/reverse-logistics", coordination, async (req, res) => {
  const id = http.parseId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "id inválido" });
  try {
    return res.json({ ok: true, ...(await reverse.detail(pool, id)) });
  } catch (err) {
    return reverseFail(res, err);
  }
});
router.put("/:id/reverse-logistics", coordination, async (req, res) => {
  const id = http.parseId(req.params.id);
  if (!id) return res.status(400).json({ ok: false, error: "id inválido" });
  try {
    const out = await http.withTransaction(pool, (client) =>
      reverse.setReverse(client, id, { kind: req.body?.kind, note: req.body?.note }, { actor: req.user.username }));
    return res.json({ ok: true, ...out });
  } catch (err) {
    return reverseFail(res, err);
  }
});

router.put("/:id/geo", can("deposito.ubicaciones"), (req, res) =>
  geoTx(res, async (client) => {
    const b = req.body ?? {};
    const out = await geo.resolveManually(client, req.params.id, {
      latitude: b.latitude, longitude: b.longitude, confirmed_postal_code: b.confirmed_postal_code, actor: req.user.username,
    });
    const shelf = await shelves.reclassifyIfShelved(client, req.params.id);
    return { geo: out, shelf };
  })
);

// Reconsulta el ESTADO del shipment a Mercado Libre (bandeja Flex). Lynx no
// escribe estados en ML: si sigue sin «En camino», se regulariza en Envíos
// Flex y esta misma reconsulta lo trae después.
router.post("/:id/ml-refresh", can("deposito.ubicaciones"), async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT tracking, usuario_ml_id FROM public.deliveries WHERE id = $1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ ok: false, error: "El envío no existe" });
    if (!rows[0].tracking || !rows[0].usuario_ml_id) return res.status(409).json({ ok: false, error: "El envío no viene de Mercado Libre" });
    const { updateDeliveryMLStatus } = require("../../utils/mercadolibre");
    const out = await updateDeliveryMLStatus(rows[0].usuario_ml_id, rows[0].tracking);
    res.json({ ok: true, status_ml: out?.rawStatus ?? null, status: out?.estadoInt ?? null, substatus_ml: out?.substatusRaw ?? null, substatus: out?.substatusInt ?? null });
  } catch (err) { geoFail(res, err); }
});

// Reconsulta a Mercado Libre con el token del vendedor: si la dirección dejó
// de venir protegida, el envío se resuelve solo. Lynx solo lee. Se consulta
// sin transacción y la transacción es solo para guardar lo que vino.
router.post("/:id/geo/ml-refresh", can("deposito.ubicaciones"), async (req, res) => {
  let f;
  try {
    f = await geo.fetchMlAddress(pool, req.params.id);
  } catch (err) {
    return geoFail(res, err);
  }
  if (!f.address) return res.status(200).json({ ok: true, geo: f.result });
  return geoTx(res, async (client) => ({ geo: await geo.applyMlAddress(client, req.params.id, f.address, { actor: req.user.username }) }));
});

/* ------------------------------------------------------------------
 * ETIQUETA PROPIA DEL BULTO
 * ------------------------------------------------------------------
 * Los envios que no vienen de Mercado Libre no traen etiqueta, y sin etiqueta
 * no hay QR que escanear en la planta. Esta es la puerta del VENDEDOR: pide la
 * etiqueta de SU envio y la imprime cuando prepara el paquete. La otra puerta
 * (imprimirla nosotros al recibir el bulto) vive en /v2/warehouse.
 *
 * El codigo se genera una sola vez y despues es siempre el mismo: reimprimir
 * una etiqueta rota no puede darle al bulto una segunda identidad.
 */
async function labelForRequest(req) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT store_id::int AS store_id FROM public.deliveries WHERE id = $1`, [req.params.id]
    );
    if (!rows.length) return { status: 404, body: { ok: false, error: `El envio ${req.params.id} no existe` } };

    // Un vendedor solo etiqueta lo suyo; el admin, cualquier cosa.
    if (req.user.rol === "SELLER") {
      const propio = rows[0].store_id && await sellerOwnsStore(client, req.user.id, rows[0].store_id);
      if (!propio) return { status: 403, body: { ok: false, error: "Ese envio no es de tu tienda" } };
    }
    const label = await labels.labelFor(client, req.params.id);
    // Etapa C: la primera etiqueta que pide el vendedor deja el envío «en
    // preparación». El admin no marca: imprime en nombre de la tienda o
    // revisa, y para eso está la impresión masiva.
    if (req.user.rol === "SELLER") await labels.markFirstRequest(client, label.delivery_id);
    return { status: 200, body: { ok: true, label } };
  } catch (err) {
    return { status: err.statusCode ?? 500, body: { ok: false, error: err.message } };
  } finally {
    client.release();
  }
}

router.post("/:id/label", allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.cargar", "deposito.ver"), async (req, res) => {
  const r = await labelForRequest(req);
  return res.status(r.status).json(r.body);
});

// El SVG servido aparte para mandarlo directo a imprimir desde el navegador.
// ?bulto=N (1-based, opcional) elige cuál de los N bultos del Delivery se
// sirve -- sin el parámetro se sirve el bulto 1, idéntico al único SVG que
// devolvía este endpoint antes de que existiera cantidad_bultos.
router.get("/:id/label.svg", allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.cargar", "deposito.ver"), async (req, res) => {
  const r = await labelForRequest(req);
  if (r.status !== 200) return res.status(r.status).json(r.body);
  const svgs = r.body.label.svgs ?? [r.body.label.svg];
  const bulto = Math.min(Math.max(Number(req.query.bulto) || 1, 1), svgs.length);
  res.type("image/svg+xml").send(svgs[bulto - 1]);
});

/* ------------------------------------------------------------------
 * SEGUIMIENTO PÚBLICO Y ETIQUETA DE UN ENVÍO NATIVO (WebApp)
 * ------------------------------------------------------------------
 * Ver trackingLinkService.js. Los dos GET no escriben nada (ni token, ni
 * código, ni estado); el POST es la única escritura, explícita e
 * idempotente, y nunca regenera un token. Solo envíos nativos de Lynx.
 */
function sendTrackingError(res, err, where) {
  if (err instanceof trackingLink.TrackingLinkError) {
    return res.status(err.statusCode).json({ ok: false, code: err.code, error: err.message });
  }
  console.error(`❌ ${where}:`, err.message);
  return res.status(500).json({ ok: false, error: "No se pudo obtener el seguimiento del envío" });
}

const trackingView = [allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.ver", "envios.cargar", "deposito.ver")];

router.get("/:id/tracking", ...trackingView, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, tracking: await trackingLink.getTrackingInfo(pool, req.params.id, req.user) });
  } catch (err) {
    return sendTrackingError(res, err, "GET /v2/deliveries/:id/tracking");
  }
});

router.post("/:id/tracking", allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.cargar", "envios.editar"), async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, tracking: await trackingLink.enableTracking(pool, req.params.id, req.user) });
  } catch (err) {
    return sendTrackingError(res, err, "POST /v2/deliveries/:id/tracking");
  }
});

router.get("/:id/label/preview", ...trackingView, async (req, res) => {
  try {
    return res.json({ ok: true, label: await trackingLink.getLabelPreview(pool, req.params.id, req.user) });
  } catch (err) {
    return sendTrackingError(res, err, "GET /v2/deliveries/:id/label/preview");
  }
});

module.exports = router;
