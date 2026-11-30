const express = require("express");
const router = express.Router();
const controller = require("./lightdata.controller");
const { verifyLightdataToken, verifyToken } = require("../../auth/middleware");
const { can } = require("../../auth/permissions");

// Máquina a máquina: el collector externo de Lightdata autentica con
// LIGHTDATA_SYNC_TOKEN, no con el JWT de ADMIN.
router.post("/sync", verifyLightdataToken, controller.sync);

// Lectura de estado: sí es para humanos (panel de ADMIN), así que usa
// el JWT normal + permiso existente de acceso a datos. La Torre de control
// lo muestra, así que también pasa quien tiene operacion.ver.
router.get("/status", verifyToken, can("operacion.ver"), controller.status);

module.exports = router;
