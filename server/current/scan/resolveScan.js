// Resolvedor único de escaneo: del texto crudo que leyó la cámara (o que
// tipeó el operador) al Delivery de Current. Lo usan todas las instancias que
// escanean un bulto (recepción, cambio de estantería, escaneo del chofer, QR
// de estantería, colecta), así ML, LightData y la etiqueta de Lynx terminan
// siempre en el mismo Delivery y se operan igual.
//
// Orden de prueba:
//   1. QR de estantería          -> { kind: 'shelf' } (el caller decide)
//   2. etiqueta de Lynx (LP…)     -> por deliveries.lynx_code (dígito verificador)
//   3. proveedores registrados    -> hoy LightData ({did}, o «LD:1600274» tipeado)
//   4. QR de Mercado Libre        -> por tracking, o por referencia externa
//   5. número de tracking tipeado
//
// Lo de LightData NO vive acá: el adaptador (integrations/lightdata) se
// registra con registerScanProvider(), así ese directorio se sigue pudiendo
// borrar entero cuando Lynx deje LightData.
//
// Lo que habla con Mercado Libre o con LightData (alta, estado) corre con su
// propia conexión: el resolvedor se llama ANTES de abrir la transacción de la
// operación, igual que hacía /receive.

const labels = require("../delivery/labelService");
const labelQr = require("../delivery/labelQrService");
const shelves = require("../warehouse/shelfService");
const refs = require("../integrations/externalRefs");

class ScanError extends Error {
  constructor(message, statusCode = 400, code = undefined) {
    super(message);
    this.name = "ScanError";
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

/* ---------- proveedores externos ---------- */

// Un proveedor sabe leer su etiqueta y traer el envío. Interfaz:
//   name                       'lightdata'
//   parse(raw)                 -> { externalId, foreign?, label? } | null
//   enabled()                  -> ¿se puede importar algo que Current no tenga?
//   disabledMessage            texto para cuando no está activado
//   importForScan(pool, p)     -> { deliveryId } o lanza un error con statusCode/code
//   importByMlTracking(pool, tracking) -> { deliveryId } (ML sin OAuth, opcional)
//   refreshStatus(pool, id)    copiar el estado del proveedor (opcional)
//   governs(pool, id)          ¿el estado de este Delivery lo dice el proveedor? (opcional)
const providers = [];

function registerScanProvider(p) {
  if (!p || !p.name || typeof p.parse !== "function") throw new Error("proveedor de escaneo inválido");
  const i = providers.findIndex((x) => x.name === p.name);
  if (i >= 0) providers[i] = p; else providers.push(p);
}

function providerNamed(name) { return providers.find((p) => p.name === name) ?? null; }

/* ---------- reglas puras ---------- */

// QR de la etiqueta de Mercado Libre: JSON con id / shipment_id / shipping_id
// (+ sender_id), query-string, o un número largo.
function parseMlQr(payload) {
  const s = String(payload ?? "").trim();
  if (!s) return null;
  if (s.startsWith("{")) {
    try {
      const j = JSON.parse(s);
      const id = j.id ?? j.shipment_id ?? j.shipping_id;
      if (id === undefined || id === null || !/^\d+$/.test(String(id))) return null;
      return { tracking: String(id), sender_id: j.sender_id != null ? String(j.sender_id) : null, hash_code: j.hash_code ?? null };
    } catch { return null; }
  }
  const qs = s.match(/(?:^|[?&])(?:id|shipment_id|shipping_id)=(\d+)/i);
  if (qs) {
    const sender = s.match(/(?:^|[?&])(?:sender_id|senderId)=(\d+)/i);
    return { tracking: qs[1], sender_id: sender ? sender[1] : null, hash_code: null };
  }
  if (/^\d{8,}$/.test(s)) return { tracking: s, sender_id: null, hash_code: null };
  return null;
}

// Qué es lo escaneado, sin tocar la base. Devuelve uno de:
//   { type:'shelf', token } · { type:'lynx', code } · { type:'lynx_typo' }
//   { type:'provider', provider, parsed } · { type:'ml', tracking, sender_id }
//   { type:'unknown' } · { type:'empty' }
// `tracking` (campo aparte del pedido) se acepta solo si son dígitos.
function classify(raw, { tracking = null } = {}) {
  const s = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!s) {
    const t = tracking === undefined || tracking === null ? "" : String(tracking).trim();
    if (/^\d+$/.test(t)) return { type: "ml", tracking: t, sender_id: null };
    return { type: "empty" };
  }
  const shelfToken = shelves.parseShelfQr(s);
  if (shelfToken) return { type: "shelf", token: shelfToken };
  const code = labels.parsePackageCode(s);
  if (code) return { type: "lynx", code };
  if (labels.looksLikePackageCode(s)) return { type: "lynx_typo" };
  for (const p of providers) {
    const parsed = p.parse(s);
    if (parsed) return { type: "provider", provider: p.name, parsed };
  }
  const ml = parseMlQr(s);
  if (ml) return { type: "ml", tracking: ml.tracking, sender_id: ml.sender_id };
  // Número corto tipeado (menos de 8 dígitos): el viejo «tracking» del panel.
  if (/^\d+$/.test(s)) return { type: "ml", tracking: s, sender_id: null };
  return { type: "unknown" };
}

const UNKNOWN_MESSAGE = "El código no se pudo leer: no es una etiqueta de Mercado Libre, ni de Lynx, ni de LightData, ni un tracking";

/* ---------- contra la base ---------- */

// ¿Hay token de Mercado Libre para este vendedor? (alta por OAuth)
async function hasMlTokenDefault(pool, mlUserId) {
  if (!mlUserId || !/^\d+$/.test(String(mlUserId))) return false;
  const { rows } = await pool.query(`SELECT 1 FROM public.mercado_token WHERE user_id = $1::bigint`, [String(mlUserId)]);
  return rows.length > 0;
}

async function byTracking(pool, tracking) {
  const { rows } = await pool.query(
    `SELECT id::int AS id FROM public.deliveries WHERE tracking = $1::bigint`, [tracking]
  );
  return rows[0]?.id ?? null;
}

// Resuelve el Delivery. Opciones:
//   tracking        campo «tracking» del pedido (compatibilidad del panel)
//   allowImport     traer de ML (con OAuth) o de LightData lo que Current no tiene
//   refreshStatus   consultar el estado al que gobierna el envío (ML o LightData)
//   allowShelf      devolver { kind:'shelf' } en vez de error si es una estantería
//   keepQr          guardar el texto del QR de ML leído (false = solo lectura, «Consultar»)
//   deps            { saveDelivery, updateDeliveryMLStatus, hasMlToken } (pruebas)
// Devuelve { kind:'delivery', deliveryId, via, ml:{statusUnreachable?} }
//       o  { kind:'shelf', token }.
async function resolveScan(pool, raw, opts = {}) {
  const { tracking = null, allowImport = true, refreshStatus = true, allowShelf = false, keepQr = true, deps = {} } = opts;
  const c = classify(raw, { tracking });
  const ml = {};

  if (c.type === "empty") throw new ScanError("Falta qr o tracking", 400, "EMPTY");
  if (c.type === "unknown") throw new ScanError(UNKNOWN_MESSAGE, 400, "UNKNOWN_FORMAT");
  if (c.type === "lynx_typo") {
    throw new ScanError("Esa etiqueta de Lynx esta mal escrita: revisá el código, no coincide el dígito verificador", 400, "LYNX_CHECK_DIGIT");
  }
  if (c.type === "shelf") {
    if (allowShelf) return { kind: "shelf", token: c.token };
    throw new ScanError("Eso es el QR de una estantería, no de un paquete", 400, "SHELF_QR");
  }

  let deliveryId = null;
  let via = null;

  if (c.type === "lynx") {
    const found = await labels.findByCode(pool, c.code);
    if (!found) throw new ScanError(`La etiqueta ${c.code} no corresponde a ningun envio`, 404, "NOT_FOUND");
    deliveryId = found.id;
    via = "lynx";
  } else if (c.type === "provider") {
    const p = providerNamed(c.provider);
    if (c.parsed.foreign) {
      throw new ScanError(c.parsed.foreignMessage ?? `Esta etiqueta de ${p.label ?? p.name} es de otra empresa, no de esta mensajería`, 400, "FOREIGN_LABEL");
    }
    deliveryId = await refs.findDeliveryByRefs(pool, [{ provider: p.name, externalId: c.parsed.externalId }]);
    via = p.name;
    if (!deliveryId) {
      // Sin importar (Consultar): que no esté es «no está en Lynx», no que la
      // lectura de ese proveedor esté apagada.
      if (!allowImport) throw new ScanError(`Esta etiqueta de ${p.label ?? p.name} no está en Lynx`, 404, "NOT_FOUND");
      if (!p.enabled()) {
        throw new ScanError(p.disabledMessage ?? `La lectura de etiquetas de ${p.name} no está activada`, 409, "PROVIDER_DISABLED");
      }
      deliveryId = (await p.importForScan(pool, c.parsed)).deliveryId;
    }
  } else {
    // Mercado Libre (QR o tracking).
    via = "mercadolibre";
    deliveryId = await byTracking(pool, c.tracking);
    // Un ML importado desde LightData guarda su número solo en las
    // referencias (no en deliveries.tracking).
    if (!deliveryId) {
      deliveryId = await refs.findDeliveryByRefs(pool, [{ provider: refs.PROVIDERS.MERCADOLIBRE, externalId: c.tracking }]);
      if (deliveryId) via = "mercadolibre_ref";
    }
    if (!deliveryId) {
      if (!allowImport) throw new ScanError(`El envío ${c.tracking} no está en Lynx`, 404, "NOT_FOUND");
      const hasMlToken = deps.hasMlToken ?? hasMlTokenDefault;
      const canOAuth = c.sender_id ? await hasMlToken(pool, c.sender_id) : false;
      const fallback = providers.find((p) => typeof p.importByMlTracking === "function" && p.enabled());
      if (canOAuth) {
        // Alta por el camino de siempre: el token de ML del vendedor.
        const created = await deps.saveDelivery(c.sender_id, c.tracking, "scanner");
        if (created?.skipped && created.reason !== "duplicate tracking") {
          throw new ScanError(`No se pudo dar de alta el envío ${c.tracking}: ${created.reason}`, 422, "ML_IMPORT_FAILED");
        }
        deliveryId = await byTracking(pool, c.tracking);
        if (!deliveryId) throw new ScanError(`El envío ${c.tracking} no quedó en Lynx`, 404, "NOT_FOUND");
      } else if (fallback) {
        // Sin OAuth para este vendedor: se busca en Legacy (LightData).
        deliveryId = (await fallback.importByMlTracking(pool, c.tracking)).deliveryId;
        via = fallback.name;
      } else if (c.sender_id) {
        throw new ScanError(`El envío ${c.tracking} no está en Lynx y la cuenta de Mercado Libre de su tienda no está vinculada: no se puede dar de alta desde el escáner`, 422, "ML_NOT_LINKED");
      } else {
        throw new ScanError(`El envío ${c.tracking} no está en Lynx y el QR no trae sender_id para darlo de alta`, 404, "NOT_FOUND");
      }
    }
  }

  if (c.type === "ml" && keepQr) await keepLabelQr(pool, deliveryId, raw, deps);
  if (refreshStatus) await refreshGoverningStatus(pool, deliveryId, ml, deps);
  return { kind: "delivery", deliveryId, via, ml };
}

// El texto del QR de ML leído de la etiqueta física queda guardado para Lista
// de envíos (labelQrService). Nunca frena la operación.
async function keepLabelQr(pool, deliveryId, raw, deps) {
  try { await (deps.saveLabelQr ?? labelQr.saveScanned)(pool, deliveryId, raw); }
  catch (err) { console.error("❌ escaneo: QR de la etiqueta", err.message); }
}

// El estado real lo dice quien gobierna el envío. Un Flex con cuenta de ML
// conectada se le pregunta a ML, sin importar con qué etiqueta se escaneó (la
// misma caja daba distinto resultado según la etiqueta). Lo importado desde un
// proveedor se refresca desde ese proveedor. Nunca frena la operación.
async function refreshGoverningStatus(pool, deliveryId, ml, deps) {
  const { rows } = await pool.query(
    `SELECT tracking::text AS tracking, tipo_envio, usuario_ml_id::text AS usuario_ml_id FROM public.deliveries WHERE id = $1`,
    [deliveryId]
  );
  const d = rows[0];
  if (!d) return;
  if (d.tipo_envio === "flex" && d.usuario_ml_id && d.tracking && deps.updateDeliveryMLStatus) {
    try { await deps.updateDeliveryMLStatus(d.usuario_ml_id, d.tracking); }
    catch (err) { console.error("❌ escaneo: estado de Mercado Libre", err.message); ml.statusUnreachable = true; }
    return;
  }
  for (const p of providers) {
    if (typeof p.refreshStatus !== "function") continue;
    try { await p.refreshStatus(pool, deliveryId); }
    catch (err) { console.error(`❌ escaneo: estado de ${p.name}`, err.message); }
  }
}

// Responde un error del escaneo (propio o de un proveedor, que traen
// statusCode y code). Devuelve false si no es un error de escaneo.
function sendScanError(res, err) {
  if (!err || !err.statusCode || !(err instanceof ScanError || err.name === "LightdataScanError")) return false;
  const body = { ok: false, error: err.message };
  if (err.code) body.code = err.code;
  res.status(err.statusCode).json(body);
  return true;
}

module.exports = {
  ScanError, UNKNOWN_MESSAGE, sendScanError,
  registerScanProvider, parseMlQr, classify, resolveScan,
  _providers: providers,
};
