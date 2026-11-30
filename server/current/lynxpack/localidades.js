// Las localidades de un CP según el padrón del transportista, para el
// selector de la pantalla (auditoría 31-oct, P6c): elegir de la lista, no
// escribir, como la provincia. `padron: false` quiere decir que ese
// transportista no tiene padrón que consultar y la localidad se escribe.

const express = require("express");
const router = express.Router();
const { allowRoles } = require("../../auth/roles");
const padron = require("./padron");
const { registrarYSanear } = require("../../utils/errores");

router.get("/", allowRoles("ADMIN", "SELLER"), async (req, res) => {
  const carrier = req.query.carrier === "andreani" ? "andreani" : "correo";
  const postalCode = String(req.query.postalCode ?? "").trim();

  if (!/\d{4}/.test(postalCode)) {
    return res.status(400).json({ ok: false, error: "Falta el código postal" });
  }

  try {
    const lista = await padron.localidadesDe(carrier, postalCode);

    return res.status(200).json({
      ok: true,
      carrier,
      postalCode,
      padron: lista !== null,
      localities: lista ?? [],
    });
  } catch (error) {
    return res.status(502).json({
      ok: false,
      error: registrarYSanear("No se pudieron consultar las localidades de Andreani", error),
    });
  }
});

module.exports = router;
