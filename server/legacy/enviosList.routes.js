// Envíos > Lista legacy: listado paginado/filtrable de solo lectura sobre
// legacy.envios (la fuente que puebla el poller de Lightdata). Pantalla
// nueva, no reemplaza ni toca GET /v2/deliveries (public.deliveries).
const express = require("express");
const router = express.Router();
const { can } = require("../auth/permissions");
const repo = require("./enviosList.repository");
const { fetchFullHistoryByLightdataId } = require("./lightdata/enviosEstadoHistorial.repository");
const { isValidDateKey } = require("./performance/performance.periods");
const { STATUS_KEYS } = require("./performance/performance.statusBreakdown");

// ítem 8b: "estado" ahora es un multiselect de categorías operacionales
// canónicas (classifyOperationalStatus/STATUS_KEYS), no un texto crudo
// contra la columna `estado` (ese era el bug: ILIKE '%entregado%' también
// matcheaba "No entregado"). Acepta el mismo query param repetido
// (?estado=DELIVERED&estado=IN_PROGRESS, lo que Express ya devuelve como
// array) o CSV (?estado=DELIVERED,IN_PROGRESS) — el frontend (fetch con
// URLSearchParams) manda CSV, así que ambas formas quedan soportadas acá
// sin costo extra.
function parseEstadoParam(rawEstado) {
  if (rawEstado === undefined || rawEstado === null || rawEstado === "") return [];
  const list = Array.isArray(rawEstado) ? rawEstado : String(rawEstado).split(",");
  return list.map((s) => String(s).trim().toUpperCase()).filter(Boolean);
}

// Mismo permiso que el resto de los endpoints legacy de datos
// (server/legacy/data.js, server/legacy/performance/performance.routes.js).
router.get("/", can("envios.ver"), async (req, res) => {
  try {
    const { from, to } = req.query;
    if (from && !isValidDateKey(String(from))) {
      return res.status(400).json({ ok: false, error: "Parámetro 'from' inválido — formato esperado YYYY-MM-DD" });
    }
    if (to && !isValidDateKey(String(to))) {
      return res.status(400).json({ ok: false, error: "Parámetro 'to' inválido — formato esperado YYYY-MM-DD" });
    }
    if (from && to && String(from) > String(to)) {
      return res.status(400).json({ ok: false, error: "'from' no puede ser posterior a 'to'" });
    }

    const estadoList = parseEstadoParam(req.query.estado);
    const invalidEstado = estadoList.filter((key) => !STATUS_KEYS.includes(key));
    if (invalidEstado.length) {
      return res.status(400).json({
        ok: false,
        error: `Parámetro 'estado' inválido: ${invalidEstado.join(", ")}. Valores permitidos: ${STATUS_KEYS.join(", ")}`,
      });
    }

    const result = await repo.listEnvios({
      page: req.query.page,
      pageSize: req.query.pageSize,
      search: req.query.search,
      estado: estadoList,
      cliente: req.query.cliente,
      chofer: req.query.chofer,
      origen: req.query.origen,
      from,
      to,
      sortBy: req.query.sortBy,
      sortDir: req.query.sortDir,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("❌ Error en GET /v1/envios-legacy:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el listado legacy de envíos" });
  }
});

// Detalle de un envío puntual — mismo permiso que el listado, read-only,
// lightdata_id como identificador (ver enviosList.repository.js).
router.get("/:id", can("envios.ver"), async (req, res) => {
  try {
    const envio = await repo.getEnvioById(req.params.id);
    if (!envio) return res.status(404).json({ ok: false, error: "Envío no encontrado" });
    res.json({ ok: true, envio });
  } catch (err) {
    console.error("❌ Error en GET /v1/envios-legacy/:id:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el detalle del envío" });
  }
});

// Historial operativo crudo de un envío puntual (ver "LYNX — FASE 2:
// Delivery Detail + History"), lightdata_id como identificador — mismo
// permiso que el detalle, misma fila de datos, sin ninguna interpretación.
// A diferencia de operationalCloseResolver/fetchPollerHistoryByLightdataIds
// (que filtran source='poller' porque son la vista autoritativa que usa
// Elite), esta ruta es deliberadamente de investigación/UI: devuelve TODAS
// las fuentes reales existentes, sin tocar ninguna decisión del motor.
// Deliberadamente NO afirma "historial completo" ni "incompleto" — la
// tabla es autoritativa solo desde su propio deploy (ver comentario en
// server/migration), un historial vacío o corto no implica que el envío
// no tuvo transiciones, solo que no se registraron después del deploy.
router.get("/:id/history", can("envios.ver"), async (req, res) => {
  try {
    const envio = await repo.getEnvioById(req.params.id);
    if (!envio) return res.status(404).json({ ok: false, error: "Envío no encontrado" });

    const historial = await fetchFullHistoryByLightdataId(req.params.id);
    res.json({ ok: true, lightdata_id: envio.lightdata_id, historial });
  } catch (err) {
    console.error("❌ Error en GET /v1/envios-legacy/:id/history:", err);
    res.status(500).json({ ok: false, error: "Error obteniendo el historial del envío" });
  }
});

module.exports = router;
