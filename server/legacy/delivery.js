const express = require("express");
const router = express.Router();
const {pool} = require("../config/database")
const { findNearestAvailableDriver,getUserPushTokens,sendExpoPush} = require("../utils/push")
const {requireAdminPermit, allowRoles} = require("../auth/roles")
const { can } = require("../auth/permissions")

router.post("/envios/tradicional", can("envios.cargar"), async (req, res) => {
  const {
    username,          // id/username del cliente (p.ej. "portal insumos")
    clienteNombre,     // nombre visible (p.ej. "PORTAL INSUMOS")
    origin,            // { address, fullAddress, lat, lng, ... }
    destination,       // idem
    contactName,
    contactPhone,
    notes,
    size
  } = req.body;

  let client;
  try {
    const numero_tracking = `WF-${Date.now()}-${Math.floor(Math.random()*900+100)}`;
    const metodo_envio = 'tradicional'; // "turbo" aún no disponible
    const estado = 'SOLICITADO';
    const fecha_estado = new Date().toISOString();

    const nombre_fantasia = (clienteNombre || username || 'CLIENTE').toString().trim() || 'CLIENTE';
    const dirCorta = destination?.address || destination?.fullAddress || null;

    client = await pool.connect();
    await client.query("BEGIN");

    const sql = `
      INSERT INTO legacy.envios (
        numero_tracking,
        usuario_ml_id,
        nombre_fantasia,
        metodo_envio,
        nombre_destinatario,
        tel_destinatario,
        comentario_destino,
        direccion,
        cp,
        localidad,
        provincia,
        latitud,
        longitud,
        origen,
        estado,
        fecha_estado,
        cadete
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NULL)
      RETURNING numero_tracking, nombre_fantasia, direccion, cp, localidad, provincia, estado, metodo_envio, cadete, latitud, longitud, usuario_ml_id
    `;

    const vals = [
      numero_tracking,
      username || null,
      nombre_fantasia,
      metodo_envio,
      contactName || null,
      contactPhone || null,
      notes || null,
      dirCorta,
      destination?.cp || null,
      destination?.localidad || null,
      destination?.provincia || null,
      destination?.lat != null ? String(destination.lat) : null,
      destination?.lng != null ? String(destination.lng) : null,
      origin?.address || origin?.fullAddress || null,
      estado,
      fecha_estado
    ];

    const { rows } = await client.query(sql, vals);
    await client.query("COMMIT");
    client.release();

    const envio = rows[0];

    // 🔔 Notificar al driver más cercano (si hay lat/lng)
    const lat = envio.latitud ? parseFloat(envio.latitud) : null;
    const lng = envio.longitud ? parseFloat(envio.longitud) : null;

    if (lat != null && lng != null) {
      const nearest = await findNearestAvailableDriver(lat, lng);
      if (nearest?.username) {
        const tokens = await getUserPushTokens(nearest.username, 'driver');
        if (tokens.length) {
          await sendExpoPush(tokens, {
            title: 'Nuevo envío cercano',
            body: `${envio.nombre_fantasia} solicitó un envío a ${envio.localidad || envio.provincia || 'destino'}. Tap para ver.`,
            data: { type: 'NEW_TRAD', tracking: envio.numero_tracking }
          });
        }
      }
    }

    return res.status(201).json({ ok: true, ...envio });
  } catch (err) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    console.error("❌ Error creando envío tradicional:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Driver acepta un envío → notifica al seller + confirma al driver
router.post('/envios/:tracking/accept', can("envios.editar"), async (req, res) => {
  const { tracking } = req.params;
  const { driverUsername } = req.body;

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT numero_tracking, usuario_ml_id, nombre_fantasia, estado, cadete
       FROM legacy.envios WHERE numero_tracking = $1 LIMIT 1`,
      [tracking]
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      client.release();
      return res.status(404).json({ ok: false, error: 'Envío no encontrado' });
    }
    const envio = rows[0];

    await client.query(
      `UPDATE legacy.envios SET cadete=$1, estado='EN CAMINO', fecha_estado=NOW()
       WHERE numero_tracking=$2`,
      [driverUsername, tracking]
    );

    await client.query('COMMIT');
    client.release();

    // 🔔 Notificar al seller
    if (envio.usuario_ml_id) {
      const sellerTokens = await getUserPushTokens(envio.usuario_ml_id, 'seller');
      if (sellerTokens.length) {
        await sendExpoPush(sellerTokens, {
          title: 'Tu envío fue aceptado',
          body: `El driver ${driverUsername} aceptó el envío ${tracking}. Ya está en camino 🚚`,
          data: { type: 'ORDER_ACCEPTED', tracking }
        });
      }
    }

    // 🔔 Confirmación al driver
    const driverTokens = await getUserPushTokens(driverUsername, 'driver');
    if (driverTokens.length) {
      await sendExpoPush(driverTokens, {
        title: 'Envío asignado',
        body: `Tomaste el envío ${tracking}. ¡Éxitos!`,
        data: { type: 'ASSIGNED', tracking }
      });
    }

    return res.json({ ok: true });
  } catch (e) {
    try { await client?.query('ROLLBACK'); } catch {}
    client?.release?.();
    console.error('❌ /envios/:tracking/accept', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;