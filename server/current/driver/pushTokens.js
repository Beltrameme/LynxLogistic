const express = require("express");
const router = express.Router();
const { pool } = require("../../config/database");

// Baja del token de push de un teléfono. La app la llama al cerrar sesión
// (y la reintenta si no había red). Va SIN verifyToken a propósito: si la
// sesión ya venció, la app igual tiene que poder dar de baja su teléfono.
// La prueba de que el pedido viene de ese teléfono es el propio token de
// Expo, que solo conoce el teléfono (y el servidor).
//
// Eso vale mientras el token no se filtre, y hoy se filtra: GET /v2/devices/:id
// y GET /v2/users/:id/devices (devices.js y users.js) devuelven push_token y
// web_push_subscription a cualquier usuario con sesión. Con un token ajeno,
// esta ruta solo permite borrarlo (la app lo vuelve a registrar al abrirse);
// PUT /v2/devices/:id/token permite algo peor, quedarse con los avisos. El
// arreglo va en esas rutas, no acá: pedir sesión rompería la baja después de
// un cambio de clave, que es el caso para el que existe. Por eso responde 200
// exista o no el token (no sirve para averiguarlo) y nunca toca
// web_push_subscription (ver test/pushTokens.test.js).
const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,100}\]$/;

const isExpoPushToken = (token) => typeof token === "string" && EXPO_TOKEN.test(token);

async function unregisterPushToken(db, token) {
  const result = await db.query(
    `UPDATE public.devices SET push_token = NULL, updated_at = NOW() WHERE push_token = $1`,
    [token]
  );
  return result.rowCount;
}

router.post("/unregister", async (req, res) => {
  const token = req.body?.token;
  if (!isExpoPushToken(token)) {
    return res.status(400).json({ ok: false, error: "token de push inválido" });
  }
  try {
    await unregisterPushToken(pool, token);
    res.status(200).json({ ok: true });
  } catch (error) {
    console.error("❌ Error dando de baja token push:", error);
    res.status(500).json({ ok: false, error: "No se pudo dar de baja el token" });
  }
});

module.exports = router;
module.exports.isExpoPushToken = isExpoPushToken;
module.exports.unregisterPushToken = unregisterPushToken;
