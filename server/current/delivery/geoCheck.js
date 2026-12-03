// POST /v2/deliveries/geo/check: aviso de dirección dudosa antes del alta
// manual (addressCheck.js). Busca la dirección y avisa si no aparece, si el
// mapa da otro CP, si cae fuera del país o si ubicación y CP van a zonas
// distintas. Solo avisa: no escribe nada y el panel deja crear igual.
// Mismos permisos que el alta (POST /v2/deliveries). Va en un router aparte,
// montado antes del de envíos, para no tocar delivery.js.
const express = require("express");
const { pool } = require("../../config/database");
const { allowRoles } = require("../../auth/roles");
const { canIfAdmin } = require("../../auth/permissions");
const addressCheck = require("./addressCheck");

const router = express.Router();

router.post("/geo/check", allowRoles("ADMIN", "SELLER"), canIfAdmin("envios.cargar"), async (req, res) => {
  const b = req.body ?? {};
  try {
    const out = await addressCheck.checkAddress(pool, {
      direccion: b.direccion, codigo_postal: b.codigo_postal, localidad: b.localidad, provincia: b.provincia,
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error("❌ /v2/deliveries/geo/check", err);
    res.status(500).json({ ok: false, error: "No se pudo revisar la dirección" });
  }
});

module.exports = router;
