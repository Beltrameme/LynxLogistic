// Sucursales de Correo habilitadas para la entrega, para el selector de la
// pantalla (fase 6). Pasa por la fachada: si hay credenciales de Paq.ar
// responde Correo; si no, el simulador.

const express = require("express");
const router = express.Router();
const { allowRoles } = require("../../auth/roles");
const correo = require("../../utils/correo");
const andreani = require("../../utils/andreani");
const { mismoCp } = require("../../utils/correo/cp");

router.get("/", allowRoles("ADMIN", "SELLER"), async (req, res) => {
  const stateId = String(req.query.stateId ?? "").trim().toUpperCase();

  if (stateId && !/^[A-Z]$/.test(stateId)) {
    return res.status(400).json({
      ok: false,
      error: "stateId debe ser el código de provincia de una letra",
    });
  }

  // El CP de la cotización. Filtrar por acá es lo que evita que la pantalla
  // ofrezca sucursales que el alta de la orden va a rechazar: el precio se
  // cotizó para ESE destino, no para cualquier sucursal del país.
  const postalCode = String(req.query.postalCode ?? "").trim();

  // Andreani: sus sucursales se piden por CP y ya vienen con la forma de la
  // pantalla. Sin CP no se ofrece nada: el precio es para ese destino.
  if (req.query.carrier === "andreani") {
    if (!postalCode) {
      return res.status(400).json({ ok: false, error: "Para Andreani hace falta el código postal de la cotización" });
    }
    try {
      const todas = await andreani.sucursales({ postalCode });
      return res.status(200).json({
        ok: true,
        carrier: "andreani",
        postalCode,
        agencies: todas.filter((s) => mismoCp(s.zipCode, postalCode)),
      });
    } catch (error) {
      console.error("❌ Error consultando sucursales de Andreani:", error.message);
      return res.status(502).json({ ok: false, error: "No se pudieron consultar las sucursales de Andreani" });
    }
  }

  try {
    // Solo las sucursales que entregan al cliente final: para eso se elige
    // una sucursal en este flujo.
    const todas = await correo.sucursales({
      stateId: stateId || undefined,
      pickupAvailability: true,
    });

    const sucursales = postalCode
      ? todas.filter((sucursal) => mismoCp(sucursal.location?.zip_code, postalCode))
      : todas;

    return res.status(200).json({
      ok: true,
      postalCode: postalCode || undefined,
      agencies: sucursales.map((sucursal) => ({
        agencyId: sucursal.agency_id,
        name: sucursal.agency_name,
        city: sucursal.location?.city_name ?? null,
        state: sucursal.location?.state_name ?? null,
        address: [sucursal.location?.street_name, sucursal.location?.street_number]
          .filter(Boolean)
          .join(" "),
        zipCode: sucursal.location?.zip_code ?? null,
        schedule: sucursal.schedule ?? null,
      })),
    });
  } catch (error) {
    console.error("❌ Error consultando sucursales:", error.message);

    return res.status(502).json({ ok: false, error: "No se pudieron consultar las sucursales" });
  }
});

module.exports = router;
