// Catálogo de tarifas de recepción Dropoff (Sistema → Listas de precios →
// solapa Dropoff, ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
// Estanterías", ajuste post-PR6: "Catálogo de tarifas"). Todo el router --
// ver y editar -- exige finance_access: es un importe a PAGAR al Dropoff,
// no un precio de catálogo comercial (mismo criterio que PUT /v2/tariffs/
// :id/premio-elite). La asignación de tarifa a un Warehouse puntual vive
// en warehouses.js (PUT /v2/warehouses/:id), no acá -- este router solo
// administra el catálogo en sí.
//
//   GET    /catalog              todas las tarifas nombradas + uso
//   POST   /catalog              { name, amount } -- crea una tarifa nueva
//   PUT    /catalog/:id          { name, amount } -- edita nombre/importe
//   DELETE /catalog/:id          borra (bloqueado si algún Warehouse la usa)
//   GET    /report                ?warehouse_id=&from=&to= -- detalle + totales

const express = require("express");
const { pool } = require("../../config/database");
const { can } = require("../../auth/permissions");
const svc = require("./dropoffTariffService");

const router = express.Router();
// Es un importe a PAGAR: ver con liquidaciones.ver, cambiar con liquidaciones.ajustar.
const permit = can("liquidaciones.ver");
const permitEdit = can("liquidaciones.ajustar");

function fail(res, err) {
  if (!(err instanceof svc.DropoffTariffError)) console.error("❌ /v2/dropoff-tariff", err);
  const body = { ok: false, error: err instanceof svc.DropoffTariffError ? err.message : "Error en la tarifa Dropoff" };
  return res.status(err instanceof svc.DropoffTariffError ? err.statusCode : 500).json(body);
}

const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

function parseAmount(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

router.get("/catalog", permit, async (req, res) => {
  try {
    res.json({ ok: true, catalog: await svc.listCatalog(pool) });
  } catch (err) { fail(res, err); }
});

router.post("/catalog", permitEdit, async (req, res) => {
  try {
    const amount = parseAmount(req.body?.amount);
    if (amount === null) return res.status(400).json({ ok: false, error: "amount inválido" });
    const newId = await svc.createCatalogEntry(pool, { name: req.body?.name, amount }, { actor: req.user.username });
    res.status(201).json({ ok: true, catalog: await svc.listCatalog(pool), id: newId });
  } catch (err) { fail(res, err); }
});

router.put("/catalog/:id", permitEdit, async (req, res) => {
  try {
    const tariffId = id(req.params.id);
    if (!tariffId) return res.status(400).json({ ok: false, error: "id inválido" });
    const amount = parseAmount(req.body?.amount);
    if (amount === null) return res.status(400).json({ ok: false, error: "amount inválido" });
    await svc.updateCatalogEntry(pool, tariffId, { name: req.body?.name, amount }, { actor: req.user.username });
    res.json({ ok: true, catalog: await svc.listCatalog(pool) });
  } catch (err) { fail(res, err); }
});

router.delete("/catalog/:id", permitEdit, async (req, res) => {
  try {
    const tariffId = id(req.params.id);
    if (!tariffId) return res.status(400).json({ ok: false, error: "id inválido" });
    await svc.deleteCatalogEntry(pool, tariffId);
    res.json({ ok: true, catalog: await svc.listCatalog(pool) });
  } catch (err) { fail(res, err); }
});

// Consulta financiera por Warehouse y rango de fechas -- ver informe PR 5,
// ajuste 4, vigente igual bajo el catálogo. Lee delivery_ops_events (ya
// persistido por opsService), nunca reinterpreta ni recalcula: lo que haya
// quedado congelado en cada ARRIVED_WAREHOUSE es lo que se reporta, nulo
// incluido. No crea liquidaciones ni ajustes -- solo el detalle y los
// totales pedidos.
router.get("/report", permit, async (req, res) => {
  try {
    const warehouseId = id(req.query.warehouse_id);
    if (!warehouseId) return res.status(400).json({ ok: false, error: "warehouse_id inválido" });
    await svc.requireDropoffWarehouse(pool, warehouseId);
    const from = req.query.from ? String(req.query.from) : null;
    const to = req.query.to ? String(req.query.to) : null;
    if (!from || Number.isNaN(Date.parse(from)) || !to || Number.isNaN(Date.parse(to))) {
      return res.status(400).json({ ok: false, error: "from/to inválidos" });
    }

    const { rows } = await pool.query(
      `SELECT e.id::int AS event_id, e.delivery_id::int AS delivery_id, d.tracking, e.actor, e.at, e.reception_fee_amount
         FROM public.delivery_ops_events e
         JOIN public.deliveries d ON d.id = e.delivery_id
        WHERE e.to_status = 'ARRIVED_WAREHOUSE' AND e.warehouse_id = $1
          AND e.at >= $2::date AND e.at < ($3::date + INTERVAL '1 day')
        ORDER BY e.at`,
      [warehouseId, from, to]
    );

    const valued = rows.filter((r) => r.reception_fee_amount !== null);
    const unvalued = rows.filter((r) => r.reception_fee_amount === null);
    const totalAmount = valued.reduce((sum, r) => sum + Number(r.reception_fee_amount), 0);

    res.json({
      ok: true,
      warehouse_id: warehouseId, from, to,
      receptions: rows,
      valued_count: valued.length,
      unvalued_count: unvalued.length,
      total_amount: Math.round(totalAmount * 100) / 100,
    });
  } catch (err) { fail(res, err); }
});

module.exports = router;
