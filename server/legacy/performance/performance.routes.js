const express = require("express");
const router = express.Router();
const controller = require("./performance.controller");
const { can } = require("../../auth/permissions");

// Lectura para humanos (panel admin): JWT normal + mismo permiso que ya
// protege el resto de los endpoints legacy de datos (server/legacy/data.js).
router.get("/admin", can("performance.ver"), controller.getAdminDashboard);

module.exports = router;
