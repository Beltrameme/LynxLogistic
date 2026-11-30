const express = require("express");
const router = express.Router();

router.get("/health", async (req, res) => {
  res.status(200).json({ ok: true, message: "ping" });
});

// Versión mínima de la app móvil. La app la consulta al abrir y al volver a
// primer plano; si la suya es menor, bloquea con un aviso para actualizar.
// Sin APP_MIN_VERSION no se exige nada. Público: se consulta antes del login.
router.get("/app-version", (req, res) => {
  res.status(200).json({
    ok: true,
    min: process.env.APP_MIN_VERSION || null,
    updateUrl: process.env.APP_UPDATE_URL || null,
  });
});

module.exports = router;