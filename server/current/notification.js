const express = require("express");
const router = express.Router();
const { pool } = require("../config/database");
const {NotifyAll,NotifyApp,NotifyUser,NotifyWeb} = require('../utils/notify')
const {requireAdminPermit, allowRoles} = require("../auth/roles")
const { can } = require("../auth/permissions")

router.get("/vapid-public-key",allowRoles("ADMIN","SELLER","DRIVER"), (req, res) => {
  res.json({ ok: true, key: process.env.VAPID_PUBLIC_KEY });
});

// Traer notificaciones no vistas del usuario autenticado (para web, donde las push pueden no llegar)
router.get("/my", allowRoles("ADMIN", "SELLER", "DRIVER"), async (req, res) => {
  const userId = req.user.id;
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `SELECT id, delivery_id, type, title, body, data, created_at
       FROM public.notification_log
       WHERE recipient_user_id = $1
         AND seen = FALSE
       ORDER BY created_at DESC
       LIMIT 20`,
      [userId]
    );
    res.status(200).json({ ok: true, notifications: result.rows });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  } finally {
    client?.release?.();
  }
});

// Marcar notificaciones como vistas (array de ids, o todas las del usuario)
router.put("/seen", allowRoles("ADMIN", "SELLER", "DRIVER"), async (req, res) => {
  const userId = req.user.id;
  // ids es opcional: si se manda un array, solo marca esas; si no, marca todas las del usuario
  const { ids } = req.body;
  let client;
  try {
    client = await pool.connect();
    if (ids && Array.isArray(ids) && ids.length > 0) {
      await client.query(
        `UPDATE public.notification_log
         SET seen = TRUE
         WHERE recipient_user_id = $1 AND id = ANY($2::bigint[])`,
        [userId, ids]
      );
    } else {
      await client.query(
        `UPDATE public.notification_log
         SET seen = TRUE
         WHERE recipient_user_id = $1 AND seen = FALSE`,
        [userId]
      );
    }
    res.status(200).json({ ok: true, message: "Notificaciones marcadas como vistas" });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  } finally {
    client?.release?.();
  }
});

router.post("/notifyAll",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        await NotifyAll(message)
        res.status(200).json({ok: true, message: "Mensaje Enviado a Todos"})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
});

router.post("/notifyApp",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        await NotifyApp(message)
        res.status(200).json({ok: true, message: "Mensaje Enviado a Todos App Users"})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
});

router.post("/notifyWeb",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        await NotifyWeb(message)
        res.status(200).json({ok: true, message: "Mensaje Enviado a Todos Los Web Users"})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
});

router.post("/notifyUser",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    const userId = req.body.userId
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        await NotifyUser(userId,message)
        res.status(200).json({ok: true, message: `Mensaje Enviado A Usuario: ${userId}`})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
});

router.post("/notifyAllDrivers",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    let client;
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        client = await pool.connect();
        const driverDevices= await client.query(
        `SELECT d.user_id FROM public.driver_data dd
        INNER JOIN public.devices d ON dd.user_id = d.user_id
        GROUP BY d.user_id`
        );
        const driverIds = driverDevices.rows
        await Promise.all(driverIds.map((driver) => NotifyUser(driver.user_id, message)));
        res.status(200).json({ok: true, message: "Mensaje Enviado a Todos Los Drivers"})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
    finally{
        client?.release?.();
    }
});

router.post("/notifyAllSellers",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    let client;
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        client = await pool.connect();
        const sellerDevices= await client.query(
        `SELECT d.user_id FROM public.seller_data sd
        INNER JOIN public.devices d ON sd.user_id = d.user_id
        GROUP BY d.user_id`
        );
        const sellerIds = sellerDevices.rows
        await Promise.all(sellerIds.map((seller) => NotifyUser(seller.user_id, message)));
        res.status(200).json({ok: true, message: "Mensaje Enviado a Todos Los Sellers"})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
    finally{
        client?.release?.();
    }
});

router.post("/notifyAllAdmins",can("avisos.enviar"), async (req, res) => {
    const message = req.body.message
    let client;
    if(!message) {
        return res.status(500).json({ ok: false, message: "Mensaje Vacio" });
    }
    try {
        client = await pool.connect();
        const adminDevices= await client.query(
        `SELECT d.user_id FROM public.admin_data ad
        INNER JOIN public.devices d ON ad.user_id = d.user_id
        GROUP BY d.user_id`
        );
        const adminIds = adminDevices.rows
        await Promise.all(adminIds.map((admin) => NotifyUser(admin.user_id, message)));
        res.status(200).json({ok: true, message: "Mensaje Enviado a Todos Los Admins"})
    } catch (error) {
        res.status(400).json({ ok: false, message: "Mensaje No ha podido ser enviado", error:error.message });
    }
    finally{
        client?.release?.();
    }
});

router.put("/web-push-subscription", allowRoles("ADMIN","SELLER","DRIVER"), async (req, res) => {
  // El usuario sale del token, no del cuerpo: antes cualquiera podía colgar su
  // suscripción en la cuenta de otro y recibir sus avisos.
  const userId = req.user.id;
  const subscription = req.body.subscription; 
  let client;
  try {
    client = await pool.connect();
    await client.query(
      `INSERT INTO public.devices (user_id,web_push_subscription) VALUES ($1,$2)
       ON CONFLICT (user_id) DO UPDATE SET  web_push_subscription=$2`,
      [userId, JSON.stringify(subscription)]
    );
    res.status(200).json({ ok: true, message: "Subscripción web push guardada" });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
  finally{
       client?.release?.();
    }
});



module.exports = router;
