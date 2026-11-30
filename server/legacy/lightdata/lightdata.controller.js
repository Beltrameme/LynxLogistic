// Capa HTTP: parsea req/res y delega en el service. Sin SQL acá.
const service = require("./lightdata.service");

async function sync(req, res) {
  try {
    const result = await service.syncBatch(req.body);
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof service.ValidationError || err.statusCode === 400) {
      return res.status(400).json({ ok: false, error: err.message, details: err.details });
    }
    console.error("❌ Error en POST /v1/lightdata/sync:", err);
    return res
      .status(err.statusCode || 500)
      .json({ ok: false, error: "Error interno procesando la sincronización" });
  }
}

async function status(req, res) {
  try {
    const result = await service.getSyncStatus();
    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error("❌ Error en GET /v1/lightdata/status:", err);
    return res.status(500).json({ ok: false, error: "Error obteniendo estado de sincronización" });
  }
}

module.exports = { sync, status };
