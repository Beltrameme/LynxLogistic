// Liquidación Legacy — Liquidaciones > Clientes. Todo lo financiero acá
// gatea con requireAdminPermit("finance_access") — capacidad restringida,
// arranca en FALSE para todos, sin backfill (ver server/auth/roles.js).
// Incluye los exports Excel (individual y masivo) y el override financiero
// manual por envío: todos consumen/escriben a través de
// liquidaciones.service.js — nunca recalculan un precio por su cuenta (ver
// liquidacionesExport.js / pricing.service.js).
//
// Fuera de alcance en esta etapa (deliberado, ver informe de diseño):
// Driver pricing/mapping, premios, reportes de coordinación, colectas,
// cobranzas, reclamos de Drivers, direcciones repetidas, cierre 23:00,
// cierre semanal, snapshots financieros, PDF (no hay generación de PDF
// reutilizable en el repo, ver informe).
const express = require("express");
const router = express.Router();
const { requireAdminPermit } = require("../../auth/roles");
// Ver y exportar piden liquidaciones.ver; corregir importes, ajustes y premios,
// liquidaciones.ajustar. Quien tiene finance_access conserva los dos.
const { can } = require("../../auth/permissions");
const { pool } = require("../../config/database");
const service = require("./liquidaciones.service");
// Dashboard (ver informe "Liquidaciones — Cierre de la semana", Parte 4):
// el Excel resumen necesita Stores Y Choferes — reutiliza
// driverLiquidaciones.service.js tal cual, nunca una segunda fuente de
// datos de Choferes.
const driverService = require("../driverLiquidaciones/driverLiquidaciones.service");
const settlementPeriod = require("./settlementPeriod.service");
const { buildClienteWorkbook, buildCajaWorkbook, buildDashboardWorkbook, sendWorkbook, sendZip } = require("./liquidacionesExport");
const { TIER_PRICE_FIELD } = require("./pricing.service");

// ?period=YYYY-MM-DD (period_key de settlement_periods): abre una semana
// HISTÓRICA cerrada, exactamente igual que la actual — mismos endpoints,
// mismo cálculo, ver informe "Sprint Final — Cierre semanal", Parte 4.
// Ausente = período abierto actual (comportamiento de siempre, sin cambios).
function periodKeyFromQuery(req) {
  const raw = req.query?.period;
  return raw ? String(raw).trim() : null;
}

function slug(name) {
  return String(name || "cliente")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "cliente";
}

// Historial de liquidaciones (ver informe "Sprint Final — Cierre semanal",
// Parte 3): SOLO semanas cerradas. Registrada antes que nada más para que
// ninguna otra ruta la intercepte.
router.get("/periodos", can("liquidaciones.ver"), async (_req, res) => {
  try {
    const closed = await settlementPeriod.listClosedPeriods(pool);
    const current = await settlementPeriod.getOrOpenCurrentPeriod(pool);
    res.json({ ok: true, current, closed });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/periodos:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el historial de liquidaciones" });
  }
});

router.get("/clientes", can("liquidaciones.ver"), async (req, res) => {
  try {
    const data = await service.getClientesSummary(periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/clientes:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo Liquidaciones > Clientes" });
  }
});

// Registrada ANTES de /clientes/:storeId a propósito: si no, Express
// matchearía "export" como si fuera un storeId.
//
// Masivo = ZIP con un .xlsx POR Store, cada uno generado con
// buildClienteWorkbook — EXACTAMENTE la misma función que la descarga
// individual (ver informe "Sprint Operativo — cierre", Parte 3). Nunca una
// segunda versión del contenido del Excel.
router.get("/clientes/export", can("liquidaciones.ver"), async (req, res) => {
  try {
    const { period, clients, detailByStoreId, notFound } = await service.getClientesWithDetails(periodKeyFromQuery(req));
    if (notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    const entries = clients
      .map((c) => {
        const detail = detailByStoreId.get(String(c.storeId));
        if (!detail) return null;
        return {
          name: `liquidacion_${slug(c.storeName)}`,
          workbook: buildClienteWorkbook({ storeName: c.storeName, period, summary: detail.summary, deliveries: detail.deliveries }),
        };
      })
      .filter(Boolean);
    await sendZip(res, `liquidaciones_clientes_${period.from}_a_${period.to}.zip`, entries);
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/clientes/export:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Error generando el ZIP masivo" });
  }
});

// Dashboard: Excel resumen único (2 hojas, Stores + Choferes) — ver informe
// "Liquidaciones — Cierre de la semana", Parte 4. Reutiliza exactamente
// getClientesWithDetails()/getDriversWithDetails() — mismos números que ya
// se ven en pantalla en el Dashboard, nunca un cálculo nuevo.
router.get("/dashboard/export", can("liquidaciones.ver"), async (req, res) => {
  try {
    const periodKey = periodKeyFromQuery(req);
    const [storesResult, driversResult] = await Promise.all([
      service.getClientesWithDetails(periodKey),
      driverService.getDriversWithDetails(periodKey),
    ]);
    if (storesResult.notFound || driversResult.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    const { period, clients } = storesResult;
    const { drivers } = driversResult;
    const workbook = buildDashboardWorkbook({ period, stores: clients, drivers });
    await sendWorkbook(res, workbook, `dashboard_liquidaciones_${period.from}_a_${period.to}.xlsx`);
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/dashboard/export:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Error generando el Excel del Dashboard" });
  }
});

// Caja (ver informe "Sprint Operativo — cierre", Parte 5): SOLO envíos con
// cobranza > 0 — nunca liquidación. Reutiliza getClientesWithDetails()
// (misma pasada de fetch+pricing de siempre), nunca una consulta nueva.
router.get("/caja", can("liquidaciones.ver"), async (req, res) => {
  try {
    const data = await service.getCajaEnvios(periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/caja:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo la Caja" });
  }
});

router.get("/caja/export", can("liquidaciones.ver"), async (req, res) => {
  try {
    const { period, envios, notFound } = await service.getCajaEnvios(periodKeyFromQuery(req));
    if (notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    const workbook = buildCajaWorkbook({ period, envios });
    await sendWorkbook(res, workbook, `caja_${period.from}_a_${period.to}.xlsx`);
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/caja/export:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Error generando el Excel de Caja" });
  }
});

router.get("/clientes/:storeId", can("liquidaciones.ver"), async (req, res) => {
  const storeId = Number(req.params.storeId);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
  }
  try {
    const data = await service.getClienteDetail(storeId, periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    if (!data.storeFound) {
      return res.status(404).json({ ok: false, error: `Store ${storeId} no encontrado` });
    }
    res.json({ ok: true, ...data });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/clientes/:storeId:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el detalle del cliente" });
  }
});

router.get("/clientes/:storeId/export", can("liquidaciones.ver"), async (req, res) => {
  const storeId = Number(req.params.storeId);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
  }
  try {
    const data = await service.getClienteDetail(storeId, periodKeyFromQuery(req));
    if (data.notFound) return res.status(404).json({ ok: false, error: "Período no encontrado" });
    if (!data.storeFound) {
      return res.status(404).json({ ok: false, error: `Store ${storeId} no encontrado` });
    }
    const workbook = buildClienteWorkbook({
      storeName: data.store.name,
      period: data.period,
      summary: data.summary,
      deliveries: data.deliveries,
    });
    await sendWorkbook(res, workbook, `liquidacion_${slug(data.store.name)}_${data.period.from}_a_${data.period.to}.xlsx`);
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/clientes/:storeId/export:", err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: "Error generando el Excel del cliente" });
  }
});

// Corrección Operativa del Delivery (CP/dirección/zona/Turbo/×2 Doble,
// ver informe "LYNX — Corrección Operativa del Delivery + Auditoría
// Premio Elite", Parte 1) + override financiero (precio manual/cobranza)
// de UN envío. NUNCA toca legacy.envios — la corrección operativa vive en
// delivery_operational_correction, compartida con Choferes (una corrección
// hecha acá es visible de inmediato desde /v1/liquidaciones/choferes,
// mismo lightdata_id). SIEMPRE valida server-side que el envío realmente
// pertenece al Store de la URL (setDeliveryOverride en el service) — nunca
// confía en el storeId que manda el cliente. Body full-replace: mandar
// todos en su valor "vacío" borra la corrección/override.
const POSTAL_CODE_RE = /^\d{4}$/;
const VALID_TIERS = new Set(Object.keys(TIER_PRICE_FIELD));

router.put("/clientes/:storeId/envios/:lightdataId/override", can("liquidaciones.ajustar"), async (req, res) => {
  const storeId = Number(req.params.storeId);
  const lightdataId = Number(req.params.lightdataId);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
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
    cobranza_override: cobranzaOverrideRaw,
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

  // Cobranza (ver informe "Nueva respuesta LightData"): mismo patrón que
  // manual_price — agregarse/editarse/eliminarse mandando null.
  let cobranzaOverride = null;
  if (cobranzaOverrideRaw !== null && cobranzaOverrideRaw !== undefined && cobranzaOverrideRaw !== "") {
    cobranzaOverride = Number(cobranzaOverrideRaw);
    if (!Number.isFinite(cobranzaOverride) || cobranzaOverride < 0) {
      return res.status(400).json({ ok: false, error: "cobranza_override debe ser un número mayor o igual a 0, o null" });
    }
  }

  try {
    const result = await service.setDeliveryOverride({
      storeId,
      lightdataId,
      manualPrice,
      forceTurbo,
      doublePrice,
      postalCodeOverride,
      direccionOverride,
      tierOverride,
      cobranzaOverride,
      observation: observation ? String(observation).slice(0, 2000) : null,
      actorId: req.user?.id ?? null,
    });
    if (!result.ok) {
      if (result.error === "ENVIO_NOT_FOUND") return res.status(404).json({ ok: false, error: `Envío ${lightdataId} no encontrado` });
      if (result.error === "STORE_MISMATCH") return res.status(400).json({ ok: false, error: `El envío ${lightdataId} no pertenece al Store ${storeId}` });
      if (result.error === "PERIOD_CLOSED") return res.status(409).json({ ok: false, error: "Esta semana ya cerró — la liquidación quedó congelada y es de solo lectura" });
      return res.status(500).json({ ok: false, error: "Error desconocido actualizando el override" });
    }
    res.json({ ok: true, ...result.detail });
  } catch (err) {
    console.error("❌ Error en PUT /v1/liquidaciones/clientes/:storeId/envios/:lightdataId/override:", err);
    res.status(500).json({ ok: false, error: "Error actualizando el override financiero" });
  }
});

// --- Configuración mínima (E16): descuento por Store y mapeo nombre
// legacy -> Store. La tarifa asignada a un Store ya se administra desde la
// pantalla de Stores existente (/admin/stores, PUT /v2/stores/:id) — no se
// duplica acá. Nada de esto es un administrador masivo: son 2 operaciones
// puntuales, explícitas, sin heurísticas.

router.get("/config/stores", can("liquidaciones.ver"), async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.nombre_fantasia, s.tarifa_id, t.name AS tariff_name,
              COALESCE(fc.descuento, 0) AS descuento,
              fc.forma_pago AS forma_pago,
              COALESCE(
                (SELECT array_agg(m.legacy_nombre_fantasia ORDER BY m.legacy_nombre_fantasia)
                   FROM public.legacy_store_map m WHERE m.store_id = s.id),
                ARRAY[]::text[]
              ) AS legacy_names
         FROM public.store_data s
         LEFT JOIN public.tariffs t ON t.id = s.tarifa_id
         LEFT JOIN public.legacy_store_financial_config fc ON fc.store_id = s.id
        ORDER BY s.nombre_fantasia`
    );
    res.json({ ok: true, stores: rows });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/config/stores:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo configuración de Stores" });
  }
});

// Body: { descuento: 0.05 } — 0 a 1 (0%..100%), ver legacy_store_financial_config.
router.put("/config/stores/:storeId/descuento", can("liquidaciones.ajustar"), async (req, res) => {
  const storeId = Number(req.params.storeId);
  const { descuento } = req.body;
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
  }
  const value = Number(descuento);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    return res.status(400).json({ ok: false, error: "descuento debe ser un número entre 0 y 1 (0%..100%)" });
  }
  try {
    const store = await pool.query(`SELECT id FROM public.store_data WHERE id = $1`, [storeId]);
    if (!store.rows.length) {
      return res.status(404).json({ ok: false, error: `Store ${storeId} no encontrado` });
    }
    await pool.query(
      `INSERT INTO public.legacy_store_financial_config (store_id, descuento, updated_by, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (store_id) DO UPDATE SET descuento = EXCLUDED.descuento, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [storeId, value, req.user?.id ?? null]
    );
    res.json({ ok: true, message: `Descuento actualizado para Store ${storeId}`, storeId, descuento: value });
  } catch (err) {
    console.error("❌ Error en PUT /v1/liquidaciones/config/stores/:storeId/descuento:", err);
    res.status(500).json({ ok: false, error: "Error actualizando el descuento" });
  }
});

const FORMA_PAGO_VALUES = ["EFECTIVO", "TRANSFERENCIA_SIN_FACTURA", "TRANSFERENCIA_FACTURA_C", "TRANSFERENCIA_FACTURA_A"];

// Body: { formaPago: "EFECTIVO" | "TRANSFERENCIA" | "CUENTA_CORRIENTE" | "OTRO" | null } — ver legacy_store_financial_config.
router.put("/config/stores/:storeId/forma-pago", can("liquidaciones.ajustar"), async (req, res) => {
  const storeId = Number(req.params.storeId);
  const { formaPago } = req.body;
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
  }
  const value = formaPago === "" || formaPago === undefined ? null : formaPago;
  if (value !== null && !FORMA_PAGO_VALUES.includes(value)) {
    return res.status(400).json({ ok: false, error: `formaPago debe ser uno de: ${FORMA_PAGO_VALUES.join(", ")}` });
  }
  try {
    const store = await pool.query(`SELECT id FROM public.store_data WHERE id = $1`, [storeId]);
    if (!store.rows.length) {
      return res.status(404).json({ ok: false, error: `Store ${storeId} no encontrado` });
    }
    await pool.query(
      `INSERT INTO public.legacy_store_financial_config (store_id, forma_pago, updated_by, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (store_id) DO UPDATE SET forma_pago = EXCLUDED.forma_pago, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [storeId, value, req.user?.id ?? null]
    );
    res.json({ ok: true, message: `Forma de pago actualizada para Store ${storeId}`, storeId, formaPago: value });
  } catch (err) {
    console.error("❌ Error en PUT /v1/liquidaciones/config/stores/:storeId/forma-pago:", err);
    res.status(500).json({ ok: false, error: "Error actualizando la forma de pago" });
  }
});

// Body: { legacyNombreFantasia: "LOVE IS BACK 3", storeId: 1 } — mapeo
// EXPLÍCITO, uno por vez. Nunca fuzzy, nunca auto-create de Stores acá.
router.post("/config/store-map", can("liquidaciones.ajustar"), async (req, res) => {
  const legacyNombreFantasia = String(req.body?.legacyNombreFantasia || "").trim();
  const storeId = Number(req.body?.storeId);
  if (!legacyNombreFantasia) {
    return res.status(400).json({ ok: false, error: "legacyNombreFantasia es requerido" });
  }
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
  }
  try {
    const store = await pool.query(`SELECT id, nombre_fantasia FROM public.store_data WHERE id = $1`, [storeId]);
    if (!store.rows.length) {
      return res.status(404).json({ ok: false, error: `Store ${storeId} no encontrado` });
    }
    const inserted = await pool.query(
      `INSERT INTO public.legacy_store_map (legacy_nombre_fantasia, store_id, mapped_by, mapped_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (legacy_nombre_fantasia) DO NOTHING
       RETURNING id`,
      [legacyNombreFantasia, storeId, req.user?.id ?? null]
    );
    if (!inserted.rows.length) {
      return res.status(409).json({ ok: false, error: `"${legacyNombreFantasia}" ya está mapeado a otro Store` });
    }
    res.status(201).json({
      ok: true,
      message: `"${legacyNombreFantasia}" mapeado a ${store.rows[0].nombre_fantasia}`,
      legacyNombreFantasia,
      storeId,
    });
  } catch (err) {
    console.error("❌ Error en POST /v1/liquidaciones/config/store-map:", err);
    res.status(500).json({ ok: false, error: "Error creando el mapeo" });
  }
});

// Alias Legacy de UN Store (ver informe "LYNX — Mejoras Frontend —
// Auditoría del ciclo semanal", Parte 1): lista completa con id, para que
// el tab Legacy del modal de Store pueda ofrecer "eliminar" por id, sin
// tener que adivinar contra el array plano de nombres que ya devuelve
// GET /config/stores (ese endpoint no cambia, sigue igual).
router.get("/config/stores/:storeId/aliases", can("liquidaciones.ver"), async (req, res) => {
  const storeId = Number(req.params.storeId);
  if (!Number.isInteger(storeId) || storeId <= 0) {
    return res.status(400).json({ ok: false, error: "storeId inválido" });
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, legacy_nombre_fantasia, mapped_at
         FROM public.legacy_store_map
        WHERE store_id = $1
        ORDER BY legacy_nombre_fantasia`,
      [storeId]
    );
    res.json({ ok: true, aliases: rows });
  } catch (err) {
    console.error("❌ Error en GET /v1/liquidaciones/config/stores/:storeId/aliases:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo los alias Legacy del Store" });
  }
});

// Elimina UN alias Legacy por id (nunca por nombre, evita ambigüedad con
// caracteres especiales en la URL). Nunca toca store_data ni ninguna
// relación de Mercado Libre/Accounts — legacy_store_map es una tabla
// aparte, exclusivamente de mapeo de nombres.
router.delete("/config/store-map/:id", can("liquidaciones.ajustar"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  try {
    const { rows } = await pool.query(
      `DELETE FROM public.legacy_store_map WHERE id = $1 RETURNING legacy_nombre_fantasia`,
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: `Alias ${id} no encontrado` });
    }
    res.json({ ok: true, message: `Alias "${rows[0].legacy_nombre_fantasia}" eliminado` });
  } catch (err) {
    console.error("❌ Error en DELETE /v1/liquidaciones/config/store-map/:id:", err);
    res.status(500).json({ ok: false, error: "Error eliminando el alias Legacy" });
  }
});

module.exports = router;
