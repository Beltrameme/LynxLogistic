// Orquestación de Reportes Operativos (ver informe "Sprint Operativo").
// Coordinador crea -> PENDIENTE -> Liquidaciones aprueba/rechaza -> al
// aprobar, se reutilizan EXACTAMENTE liquidaciones.service.setDeliveryOverride
// y driverLiquidaciones.service.setDriverDeliveryOverride (mismas
// validaciones, mismo upsert, mismo motor de pricing) — este módulo nunca
// calcula ni escribe un precio por su cuenta.
const { pool } = require("../../config/database");
const repository = require("./operationalReports.repository");
const sharedRepository = require("../liquidaciones/liquidaciones.repository");
const driverRepository = require("../driverLiquidaciones/driverLiquidaciones.repository");
const storeService = require("../liquidaciones/liquidaciones.service");
const driverService = require("../driverLiquidaciones/driverLiquidaciones.service");
const settlementPeriod = require("../liquidaciones/settlementPeriod.service");
const operationalCorrectionRepo = require("../liquidaciones/deliveryOperationalCorrection.repository");
// Para validar la precondición DAY_CLOSED del lado Driver ANTES de escribir
// nada (ver informe "LYNX — Fase 1.3, cierre — bug 'Ambos' con escritura
// parcial"). Solo se CONSULTA isDayClosed (función pura, ya existente) —
// nunca se toca Snapshot/Elite.
const dailyPerformance = require("../driverLiquidaciones/driverDailyPerformance.service");
const { parseFechaEstado } = require("../performance/performance.periods");
const { NotifyAdminsByProfile } = require("../../utils/notify");

function normalizeUsername(v) {
  return v === null || v === undefined ? "" : String(v).trim().toLowerCase();
}

const REPORT_TYPES = ["TURBO", "PRECIO_MANUAL", "DOBLE", "DIRECCION_ESPECIAL", "OTRO"];

// Crea un Reporte Operativo. Valida el envío y la pertenencia a CADA
// entidad presente (Store, Driver, o AMBOS — ver informe "LYNX — Ajustes
// finales de Liquidaciones + Auditoría de Performance", Parte 4: "Ambos"
// hace que el MISMO reporte impacte simultáneamente sobre Store y Driver,
// en vez de cargar dos reportes distintos) con las MISMAS funciones que ya
// usa el override directo — nunca confía en el store_id/driver_id que
// manda el cliente sin verificarlo server-side.
async function createReport({ lightdataId, storeId, driverId, manualPrice, forceTurbo, doublePrice, reportType, observation, requestedBy }) {
  if (!REPORT_TYPES.includes(reportType)) {
    return { ok: false, error: "INVALID_REPORT_TYPE" };
  }
  if (!storeId && !driverId) {
    return { ok: false, error: "ENTITY_REQUIRED" };
  }

  const envio = await sharedRepository.fetchEnvioById(lightdataId);
  if (!envio) {
    return { ok: false, error: "ENVIO_NOT_FOUND" };
  }

  // Ciclo de vida de la liquidación (ver informe "Sprint Final — Cierre
  // semanal", Parte 4): un reporte sobre un envío de una semana ya cerrada
  // nunca podría aprobarse (el override que dispararía está bloqueado) —
  // se corta acá, antes de crear una solicitud que jamás podría resolverse.
  const { writable } = await settlementPeriod.isDateWritable(pool, envio.fecha_colecta);
  if (!writable) {
    return { ok: false, error: "PERIOD_CLOSED" };
  }

  if (storeId) {
    const belongs = await storeService.verifyEnvioBelongsToStore(envio, storeId);
    if (!belongs) return { ok: false, error: "STORE_MISMATCH" };
  }
  if (driverId) {
    const belongs = await driverService.verifyEnvioBelongsToDriver(envio, driverId);
    if (!belongs) return { ok: false, error: "DRIVER_MISMATCH" };
  }

  const result = await repository.createReport({
    lightdataId, storeId: storeId ?? null, driverId: driverId ?? null,
    manualPrice, forceTurbo, doublePrice, reportType, observation, requestedBy,
  });
  if (!result.ok) return result;

  const [enriched] = await enrichReports([result.report]);

  // Aviso a Liquidaciones (Admin Total también) — nunca bloquea la
  // creación del reporte si el envío de la notificación falla. "Reportado
  // por" (ver informe "LYNX — Ajustes finales de Liquidaciones +
  // Auditoría de Performance", Parte 3): el dato ya está disponible en
  // `enriched` (enrichReports ya trae requested_by_name en batch, cero
  // queries nuevas) — el detalle y `AdminNotification.receivedAt` ya
  // mostraban quién/cuándo, lo único que faltaba era el texto de la
  // notificación en sí.
  NotifyAdminsByProfile(["LIQUIDACIONES", "ADMIN_TOTAL"], {
    type: "ALERTA",
    recipient: "ADMIN",
    title: "Nuevo reporte operativo pendiente",
    body: `${enriched.tracking || `Envío ${lightdataId}`} — ${reportType} — Reportado por ${enriched.requested_by_name || "—"}`,
    data: { lightdataId, reportId: enriched.id, reportType },
  }, { permissions: ["reportes.aprobar"] }).catch((err) => console.error("❌ Error notificando reporte pendiente:", err));

  return { ok: true, report: enriched };
}

// requesterId: si viene, acota a "mis reportes" — así lo usa un
// Coordinador. Liquidaciones/Admin Total llaman sin requesterId (ven todo).
async function listReports({ requesterId = null, status = null } = {}) {
  const rows = await repository.fetchReports({ requestedBy: requesterId, status });
  return enrichReports(rows);
}

// Batched (nunca N+1): una sola pasada de lookups para todo el listado,
// sin importar cuántos reportes haya.
async function enrichReports(reports) {
  if (!reports.length) return [];

  const lightdataIds = [...new Set(reports.map((r) => r.lightdata_id))];
  const storeIds = [...new Set(reports.filter((r) => r.store_id).map((r) => r.store_id))];
  const driverIds = [...new Set(reports.filter((r) => r.driver_id).map((r) => r.driver_id))];
  const userIds = [...new Set(reports.flatMap((r) => [r.requested_by, r.reviewed_by]).filter(Boolean))];

  const [envios, stores, drivers, users] = await Promise.all([
    repository.fetchEnviosByLightdataIds(lightdataIds),
    repository.fetchStoreNames(storeIds),
    repository.fetchDriverNames(driverIds),
    repository.fetchUserNames(userIds),
  ]);

  const envioById = new Map(envios.map((e) => [String(e.lightdata_id), e]));
  const storeById = new Map(stores.map((s) => [String(s.id), s]));
  const driverById = new Map(drivers.map((d) => [String(d.id), d]));
  const userById = new Map(users.map((u) => [String(u.id), u]));

  const userLabel = (id) => {
    const u = userById.get(String(id));
    if (!u) return null;
    return [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.username || null;
  };
  const driverLabel = (id) => {
    const d = driverById.get(String(id));
    if (!d) return null;
    return [d.first_name, d.last_name].filter(Boolean).join(" ").trim() || null;
  };

  return reports.map((r) => {
    const envio = envioById.get(String(r.lightdata_id));
    return {
      id: r.id,
      lightdata_id: r.lightdata_id,
      tracking: envio?.numero_tracking ?? null,
      store_id: r.store_id,
      store_name: r.store_id ? storeById.get(String(r.store_id))?.nombre_fantasia ?? envio?.nombre_fantasia ?? null : null,
      driver_id: r.driver_id,
      driver_name: r.driver_id ? driverLabel(r.driver_id) : null,
      manual_price: r.manual_price !== null ? Number(r.manual_price) : null,
      force_turbo: r.force_turbo,
      double_price: r.double_price,
      report_type: r.report_type,
      observation: r.observation,
      status: r.status,
      requested_by: r.requested_by,
      requested_by_name: userLabel(r.requested_by),
      requested_at: r.requested_at,
      reviewed_by: r.reviewed_by,
      reviewed_by_name: r.reviewed_by ? userLabel(r.reviewed_by) : null,
      reviewed_at: r.reviewed_at,
      rejection_reason: r.rejection_reason,
    };
  });
}

// Precondiciones de AMBOS lados (Store y Driver) de un reporte — sin
// escribir nada. Ver informe "LYNX — Fase 1.3, cierre — bug 'Ambos' con
// escritura parcial": antes, aprobar un reporte "Ambos" disparaba
// setDeliveryOverride/setDriverDeliveryOverride en simultáneo
// (Promise.all) y, si Store tenía éxito pero Driver fallaba (ej.
// DAY_CLOSED), el override de Store ya quedaba escrito aunque el reporte
// seguía PENDIENTE — una escritura parcial sin transacción conjunta
// posible entre dos tablas/servicios distintos.
//
// Solución: validar TODO antes de la primera escritura, reutilizando
// exactamente las mismas verificaciones que ya hacen setDeliveryOverride/
// setDriverDeliveryOverride (nunca una copia paralela de la lógica de
// pricing/override) — nunca se llega a escribir si alguna precondición de
// cualquiera de los dos lados falla. Evita necesitar compensación/revert
// después de una escritura parcial.
async function validateReportCanBeApplied(report) {
  const envio = await sharedRepository.fetchEnvioById(report.lightdata_id);
  if (!envio) return { ok: false, error: "ENVIO_NOT_FOUND" };

  // Mismo envío para Store y Driver -> mismo fecha_colecta -> el mismo
  // resultado de isDateWritable para ambos lados siempre. Se valida una
  // sola vez.
  const { writable } = await settlementPeriod.isDateWritable(pool, envio.fecha_colecta);
  if (!writable) return { ok: false, error: "PERIOD_CLOSED" };

  if (report.store_id) {
    const belongs = await storeService.verifyEnvioBelongsToStore(envio, report.store_id);
    if (!belongs) return { ok: false, error: "STORE_MISMATCH" };
  }

  if (report.driver_id) {
    const driver = await driverRepository.fetchDriverById(report.driver_id);
    if (!driver) return { ok: false, error: "DRIVER_NOT_FOUND" };
    const belongs = await driverService.verifyEnvioBelongsToDriver(envio, report.driver_id);
    if (!belongs) return { ok: false, error: "DRIVER_MISMATCH" };

    // Única precondición asimétrica real (Store no tiene equivalente):
    // un día operativo Same Day ya cerrado es inmutable de punta a punta
    // para Driver — ver "Inmutabilidad del Snapshot". Se CONSULTA
    // isDayClosed (función pura ya existente), nunca se toca Snapshot/Elite.
    const dayKey = parseFechaEstado(envio.fecha_colecta)?.dateKey;
    if (dayKey && dailyPerformance.isDayClosed(dayKey)) {
      return { ok: false, error: "DAY_CLOSED" };
    }
  }

  return { ok: true };
}

// Aprobar: aplica el cambio financiero reutilizando el override real
// (Store o Driver, según corresponda) y recién ahí marca APROBADO — si el
// override falla (ej. el envío ya no matchea, un mismatch sobrevenido), el
// reporte queda PENDIENTE, nunca se marca aprobado sin haber aplicado nada.
//
// overrides (opcional): "Editar" antes de aprobar (ver informe) — Liquidaciones
// puede ajustar manualPrice/forceTurbo/doublePrice respecto de lo que pidió
// el Coordinador. Si no viene, se aplica tal cual se solicitó.
async function approveReport({ reportId, actorId, overrides }) {
  const report = await repository.fetchReportById(reportId);
  if (!report) return { ok: false, error: "REPORT_NOT_FOUND" };
  if (report.status !== "PENDIENTE") return { ok: false, error: "REPORT_NOT_PENDING" };
  // Lo aprueba otra persona: aprobar aplica el cambio de plata. Rechazar el
  // propio sí se puede, sirve para retirarlo (auditoría 19-nov, RUT-07).
  if (report.requested_by != null && String(report.requested_by) === String(actorId)) return { ok: false, error: "OWN_REPORT" };

  // Validar TODAS las precondiciones de Store Y Driver antes de la
  // primera escritura (ver nota arriba) — si cualquiera falla, no se
  // escribe nada en ningún lado.
  const validation = await validateReportCanBeApplied(report);
  if (!validation.ok) return validation;

  // Precio manual (ver auditoría Fase 1.4 — "Overrides Financieros"): un
  // Reporte Operativo solo "pretende" tocar manual_price cuando fue
  // creado como PRECIO_MANUAL, o cuando el aprobador lo ajustó explícito
  // vía `overrides`. Un reporte TURBO/DOBLE/DIRECCION_ESPECIAL/OTRO no
  // toca precio — si se usara igual `report.manual_price` (siempre null
  // en ese caso) se borraría o reduciría a null un manual_price ya
  // existente, pisando un override ajeno al reporte.
  const manualPriceInScope = report.report_type === "PRECIO_MANUAL" || overrides?.manualPrice !== undefined;
  const reportManualPrice = overrides?.manualPrice !== undefined
    ? overrides.manualPrice
    : (report.manual_price !== null ? Number(report.manual_price) : null);
  const forceTurbo = overrides?.forceTurbo !== undefined ? overrides.forceTurbo : report.force_turbo;
  const doublePrice = overrides?.doublePrice !== undefined ? overrides.doublePrice : report.double_price;

  // Corrección Operativa del Delivery (CP/dirección/zona, ver informe
  // "LYNX — Corrección Operativa del Delivery + Auditoría Premio Elite",
  // Parte 1): un Reporte Operativo solo pide/ajusta precio/Turbo/×2 Doble,
  // nunca CP/dirección/zona — pero como ahora es UNA fila compartida
  // Store/Driver (delivery_operational_correction), un upsert acá tiene
  // que preservar lo que ya hubiera, o lo borraría en cada aprobación.
  const existingCorrection = await operationalCorrectionRepo.fetchOperationalCorrectionByLightdataId(report.lightdata_id);
  const sharedOverrideFields = {
    lightdataId: report.lightdata_id,
    forceTurbo,
    doublePrice,
    postalCodeOverride: existingCorrection?.postal_code_override ?? null,
    direccionOverride: existingCorrection?.direccion_override ?? null,
    tierOverride: existingCorrection?.tier_override ?? null,
    observation: report.observation,
    actorId,
  };

  // legacy_delivery_financial_overrides (manual_price/cobranza_override)
  // es full-replace por fila — Store y Driver son filas INDEPENDIENTES
  // (polimórfico store_id XOR driver_id), así que cada una se preserva
  // por separado si el reporte no pretende tocar precio. cobranza_override
  // es un concepto exclusivo de Store: un Reporte Operativo nunca lo
  // pide (no existe ese parámetro en createReport) — por lo tanto SIEMPRE
  // se preserva, nunca se borra al aprobar.
  const [existingStoreOverride, existingDriverOverride] = await Promise.all([
    report.store_id ? sharedRepository.fetchOverrideByLightdataId(report.lightdata_id) : null,
    report.driver_id ? driverRepository.fetchDriverOverrideByLightdataId(report.lightdata_id) : null,
  ]);
  const toNumberOrNull = (v) => (v !== undefined && v !== null ? Number(v) : null);
  const storeManualPrice = manualPriceInScope ? reportManualPrice : toNumberOrNull(existingStoreOverride?.manual_price);
  const driverManualPrice = manualPriceInScope ? reportManualPrice : toNumberOrNull(existingDriverOverride?.manual_price);
  const preservedCobranzaOverride = toNumberOrNull(existingStoreOverride?.cobranza_override);

  // "Ambos" (ver informe "LYNX — Ajustes finales de Liquidaciones +
  // Auditoría de Performance", Parte 4): cuando el reporte tiene store_id Y
  // driver_id, aprobar aplica LOS DOS overrides — nunca solo uno. Si
  // cualquiera de los dos falla, el reporte queda PENDIENTE (mismo
  // criterio que antes: nunca se marca aprobado sin haber aplicado todo lo
  // que prometía).
  const [storeResult, driverResult] = await Promise.all([
    report.store_id
      ? storeService.setDeliveryOverride({ storeId: report.store_id, ...sharedOverrideFields, manualPrice: storeManualPrice, cobranzaOverride: preservedCobranzaOverride })
      : null,
    report.driver_id
      ? driverService.setDriverDeliveryOverride({ driverId: report.driver_id, ...sharedOverrideFields, manualPrice: driverManualPrice })
      : null,
  ]);

  if (storeResult && !storeResult.ok) return { ok: false, error: storeResult.error };
  if (driverResult && !driverResult.ok) return { ok: false, error: driverResult.error };

  const updated = await repository.markApproved({
    id: reportId,
    reviewedBy: actorId,
    overrides: overrides ? { manualPrice: reportManualPrice, forceTurbo, doublePrice } : undefined,
  });
  resolveReportNotifications(reportId).catch((err) => console.error("❌ Error resolviendo notificaciones del reporte:", err));
  const [enriched] = await enrichReports([updated]);
  // Compatibilidad: cuando el reporte apunta a UNA sola entidad (el caso de
  // siempre), `detail` sigue siendo el detalle plano de esa entidad, tal
  // cual lo devolvían setDeliveryOverride/setDriverDeliveryOverride — solo
  // "Ambos" (los dos presentes a la vez) usa la forma { store, driver }.
  const detail = storeResult && driverResult ? { store: storeResult.detail, driver: driverResult.detail } : storeResult?.detail ?? driverResult?.detail;
  return { ok: true, report: enriched, detail };
}

// Ver informe "LYNX — Ajustes finales de Liquidaciones + Auditoría de
// Performance", Parte 2: notification_log.seen es "¿el admin lo abrió?",
// totalmente independiente del status del reporte — si un reporte se
// aprueba/rechaza desde la pantalla de Reportes Operativos (sin pasar por
// la notificación), esta quedaba `seen = FALSE` para siempre y seguía
// apareciendo como pendiente en GET /v1/notifications/my. Se marca acá,
// no bloqueante, exactamente igual que el resto de notificaciones de este
// módulo — nunca puede tumbar la aprobación/rechazo si falla.
async function resolveReportNotifications(reportId) {
  await pool.query(`UPDATE public.notification_log SET seen = TRUE WHERE (data->>'reportId')::bigint = $1 AND seen = FALSE`, [reportId]);
}

async function getReportById(reportId) {
  const report = await repository.fetchReportById(reportId);
  if (!report) return null;
  const [enriched] = await enrichReports([report]);
  return enriched;
}

async function rejectReport({ reportId, actorId, rejectionReason }) {
  const report = await repository.fetchReportById(reportId);
  if (!report) return { ok: false, error: "REPORT_NOT_FOUND" };
  if (report.status !== "PENDIENTE") return { ok: false, error: "REPORT_NOT_PENDING" };

  const updated = await repository.markRejected({ id: reportId, reviewedBy: actorId, rejectionReason });
  resolveReportNotifications(reportId).catch((err) => console.error("❌ Error resolviendo notificaciones del reporte:", err));
  const [enriched] = await enrichReports([updated]);
  return { ok: true, report: enriched };
}

// Para que un Coordinador encuentre QUÉ envío reportar sin depender de
// db_access (la pantalla de envíos existente lo exige): resuelve Store vía
// legacy_store_map (mismo matching que el pricing) y Driver vía
// lightdata_username == cadete normalizado (mismo matching que
// driverLink.service.js) — nunca una tercera versión de este matching.
async function lookupEnvioByTracking(tracking) {
  const envio = await repository.fetchEnvioByTracking(tracking);
  if (!envio) return null;

  const [storeMapRows, stores, drivers] = await Promise.all([
    sharedRepository.fetchStoreMap(),
    sharedRepository.fetchStores(),
    driverRepository.fetchDrivers(),
  ]);

  const legacyName = String(envio.nombre_fantasia || "").trim();
  const storeId = storeMapRows.find((r) => r.legacy_nombre_fantasia === legacyName)?.store_id ?? null;
  const storeRow = storeId ? stores.find((s) => String(s.id) === String(storeId)) : null;

  const cadete = normalizeUsername(envio.cadete);
  const driverRow = cadete ? drivers.find((d) => normalizeUsername(d.lightdata_username) === cadete) : null;

  return {
    lightdataId: envio.lightdata_id,
    tracking: envio.numero_tracking,
    direccion: envio.direccion,
    estado: envio.estado,
    store: storeRow ? { id: storeRow.id, name: storeRow.nombre_fantasia } : null,
    driver: driverRow ? { id: driverRow.id, name: [driverRow.first_name, driverRow.last_name].filter(Boolean).join(" ").trim() || null } : null,
  };
}

module.exports = {
  REPORT_TYPES,
  createReport,
  listReports,
  approveReport,
  rejectReport,
  lookupEnvioByTracking,
  getReportById,
};
