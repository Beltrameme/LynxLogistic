// Reportes Operativos (ver informe "Sprint Operativo"). Crear/ver la cola
// propia: requireProfile(COORDINADOR, LIQUIDACIONES, ADMIN_TOTAL) — Picker
// y cualquier admin sin perfil asignado no llegan. Aprobar/rechazar
// (escribe el cambio financiero real): requireAdminPermit("finance_access"),
// SIN cambios respecto a lo que ya exige editar un envío directamente —
// "Liquidaciones conserva exactamente las capacidades actuales".
const express = require("express");
const router = express.Router();
const { can } = require("../../auth/permissions");
const service = require("./operationalReports.service");

// Por permisos: reportes.ver (crear y ver los propios), reportes.ver_todos
// (la cola de todos) y reportes.aprobar. El puente heredado los da igual que
// antes: los tres perfiles ven, Liquidaciones y Administrador total ven todo,
// y finance_access aprueba.
const viewer = can("reportes.ver");
const seesAll = (req) => req.permissions.includes("reportes.ver_todos");

// Buscar un envío por tracking para reportarlo — sin exigir db_access
// (la pantalla de envíos existente sí lo exige). Registrada ANTES de
// "/:id/approve"/"/:id/reject" no hace falta acá porque el path no colisiona.
router.get("/lookup/:tracking", viewer, async (req, res) => {
  try {
    const envio = await service.lookupEnvioByTracking(String(req.params.tracking).trim());
    if (!envio) return res.status(404).json({ ok: false, error: `No se encontró ningún envío con tracking ${req.params.tracking}` });
    res.json({ ok: true, envio });
  } catch (err) {
    console.error("❌ Error en GET /v1/reports/lookup/:tracking:", err);
    res.status(500).json({ ok: false, error: "Error buscando el envío" });
  }
});

router.post("/", viewer, async (req, res) => {
  const lightdataId = Number(req.body?.lightdata_id);
  const storeId = req.body?.store_id ? Number(req.body.store_id) : null;
  const driverId = req.body?.driver_id ? Number(req.body.driver_id) : null;
  const reportType = String(req.body?.report_type || "");
  const observation = req.body?.observation ? String(req.body.observation).slice(0, 2000) : null;

  if (!Number.isInteger(lightdataId) || lightdataId <= 0) {
    return res.status(400).json({ ok: false, error: "lightdata_id inválido" });
  }
  // "Ambos" (ver informe "LYNX — Ajustes finales de Liquidaciones +
  // Auditoría de Performance", Parte 4): store_id y driver_id pueden venir
  // los dos a la vez — al menos uno, ya no exactamente uno.
  if (!storeId && !driverId) {
    return res.status(400).json({ ok: false, error: "Se requiere al menos uno de store_id o driver_id" });
  }
  if (!service.REPORT_TYPES.includes(reportType)) {
    return res.status(400).json({ ok: false, error: `report_type debe ser uno de: ${service.REPORT_TYPES.join(", ")}` });
  }

  let manualPrice = null;
  if (req.body?.manual_price !== null && req.body?.manual_price !== undefined && req.body?.manual_price !== "") {
    manualPrice = Number(req.body.manual_price);
    if (!Number.isFinite(manualPrice) || manualPrice < 0) {
      return res.status(400).json({ ok: false, error: "manual_price debe ser un número mayor o igual a 0, o null" });
    }
  }

  try {
    const result = await service.createReport({
      lightdataId, storeId, driverId, manualPrice,
      forceTurbo: req.body?.force_turbo === true,
      doublePrice: req.body?.double_price === true,
      reportType, observation,
      requestedBy: req.user.id,
    });
    if (!result.ok) {
      if (result.error === "ENVIO_NOT_FOUND") return res.status(404).json({ ok: false, error: `Envío ${lightdataId} no encontrado` });
      if (result.error === "STORE_MISMATCH") return res.status(400).json({ ok: false, error: `El envío ${lightdataId} no pertenece al Store ${storeId}` });
      if (result.error === "DRIVER_MISMATCH") return res.status(400).json({ ok: false, error: `El envío ${lightdataId} no pertenece al Driver ${driverId}` });
      if (result.error === "ALREADY_PENDING") return res.status(409).json({ ok: false, error: "Ya existe un reporte pendiente para este envío" });
      if (result.error === "PERIOD_CLOSED") return res.status(409).json({ ok: false, error: "La semana de este envío ya cerró — no se puede crear un reporte" });
      return res.status(500).json({ ok: false, error: "Error desconocido creando el reporte" });
    }
    res.status(201).json({ ok: true, report: result.report });
  } catch (err) {
    console.error("❌ Error en POST /v1/reports:", err);
    res.status(500).json({ ok: false, error: "Error creando el reporte operativo" });
  }
});

// Coordinador ve solo lo suyo; Liquidaciones/Admin Total ven todo.
router.get("/", viewer, async (req, res) => {
  const status = req.query.status ? String(req.query.status).toUpperCase() : null;
  const ownOnly = !seesAll(req);
  try {
    const reports = await service.listReports({ requesterId: ownOnly ? req.user.id : null, status });
    res.json({ ok: true, reports });
  } catch (err) {
    console.error("❌ Error en GET /v1/reports:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo los reportes operativos" });
  }
});

// Detalle de UN reporte — usado por el click en una notificación (ver
// informe "Sprint Operativo", Parte 4). Coordinador solo ve el suyo, mismo
// criterio que la lista.
router.get("/:id", viewer, async (req, res) => {
  const reportId = Number(req.params.id);
  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  try {
    const report = await service.getReportById(reportId);
    if (!report) return res.status(404).json({ ok: false, error: `Reporte ${reportId} no encontrado` });
    if (!seesAll(req) && String(report.requested_by) !== String(req.user.id)) {
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }
    res.json({ ok: true, report });
  } catch (err) {
    console.error("❌ Error en GET /v1/reports/:id:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el reporte" });
  }
});

router.put("/:id/approve", can("reportes.aprobar"), async (req, res) => {
  const reportId = Number(req.params.id);
  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  // "Editar" antes de aprobar (ver informe): body opcional con
  // manual_price/force_turbo/double_price ajustados. Sin body, aprueba tal
  // cual se solicitó — comportamiento sin cambios.
  const body = req.body || {};
  let overrides;
  if (body.manual_price !== undefined || body.force_turbo !== undefined || body.double_price !== undefined) {
    overrides = {};
    if (body.manual_price !== undefined) {
      if (body.manual_price === null || body.manual_price === "") {
        overrides.manualPrice = null;
      } else {
        const manualPrice = Number(body.manual_price);
        if (!Number.isFinite(manualPrice) || manualPrice < 0) {
          return res.status(400).json({ ok: false, error: "manual_price debe ser un número mayor o igual a 0, o null" });
        }
        overrides.manualPrice = manualPrice;
      }
    }
    if (body.force_turbo !== undefined) overrides.forceTurbo = body.force_turbo === true;
    if (body.double_price !== undefined) overrides.doublePrice = body.double_price === true;
  }
  try {
    const result = await service.approveReport({ reportId, actorId: req.user.id, overrides });
    if (!result.ok) {
      if (result.error === "REPORT_NOT_FOUND") return res.status(404).json({ ok: false, error: `Reporte ${reportId} no encontrado` });
      if (result.error === "REPORT_NOT_PENDING") return res.status(409).json({ ok: false, error: "El reporte ya fue revisado" });
      if (result.error === "OWN_REPORT") return res.status(403).json({ ok: false, error: "No podés aprobar un reporte tuyo: lo aprueba otra persona" });
      if (result.error === "PERIOD_CLOSED") return res.status(409).json({ ok: false, error: "La semana de este envío ya cerró mientras el reporte esperaba revisión — no se puede aprobar" });
      if (result.error === "DAY_CLOSED") return res.status(409).json({ ok: false, error: "El día operativo del Driver ya cerró mientras el reporte esperaba revisión — no se puede aprobar (ni del lado Store, para no dejar el reporte aplicado parcialmente)" });
      return res.status(400).json({ ok: false, error: `No se pudo aplicar el override: ${result.error}` });
    }
    res.json({ ok: true, report: result.report, detail: result.detail });
  } catch (err) {
    console.error("❌ Error en PUT /v1/reports/:id/approve:", err);
    res.status(500).json({ ok: false, error: "Error aprobando el reporte" });
  }
});

router.put("/:id/reject", can("reportes.aprobar"), async (req, res) => {
  const reportId = Number(req.params.id);
  if (!Number.isInteger(reportId) || reportId <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  const rejectionReason = req.body?.rejection_reason ? String(req.body.rejection_reason).slice(0, 2000) : null;
  try {
    const result = await service.rejectReport({ reportId, actorId: req.user.id, rejectionReason });
    if (!result.ok) {
      if (result.error === "REPORT_NOT_FOUND") return res.status(404).json({ ok: false, error: `Reporte ${reportId} no encontrado` });
      if (result.error === "REPORT_NOT_PENDING") return res.status(409).json({ ok: false, error: "El reporte ya fue revisado" });
      return res.status(500).json({ ok: false, error: "Error desconocido rechazando el reporte" });
    }
    res.json({ ok: true, report: result.report });
  } catch (err) {
    console.error("❌ Error en PUT /v1/reports/:id/reject:", err);
    res.status(500).json({ ok: false, error: "Error rechazando el reporte" });
  }
});

module.exports = router;
