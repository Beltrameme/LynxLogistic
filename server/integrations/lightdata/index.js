// Adaptador TRANSITORIO LightData -> Current.
//
// Todo lo que sabe de LightData vive en este directorio: leer su etiqueta,
// buscar el envío en legacy.envios, la tienda en legacy_store_map, y copiar
// su estado. Lo permanente (referencias externas, excepciones, escritor de
// Delivery, recepción) está en current/ y no depende de esto.
//
// Para retirar LightData: LIGHTDATA_CURRENT_IMPORT y LIGHTDATA_CURRENT_SYNC
// apagados, borrar este directorio y sus usos (current/warehouse/warehouse.js
// e index.js), y la tabla lightdata_current_sync.
//
// LIGHTDATA_CURRENT_IMPORT=on prende el alta al escanear. Ausente o cualquier
// otro valor: apagado (la recepción se comporta como antes, con mensajes
// claros). LIGHTDATA_CURRENT_SYNC=shadow|on prende el sincronizador (ver
// syncJob.js). La pasada de estados corre si cualquiera de los dos trae envíos.

const rules = require("./rules");
const importer = require("./importer");
const statusSync = require("./statusSync");
const repo = require("./repository");
const syncJob = require("./syncJob");
const routes = require("./routes");
const reconciliationJob = require("./reconciliationJob");
const scan = require("../../current/scan/resolveScan");

// La etiqueta de LightData en el resolvedor único de escaneo: el QR
// ({did, empresa, …}) o el número tipeado con prefijo explícito («LD:1600274»),
// así un did corto no se confunde con un tracking de Mercado Libre.
function parseForScan(raw) {
  const typed = String(raw ?? "").trim().match(/^LD[\s:#-]*(\d+)$/i);
  if (typed && Number(typed[1]) > 0) return { externalId: typed[1], did: typed[1], foreign: false };
  const qr = rules.parseLightdataQr(raw);
  if (!qr) return null;
  return {
    externalId: qr.did, did: qr.did, foreign: qr.foreign,
    foreignMessage: `Esta etiqueta de LightData es de otra empresa (${qr.empresa}), no de esta mensajería`,
  };
}

scan.registerScanProvider({
  name: "lightdata",
  label: "LightData",
  parse: parseForScan,
  enabled: () => rules.isEnabled(),
  disabledMessage: "La recepción de etiquetas de LightData todavía no está activada en Lynx",
  importForScan: (pool, parsed) => importer.resolveForScan(pool, { did: parsed.did }),
  importByMlTracking: (pool, tracking) => importer.resolveForScan(pool, { mlTracking: tracking }),
  refreshStatus: (pool, deliveryId) => statusSync.refreshOne(pool, deliveryId),
});

module.exports = {
  isEnabled: rules.isEnabled,
  parseLightdataQr: rules.parseLightdataQr,
  parseForScan,
  resolveForScan: importer.resolveForScan,
  LightdataScanError: importer.LightdataScanError,
  refreshStatus: statusSync.refreshOne,
  startStatusJob: statusSync.startStatusJob,
  hasMlToken: repo.hasMlToken,
  syncMode: rules.syncMode,
  startSyncJob: syncJob.startSyncJob,
  startReconciliationJob: reconciliationJob.startReconciliationJob,
  reconciliationJobEnabled: reconciliationJob.isEnabled,
  router: routes,
  // ¿Hay envíos gobernados por LightData a los que copiarles el estado?
  statusJobNeeded: (env = process.env) => rules.isEnabled(env) || rules.syncMode(env) === "on",
};
