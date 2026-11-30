// Liquidación Legacy — Liquidaciones > Choferes. Mismo gate que Clientes:
// requireAdminPermit("finance_access") en TODO — un Driver autenticado
// nunca llega a estas rutas (no tiene esa capacidad, ver
// server/auth/roles.js CAPABILITY_PROFILES.finance_access, exclusivo de
// ADMIN).
//
// La tarifa DRIVER es de SOLO LECTURA acá a propósito (Sprint Operativo —
// "Ajustes de UX y Flujo"): probado, resultó propenso a error tener el
// cambio de tarifa mezclado con la liquidación. Se administra
// exclusivamente desde Usuarios -> Editar Chofer (PUT /v2/drivers/:id/tariff,
// current/driver/drivers.js) — ya NO se expone ningún endpoint de tarifas
// desde este módulo. Los endpoints .../adjustments de más abajo NO
// contradicen esto: nunca tocan driver_data.tarifa_id (la asignación real
// y permanente del Driver sigue intacta) — son una capa de correcciones
// AUDITADAS, por encima del snapshot, acotadas a UNA semana YA CERRADA
// puntual (ver informe "LYNX — Ajustes manuales sobre semanas cerradas").
//
// Fuera de alcance en esta etapa (deliberado, ver informe de la
// iteración): cálculo de Premio Elite, cálculo de Colecta, cobranzas,
// reclamos, reportes de coordinación, cierre semanal.
const express = require("express");
const router = express.Router();
const { requireAdminPermit } = require("../../auth/roles");
// Ver y exportar piden liquidaciones.ver; corregir importes, ajustes y premios,
// liquidaciones.ajustar. Quien tiene finance_access conserva los dos.
const { can } = require("../../auth/permissions");
const service = require("./driverLiquidaciones.service");
const { buildDriverWorkbook, sendWorkbook, sendZip } = require("./driverLiquidacionesExport");
const { TIER_PRICE_FIELD } = require("../liquidaciones/pricing.service");

function slug(name) {
  return String(name || "chofer")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "chofer";
}

// ?period=YYYY-MM-DD: abre una semana histórica cerrada, ver informe
// "Sprint Final — Cierre semanal", Parte 4 (mismo criterio que el lado Store).
function periodKeyFromQuery(req) {
  const raw = req.query?.period;
  return raw ? String(raw).trim() : null;
}

router.get("/choferes", can("liquidaciones.ver"), async (req, res) => {
  try {
    const data = await service.getDriversSummary(periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/choferes:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo Liquidaciones > Choferes" });
  }
});

// Registrada ANTES de /choferes/:driverId a propósito: si no, Express
// matchearía "export" como si fuera un driverId.
//
// Masivo = ZIP con un .xlsx POR chofer, generado con buildDriverWorkbook —
// EXACTAMENTE la misma función que la descarga individual (ver informe
// "Sprint Operativo — cierre", Parte 3).
router.get("/choferes/export", can("liquidaciones.ver"), async (req, res) => {
  try {
    const { period, drivers, detailByDriverId, notFound } = await service.getDriversWithDetails(periodKeyFromQuery(req));
    if (notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    const entries = drivers
      .map((d) => {
        const detail = detailByDriverId.get(String(d.driverId));
        if (!detail) return null;
        const driverName = d.driverName || d.lightdataUsername;
        return {
          name: `liquidacion_${slug(driverName)}`,
          workbook: buildDriverWorkbook({ driverName, period, summary: detail.summary, days: detail.days }),
        };
      })
      .filter(Boolean);
    await sendZip(res, `liquidaciones_choferes_${period.from}_a_${period.to}.zip`, entries);
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/choferes/export:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Error generando el ZIP masivo" });
  }
});

// Acciones Masivas de Premio Elite (ver informe "LYNX — Agregar acciones
// masivas de Premio Elite"): registrada ANTES de /choferes/:driverId a
// propósito, mismo motivo que /choferes/export — si no, Express
// matchearía "bulk-adjustments" como si fuera un driverId. NO es un
// mecanismo nuevo: recorre todos los Drivers del período (o de un día
// puntual) y les aplica, uno por uno, el mismo ajuste ELITE_OVERRIDE que
// ya existe para un Driver individual — las acciones individuales
// (.../choferes/:driverId/adjustments de más abajo) siguen intactas.
router.put("/choferes/bulk-adjustments", can("liquidaciones.ajustar"), async (req, res) => {
  const { period, scope, scope_date: scopeDateRaw, direction, reason } = req.body || {};
  if (!period) {
    return res.status(400).json({ ok: false, error: "period es obligatorio (las acciones masivas solo aplican sobre una semana ya cerrada)" });
  }
  if (scope !== "WEEK" && scope !== "DAY") {
    return res.status(400).json({ ok: false, error: "scope debe ser 'WEEK' o 'DAY'" });
  }
  let scopeDate = null;
  if (scope === "DAY") {
    if (!scopeDateRaw) return res.status(400).json({ ok: false, error: "scope_date es obligatorio cuando scope='DAY'" });
    scopeDate = String(scopeDateRaw).trim();
  }

  try {
    const result = await service.applyBulkEliteOverride({
      periodKey: String(period).trim(),
      scopeDate,
      direction,
      reason,
      actorId: req.user?.id ?? null,
    });
    if (!result.ok) {
      const STATUS_BY_ERROR = {
        VALOR_INVALIDO: 400,
        MOTIVO_REQUERIDO: 400,
        FECHA_FUERA_DE_RANGO: 400,
        PERIODO_NO_ENCONTRADO: 404,
        PERIOD_NOT_CLOSED: 409,
      };
      const MESSAGE_BY_ERROR = {
        PERIOD_NOT_CLOSED: "Esta semana todavía está abierta — las Acciones Masivas solo aplican sobre semanas ya cerradas",
      };
      return res.status(STATUS_BY_ERROR[result.error] || 500).json({ ok: false, error: MESSAGE_BY_ERROR[result.error] || result.error });
    }
    res.json({ ok: true, appliedCount: result.appliedCount, failedCount: result.failedCount, scope: result.scope });
  } catch (err) {
    console.error("❌ Error en PUT /v1/liquidaciones/choferes/bulk-adjustments:", err);
    res.status(500).json({ ok: false, error: "Error aplicando la acción masiva" });
  }
});

router.get("/choferes/:driverId", can("liquidaciones.ver"), async (req, res) => {
  const driverId = Number(req.params.driverId);
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "driverId inválido" });
  }
  try {
    const data = await service.getDriverDetail(driverId, periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    if (!data.driverFound) {
      return res.status(404).json({ ok: false, error: `Driver ${driverId} no encontrado` });
    }
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/choferes/:driverId:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el detalle del chofer" });
  }
});

router.get("/choferes/:driverId/export", can("liquidaciones.ver"), async (req, res) => {
  const driverId = Number(req.params.driverId);
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "driverId inválido" });
  }
  try {
    const data = await service.getDriverDetail(driverId, periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    if (!data.driverFound) {
      return res.status(404).json({ ok: false, error: `Driver ${driverId} no encontrado` });
    }
    const workbook = buildDriverWorkbook({
      driverName: data.driver.name || data.driver.lightdataUsername,
      period: data.period,
      summary: data.summary,
      days: data.days,
    });
    await sendWorkbook(res, workbook, `liquidacion_${slug(data.driver.name || data.driver.lightdataUsername)}_${data.period.from}_a_${data.period.to}.xlsx`);
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/choferes/:driverId/export:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Error generando el Excel del chofer" });
  }
});

// Corrección Operativa del Delivery + override financiero de UN envío del
// lado Driver: misma delivery_operational_correction compartida con
// Clientes (ver liquidaciones.routes.js) — una corrección hecha desde acá
// es visible de inmediato desde /v1/liquidaciones/clientes, mismo
// lightdata_id. SIEMPRE valida server-side que el envío realmente
// pertenece al Driver de la URL (setDriverDeliveryOverride en el service,
// vía cadete == lightdata_username) — nunca confía en el driverId que
// manda el cliente. Body full-replace: mandar todos en su valor "vacío"
// borra la corrección/override.
const POSTAL_CODE_RE = /^\d{4}$/;
const VALID_TIERS = new Set(Object.keys(TIER_PRICE_FIELD));

router.put("/choferes/:driverId/envios/:lightdataId/override", can("liquidaciones.ajustar"), async (req, res) => {
  const driverId = Number(req.params.driverId);
  const lightdataId = Number(req.params.lightdataId);
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "driverId inválido" });
  }
  if (!Number.isInteger(lightdataId) || lightdataId <= 0) {
    return res.status(400).json({ ok: false, error: "lightdataId inválido" });
  }

  const {
    manual_price: manualPriceRaw,
    force_turbo: forceTurboRaw,
    double_price: doublePriceRaw,
    postal_code_override: postalCodeOverrideRaw,
    direccion_override: direccionOverrideRaw,
    tier_override: tierOverrideRaw,
    observation,
  } = req.body || {};

  let manualPrice = null;
  if (manualPriceRaw !== null && manualPriceRaw !== undefined && manualPriceRaw !== "") {
    manualPrice = Number(manualPriceRaw);
    if (!Number.isFinite(manualPrice) || manualPrice < 0) {
      return res.status(400).json({ ok: false, error: "manual_price debe ser un número mayor o igual a 0, o null" });
    }
  }
  const forceTurbo = forceTurboRaw === true;
  const doublePrice = doublePriceRaw === true;

  let postalCodeOverride = null;
  if (postalCodeOverrideRaw !== null && postalCodeOverrideRaw !== undefined && String(postalCodeOverrideRaw).trim() !== "") {
    postalCodeOverride = String(postalCodeOverrideRaw).trim();
    if (!POSTAL_CODE_RE.test(postalCodeOverride)) {
      return res.status(400).json({ ok: false, error: "postal_code_override debe tener 4 dígitos, o null" });
    }
  }

  let direccionOverride = null;
  if (direccionOverrideRaw !== null && direccionOverrideRaw !== undefined && String(direccionOverrideRaw).trim() !== "") {
    direccionOverride = String(direccionOverrideRaw).trim().slice(0, 500);
  }

  let tierOverride = null;
  if (tierOverrideRaw !== null && tierOverrideRaw !== undefined && String(tierOverrideRaw).trim() !== "") {
    tierOverride = String(tierOverrideRaw).trim().toUpperCase();
    if (!VALID_TIERS.has(tierOverride)) {
      return res.status(400).json({ ok: false, error: `tier_override debe ser uno de: ${[...VALID_TIERS].join(", ")}, o null` });
    }
  }

  try {
    const result = await service.setDriverDeliveryOverride({
      driverId,
      lightdataId,
      manualPrice,
      forceTurbo,
      doublePrice,
      postalCodeOverride,
      direccionOverride,
      tierOverride,
      observation: observation ? String(observation).slice(0, 2000) : null,
      actorId: req.user?.id ?? null,
    });
    if (!result.ok) {
      if (result.error === "ENVIO_NOT_FOUND") return res.status(404).json({ ok: false, error: `Envío ${lightdataId} no encontrado` });
      if (result.error === "DRIVER_NOT_FOUND") return res.status(404).json({ ok: false, error: `Driver ${driverId} no encontrado` });
      if (result.error === "DRIVER_MISMATCH") return res.status(400).json({ ok: false, error: `El envío ${lightdataId} no pertenece al Driver ${driverId}` });
      if (result.error === "PERIOD_CLOSED") return res.status(409).json({ ok: false, error: "Esta semana ya cerró — la liquidación quedó congelada y es de solo lectura" });
      if (result.error === "DAY_CLOSED") return res.status(409).json({ ok: false, error: "Ese día ya cerró (23:30) — cambiar Turbo podría alterar el Premio Elite ya decidido, es de solo lectura. CP, Dirección, Zona, Precio manual y ×2 Doble sí pueden corregirse." });
      return res.status(500).json({ ok: false, error: "Error desconocido actualizando el override" });
    }
    res.json({ ok: true, ...result.detail });
  } catch (err) {
    console.error("❌ Error en PUT /v1/liquidaciones/choferes/:driverId/envios/:lightdataId/override:", err);
    res.status(500).json({ ok: false, error: "Error actualizando el override financiero" });
  }
});

// Settlement Adjustments (ver informe "LYNX — Ajustes manuales sobre
// semanas cerradas"): capa de correcciones POR ENCIMA del snapshot
// inmutable, exclusiva de semanas YA CERRADAS (guard inverso al override de
// arriba, que exige período OPEN) — nunca reescribe driver_daily_snapshot.
// field="VEHICULO": re-tarifa TODA la semana con una de las tarifas DRIVER
// reales (scope_date se ignora). field="ELITE_OVERRIDE": fuerza el
// resultado de UN día puntual (scope_date obligatorio) a
// GANADO/PERDIDO/AUTOMATICO. Body full-replace no aplica acá — cada PUT es
// un ajuste NUEVO (append-only), nunca pisa el anterior; el historial
// completo vive en el GET de más abajo.
router.put("/choferes/:driverId/adjustments", can("liquidaciones.ajustar"), async (req, res) => {
  const driverId = Number(req.params.driverId);
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "driverId inválido" });
  }

  const { period, field, scope_date: scopeDate, new_value: newValue, reason } = req.body || {};
  if (!period) {
    return res.status(400).json({ ok: false, error: "period es obligatorio (los ajustes solo aplican sobre una semana ya cerrada)" });
  }

  try {
    const result = await service.setDriverAdjustment({
      driverId,
      periodKey: String(period).trim(),
      field,
      scopeDate: scopeDate ? String(scopeDate).trim() : null,
      newValue,
      reason,
      actorId: req.user?.id ?? null,
    });
    if (!result.ok) {
      const STATUS_BY_ERROR = {
        FIELD_INVALIDO: 400,
        MOTIVO_REQUERIDO: 400,
        TARIFA_INVALIDA: 400,
        VALOR_INVALIDO: 400,
        FECHA_REQUERIDA: 400,
        FECHA_FUERA_DE_RANGO: 400,
        PERIODO_NO_ENCONTRADO: 404,
        DRIVER_NOT_FOUND: 404,
        PERIOD_NOT_CLOSED: 409,
      };
      const MESSAGE_BY_ERROR = {
        PERIOD_NOT_CLOSED: "Esta semana todavía está abierta — los Ajustes Manuales solo aplican sobre semanas ya cerradas",
      };
      return res.status(STATUS_BY_ERROR[result.error] || 500).json({ ok: false, error: MESSAGE_BY_ERROR[result.error] || result.error });
    }
    res.json({ ok: true, ...result.detail });
  } catch (err) {
    console.error("❌ Error en PUT /v1/liquidaciones/choferes/:driverId/adjustments:", err);
    res.status(500).json({ ok: false, error: "Error aplicando el ajuste manual" });
  }
});

router.get("/choferes/:driverId/adjustments/history", can("liquidaciones.ver"), async (req, res) => {
  const driverId = Number(req.params.driverId);
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "driverId inválido" });
  }
  const periodKey = periodKeyFromQuery(req);
  if (!periodKey) {
    return res.status(400).json({ ok: false, error: "period es obligatorio" });
  }
  try {
    const result = await service.getDriverAdjustmentHistory(driverId, periodKey);
    if (!result.ok) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    res.json({ ok: true, history: result.history });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/choferes/:driverId/adjustments/history:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el historial de ajustes" });
  }
});

module.exports = router;
