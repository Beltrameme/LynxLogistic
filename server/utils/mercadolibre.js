// Mercado Libre: vinculación OAuth + alta y actualización de envíos.
//
// Piezas (todas bajo utils/ml/):
//   client.js        mlRequest (HTTP, reintentos, errores)
//   tokens.js        validToken / refreshToken
//   shipmentData.js  mapeo del JSON de ML -> public.delivery_ml_data
//   orderSync.js     lista de órdenes desde el cursor (la usa el poller)
// Este archivo conserva las exportaciones de siempre para no tocar a los
// que lo importan (delivery, warehouse, claim, resolveScan, geoService, poller).

const express = require("express");
const crypto = require("crypto");
require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { allowRoles, sellerOwnsAccount } = require("../auth/roles");
const { hasAny } = require("../auth/permissions");
const { NotifyAdminsByProfile } = require("./notify");
const ops = require("../current/delivery/opsService");
// Fase 5 (Webhooks salientes): status_ml cambia acá, en SU PROPIA
// transacción, ANTES de llamar a reconcileFromProvider() más abajo --
// reconcileFromProvider solo actúa (e encola) si el estado es terminal
// (delivered/cancelled); un status_ml no terminal (p.ej. "not_delivered",
// que attempt.js SÍ interpreta como evidencia de intento real) puede
// cambiar public_status sin que reconcileFromProvider haga nada. Se encola
// acá, en la misma transacción que escribe status_ml, para no depender de
// esa otra llamada.
const { enqueueWebhookRecompute } = require("../current/delivery/webhookQueue");
const geo = require("../current/delivery/geoService");
const turbo = require("../current/turbo/dispatchWithPool");

const { ML_API, mlRequest, notAuthenticated, bearer, nowS } = require("./ml/client");
const { validToken, refreshToken } = require("./ml/tokens");
const { mapMlData, saveMlData, hasOrder, fetchOrder } = require("./ml/shipmentData");
const { syncClient, commitPollCursor } = require("./ml/orderSync");
const { mapStatus, mapSubstatus, rawSubstatus } = require("./ml/statusMap");

const router = express.Router();
const ALREADY_IN_SYSTEM = "order already in system";

// Corre `fn(client)` dentro de una transacción y siempre devuelve la conexión.
async function inTransaction(fn) {
  const client = await pool.connect();
  let open = false;
  let broken = false;
  try {
    await client.query("BEGIN");
    open = true;
    const out = await fn(client);
    if (open) { await client.query("COMMIT"); open = false; }
    return out;
  } catch (err) {
    if (open) { try { await client.query("ROLLBACK"); } catch (_) { broken = true; } }
    throw err;
  } finally {
    client.release(broken); // true = destruir la conexión en vez de reciclarla
  }
}

const fail = (statusCode, message, body) => Object.assign(new Error(message), { statusCode, ...(body && { body }) });

/* ------------------------------------------------------------------ */
/* OAuth                                                               */
/* ------------------------------------------------------------------ */

const authUrl = (state) => {
  const base = `https://auth.mercadolibre.com.ar/authorization?response_type=code&client_id=${process.env.ML_CLIENT_ID}&redirect_uri=${encodeURIComponent(process.env.ML_REDIRECT_URI)}`;
  return state ? `${base}&state=${encodeURIComponent(state)}` : base;
};

router.get("", (req, res) => res.redirect(authUrl()));

// El `state` que viaja a Mercado Libre es un token aleatorio de un solo uso,
// guardado con la cuenta, quién lo pidió y un vencimiento (LYNX-OAUTH-01).
// Antes era el base64 de {accountId} y /link no pedía sesión: cualquiera
// armaba el de la cuenta de otra tienda y le colgaba su usuario de ML (y con
// auto_entry, sus ventas como envíos de esa tienda).
// Dura días y no minutos porque el panel lo copia para mandárselo al cliente
// (WhatsApp, mail) y el cliente lo abre cuando puede. Con 10 minutos los
// links llegaban vencidos. Lo que lo protege es que no se puede adivinar y
// sirve una sola vez; el vencimiento acota cuánto vive uno que nadie usó.
const OAUTH_STATE_DAYS = 7;

// Este router se monta sin verifyToken (el callback llega desde ML, sin
// sesión de Lynx), así que /link la pide acá.
router.post("/link", verifyToken, allowRoles("ADMIN", "SELLER"), async (req, res) => {
  const accountId = Number(req.body?.id);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    return res.status(400).json({ ok: false, error: "Falta la cuenta a vincular" });
  }
  try {
    if (req.user.rol === "ADMIN") {
      if (!(await hasAny(req.user, "tiendas.credenciales"))) {
        return res.status(403).json({ ok: false, error: "Permiso 'tiendas.credenciales' requerido" });
      }
    } else if (!(await sellerOwnsAccount(pool, req.user.id, accountId))) {
      return res.status(403).json({ ok: false, error: "Esa account no es tuya" });
    }
    const { rows } = await pool.query(`SELECT 1 FROM public.account_data WHERE id = $1`, [accountId]);
    if (!rows.length) return res.status(404).json({ ok: false, error: "La account no existe" });

    const state = crypto.randomBytes(32).toString("hex");
    await pool.query(`DELETE FROM public.ml_oauth_states WHERE expires_at < NOW() - INTERVAL '1 day'`);
    await pool.query(
      `INSERT INTO public.ml_oauth_states (token, account_id, user_id, expires_at)
       VALUES ($1, $2, $3, NOW() + $4 * INTERVAL '1 day')`,
      [state, accountId, req.user.id, OAUTH_STATE_DAYS]
    );
    return res.status(200).json({ ok: true, url: authUrl(state) });
  } catch (error) {
    console.error("Error armando el link de Mercado Libre:", error);
    return res.status(500).json({ ok: false, error: "No se pudo generar el link de Mercado Libre" });
  }
});

// Consume el `state` en una sola sentencia: existe, no venció y nadie lo
// usó. Con dos callbacks del mismo state gana uno; el otro recibe null.
async function claimOAuthState(db, state) {
  if (!state || typeof state !== "string") return null;
  const { rows } = await db.query(
    `UPDATE public.ml_oauth_states SET used_at = NOW()
      WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()
      RETURNING account_id::int AS account_id`,
    [state]
  );
  return rows[0]?.account_id ?? null;
}

router.get("/callback", async (req, res) => {
  const code = req.query.code;
  if (!code) return res.status(400).json({ error: "Authorization code not found" });

  // Sin cuenta de destino no hay nada que vincular. Se valida ANTES de gastar
  // el código de autorización (es de un solo uso). El state queda usado
  // aunque después falle el canje: para reintentar se pide otro link.
  let accountId;
  try {
    accountId = await claimOAuthState(pool, req.query.state);
  } catch (error) {
    console.error("Error validando el state de Mercado Libre:", error);
    return res.status(500).json({ error: "Authentication failed" });
  }
  if (!accountId) return res.status(400).json({ error: "Invalid, expired or already used state" });

  try {
    const token = await mlRequest(`${ML_API}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: process.env.ML_CLIENT_ID,
        client_secret: process.env.ML_CLIENT_SECRET,
        code,
        redirect_uri: process.env.ML_REDIRECT_URI,
      }),
      retries: 0,
    });
    const mlUser = await mlRequest(`${ML_API}/users/${token.user_id}`, { headers: bearer(token.access_token) });

    const linked = await inTransaction(async (client) => {
      // Un usuario de ML se vincula a UNA cuenta. Volver a autorizar la misma
      // cuenta renueva sus tokens; vincularlo a otra se rechaza sin pisar nada.
      const upsert = await client.query(
        `INSERT INTO public.mercado_token(account_id, user_id, access_token, refresh_token, expires_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id) DO UPDATE
            SET access_token = EXCLUDED.access_token,
                refresh_token = EXCLUDED.refresh_token,
                expires_at = EXCLUDED.expires_at
          WHERE public.mercado_token.account_id = EXCLUDED.account_id
         RETURNING id`,
        [accountId, token.user_id, token.access_token, token.refresh_token, nowS() + token.expires_in]
      );
      if (!upsert.rows.length) return false;
      await client.query(
        `UPDATE public.account_data
            SET ml_user_id = $1, display_name = $4, provider = $2, updated_at = NOW()
          WHERE id = $3`,
        [token.user_id, "Mercadolibre", accountId, mlUser.nickname]
      );
      return true;
    });

    if (!linked) return res.status(400).json({ error: "Cuenta ya vinculada" });
    return res.redirect("https://wynflex.com.ar/");
  } catch (error) {
    if (error.code === "23505") {
      console.error(error.message);
      return res.status(400).json({ error: "Cuenta ya vinculada" });
    }
    console.error("Error during OAuth flow:", error);
    return res.status(500).json({ error: "Authentication failed", details: error.message });
  }
});

/* ------------------------------------------------------------------ */
/* Alta de envíos                                                      */
/* ------------------------------------------------------------------ */

function alreadyInSystem() {
  return fail(400, ALREADY_IN_SYSTEM, { error: ALREADY_IN_SYSTEM });
}

// «Ya estaba» no es una falla: el poller mira con solapamiento y lo vuelve a
// ver, y el escáner puede llegar después.
function isBenignSaveError(err) {
  return err?.statusCode === 400 && (err?.body?.error === ALREADY_IN_SYSTEM || err?.message === ALREADY_IN_SYSTEM);
}

// ¿Ya hay un Delivery para este envío de ML? Por deliveries.tracking (entró
// por OAuth) o por referencia externa (entró por otro camino, p. ej. LightData).
async function findExistingDelivery(db, tracking) {
  const byTracking = await db.query("SELECT id FROM public.deliveries WHERE tracking = $1", [tracking]);
  if (byTracking.rows.length) return { id: byTracking.rows[0].id, via: "tracking" };
  try {
    const byRef = await db.query(
      `SELECT delivery_id::int AS id FROM public.delivery_external_refs
        WHERE provider = 'mercadolibre' AND external_id = $1 LIMIT 1`,
      [String(tracking)]
    );
    if (byRef.rows.length) return { id: byRef.rows[0].id, via: "ref" };
  } catch (e) {
    if (e.code !== "42P01") throw e; // la tabla de referencias todavía no existe en este ambiente
  }
  return null;
}

// Cuenta, tienda del vendedor y token, en una sola consulta. Un error acá es
// de configuración y sale con un mensaje que dice cuál es.
async function loadAccountContext(userId) {
  const { rows } = await pool.query(
    `SELECT mt.account_id, ad.id AS ad_id, ad.display_name, ad.provider, ad.auto_entry,
            (SELECT store_id FROM public.store_has_accounts WHERE account_id = mt.account_id ORDER BY id LIMIT 1) AS store_id
       FROM public.mercado_token mt
       LEFT JOIN public.account_data ad ON ad.id = mt.account_id
      WHERE mt.user_id = $1`,
    [userId]
  );
  const row = rows[0];
  if (!row) throw notAuthenticated(userId);
  if (!row.ad_id) throw fail(409, `La cuenta ${row.account_id} del usuario de ML ${userId} no existe`);
  if (!row.store_id) throw fail(409, `La cuenta ${row.account_id} (usuario de ML ${userId}) no está asociada a ninguna tienda`);
  return {
    userData: { id: row.ad_id, display_name: row.display_name, provider: row.provider, auto_entry: row.auto_entry },
    storeId: row.store_id,
  };
}

// source: "manual" | "scanner" (alta a pedido) · "poller" (ciclo automático) ·
// "recovery" (rescate desde LightData). El poller y el rescate solo traen Flex.
async function saveDelivery(userId, shippingId, source = "manual") {
  if (!userId) throw fail(400, "userId is required");
  if (!shippingId) throw fail(400, "shippingId is required");
  const tracking = String(shippingId);

  // Chequeo barato antes de llamar a ML (con el solapamiento del poller, la
  // mayoría de lo que llega ya está).
  const existing = await findExistingDelivery(pool, tracking);
  if (existing) {
    if (existing.via === "tracking") throw alreadyInSystem();
    return { skipped: true, reason: "duplicate tracking", delivery: existing.id };
  }

  const { access_token } = await validToken(userId);
  const { userData, storeId } = await loadAccountContext(userId);
  const shipment = await mlRequest(`${ML_API}/shipments/${shippingId}`, { headers: bearer(access_token) });

  const isFlex = shipment.logistic_type === "self_service";
  if ((source === "poller" || source === "recovery") && !isFlex) {
    console.log(`[saveDelivery] Skipping non-flex delivery ${shippingId} (logistic_type: ${shipment.logistic_type})`);
    return { skipped: true, reason: "non-flex" };
  }

  const order = await fetchOrder(access_token, shipment.order_id);
  const isTurbo = Array.isArray(shipment.tags) && shipment.tags.includes("turbo");
  const receiver = shipment.receiver_address ?? {}; // protegida: puede venir incompleta

  const saved = await insertDelivery({
    userId, tracking, shipment, order, receiver, isTurbo, userData, storeId,
    method: userData.auto_entry ? "Automatico" : "Manual",
    shipmentType: isFlex ? "flex" : "otro",
  });
  if (saved.skipped) return saved;

  if (isTurbo) await notifyTurbo({ saved, userData, receiver });
  return { success: true, delivery: saved.deliveryId, status: saved.statusId, financials: saved.financialId };
}

const asJson = (v) => JSON.stringify(Array.isArray(v) ? v : []);

// Transacción del alta. Toma el mismo lock por tracking que usa
// importExternalDelivery (LightData) y vuelve a mirar si ya existe una vez
// adentro: así poller, escáner y LightData no crean dos Deliveries del mismo envío.
async function insertDelivery(ctx) {
  const { userId, tracking, shipment, order, receiver, isTurbo, method, shipmentType, userData, storeId } = ctx;
  const ml = mapMlData(shipment, order);

  return inTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`ext:mercadolibre:${tracking}`]);
    const again = await findExistingDelivery(client, tracking);
    if (again) return { skipped: true, reason: "duplicate tracking", delivery: again.id };

    // La dirección protegida llega sin coordenadas (o en 0) y con el CP
    // enmascarado: deja el envío «pendiente» de geolocalización, no lo frena.
    const geoFields = geo.geoFieldsFor(
      {
        codigo_postal: receiver.zip_code,
        direccion: receiver.address_line,
        delivery_latitude: receiver.latitude,
        delivery_longitude: receiver.longitude,
      },
      { source: "ml", actor: "mercadolibre" }
    );

    const delivery = await client.query(
      `INSERT INTO public.deliveries
        (account_id, store_id, id_venta_ml, usuario_ml_id, method, nombre_fantasia,
         nombre_destinatario, telefono_destinatario, comentario_destino, direccion, codigo_postal,
         localidad, provincia, origen, delivery_latitude, delivery_longitude,
         tipo_envio, is_turbo, cantidad_bultos, peso, dimensions, tracking, postal_code_norm, ml_created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
       ON CONFLICT ON CONSTRAINT deliveries_tracking_key DO NOTHING
       RETURNING id`,
      [
        userData.id, storeId, shipment.order_id, userId, method, userData.display_name,
        receiver.receiver_name ?? null,
        ml.receiver_phone,
        receiver.comment ?? null,
        receiver.address_line ?? null,
        receiver.zip_code ?? null,
        receiver.municipality?.name ?? null,
        receiver.city?.name ?? null,
        userData.provider,
        receiver.latitude ?? null,
        receiver.longitude ?? null,
        shipmentType, isTurbo,
        ml.items_quantity ?? 1,
        ml.weight, ml.dimensions,
        shipment.id, geoFields.postal_code_norm, shipment.date_created ?? null,
      ]
    );
    if (!delivery.rows.length) return { skipped: true, reason: "duplicate tracking" };
    const deliveryId = delivery.rows[0].id;

    const status = await client.query(
      `INSERT INTO public.delivery_status
         (delivery_id, status, updated_by, fecha_wynflex, substatus, substatus_history, status_history, status_ml,
          geo_status, geo_source, geo_resolved_at, geo_resolved_by, substatus_ml)
       VALUES ($1,$2,$3,NOW(),$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [deliveryId, "Entered", "System", mapSubstatus(shipment.status, shipment.substatus), asJson(shipment.substatus_history), asJson(shipment.status_history),
       shipment.status ?? null, geoFields.geo_status, geoFields.geo_source, geoFields.geo_resolved_at, geoFields.geo_resolved_by,
       rawSubstatus(shipment.substatus)]
    );
    const financial = await client.query(
      `INSERT INTO public.delivery_financials (delivery_id) VALUES ($1) RETURNING id`,
      [deliveryId]
    );
    await saveMlData(client, deliveryId, shipment, order);

    let storeAddress = null;
    if (isTurbo) {
      const s = await client.query(`SELECT direccion, codigo_postal FROM public.store_data WHERE id = $1`, [storeId]);
      storeAddress = s.rows[0] ?? null;
    }
    return { deliveryId, statusId: status.rows[0].id, financialId: financial.rows[0].id, storeAddress };
  });
}

// Turbo automático: el envío se convierte en un recorrido TURBO y se ofrece a
// los choferes habilitados más cercanos. Si no se puede (fuera de franja,
// fuera de radio, tienda sin ubicación, apagado), el aviso a coordinadores
// lleva el motivo y lo arman a mano. Corre DESPUÉS del COMMIT: ninguna falla
// de acá se propaga como falla del alta.
async function notifyTurbo({ saved, userData, receiver }) {
  const deliveryId = saved.deliveryId;
  let auto;
  try {
    auto = await turbo.dispatchWithPool(pool, { deliveryId });
  } catch (e) {
    console.error("Turbo auto-dispatch error:", e);
    auto = { dispatched: false, skipped: "ERROR", error: e?.message ?? String(e) };
  }
  const ok = !!auto?.dispatched;
  const message = {
    type: "ALERTA",
    recipient: "ADMIN",
    title: ok ? "Turbo en oferta" : "Nuevo Turbo ingresado",
    body: ok
      ? `Entró un Turbo de ${userData.display_name}: recorrido #${auto.route.id} ofrecido a ${auto.offers.length} chofer(es)`
      : `Entró un envío Turbo de ${userData.display_name}${auto?.skipped ? ` (sin despacho automático: ${auto.skipped})` : ""}`,
    data: {
      deliveryId,
      tienda: userData.display_name,
      tienda_direccion: saved.storeAddress?.direccion ?? null,
      tienda_cp: saved.storeAddress?.codigo_postal ?? null,
      nombre_destino: receiver.receiver_name ?? null,
      direccion: receiver.address_line ?? null,
      CP: receiver.zip_code ?? null,
      routeId: ok ? auto.route.id : null,
      reason: ok ? null : (auto?.skipped ?? "ERROR"),
      offers: ok ? auto.offers.length : 0,
    },
  };
  try {
    // Turbo es del Coordinador; Admin Total también lo recibe.
    await NotifyAdminsByProfile(["COORDINADOR", "ADMIN_TOTAL"], message, { permissions: ["turbo.despachar"] });
  } catch (e) {
    console.error("Turbo notify error:", e);
  }
}

/* ------------------------------------------------------------------ */
/* Actualización de estado                                             */
/* ------------------------------------------------------------------ */

// Trae el envío de ML y actualiza estado + datos de ML (promesa, demoras,
// última actualización, crudos...). Si todavía no tenemos la orden de este
// envío (envíos anteriores a delivery_ml_data), la pide una vez.
async function updateDeliveryMLStatus(mlUserId, shipmentId) {
  const { access_token } = await validToken(mlUserId);
  const shipment = await mlRequest(`${ML_API}/shipments/${shipmentId}`, { headers: bearer(access_token) });
  const rawStatus = shipment?.status;
  if (!rawStatus) {
    console.warn(`[poller-status] Shipment ${shipmentId} sin estado`);
    return null;
  }
  const estadoInt = mapStatus(rawStatus);
  const substatusInt = mapSubstatus(rawStatus, shipment.substatus);
  const substatusRaw = rawSubstatus(shipment.substatus);
  const result = { shipmentId, estadoInt, rawStatus, substatusInt, substatusRaw };

  const found = await pool.query(`SELECT id FROM public.deliveries WHERE tracking = $1`, [shipmentId]);
  const deliveryId = found.rows[0]?.id;
  if (!deliveryId) return result;

  const order = (await hasOrder(pool, deliveryId)) ? null : await fetchOrder(access_token, shipment.order_id);
  const mapped = mapMlData(shipment, order);

  await inTransaction(async (client) => {
    await client.query(
      `UPDATE public.delivery_status
          SET status = $2, substatus = $3, substatus_history = $4, status_history = $5,
              updated_at = NOW(), updated_by = $6, status_ml = $7, substatus_ml = $8
        WHERE delivery_id = $1`,
      [deliveryId, estadoInt, substatusInt, asJson(shipment.substatus_history), asJson(shipment.status_history), "MercadoLibre", rawStatus, substatusRaw]
    );
    await saveMlData(client, deliveryId, shipment, order);
    // Completa teléfono, peso y dimensiones si el alta no los trajo; nunca pisa
    // un valor ya cargado.
    await client.query(
      `UPDATE public.deliveries
          SET telefono_destinatario = COALESCE(telefono_destinatario, $2),
              peso = COALESCE(peso, $3),
              dimensions = COALESCE(dimensions, $4)
        WHERE id = $1`,
      [deliveryId, mapped.receiver_phone, mapped.weight, mapped.dimensions]
    );
    await enqueueWebhookRecompute(client, deliveryId);
  });

  // Ciclo operativo de Lynx: solo delivered/cancelled lo cierran solos
  // (evento 'system'). Nunca rompe el poller.
  try {
    await ops.reconcileFromProvider(pool, deliveryId, rawStatus);
  } catch (e) {
    console.error("[poller-status] ops_status no conciliado:", e.message);
  }
  return result;
}

module.exports = {
  router, validToken, refreshToken, saveDelivery, syncClient, updateDeliveryMLStatus, claimOAuthState,
  commitPollCursor, isBenignSaveError, ALREADY_IN_SYSTEM,
};