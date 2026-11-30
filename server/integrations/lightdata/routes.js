// Monitoreo del adaptador LightData -> Current (TRANSITORIO). Lo lee la
// pantalla Sistema → LightData (src/pages/LightdataMonitorPage.tsx).
//   GET /v2/integrations/lightdata/status
//     Modo y activación del sincronizador, última pasada (del sincronizador y
//     de la copia de estados), totales de la activación actual, desfase,
//     importados en las últimas 24 h y excepciones abiertas por motivo.
//   GET /v2/integrations/lightdata/unmapped-clients
//     «Cliente sin tienda» agrupado por cliente, con su mapeo vigente.
//   PUT /v2/integrations/lightdata/unmapped-clients   { cliente, status }
//     Cierra (RESOLVED | IGNORED) todas las de un cliente.
//   GET /v2/integrations/lightdata/reconciliation?from=&to=&all=1&format=csv
//     Conciliación Legacy -> Current de solo lectura: cada envío que entró a
//     Legacy en el rango (por defecto, desde la activación), si está en
//     Current y, si no, por qué. format=csv descarga el detalle.
// Sin las tablas (falta server/migration) responden 503 SCHEMA_MISSING.

const express = require("express");
const { pool } = require("../../config/database");
const { can } = require("../../auth/permissions");
const { SCHEMA_MISSING, isSchemaMissing } = require("../../current/integrations/schemaMissing");
const rules = require("./rules");
const repo = require("./repository");
const syncJob = require("./syncJob");
const reconciliation = require("./reconciliation");
const statusSync = require("./statusSync");

const router = express.Router();
const permit = can("sistema.monitoreo");

// En segundos: un intervalo corto (pruebas) redondeado a minutos daba 0.
// Mismo default que server/index.js.
function intervalSeconds(value) {
  return Math.round((Number(value) || 300000) / 1000);
}

// Envíos que entraron a Current desde LightData en las últimas 24 h, según
// por dónde: los que creó el sincronizador (su decisión IMPORTED apunta al
// mismo envío) y el resto, que entró al escanear. La ref 'lightdata' se crea
// en la misma transacción que el envío, así que su fecha es la del alta.
async function importedLast24h(db) {
  const { rows } = await db.query(
    `SELECT count(*) FILTER (WHERE s.lightdata_id IS NOT NULL)::int AS sync,
            count(*) FILTER (WHERE s.lightdata_id IS NULL)::int AS scan
       FROM public.delivery_external_refs r
       JOIN public.deliveries d   ON d.id = r.delivery_id
       JOIN public.account_data a ON a.id = d.account_id AND a.provider = 'lightdata'
       LEFT JOIN public.lightdata_current_sync s
              ON s.lightdata_id = r.external_id::bigint AND s.decision = 'IMPORTED' AND s.delivery_id = r.delivery_id
      WHERE r.provider = 'lightdata' AND r.created_at >= NOW() - INTERVAL '24 hours'`
  );
  return rows[0] ?? { sync: 0, scan: 0 };
}

router.get("/status", permit, async (_req, res) => {
  try {
    const report = await repo.syncReport(pool, syncJob.NAME, { finals: rules.SYNC_FINAL, lookbackDays: rules.lookbackDays() });
    const statusPass = await pool.query(
      `SELECT last_run_at, last_result FROM public.integration_sync_state WHERE name = $1`, [statusSync.STATE_NAME]
    );
    const exc = await pool.query(
      `SELECT reason, count(*)::int AS n FROM public.integration_exceptions
        WHERE status = 'OPEN' AND provider IN ('lightdata', 'mercadolibre')
        GROUP BY reason ORDER BY reason`
    );
    res.json({
      ok: true,
      scan_import: rules.isEnabled() ? "on" : "off",
      sync_mode: rules.syncMode(),
      oauth_wait_seconds: Math.round(rules.oauthWaitMs() / 1000),
      sync_interval_seconds: intervalSeconds(process.env.LIGHTDATA_CURRENT_SYNC_INTERVAL_MS),
      status_interval_seconds: intervalSeconds(process.env.LIGHTDATA_CURRENT_STATUS_INTERVAL_MS),
      sync_lookback_days: rules.lookbackDays(),
      ...report,
      status_pass: statusPass.rows[0] ?? null,
      imported_24h: await importedLast24h(pool),
      open_exceptions: Object.fromEntries(exc.rows.map((r) => [r.reason, r.n])),
    });
  } catch (err) {
    if (isSchemaMissing(err)) return res.status(503).json(SCHEMA_MISSING);
    console.error("❌ /v2/integrations/lightdata/status", err);
    res.status(500).json({ ok: false, error: "No se pudo leer el estado de la integración" });
  }
});

router.get("/unmapped-clients", permit, async (_req, res) => {
  try {
    res.json({ ok: true, clients: await repo.unmappedClients(pool) });
  } catch (err) {
    if (isSchemaMissing(err)) return res.status(503).json(SCHEMA_MISSING);
    console.error("❌ /v2/integrations/lightdata/unmapped-clients", err);
    res.status(500).json({ ok: false, error: "No se pudieron leer los clientes sin tienda" });
  }
});

router.put("/unmapped-clients", permit, async (req, res) => {
  const cliente = typeof req.body?.cliente === "string" ? req.body.cliente : null;
  const status = String(req.body?.status ?? "");
  if (cliente === null) return res.status(400).json({ ok: false, error: "cliente es requerido (puede ser vacío)" });
  if (!["RESOLVED", "IGNORED"].includes(status)) return res.status(400).json({ ok: false, error: "status tiene que ser RESOLVED o IGNORED" });
  try {
    const closed = await repo.closeUnmappedClient(pool, {
      cliente, status, by: req.user?.username ?? String(req.user?.id ?? "admin"),
    });
    res.json({ ok: true, closed });
  } catch (err) {
    if (isSchemaMissing(err)) return res.status(503).json(SCHEMA_MISSING);
    console.error("❌ PUT /v2/integrations/lightdata/unmapped-clients", err);
    res.status(500).json({ ok: false, error: "No se pudieron cerrar las excepciones del cliente" });
  }
});

router.get("/reconciliation", permit, async (req, res) => {
  try {
    const csv = req.query.format === "csv";
    const out = await reconciliation.reconcile(pool, {
      from: req.query.from || null, to: req.query.to || null, all: csv ? req.query.all !== "0" : req.query.all === "1",
    });
    if (csv) {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="conciliacion-lightdata.csv"`);
      return res.send(reconciliation.toCsv(out.rows));
    }
    res.json({ ok: true, ...out });
  } catch (err) {
    if (err.statusCode === 400) return res.status(400).json({ ok: false, error: err.message });
    if (isSchemaMissing(err)) return res.status(503).json(SCHEMA_MISSING);
    console.error("❌ /v2/integrations/lightdata/reconciliation", err);
    res.status(500).json({ ok: false, error: "No se pudo armar la conciliación" });
  }
});

router.get("/reconciliation/daily", permit, async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 365);
    const { rows } = await pool.query(
      `SELECT day::text AS day, range_from, range_to, total, missing, categories, created_at
         FROM public.lightdata_reconciliation_runs ORDER BY day DESC LIMIT $1`, [limit]);
    res.json({ ok: true, runs: rows });
  } catch (err) {
    console.error("❌ /v2/integrations/lightdata/reconciliation/daily", err);
    res.status(500).json({ ok: false, error: "No se pudieron leer las conciliaciones diarias" });
  }
});

const DAILY_COLUMNS = ["did", "tienda", "cliente", "origen", "category", "decision"];

router.get("/reconciliation/daily/:day", permit, async (req, res) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(req.params.day)) return res.status(400).json({ ok: false, error: "El día va como AAAA-MM-DD" });
  try {
    const { rows } = await pool.query(
      `SELECT day::text AS day, range_from, range_to, total, missing, categories, missing_rows, created_at
         FROM public.lightdata_reconciliation_runs WHERE day = $1::date`, [req.params.day]);
    if (!rows.length) return res.status(404).json({ ok: false, error: "No hay conciliación guardada para ese día" });
    if (req.query.format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="conciliacion-lightdata-${req.params.day}.csv"`);
      return res.send(reconciliation.toCsv(rows[0].missing_rows, DAILY_COLUMNS));
    }
    res.json({ ok: true, run: rows[0] });
  } catch (err) {
    console.error("❌ /v2/integrations/lightdata/reconciliation/daily/:day", err);
    res.status(500).json({ ok: false, error: "No se pudo leer la conciliación" });
  }
});

module.exports = router;
module.exports.importedLast24h = importedLast24h;
