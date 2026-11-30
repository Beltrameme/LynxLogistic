// Reglas puras del adaptador LightData -> Current: leer la etiqueta, traducir
// una fila de legacy.envios a un Delivery y decidir qué estado informar.
// Sin base ni red: se prueban con fixtures sueltos.
//
// TRANSITORIO: este directorio (server/integrations/lightdata/) se borra
// entero cuando Lynx deje de depender de LightData.

const { isFlexDelivery } = require("../../legacy/driverLiquidaciones/driverDailyPerformance.service");
const { isRealTurbo } = require("../../legacy/liquidaciones/pricing.service");
const { classifyOperationalStatus } = require("../../legacy/performance/performance.statusBreakdown");

const DEFAULT_EMPRESA_ID = "72"; // WYNFLEX en LightData

function isEnabled(env = process.env) {
  return env.LIGHTDATA_CURRENT_IMPORT === "on";
}

function empresaId(env = process.env) {
  const v = String(env.LIGHTDATA_EMPRESA_ID ?? "").trim();
  return v || DEFAULT_EMPRESA_ID;
}

/* ---------- etiqueta ---------- */

// La etiqueta propia de LightData trae un QR con JSON:
//   {"local":"…","did":1600274,"cliente":812,"empresa":72}
// `did` es el id del envío en LightData (= legacy.envios.lightdata_id) y
// `empresa` identifica a la mensajería (72 = WYNFLEX). Devuelve null si no
// es una etiqueta de LightData, para que el escáner pruebe los otros formatos.
function parseLightdataQr(payload, { expectedEmpresa = empresaId() } = {}) {
  const s = String(payload ?? "").trim();
  if (!s.startsWith("{")) return null;
  let j;
  try { j = JSON.parse(s); } catch { return null; }
  if (!j || typeof j !== "object" || !("did" in j)) return null;
  const did = String(j.did ?? "").trim();
  if (!/^\d+$/.test(did) || Number(did) <= 0) return null;
  const empresa = j.empresa === undefined || j.empresa === null ? null : String(j.empresa).trim();
  return {
    did,
    cliente: j.cliente === undefined || j.cliente === null ? null : String(j.cliente),
    empresa,
    local: j.local === undefined || j.local === null ? null : String(j.local),
    foreign: empresa !== null && empresa !== String(expectedEmpresa),
  };
}

/* ---------- fila de Legacy -> Delivery ---------- */

function text(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

// Caja de Argentina continental (con Tierra del Fuego), para descartar
// coordenadas que LightData geocodificó en otro país.
const AR_BOUNDS = Object.freeze({ lat: [-56, -21], lng: [-74, -53] });

// Coordenadas: legacy las guarda como texto. "0", vacío o basura = sin dato.
function coord(v) {
  const s = text(v);
  if (s === null) return null;
  const n = Number(s.replace(",", "."));
  return Number.isFinite(n) && n !== 0 ? n : null;
}

// Número de envío de Mercado Libre, solo si parece uno de verdad.
function mlTrackingOf(row) {
  const t = text(row?.numero_tracking);
  return t && /^\d{8,}$/.test(t) ? t : null;
}

function bultos(v) {
  const n = Number(text(v));
  return Number.isInteger(n) && n > 0 ? n : 1;
}

// Código crudo de Mercado Libre (shipped, delivered, …) tal como lo copia
// LightData en estado_ml. Se normaliza a minúsculas para compararlo con las
// mismas constantes que usa el resto de Current (opsService.mlShipped).
function mlStatus(v) {
  const s = text(v);
  if (s === null) return null;
  return /^[a-z_]+$/i.test(s) ? s.toLowerCase() : s;
}

// Argumentos para deliveryWriter.createDelivery. La cuenta y la tienda las
// resuelve el importador; acá solo se traduce la fila.
function toDeliveryInput(row, { storeId, accountId }) {
  const isMl = isFlexDelivery(text(row.origen));
  return {
    delivery: {
      store_id: storeId,
      account_id: accountId,
      id_venta_ml: text(row.id_venta_ml),
      method: "lightdata",
      origen: "LightData",
      nombre_fantasia: text(row.nombre_fantasia),
      nombre_destinatario: text(row.nombre_destinatario),
      telefono_destinatario: text(row.tel_destinatario),
      comentario_destino: text(row.observaciones) ?? text(row.comentario_destino),
      direccion: text(row.direccion),
      codigo_postal: text(row.cp),
      localidad: text(row.localidad),
      provincia: text(row.ciudad) ?? text(row.provincia),
      delivery_latitude: coord(row.latitud),
      delivery_longitude: coord(row.longitud),
      tipo_envio: isMl ? "flex" : "otro",
      is_turbo: isRealTurbo(row),
      cantidad_bultos: bultos(row.bultos),
      // Sin deliveries.tracking a propósito: ver migración feat/lightdata-current.
    },
    status: { status: text(row.estado), status_ml: mlStatus(row.estado_ml), updated_by: "LightData" },
    // Las coordenadas de un envío ML vienen de Mercado Libre (LightData las
    // copia); las de un Directo/Tienda Nube, del canal de la tienda.
    geoSource: isMl ? "ml" : "store",
    geoActor: "lightdata",
  };
}

function refsOf(row) {
  const refs = [{ provider: "lightdata", externalId: String(row.lightdata_id) }];
  const ml = mlTrackingOf(row);
  if (ml) refs.push({ provider: "mercadolibre", externalId: ml });
  return refs;
}

/* ---------- estado ---------- */

// Qué informa LightData de este envío. LightData NUNCA decide custodia,
// estantería ni estados intermedios: solo el estado comercial (status /
// status_ml) y, si es terminal, el cierre.
//   - Si trae código de Mercado Libre, manda ML: solo delivered/cancelled
//     cierran (igual que reconcileFromProvider con el poller de ML).
//   - Si no trae (Directo, Tienda Nube…), se usa el estado de texto de
//     LightData con el mismo clasificador que Liquidaciones.
function statusDecision(row) {
  const ml = mlStatus(row?.estado_ml);
  let close = null;
  if (ml) {
    if (ml === "delivered") close = "delivered";
    else if (ml === "cancelled") close = "cancelled";
  } else {
    const { status } = classifyOperationalStatus(row?.estado, null);
    if (status === "DELIVERED") close = "delivered";
    else if (status === "CANCELLED") close = "cancelled";
  }
  return { status: text(row?.estado), status_ml: ml, close };
}

/* ---------- sincronizador (etapa 2) ---------- */

// LIGHTDATA_CURRENT_SYNC: off (default) | shadow (decide y registra, no
// crea nada) | on (crea y vincula).
function syncMode(env = process.env) {
  const v = String(env.LIGHTDATA_CURRENT_SYNC ?? "").trim().toLowerCase();
  return v === "on" || v === "shadow" ? v : "off";
}

// Espera para un envío ML de una tienda con OAuth: ese envío tiene que
// entrar por OAuth; si a este plazo no apareció, pasa a OAUTH_PENDING y el
// sincronizador lo rescata (ver oauthFallbackMode).
const DEFAULT_OAUTH_WAIT_MS = 60 * 60 * 1000; // 1 h (decisión de Nico, 14-oct)

function oauthWaitMs(env = process.env) {
  const n = Number(env.LIGHTDATA_CURRENT_OAUTH_WAIT_MS);
  return Number.isFinite(n) && n >= 0 && String(env.LIGHTDATA_CURRENT_OAUTH_WAIT_MS ?? "").trim() !== "" ? n : DEFAULT_OAUTH_WAIT_MS;
}

// Rescate de un envío ML de tienda con OAuth que el poller no trajo a tiempo
// (LIGHTDATA_CURRENT_OAUTH_FALLBACK):
//   on      (default) 1) se pide a Mercado Libre por el camino de OAuth
//           (saveDelivery con el token de la tienda); 2) si no se pudo, se
//           importa desde LightData. Nunca duplica: el alta por OAuth y la
//           importación toman el mismo lock por número de ML y se miran
//           entre sí por tracking y por referencia.
//   recover solo el paso 1; si no alcanza, el envío queda OAUTH_PENDING y se
//           reintenta en la pasada siguiente.
//   off     comportamiento anterior: solo se anota la excepción (se sigue
//           reintentando en cada pasada, ya no queda como decisión final).
function oauthFallbackMode(env = process.env) {
  const v = String(env.LIGHTDATA_CURRENT_OAUTH_FALLBACK ?? "").trim().toLowerCase();
  return v === "off" || v === "recover" ? v : "on";
}

function oauthRecoveryPlan(mode = oauthFallbackMode()) {
  return { recover: mode === "on" || mode === "recover", fallback: mode === "on" };
}

// Cuántos días hacia atrás mira el sincronizador (default 3). Un envío que en
// ese plazo no se pudo resolver deja de reintentarse; lo cubre el alta al
// escanear.
const DEFAULT_LOOKBACK_DAYS = 3;
function lookbackDays(env = process.env) {
  const n = Number(env.LIGHTDATA_CURRENT_LOOKBACK_DAYS);
  return Number.isFinite(n) && n >= 1 && String(env.LIGHTDATA_CURRENT_LOOKBACK_DAYS ?? "").trim() !== "" ? Math.floor(n) : DEFAULT_LOOKBACK_DAYS;
}

const SYNC = Object.freeze({
  IMPORT: "IMPORTED",
  LINK: "LINKED",
  SKIPPED_TERMINAL: "SKIPPED_TERMINAL", // ya no se decide (ver decideSync); queda en filas viejas
  STORE_UNMAPPED: "STORE_UNMAPPED",
  WAITING_OAUTH: "WAITING_OAUTH",
  OAUTH_PENDING: "OAUTH_PENDING",
  OAUTH_RECOVERED: "OAUTH_RECOVERED", // el rescate lo trajo por el camino de OAuth
  OAUTH_FALLBACK: "OAUTH_FALLBACK",   // el rescate lo importó desde LightData
  ERROR: "ERROR",
});
// Las que no se vuelven a evaluar. OAUTH_PENDING YA NO es final: antes un
// envío que pasaba la hora de espera quedaba anotado para siempre y nadie lo
// recuperaba. SKIPPED_TERMINAL tampoco: lo que quedó así (dentro de la
// ventana) se reevalúa y entra cerrado.
const SYNC_FINAL = [SYNC.IMPORT, SYNC.LINK, SYNC.OAUTH_RECOVERED, SYNC.OAUTH_FALLBACK];

// Qué hacer con un envío de LightData que Current no tiene (o sí).
//   existingDeliveryId: el envío ya está en Current (por referencia o por el
//     tracking de OAuth) -> se vincula, nunca se crea otro.
//   Terminal en LightData -> se trae igual, por el mismo camino, y entra
//     cerrado (Nico, 18-oct: los cerrados cuentan). Antes se descartaba y un
//     envío que se cerraba mientras esperaba a OAuth no entraba nunca.
//   Sin tienda en legacy_store_map -> excepción, se reintenta.
//   ML de tienda con OAuth -> lo trae OAuth; si en `waitMs` no apareció,
//     OAUTH_PENDING (el sincronizador lo rescata: ver oauthFallbackMode).
//     Así LightData no compite con OAuth durante la espera.
function decideSync({ row, storeId, storeHasOAuth, existingDeliveryId, firstSeenAt, now = new Date(), waitMs = DEFAULT_OAUTH_WAIT_MS }) {
  if (existingDeliveryId) return SYNC.LINK;
  if (!storeId) return SYNC.STORE_UNMAPPED;
  if (isFlexDelivery(text(row.origen)) && storeHasOAuth) {
    const age = now.getTime() - new Date(firstSeenAt ?? now).getTime();
    return age < waitMs ? SYNC.WAITING_OAUTH : SYNC.OAUTH_PENDING;
  }
  return SYNC.IMPORT;
}

module.exports = {
  DEFAULT_EMPRESA_ID, isEnabled, empresaId,
  AR_BOUNDS, parseLightdataQr, toDeliveryInput, refsOf, mlTrackingOf, statusDecision, coord,
  syncMode, oauthWaitMs, DEFAULT_OAUTH_WAIT_MS, SYNC, SYNC_FINAL, decideSync,
  oauthFallbackMode, oauthRecoveryPlan, lookbackDays, DEFAULT_LOOKBACK_DAYS,
};