const express = require("express");
const router = express.Router();
const bcrypt = require('bcryptjs');
const { pool, createDBlegacy, deleteLegacyData } = require("../config/database");
const { can } = require("../auth/permissions");
const { withAdvisoryLock, LOCK_KEY } = require("./lightdata/lightdataJob");
const { reconstructWeek } = require("./lightdata/reconstructCurrentWeek");

// Vacía legacy.envios. Solo el Administrador total, escribiendo BORRAR en la
// confirmación; espera a que termine y deja en el registro del servidor quién
// lo hizo y cuántos envíos había (decisión del 19-nov-2026).
const CONFIRMACION_RESET = "BORRAR";
router.post("/reset-db", can("liquidaciones.reiniciar"), async (req, res) => {
  if (req.body?.confirmacion !== CONFIRMACION_RESET) {
    return res.status(400).json({ ok: false, error: `Para vaciar la base escribí ${CONFIRMACION_RESET} en la confirmación` });
  }
  try {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM legacy.envios`);
    const antes = rows[0].n;
    console.warn(`⚠️ RESET legacy.envios pedido por usuario ${req.user.id} (${req.user.username ?? "?"}): ${antes} envíos`);
    await deleteLegacyData();
    console.warn(`⚠️ RESET legacy.envios hecho por usuario ${req.user.id} (${req.user.username ?? "?"}): se borraron ${antes} envíos`);
    return res.status(200).json({ ok: true, message: `Base vaciada: se borraron ${antes} envíos`, borrados: antes });
  } catch (error) {
    console.error(`❌ RESET legacy.envios falló (usuario ${req.user.id}):`, error.message);
    return res.status(500).json({ ok: false, error: "No se pudo vaciar la base: no se borró nada" });
  }
});

// TEMPORARY ADMIN TOOL — remove after production stabilization (ver
// auditoría Fase 1.7 — "Reconstrucción Legacy"). Reutiliza EXACTAMENTE
// reconstructWeek()/runSync() — el mismo camino que ya usa el poller en
// vivo, UPSERT acotado a POLLER_FIELDS (ver lightdata.repository.js) —
// nunca una segunda implementación de importación. Deliberadamente NO
// toca legacy_delivery_financial_overrides, delivery_operational_correction,
// operational_reports, driver_daily_snapshot ni settlement_period_snapshot:
// re-importar legacy.envios no reconstruye ni invalida ningún Snapshot ya
// congelado — esos siguen siendo la autoridad de los hechos operativos de
// una semana cerrada. El reset ("TRUNCATE legacy.envios") queda
// deliberadamente FUERA de esta herramienta: es una operación destructiva
// e innecesaria para el flujo normal de backfill, que funciona por UPSERT
// sobre datos existentes.
const RECONSTRUCT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RECONSTRUCT_MAX_RANGE_DAYS = 31;

function isValidDateString(s) {
  if (typeof s !== "string" || !RECONSTRUCT_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

router.post("/reconstruct-legacy", can("liquidaciones.gestionar"), async (req, res) => {
  const { from, to } = req.body || {};
  if (!from) return res.status(400).json({ ok: false, error: "'from' es obligatorio (YYYY-MM-DD)" });
  if (!to) return res.status(400).json({ ok: false, error: "'to' es obligatorio (YYYY-MM-DD)" });
  if (!isValidDateString(from)) return res.status(400).json({ ok: false, error: "'from' no es una fecha válida (YYYY-MM-DD)" });
  if (!isValidDateString(to)) return res.status(400).json({ ok: false, error: "'to' no es una fecha válida (YYYY-MM-DD)" });
  if (from > to) return res.status(400).json({ ok: false, error: "'from' no puede ser posterior a 'to'" });

  const rangeDays = Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (rangeDays > RECONSTRUCT_MAX_RANGE_DAYS) {
    return res.status(400).json({ ok: false, error: `El rango no puede superar ${RECONSTRUCT_MAX_RANGE_DAYS} días (pediste ${rangeDays})` });
  }

  try {
    // Mismo advisory lock que usa el poller en vivo (lightdataJob.js) — así
    // nunca corren dos pedidos superpuestos contra Lightdata al mismo
    // tiempo (ni poller+rebuild, ni dos rebuilds en paralelo). Nunca
    // bloquea: si el poller ya tiene el lock, se devuelve 409 al instante
    // en vez de esperar.
    const { locked, result: days } = await withAdvisoryLock(pool, LOCK_KEY, () => reconstructWeek({ from, to }));
    if (!locked) {
      return res.status(409).json({ ok: false, error: "El poller está sincronizando en este momento — reintentá en unos segundos" });
    }

    const totals = days.reduce(
      (acc, r) => {
        if (r.error) { acc.failedDays += 1; return acc; }
        acc.received += r.received;
        acc.inserted += r.inserted;
        acc.updated += r.updated;
        acc.unchanged += r.unchanged;
        acc.skipped += r.skipped;
        return acc;
      },
      { received: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, failedDays: 0 }
    );
    const ok = totals.failedDays === 0;
    // 207 (Multi-Status): al menos un día falló pero otros sí se
    // procesaron — nunca se reporta como éxito total si algo falló (ver
    // auditoría Fase 1.7).
    return res.status(ok ? 200 : 207).json({ ok, from, to, days, totals });
  } catch (err) {
    console.error("❌ Error en POST /v1/utils/reconstruct-legacy:", err);
    return res.status(500).json({ ok: false, error: "Error reconstruyendo el rango solicitado" });
  }
});

router.post("/login", can("usuarios.administradores"), async (req, res) => {
  const username = req.body.username;
  const password = req.body.password;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT * FROM legacy.users WHERE username = $1`,
      [username]
    );
    await client.query("COMMIT");
    client.release();

    if (!result.rows.length) throw Error('Usuario no encontrado');

    const isPasswordValid = await bcrypt.compare(password, result.rows[0].password);
    const data = {
      username: result.rows[0].username, 
      rol: result.rows[0].rol
    };
    if (isPasswordValid) {
      console.log(data);
      return res.status(200).json({status: 'ok', user: data});
    } else {
      throw Error ('ERROR CONTRASEÑA INCORRECTA');
    }
  } catch (error) {
    console.error("❌ Error haciendo login:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: error.message });
  }
});

// Carga manual: permiso liquidaciones.gestionar (db_access lo conserva).
// Reset DB y la reconstrucción siguen solo con la casilla db_access: ningún
// rol las abre.
router.post("/api/envios", can("liquidaciones.gestionar"), async (req, res) => {
  const rows = req.body;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    //await client.query("DELETE FROM legacy.envios");

    for (const row of rows) {
      await client.query(
        `INSERT INTO legacy.envios (
          numero_tracking, id_venta_ml, usuario_ml_id, fecha_venta, fecha_colecta,
          fecha_wyn_flex, metodo_envio, cod_cliente, razon_social, nombre_fantasia,
          nombre_destinatario, tel_destinatario, email_destinatario, comentario_destino,
          direccion, cp, localidad, provincia, latitud, longitud, estado, fecha_estado,
          quien_estado, costo_envio, cadete, fecha_asignacion, zonas, zonas_costos,
          observaciones, url_tracking, origen, total, zona, precio_cliente, precio_chofer,
          porcentaje_chofer, neto_chofer, ganancia, descuento, ganancia_real
        ) VALUES (${Array.from({ length: 40 }, (_, i) => `$${i + 1}`).join(", ")})`,
        Object.values(row)
      );
    }

    await client.query("COMMIT");
    client.release();
    res.status(200).json({ message: "Datos insertados correctamente" });
  } catch (err) {
    console.error("❌ Error insertando datos:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    res.status(500).json({ error: "Error en el servidor" });
  }
});

router.post("/cargar-excel", can("liquidaciones.gestionar"), async (req, res) => {
  const filas = req.body;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    for (const row of filas) {
      await client.query(
        `INSERT INTO legacy.envios (
          numero_tracking, id_venta_ml, usuario_ml_id, fecha_venta, fecha_colecta,
          fecha_wynflex, metodo_envio, cod_cliente, razon_social, nombre_fantasia,
          nombre_destinatario, tel_destinatario, email_destinatario, comentario_destino,
          direccion, cp, localidad, provincia, latitud, longitud, estado, fecha_estado,
          quien_estado, costo_envio, cadete, fecha_asignacion, zonas, zonas_costos,
          observaciones, url_tracking, origen, total, zona, precio_cliente, precio_chofer,
          porcentaje_chofer, neto_chofer, ganancia, descuento, ganancia_real
        ) VALUES (${Array.from({ length: 40 }, (_, i) => `$${i + 1}`).join(", ")})`,
        row
      );
    }

    await client.query("COMMIT");
    client.release();
    res.json({ ok: true });
  } catch (err) {
    console.error("❌ Error insertando datos:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    res.status(500).json({ ok: false, error: err.message });
  }
});

module.exports = router;