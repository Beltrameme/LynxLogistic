const express = require("express");
const router = express.Router();
const { hasAny } = require("../../auth/permissions");

const Quotes = require("./quotes");
const Orders = require("./orders");
const Agencies = require("./agencies");
const Remitentes = require("./remitentes");
const Localidades = require("./localidades");

// Quién opera LynxPack (auditoría 31-oct, S7): el SELLER, sobre lo suyo, y
// de Lynx el ADMIN con db_access. Antes cualquier ADMIN (un PICKER,
// Liquidaciones, un admin con la ficha desactivada) veía y operaba las
// órdenes de todos y los datos de los vendedores de cada tienda. Que ADMIN
// signifique "ver todo" es de roles.js; acá solo se corta la entrada.
// Los otros roles ya rebotan en cada ruta (allowRoles).
//
// La excepción son «Cobros a revisar» (la lista de alertas y marcar una
// resuelta): es plata, y Liquidaciones (finance_access) es a quien se le
// avisa. Esas dos rutas tienen su propio guardia (db_access o
// finance_access, en orders.js).
const COBROS_A_REVISAR = [
  { method: "GET", path: /^\/orders\/alertas\/?$/ },
  { method: "POST", path: /^\/orders\/\d+\/alertas\/\d+\/resolver\/?$/ },
];

async function operaLynxPack(req, res, next) {
  if (req.user?.rol !== "ADMIN") return next();

  if (COBROS_A_REVISAR.some((r) => r.method === req.method && r.path.test(req.path))) return next();

  try {
    if (await hasAny(req.user, "envios.lynxpack")) return next();

    return res.status(403).json({ ok: false, error: "Permiso 'envios.lynxpack' requerido" });
  } catch (error) {
    console.error("❌ Error verificando el acceso a LynxPack:", error.message);
    return res.status(500).json({ ok: false, error: "Error verificando permisos" });
  }
}

router.use(operaLynxPack);

router.use("/quotes", Quotes);
router.use("/orders", Orders);
router.use("/agencies", Agencies);
router.use("/senders", Remitentes);
router.use("/localities", Localidades);

module.exports = router;
