"use strict";
const express = require("express");
const { can } = require("../../auth/permissions");
const { getDashboard } = require("./controlTower.controller");
const router = express.Router();
// Torre de control: permiso operacion.ver (quien tiene db_access lo conserva).
router.get("/drivers", can("operacion.ver"), getDashboard);
module.exports = router;
