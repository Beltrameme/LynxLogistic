// Seguimiento público y etiqueta de un envío NATIVO, vistos desde la WebApp
// (detalle de Envíos del panel y pantalla de etiquetas del vendedor).
//
// Reglas (Etapa A, "consolidar el circuito nativo"):
// - Consultar (getTrackingInfo, getLabelPreview) NUNCA escribe: ni token, ni
//   código, ni label_printed_at, ni estado. Una vista previa administrativa
//   no es una solicitud de etiqueta del vendedor.
// - Habilitar (enableTracking) es la única escritura, explícita e
//   idempotente: crea el código Lynx y el token SOLO si faltan. Nunca
//   regenera un token existente (eso sigue siendo exclusivo del integrador,
//   POST /v2/store/external/deliveries/:id/tracking/regenerate).
// - Solo envíos nativos (ver nativeDelivery.js). Uno de Mercado Libre o
//   LightData responde NOT_NATIVE aunque tenga un código LP.
// - Alcance: el ADMIN pasa por permisos (en la ruta); el SELLER solo ve
//   envíos de sus tiendas (sellerOwnsStore), mismo criterio que la etiqueta.
//   Los usuarios web no tienen alcance por Account: las Accounts existen
//   solo en los tokens de integración.
const { sellerOwnsStore } = require("../../auth/roles");
const { NATIVE_DELIVERY_SQL } = require("./nativeDelivery");
const { publicStatusOf } = require("./publicStatus");
const { isAttempted, lastDeliveryOutcomeSql } = require("./attempt");
const labels = require("./labelService");
const {
  buildTrackingUrl, isTrackingConfigured, getActiveTrackingToken, ensureTrackingToken,
} = require("./trackingToken");

class TrackingLinkError extends Error {
  constructor(message, statusCode, code) {
    super(message);
    this.name = "TrackingLinkError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function parseDeliveryId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw new TrackingLinkError("Id de envío inválido", 400, "INVALID_ID");
  return id;
}

async function loadRow(db, id) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, d.store_id::int AS store_id, d.method, d.lynx_code, d.external_reference,
            ds.ops_status, ds.label_printed_at, ds.status_ml,
            ${lastDeliveryOutcomeSql("d.id")} AS last_delivery_outcome,
            ${NATIVE_DELIVERY_SQL} AS is_native
       FROM public.deliveries d
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [id]
  );
  return rows[0] ?? null;
}

// Existe, es nativo y el usuario lo puede ver. El orden importa: un SELLER
// ajeno recibe 403 antes de saber si el envío es nativo o no.
async function loadAuthorized(db, rawId, user) {
  const id = parseDeliveryId(rawId);
  const row = await loadRow(db, id);
  if (!row) throw new TrackingLinkError("Envío inexistente", 404, "NOT_FOUND");
  if (user?.rol === "SELLER") {
    const propio = row.store_id != null && (await sellerOwnsStore(db, user.id, row.store_id));
    if (!propio) throw new TrackingLinkError("Ese envío no es de tu tienda", 403, "FORBIDDEN");
  }
  if (!row.is_native) {
    throw new TrackingLinkError(
      "El seguimiento y la etiqueta Lynx solo están disponibles para envíos nativos de Lynx",
      409,
      "NOT_NATIVE"
    );
  }
  return row;
}

function toInfo(row, token) {
  const attempted = isAttempted({ lastOutcome: row.last_delivery_outcome, statusMl: row.status_ml });
  return {
    delivery_id: row.id,
    store_id: row.store_id,
    origin: row.method === "external" ? "api" : "webapp",
    lynx_code: row.lynx_code ?? null,
    qr_payload: row.lynx_code ? labels.qrPayload(row.lynx_code) : null,
    qr_svg: row.lynx_code ? labels.qrSvg(row.lynx_code) : null,
    external_reference: row.external_reference ?? null,
    ops_status: row.ops_status ?? null,
    public_status: publicStatusOf(row.ops_status, row.label_printed_at, attempted),
    tracking_enabled: Boolean(token),
    tracking_configured: isTrackingConfigured(),
    tracking_url: buildTrackingUrl(token),
  };
}

// GET: solo lectura.
async function getTrackingInfo(db, rawId, user) {
  const row = await loadAuthorized(db, rawId, user);
  const token = await getActiveTrackingToken(db, row.id);
  return toInfo(row, token);
}

// POST: habilita el seguimiento de un nativo histórico. Idempotente: si ya
// tiene código y token, no escribe nada y devuelve lo mismo que el GET.
async function enableTracking(pool, rawId, user) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const row = await loadAuthorized(client, rawId, user);
    const before = await getActiveTrackingToken(client, row.id);
    const codeBefore = row.lynx_code;
    if (!codeBefore) row.lynx_code = await labels.ensureCode(client, row.id);
    const token = before ?? (await ensureTrackingToken(client, row.id));
    await client.query("COMMIT");
    return { ...toInfo(row, token), created: { lynx_code: !codeBefore, token: !before } };
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
}

// Vista previa / impresión / descarga desde la WebApp: la etiqueta con su
// código YA existente. Si el nativo todavía no tiene código, responde 409 en
// vez de generarlo (generarlo es enableTracking, explícito). Con el código
// presente, labelFor() -> ensureCode() solo lee.
async function getLabelPreview(db, rawId, user) {
  const row = await loadAuthorized(db, rawId, user);
  if (!row.lynx_code) {
    throw new TrackingLinkError("El envío todavía no tiene código Lynx. Habilitá el seguimiento primero.", 409, "NO_CODE");
  }
  return labels.labelFor(db, row.id);
}

module.exports = { TrackingLinkError, getTrackingInfo, enableTracking, getLabelPreview };
