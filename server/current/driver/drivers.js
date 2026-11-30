const express = require("express");
const router = express.Router();
const {pool} = require("../../config/database")
const {allowRoles} = require("../../auth/roles")
const { can, hasAny, canIfAdmin } = require("../../auth/permissions")
const driverProfile = require("./driverProfile")
const driverLinkService = require("../../legacy/driverLink/driverLink.service")
const {NotifyUser} = require("../../utils/notify")

//create
router.post("/",can("usuarios.choferes"), async (req, res) => {
  const userID = req.body.userID;
  const tarifaID = req.body.tarifaID;
  const vehiculo = req.body.vehiculo;
  const patente = req.body.patente;
  const DNI = req.body.DNI;
  const CUIL = req.body.CUIL;
  const alias = req.body.alias;
  const CBU = req.body.CBU;
  const comision = req.body.comision;
  const photos = req.body.photos;
  // La casilla de depósito de un chofer ya no existe (el depósito lo opera un
  // usuario interno con el permiso): la columna queda siempre apagada.
  const warehouseAccess = false;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `INSERT INTO public.driver_data
      (tarifa_id, user_id, vehiculo, patente, DNI, CUIL, alias, CBU, comision, warehouse_access) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [tarifaID,userID,vehiculo,patente,DNI, CUIL, alias, CBU,comision,warehouseAccess]
    );
    const driverID = result.rows[0].id;
    const extra = await client.query(
      `INSERT INTO public.driver_extra
      (driver_id, DNI_frente, DNI_dorso, cedula_frente, cedula_dorso, registro_frente, registro_dorso, selfie)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [driverID, photos.DNI_frente, photos.DNI_dorso, photos.cedula_frente, photos.cedula_dorso, photos.registro_frente, photos.registro_dorso, photos.selfie]
    );
    const extraID = extra.rows[0].id;
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ok: true, message: "Driver creado Exitosamente", driverID:driverID, extraID: extraID});
  } catch (error) {
    console.error("❌ Error creando driver:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get all
router.get("/",can("usuarios.choferes"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const drivers = await client.query(
      `SELECT * FROM public.driver_data`
    );
    client.release();
    res.status(200).json({ok: true, message: "Trayendo Drivers", drivers: drivers.rows});
  } catch (error) {
    console.error("❌ Error obteniendo drivers:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// GET /v2/drivers/me/legacy-envios — el chofer autenticado consulta SUS
// PROPIOS envíos Legacy (legacy.envios). Se resuelve SIEMPRE desde el JWT:
// req.user.id -> driver_data.user_id -> driver_data.lightdata_username ->
// legacy.envios.cadete. Nunca acepta un username por body/query como
// autoridad — a diferencia de POST /v1/data/driver/me (legacy/data.js),
// que hoy confía en el username que manda el cliente.
// Registrada ANTES de "/:id" para que "/me/..." no quede capturado por esa
// ruta con id="me". legacy.envios nunca se copia a public.deliveries.
router.get("/me/legacy-envios", allowRoles("DRIVER"), async (req, res) => {
  try {
    const result = await driverLinkService.legacyEnviosForUser(pool, req.user.id);
    if (result.status === driverLinkService.STATUS.NO_DRIVER) {
      return res.status(404).json({ ok: false, error: "Perfil de chofer no encontrado" });
    }
    if (result.status === driverLinkService.STATUS.UNLINKED) {
      return res.status(200).json({ ok: true, linked: false, envios: [], message: "Todavía no está vinculado a un usuario de LightData" });
    }
    return res.status(200).json({ ok: true, linked: true, lightdata_username: result.lightdataUsername, envios: result.envios });
  } catch (error) {
    console.error("❌ Error obteniendo legacy-envios propios:", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

//get driver
router.get("/:id",allowRoles("ADMIN", "DRIVER"), canIfAdmin("usuarios.choferes"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const driverId = await driverProfile.assertCanAccessDriver(client, req.user, req.params.id);
    const driver = await client.query(
      `SELECT * FROM public.driver_data WHERE id = $1`,
      [driverId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Driver ID: ${driverId}`, driver: driver.rows[0]});
  } catch (error) {
    client?.release?.();
    if (error instanceof driverProfile.DriverProfileError) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    console.error("❌ Error obteniendo driver:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Alta del chofer desde la app: solo SU ficha y solo datos personales
// (vehículo, patente, DNI, CUIL). Ver driverProfile.js.
router.put("/me/onboarding", allowRoles("DRIVER"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const driverId = await driverProfile.updateOwnProfile(client, req.user.id, req.body?.driver ?? req.body);
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ ok: true, driverId });
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    if (error instanceof driverProfile.DriverProfileError) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    console.error("❌ Error en el alta del chofer:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update driver
// Actualiza solo los campos que llegan. Un DRIVER solo su ficha y sin datos de
// cobro (los APK viejos mandan tarifa/alias/CBU/comisión en null en el alta:
// se ignoran). Un ADMIN necesita user_access o finance_access para CAMBIAR un
// dato de cobro. Ver driverProfile.js.
router.put("/:id",allowRoles("ADMIN", "DRIVER"), canIfAdmin("usuarios.choferes"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const driverId = await driverProfile.updateDriverProfile(client, req.user, req.params.id, req.body?.driver, {
      hasPaymentPermit: () => hasAny(req.user, ...driverProfile.PAYMENT_PERMITS),
    });
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Driver ID: ${driverId}`});
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    if (error instanceof driverProfile.DriverProfileError) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    console.error("❌ Error actualizando driver:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

//delete driver
router.delete("/:id",can("usuarios.choferes"), async (req, res) => {
  const driverId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `DELETE FROM public.driver_extra WHERE driver_id = $1`,
      [driverId]
    );
    await client.query(
      `DELETE FROM public.driver_data WHERE id = $1`,
      [driverId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Eliminando Driver: ${driverId}`});
  } catch (error) {
    console.error("❌ Error eliminando driver:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get driver extra info
router.get("/:id/extra",allowRoles("ADMIN", "DRIVER"), canIfAdmin("usuarios.choferes"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    const driverId = await driverProfile.assertCanAccessDriver(client, req.user, req.params.id);
    const driverExtra = await client.query(
      `SELECT * FROM public.driver_extra WHERE driver_id = $1`,
      [driverId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Driver ID: ${driverId}`, extra: driverExtra.rows[0]});
  } catch (error) {
    client?.release?.();
    if (error instanceof driverProfile.DriverProfileError) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    console.error("❌ Error obteniendo driver:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

//update driver extra info
// El chofer solo SU documentación, y un documento que no manda no se borra.
router.put("/:id/extra",allowRoles("ADMIN", "DRIVER"), canIfAdmin("usuarios.choferes"), async (req, res) => {
  const driver = req.body.driver;
  let client;
  try {
    client = await pool.connect();
    const driverId = await driverProfile.assertCanAccessDriver(client, req.user, req.params.id);
    const keep = req.user.rol !== "ADMIN";
    const col = (name, n) => (keep ? `${name} = COALESCE($${n}, ${name})` : `${name} = $${n}`);
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.driver_extra
      SET ${col("DNI_frente", 2)},
      ${col("DNI_dorso", 3)},
      ${col("cedula_frente", 4)},
      ${col("cedula_dorso", 5)},
      ${col("registro_frente", 6)},
      ${col("registro_dorso", 7)},
      ${col("selfie", 8)}
      WHERE driver_id = $1`,
      [driverId, driver.DNI_frente, driver.DNI_dorso, driver.cedula_frente, driver.cedula_dorso, driver.registro_frente, driver.registro_dorso, driver.selfie]
    );
    await client.query(
      `UPDATE public.driver_data
      SET
      updated_at = NOW()
      WHERE id = $1`,
      [driverId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Actualizando Driver Extra ID: ${driverId}`});
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    if (error instanceof driverProfile.DriverProfileError) {
      return res.status(error.status).json({ ok: false, error: error.message });
    }
    console.error("❌ Error actualizando driver extra:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

//active toggle
// La casilla de depósito de un chofer se retiró: el depósito lo opera un
// usuario interno con el permiso «Recibir y ubicar». Se responde claro a un
// panel viejo que todavía la mande.
router.put("/:id/warehouse-access",can("usuarios.choferes"), (_req, res) =>
  res.status(410).json({ ok: false, error: "La casilla de depósito de los choferes ya no existe: el depósito se da con un rol a un usuario interno" }));

// Habilitar a un chofer para recibir turbos. Igual que warehouse-access: la
// da quien gestiona gente, y va aparte del interruptor de disponibilidad que
// maneja el propio chofer (POST /driver/availability/set).
router.put("/:id/turbo-enabled",can("usuarios.choferes"), async (req, res) => {
  const driverId = req.params.id;
  const granted = req.body.turbo_enabled === true;
  let client;
  try {
    client = await pool.connect();
    const result = await client.query(
      `UPDATE public.driver_data SET turbo_enabled = $2, updated_at = NOW() WHERE id = $1 RETURNING id`,
      [driverId, granted]
    );
    client.release();
    if (!result.rows.length) {
      return res.status(404).json({ ok: false, error: "Driver no encontrado" });
    }
    res.status(200).json({ ok: true, turbo_enabled: granted });
  } catch (error) {
    console.error("❌ Error actualizando turbo_enabled:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Tope propio de Turbos abiertos a la vez, por turno (mañana y resto del día):
// pisa el general de Turbo · Configuración. null (o vacío) = el general.
router.put("/:id/turbo-max", can("usuarios.choferes"), async (req, res) => {
  const parse = (v) => {
    if (v === null || v === undefined || v === "") return { ok: true, value: null };
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 30 ? { ok: true, value: n } : { ok: false };
  };
  const morning = parse(req.body?.turbo_max_morning);
  const other = parse(req.body?.turbo_max_other);
  if (!morning.ok || !other.ok) return res.status(400).json({ ok: false, error: "El tope es un entero de 1 a 30, o vacío para usar el general" });
  try {
    const result = await pool.query(
      `UPDATE public.driver_data SET turbo_max_morning = $2, turbo_max_other = $3, updated_at = NOW() WHERE id = $1
       RETURNING turbo_max_morning, turbo_max_other`,
      [req.params.id, morning.value, other.value]
    );
    if (!result.rows.length) return res.status(404).json({ ok: false, error: "Driver no encontrado" });
    res.status(200).json({ ok: true, ...result.rows[0] });
  } catch (error) {
    console.error("❌ Error actualizando el tope de Turbo:", error);
    res.status(500).json({ ok: false, error: "Error interno" });
  }
});

router.put("/:id/activate",can("usuarios.choferes"), async (req, res) => {
  const driverId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.driver_data
      SET
      active = NOT active,
      updated_at = NOW()
      WHERE id = $1`,
      [driverId]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Toggled Driver: ${driverId}`});
  } catch (error) {
    console.error("❌ Error activando/desactivando driver:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//associate tariff
// user_access (ABM completo de Drivers) O finance_access (cambiarla desde
// el modal de Liquidaciones > Choferes, sin exigirle a ese admin el resto
// del ABM) — ver informe "Sprint Operativo".
router.put("/:id/tariff", can("usuarios.choferes_cobro", "liquidaciones.ajustar"), async (req, res) => {
  const driverId = req.params.id;
  const tarifaID = req.body.tarifaID
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query(
      `UPDATE public.driver_data
      SET
      tarifa_id = $2,
      updated_at = NOW()
      WHERE id = $1`,
      [driverId, tarifaID]
    );
    await client.query("COMMIT");
    client.release();
    res.status(200).json({ok: true, message: `Asociando tarifa a Driver: ${driverId}`});
  } catch (error) {
    console.error("❌ Error asociando tarifa a driver:", error);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

//get driver deliveries
router.get("/:id/deliveries",allowRoles("ADMIN", "DRIVER"), canIfAdmin("usuarios.choferes", "envios.ver"), async (req, res) => {
  const driverId = req.params.id;
  let client;
  try {
    client = await pool.connect();
    // Un chofer ve solo lo suyo (antes cualquiera leía los envíos de otro,
    // con los datos de los destinatarios).
    if (req.user.rol === "DRIVER") {
      const own = await client.query(`SELECT 1 FROM public.driver_data WHERE id = $1 AND user_id = $2`, [driverId, req.user.id]);
      if (!own.rows.length) {
        client.release();
        return res.status(403).json({ ok: false, error: "Solo podés ver tus propios envíos" });
      }
    }
    const deliveries = await client.query(
      `SELECT d.*,ds.*
      FROM public.deliveries d
      LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.driver_id = $1`,
      [driverId]
    );
    client.release();
    res.status(200).json({ok: true, message: `Trayendo Deliveries de Driver ID: ${driverId}`, deliveries: deliveries.rows});
  } catch (error) {
    console.error("❌ Error obteniendo deliveries:", error);
    client?.release?.();
    res.status(400).json({ ok: false, error: error.message });
  }
});

// GET /v2/drivers/:id/legacy-envios — un ADMIN consulta los envíos Legacy
// de CUALQUIER Driver por id (mismo vínculo lightdata_username -> cadete
// que /me/legacy-envios). Nunca disponible para DRIVER acá: un chofer solo
// usa /me/legacy-envios, que resuelve su propia identidad desde el JWT.
router.get("/:id/legacy-envios", can("usuarios.choferes"), async (req, res) => {
  try {
    const result = await driverLinkService.legacyEnviosForDriverId(pool, req.params.id);
    if (result.status === driverLinkService.STATUS.NO_DRIVER) {
      return res.status(404).json({ ok: false, error: "Driver no encontrado" });
    }
    if (result.status === driverLinkService.STATUS.UNLINKED) {
      return res.status(200).json({ ok: true, linked: false, envios: [], message: "Este Driver todavía no está vinculado a un usuario de LightData" });
    }
    return res.status(200).json({ ok: true, linked: true, lightdata_username: result.lightdataUsername, envios: result.envios });
  } catch (error) {
    console.error("❌ Error obteniendo legacy-envios de driver:", error);
    res.status(500).json({ ok: false, error: error.message });
  }
});

// PUT /v2/drivers/:id/lightdata-username — vincula (o quita el vínculo de)
// un Driver Lynx con un username de LightData. Exclusivo de ADMIN: la
// identidad LightData->Driver es información operativa sensible, nunca la
// autoasigna el propio chofer. body: { lightdata_username: string|null }.
// Matching case-insensitive vía el índice único funcional
// driver_data_lightdata_username_key — un username ya vinculado a OTRO
// Driver devuelve 409, nunca se resuelve automáticamente.
router.put("/:id/lightdata-username", can("usuarios.choferes_cobro", "liquidaciones.ajustar"), async (req, res) => {
  const driverId = req.params.id;
  const raw = req.body.lightdata_username;
  const value = raw === null || raw === undefined ? null : String(raw).trim();
  if (value === "") {
    return res.status(400).json({ ok: false, error: "lightdata_username no puede ser una cadena vacía; usar null para quitar el vínculo" });
  }
  try {
    const result = await pool.query(
      `UPDATE public.driver_data SET lightdata_username = $2, updated_at = NOW() WHERE id = $1 RETURNING id, lightdata_username`,
      [driverId, value]
    );
    if (!result.rows.length) {
      return res.status(404).json({ ok: false, error: "Driver no encontrado" });
    }
    res.status(200).json({ ok: true, driver: result.rows[0] });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({ ok: false, error: "Ese username de LightData ya está vinculado a otro Driver" });
    }
    console.error("❌ Error vinculando lightdata_username:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

// Alias Legacy ADICIONALES de un Driver (ver informe "LYNX — Mejoras
// Frontend — Auditoría del ciclo semanal", Parte 1): nunca incluye el
// lightdata_username principal (ese vive en driver_data, columna propia,
// se edita con PUT /:id/lightdata-username de arriba) — esta tabla es
// exclusivamente para cadetes de LightData EXTRA que deben resolver al
// mismo Driver (ej. "ramirez" es el principal, "marceloramirez" un alias).
router.get("/:id/aliases", can("usuarios.choferes"), async (req, res) => {
  const driverId = Number(req.params.id);
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, lightdata_username, created_at
         FROM public.driver_legacy_alias
        WHERE driver_id = $1
        ORDER BY lightdata_username`,
      [driverId]
    );
    res.json({ ok: true, aliases: rows });
  } catch (error) {
    console.error("❌ Error obteniendo alias Legacy del driver:", error);
    res.status(500).json({ ok: false, error: "Error obteniendo los alias Legacy del Driver" });
  }
});

// Body: { lightdata_username: "marceloramirez" }. Rechaza si ese username
// ya está en uso como principal (driver_data) DE OTRO Driver o como alias
// de otro Driver — mismo criterio case-insensitive que el principal, nunca
// se resuelve la ambigüedad automáticamente.
router.post("/:id/aliases", can("usuarios.choferes_cobro", "liquidaciones.ajustar"), async (req, res) => {
  const driverId = Number(req.params.id);
  const raw = req.body?.lightdata_username;
  const value = raw === null || raw === undefined ? "" : String(raw).trim();
  if (!Number.isInteger(driverId) || driverId <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  if (!value) {
    return res.status(400).json({ ok: false, error: "lightdata_username es requerido" });
  }
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const driver = await client.query(`SELECT id FROM public.driver_data WHERE id = $1`, [driverId]);
    if (!driver.rows.length) {
      await client.query("ROLLBACK");
      client.release();
      return res.status(404).json({ ok: false, error: "Driver no encontrado" });
    }

    const conflict = await client.query(
      `SELECT 'principal' AS tipo, id AS driver_id FROM public.driver_data
        WHERE lower(btrim(lightdata_username)) = lower(btrim($1))
        UNION ALL
       SELECT 'alias' AS tipo, driver_id FROM public.driver_legacy_alias
        WHERE lower(btrim(lightdata_username)) = lower(btrim($1))`,
      [value]
    );
    if (conflict.rows.length) {
      await client.query("ROLLBACK");
      client.release();
      const c = conflict.rows[0];
      return res.status(409).json({
        ok: false,
        error: `"${value}" ya está en uso como ${c.tipo} del Driver ${c.driver_id}`,
      });
    }

    const inserted = await client.query(
      `INSERT INTO public.driver_legacy_alias (driver_id, lightdata_username, created_by)
       VALUES ($1, $2, $3) RETURNING id, lightdata_username, created_at`,
      [driverId, value, req.user?.id ?? null]
    );
    await client.query("COMMIT");
    client.release();
    res.status(201).json({ ok: true, alias: inserted.rows[0] });
  } catch (error) {
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    if (error.code === "23505") {
      return res.status(409).json({ ok: false, error: `"${value}" ya está en uso` });
    }
    console.error("❌ Error creando alias Legacy del driver:", error);
    res.status(500).json({ ok: false, error: "Error creando el alias Legacy" });
  }
});

router.delete("/:id/aliases/:aliasId", can("usuarios.choferes_cobro", "liquidaciones.ajustar"), async (req, res) => {
  const driverId = Number(req.params.id);
  const aliasId = Number(req.params.aliasId);
  if (!Number.isInteger(driverId) || driverId <= 0 || !Number.isInteger(aliasId) || aliasId <= 0) {
    return res.status(400).json({ ok: false, error: "id inválido" });
  }
  try {
    const { rows } = await pool.query(
      `DELETE FROM public.driver_legacy_alias WHERE id = $1 AND driver_id = $2 RETURNING lightdata_username`,
      [aliasId, driverId]
    );
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: "Alias no encontrado para este Driver" });
    }
    res.json({ ok: true, message: `Alias "${rows[0].lightdata_username}" eliminado` });
  } catch (error) {
    console.error("❌ Error eliminando alias Legacy del driver:", error);
    res.status(500).json({ ok: false, error: "Error eliminando el alias Legacy" });
  }
});

// POST /v2/drivers/:id/ping — el coordinador le manda un aviso al chofer
// desde el mapa cuando dejó de reportar. La respuesta dice si hay un
// dispositivo registrado, y eso importa: si no lo hay (o si el chofer se
// quedó sin señal de verdad) el push no llega y lo único que sirve es
// llamarlo, así que el panel muestra el teléfono en su lugar.
// Turbo (en vivo y despachos) también lo usa: pasa además con su permiso.
router.post("/:id/ping", can("turbo.ver", "turbo.despachar", "choferes.ver_mapa"), async (req, res) => {
  const driverId = req.params.id;
  const raw = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const message = raw ? raw.slice(0, 200) : "Necesitamos saber de vos: abrí la app o llamanos";
  try {
    const { rows } = await pool.query(
      `SELECT u.id::int AS user_id, u.username, u.first_name, u.last_name, u.phone,
              (SELECT COUNT(*)::int FROM public.devices dv
                WHERE dv.user_id = u.id
                  AND (dv.push_token IS NOT NULL OR dv.web_push_subscription IS NOT NULL)) AS devices
         FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
        WHERE d.id = $1`,
      [driverId]
    );
    if (!rows.length) return res.status(404).json({ ok: false, error: "Driver no encontrado" });
    const driver = rows[0];
    const nombre = [driver.first_name, driver.last_name].filter(Boolean).join(" ") || driver.username;
    if (!driver.devices) {
      return res.status(200).json({ ok: true, sent: false, reason: "sin dispositivo registrado", phone: driver.phone ?? null, driver_name: nombre });
    }
    // ALERTA: `normalizeKind` de la app lo reconoce como alerta y lo muestra
    // con título y cuerpo, sin necesidad de compilar un APK nuevo.
    await NotifyUser(driver.user_id, {
      type: "ALERTA",
      recipient: "DRIVER",
      title: "Aviso del coordinador",
      body: message,
      data: { driver_id: Number(driverId), ping: true },
    });
    res.status(200).json({ ok: true, sent: true, phone: driver.phone ?? null, driver_name: nombre });
  } catch (error) {
    console.error("❌ Error avisando al chofer:", error);
    res.status(400).json({ ok: false, error: error.message });
  }
});

module.exports = router;