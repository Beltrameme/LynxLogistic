// Rutas HTTP de las zonas de CP. Se montan en /v2/zones con verifyToken
// adelante; todo pide db_access (el mismo permiso que las tarifas).
//
//   GET    /            zonas con cantidad de CP, de polígonos y de vínculos
//   GET    /polygons    todos los polígonos con sus estanterías (fondo del mapa)
//   GET    /map-points  últimas entregas con coordenadas (fondo del mapa)
//   GET    /settings    configuración de polígonos en tarifas y choferes
//   PUT    /settings    { store_tariffs?, driver_tariffs?, intake_pricing?, settlement_pricing?,
//                         driver_mode?, driver_link? } — cambia solo lo que viene
//   GET    /:id         una zona: sus CP, sus polígonos y dónde está vinculada
//   POST   /            { name, description?, codes, polygons?, driver_ids?, add_missing? }
//   PUT    /:id         { name?, description?, codes?, polygons?, driver_ids?, add_missing? } — con codes,
//                       re-sincroniza lo vinculado y devuelve qué cambió en cada lugar
//   DELETE /:id         solo si no está vinculada a nada
//
// `codes` acepta lo mismo que el mapa de una estantería (comas, espacios,
// saltos de línea, CPA) y además rangos «1602-1609». `polygons` es una lista
// de anillos [[lat, lng], ...] y reemplaza los que había (409 si pisa otro
// polígono de otra estantería del mismo depósito, o de otro tier de la misma
// tarifa). `driver_ids` son los choferes habituales de la zona (solo sugieren).
//
// Los vínculos viven con su dueño: PUT /v2/warehouse/shelves/:id/zones y
// PUT /v2/tariffs/:id/zones.

const express = require("express");
const { pool } = require("../../config/database");
const { can } = require("../../auth/permissions");
const svc = require("./zoneService");
const settings = require("./settingsService");
const { DriverLinkError } = require("./driverLinks");

const router = express.Router();
const permit = can("zonas.gestionar");

function fail(res, err) {
  const known = err instanceof svc.ZoneError || err instanceof settings.SettingsError || err instanceof DriverLinkError;
  if (!known) console.error("❌ /v2/zones", err);
  const body = { ok: false, error: err.message };
  for (const k of ["unknown", "invalid", "conflicts", "uses", "overlaps"]) if (err[k]) body[k] = err[k];
  return res.status(known ? err.statusCode : 500).json(body);
}

async function withTx(res, fn, okStatus = 200) {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    client.release();
    client = null;
    return res.status(okStatus).json({ ok: true, ...result });
  } catch (err) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    return fail(res, err);
  }
}

const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const actorOf = (req) => req.user?.username ?? req.user?.id ?? null;

router.get("/", can("zonas.gestionar", "precios.gestionar"), async (_req, res) => {
  try { res.json({ ok: true, zones: await svc.listZones(pool) }); } catch (err) { fail(res, err); }
});

router.get("/polygons", permit, async (_req, res) => {
  try { res.json({ ok: true, polygons: await svc.allPolygons(pool) }); } catch (err) { fail(res, err); }
});

// Para ver dónde caen los envíos mientras se dibuja: las últimas entregas
// con coordenadas (solo el punto y el CP, nada del destinatario).
router.get("/map-points", permit, async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 3000, 1), 10000);
  try {
    const { rows } = await pool.query(
      `SELECT d.delivery_latitude AS lat, d.delivery_longitude AS lng, trim(d.postal_code_norm) AS cp
         FROM public.deliveries d
        WHERE d.delivery_latitude IS NOT NULL AND d.delivery_longitude IS NOT NULL
          AND d.delivery_latitude <> 0 AND d.delivery_longitude <> 0
        ORDER BY d.id DESC
        LIMIT $1`,
      [limit]
    );
    res.json({ ok: true, points: rows });
  } catch (err) { fail(res, err); }
});

// Recorridos lee si hay chofer sugerido por zona.
router.get("/settings", can("zonas.gestionar", "recorridos.ver"), async (_req, res) => {
  try { res.json({ ok: true, settings: await settings.getSettings(pool), options: settings.OPTIONS }); } catch (err) { fail(res, err); }
});

router.put("/settings", permit, (req, res) =>
  withTx(res, async (client) => ({ settings: await settings.updateSettings(client, req.body ?? {}, { actor: actorOf(req) }) }))
);

router.get("/:id", permit, async (req, res) => {
  const zoneId = id(req.params.id);
  if (!zoneId) return res.status(400).json({ ok: false, error: "id inválido" });
  try { res.json({ ok: true, zone: await svc.getZone(pool, zoneId) }); } catch (err) { fail(res, err); }
});

router.post("/", permit, (req, res) =>
  withTx(res, (client) => svc.createZone(client, req.body ?? {}, { actor: actorOf(req) }), 201)
);

router.put("/:id", permit, (req, res) => {
  const zoneId = id(req.params.id);
  if (!zoneId) return res.status(400).json({ ok: false, error: "id inválido" });
  return withTx(res, (client) => svc.updateZone(client, zoneId, req.body ?? {}, { actor: actorOf(req) }));
});

router.delete("/:id", permit, (req, res) => {
  const zoneId = id(req.params.id);
  if (!zoneId) return res.status(400).json({ ok: false, error: "id inválido" });
  return withTx(res, (client) => svc.deleteZone(client, zoneId));
});

module.exports = router;
