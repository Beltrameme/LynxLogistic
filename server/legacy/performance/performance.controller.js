// HTTP: solo parsea/valida query params y devuelve el DTO del service.
// Ninguna regla de negocio vive acá (ver performance.service.js).
const service = require("./performance.service");
const { VALID_PERIOD_KEYS, isValidDateKey, daysBetweenKeys, MAX_CUSTOM_RANGE_DAYS } = require("./performance.periods");
const { SHIPPING_TYPES } = require("./performance.shipping");
const { STATUS_DETAIL_GROUPS } = require("./performance.statusBreakdown");
const { SLA_DETAIL_GROUPS } = require("./performance.sla");

const VALID_PERIODS_SET = new Set(VALID_PERIOD_KEYS);
const VALID_SHIPPING_TYPES_SET = new Set(SHIPPING_TYPES);
const VALID_STATUS_DETAIL_GROUPS = Object.keys(STATUS_DETAIL_GROUPS);
const VALID_SLA_DETAIL_GROUPS = Object.keys(SLA_DETAIL_GROUPS);
const DETAIL_MAX_LIMIT = 200;
const DETAIL_DEFAULT_LIMIT = 50;

// Drill-down opcional, dos sabores sobre el mismo mecanismo genérico:
// `statusDetail` (operationalStatus, sección 7 de una iteración anterior) y
// `slaDetail` (SLA exacto, sección 12 de esta iteración). Mismo criterio de
// validación "400 explícito, nunca silencioso" para ambos.
function parseDetailRequest(query, { param, limitParam, offsetParam, validGroups, paramLabel }) {
  const groupRaw = typeof query[param] === "string" ? query[param].trim() : "";
  if (!groupRaw) return { request: null };

  if (!validGroups.includes(groupRaw)) {
    return {
      error: `${paramLabel} inválido ('${groupRaw}'). Valores permitidos: ${validGroups.join(", ")}.`,
    };
  }

  let limit = DETAIL_DEFAULT_LIMIT;
  if (query[limitParam] !== undefined) {
    limit = Number(query[limitParam]);
    if (!Number.isInteger(limit) || limit < 1 || limit > DETAIL_MAX_LIMIT) {
      return { error: `${limitParam} debe ser un entero entre 1 y ${DETAIL_MAX_LIMIT}.` };
    }
  }

  let offset = 0;
  if (query[offsetParam] !== undefined) {
    offset = Number(query[offsetParam]);
    if (!Number.isInteger(offset) || offset < 0) {
      return { error: `${offsetParam} debe ser un entero >= 0.` };
    }
  }

  return { request: { group: groupRaw, limit, offset } };
}

// `period=custom` exige `from`/`to` propios (YYYY-MM-DD, from<=to, dentro
// del tope de rango). Nunca se completan en silencio: si falta o está mal
// formado alguno, 400 explícito en vez de caer a "current_week" como hace
// el resto de los períodos desconocidos.
function parseCustomRange(query) {
  const fromRaw = typeof query.from === "string" ? query.from.trim() : "";
  const toRaw = typeof query.to === "string" ? query.to.trim() : "";

  if (!fromRaw || !toRaw) {
    return { error: "period=custom requiere los parámetros 'from' y 'to' (YYYY-MM-DD)." };
  }
  if (!isValidDateKey(fromRaw) || !isValidDateKey(toRaw)) {
    return { error: "Formato de fecha inválido en 'from'/'to'. Usar YYYY-MM-DD, ej: 2026-08-21." };
  }
  if (fromRaw > toRaw) {
    return { error: "'from' no puede ser posterior a 'to'." };
  }
  if (daysBetweenKeys(fromRaw, toRaw) > MAX_CUSTOM_RANGE_DAYS) {
    return { error: `El rango personalizado no puede superar ${MAX_CUSTOM_RANGE_DAYS} días.` };
  }
  return { range: { from: fromRaw, to: toRaw } };
}

async function getAdminDashboard(req, res) {
  const requestedPeriod = typeof req.query.period === "string" ? req.query.period : "";
  const period = VALID_PERIODS_SET.has(requestedPeriod) ? requestedPeriod : "current_week";

  let customRange = null;
  if (period === "custom") {
    const parsed = parseCustomRange(req.query);
    if (parsed.error) {
      return res.status(400).json({ ok: false, error: parsed.error });
    }
    customRange = parsed.range;
  }

  // `shippingType` no confía en el frontend: si viene y no es uno de los
  // valores conocidos, 400 — nunca cae en silencio a "all".
  const requestedShippingType = typeof req.query.shippingType === "string" ? req.query.shippingType : "all";
  if (!VALID_SHIPPING_TYPES_SET.has(requestedShippingType)) {
    return res.status(400).json({
      ok: false,
      error: `shippingType inválido ('${requestedShippingType}'). Valores permitidos: ${SHIPPING_TYPES.join(", ")}.`,
    });
  }

  const statusDetailParsed = parseDetailRequest(req.query, {
    param: "statusDetail",
    limitParam: "statusDetailLimit",
    offsetParam: "statusDetailOffset",
    validGroups: VALID_STATUS_DETAIL_GROUPS,
    paramLabel: "statusDetail",
  });
  if (statusDetailParsed.error) {
    return res.status(400).json({ ok: false, error: statusDetailParsed.error });
  }

  const slaDetailParsed = parseDetailRequest(req.query, {
    param: "slaDetail",
    limitParam: "slaDetailLimit",
    offsetParam: "slaDetailOffset",
    validGroups: VALID_SLA_DETAIL_GROUPS,
    paramLabel: "slaDetail",
  });
  if (slaDetailParsed.error) {
    return res.status(400).json({ ok: false, error: slaDetailParsed.error });
  }

  try {
    const data = await service.getAdminPerformance(
      period,
      customRange,
      requestedShippingType,
      statusDetailParsed.request,
      slaDetailParsed.request
    );
    return res.status(200).json({ ok: true, ...data });
  } catch (error) {
    console.error("❌ Error calculando performance admin:", error);
    return res.status(500).json({ ok: false, error: error.message });
  }
}

module.exports = { getAdminDashboard };
