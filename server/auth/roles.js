const { pool } = require("../config/database");

const ROLES = {
  ADMIN:    "ADMIN",
  SELLER:   "SELLER",
  DRIVER:   "DRIVER",
  PROVIDER: "PROVIDER",
};

// Capacidades de un usuario interno. Nico (9-sep): ser ADMIN no puede seguir
// significando ver todo. Cada pantalla pregunta por la capacidad que necesita,
// nunca por el rol, así un empleado de depósito opera la planta sin acceder a
// liquidaciones ni a usuarios. La serie sigue con finance_access,
// users_access, configuration_access y operations_access, por etapas.
//
// Qué rol puede LLEVAR cada capacidad y en qué tabla de perfil vive. La
// conducción (db_access, user_access) sigue siendo solo de ADMIN.
// warehouse_access la podía llevar además un DRIVER (cuando el operario de
// planta era un chofer). Ya no: el depósito lo opera un usuario interno con el
// permiso, y la casilla del chofer (driver_data.warehouse_access) no da nada.
const CAPABILITY_PROFILES = {
  db_access:        { [ROLES.ADMIN]: "admin_data" },
  user_access:      { [ROLES.ADMIN]: "admin_data" },
  warehouse_access: { [ROLES.ADMIN]: "admin_data" },
  // Liquidaciones: financiero restringido, exclusivo de ADMIN. Arranca en
  // FALSE para todos (sin backfill desde db_access, a diferencia de
  // warehouse_access) — se habilita a mano, uno por uno, nunca por defecto.
  finance_access:   { [ROLES.ADMIN]: "admin_data" },
};
const CAPABILITIES = Object.keys(CAPABILITY_PROFILES);

// Un admin con su ficha de admin desactivada (/v2/admins/:id/activate) no
// ejerce ninguna capacidad ni perfil, aunque su usuario siga activo.
const ACTIVE_ADMIN = "active IS NOT FALSE";

// Perfiles administrativos (Sprint Operativo): etiqueta en admin_data.profile,
// NUNCA una fuente de permisos nueva — los booleanos de arriba siguen siendo
// la única fuente de verdad para todo lo que ya existía. Se agregó
// deliberadamente SIN una capacidad booleana nueva ("reports_access"): un
// Coordinador ya queda definido por llevar profile='COORDINADOR', y eso es
// lo único que requireProfile() necesita mirar para Reportes Operativos.
const PROFILES = {
  PICKER: "PICKER",
  COORDINADOR: "COORDINADOR",
  LIQUIDACIONES: "LIQUIDACIONES",
  ADMIN_TOTAL: "ADMIN_TOTAL",
};

function allowRoles(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: "No autenticado" });
    }
    if (!roles.includes(req.user.rol)) {
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }
    next();
  };
}

// El nombre quedó de cuando toda capacidad era de ADMIN. Hoy quien decide es
// CAPABILITY_PROFILES: el rol que no figura ahí no llega ni a consultar.
//
// Acepta uno o más permits (OR): requireAdminPermit("finance_access") sigue
// funcionando exactamente igual que siempre; requireAdminPermit("user_access",
// "finance_access") deja pasar con CUALQUIERA de los dos (ej. cambiar la
// tarifa de un Driver desde el modal de Liquidaciones, sin exigirle
// user_access completo a quien solo administra Liquidaciones). Todos los
// permits deben resolver a la MISMA tabla para el rol del usuario — si no,
// es un error de programación (capacidades pensadas para roles distintos
// mezcladas en una sola ruta), no un problema de permisos del usuario.
function requireAdminPermit(...permits) {
  return async (req, res, next) => {
    if (!permits.length) {
      console.error("❌ requireAdminPermit llamado sin ningún permit");
      return res.status(500).json({ ok: false, error: "Permiso mal declarado" });
    }
    for (const permit of permits) {
      if (!CAPABILITY_PROFILES[permit]) {
        // Error de programación, no del usuario: una capacidad mal escrita
        // dejaría la pantalla abierta si se tratara como "sin permiso".
        console.error(`❌ capacidad desconocida en una ruta: ${permit}`);
        return res.status(500).json({ ok: false, error: "Permiso mal declarado" });
      }
    }
    if (!req.user) {
      return res.status(401).json({ ok: false, error: "No autenticado" });
    }

    // La tabla y las columnas salen del mapa de arriba, nunca del request:
    // no hay texto del usuario en la consulta.
    const tables = new Set(permits.map((p) => CAPABILITY_PROFILES[p][req.user.rol]).filter(Boolean));
    if (tables.size === 0) {
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }
    if (tables.size > 1) {
      console.error(`❌ requireAdminPermit(${permits.join(", ")}) mezcla capacidades de tablas distintas para el rol ${req.user.rol}`);
      return res.status(500).json({ ok: false, error: "Permiso mal declarado" });
    }
    const [table] = tables;

    let client;
    try {
      client = await pool.connect();
      // Solo los permits que de verdad resuelven a ESTA tabla para este rol
      // entran al OR -- ver informe "LYNX — Multi-Warehouse, Dropoffs,
      // Pickers y Estanterías", PR 2, ajuste 1. Bug real encontrado al
      // combinar warehouse_access (ADMIN o DRIVER) con db_access (solo
      // ADMIN): antes de este fix, el OR incluía TODOS los permits pedidos
      // sin filtrar, así que un DRIVER (tabla driver_data) terminaba
      // consultando `warehouse_access OR db_access` contra una tabla que
      // nunca tuvo columna db_access -- 500 "no existe la columna", nunca
      // disparado hasta ahora porque los únicos multi-permit previos
      // combinaban capacidades exclusivas de ADMIN (misma tabla siempre).
      const applicable = permits.filter((p) => CAPABILITY_PROFILES[p][req.user.rol] === table);
      const orClause = applicable.join(" OR ");
      const activeClause = table === "admin_data" ? ` AND ${ACTIVE_ADMIN}` : "";
      const result = await client.query(
        `SELECT (${orClause}) AS granted FROM public.${table} WHERE user_id = $1${activeClause} LIMIT 1`,
        [req.user.id]
      );
      client.release();

      if (!result.rows.length) {
        return res.status(403).json({ ok: false, error: "Perfil no encontrado" });
      }

      if (!result.rows[0].granted) {
        return res.status(403).json({
          ok: false,
          error: `Permiso '${permits.join(" o ")}' requerido`,
        });
      }

      req.adminProfile = result.rows[0];
      next();
    } catch (err) {
      client?.release?.();
      console.error("❌ Error checking admin permit:", err.message);
      return res.status(500).json({ ok: false, error: "Error verificando permisos" });
    }
  };
}

// Gatea por perfil (admin_data.profile) en vez de por capacidad — hoy
// exclusivo de Reportes Operativos (ver informe "Sprint Operativo"):
// crear/ver-los-propios reportes es de Coordinador/Liquidaciones/Admin
// Total; Picker nunca (ni un admin sin perfil asignado). Deliberadamente
// NO valida capacidades booleanas: el perfil por sí solo define el acceso
// acá, por pedido explícito de no sumar una capacidad nueva.
function requireProfile(...allowedProfiles) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: "No autenticado" });
    }
    if (req.user.rol !== ROLES.ADMIN) {
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }
    let client;
    try {
      client = await pool.connect();
      const result = await client.query(
        `SELECT profile FROM public.admin_data WHERE user_id = $1 AND ${ACTIVE_ADMIN} LIMIT 1`,
        [req.user.id]
      );
      client.release();

      const profile = result.rows[0]?.profile ?? null;
      if (!profile || !allowedProfiles.includes(profile)) {
        return res.status(403).json({ ok: false, error: "Acceso denegado" });
      }
      req.adminProfileName = profile;
      next();
    } catch (err) {
      client?.release?.();
      console.error("❌ Error checking admin profile:", err.message);
      return res.status(500).json({ ok: false, error: "Error verificando perfil" });
    }
  };
}

// Depósito asignado a un usuario interno (admin_data.warehouse_id), sin fallar
// nunca: null si no tiene ficha. Lo puede tener cualquier usuario interno, no
// solo un Picker: QUÉ puede hacer lo dicen los permisos; esto dice DÓNDE.
async function loadWarehouseAssignment(userId) {
  const { rows } = await pool.query(
    `SELECT ad.profile, ad.warehouse_id::int AS warehouse_id,
            w.active AS warehouse_active, w.name AS warehouse_name
       FROM public.admin_data ad
       LEFT JOIN public.warehouses w ON w.id = ad.warehouse_id
      WHERE ad.user_id = $1 LIMIT 1`,
    [userId]
  );
  return rows[0] ?? null;
}

// permissions.js necesita este archivo al cargar (ROLES, PROFILES): se pide
// recién al usarlo para no cerrar el círculo.
async function permissionsOf(req) {
  if (!req.permissions) req.permissions = await require("./permissions").effectivePermissions(req.user);
  return req.permissions;
}

// Soft: el depósito asignado y activo del usuario, o null. No dice si está
// limitado a ese depósito (ver resolvePickerWarehouseId).
async function assignedWarehouseId(req) {
  if (!req?.user || req.user.rol !== ROLES.ADMIN) return null;
  const row = await loadWarehouseAssignment(req.user.id);
  if (!row || !row.warehouse_id || !row.warehouse_active) return null;
  return row.warehouse_id;
}

// Soft: el depósito al que el usuario está LIMITADO, o null si puede mirar
// cualquiera -- nunca lanza. Queda limitado a su depósito asignado quien no
// administra depósitos (depositos.gestionar) y, como siempre, todo Picker.
// Quien sí los administra (Sistema → Depósitos) sigue eligiendo por
// ?warehouse_id= aunque tenga uno asignado para recibir.
async function resolvePickerWarehouseId(req) {
  if (!req?.user || req.user.rol !== ROLES.ADMIN) return null;
  const row = await loadWarehouseAssignment(req.user.id);
  if (!row || !row.warehouse_id || !row.warehouse_active) return null;
  if (row.profile === PROFILES.PICKER) return row.warehouse_id;
  return (await permissionsOf(req)).includes("depositos.gestionar") ? null : row.warehouse_id;
}

// Operar un depósito (recibir y ubicar, cargar el baúl): usuario interno con
// el permiso pedido Y un depósito activo asignado. Antes exigía el perfil
// Picker por nombre; ahora el perfil Picker es solo una de las formas de
// tener el permiso (puente de permissions.js), y un Coordinador con un rol
// que lo incluya recibe sin convertirse en Picker. Una ficha desactivada no
// tiene permisos, así que tampoco opera.
//
// Expone req.pickerWarehouseId resuelto en el servidor: el handler nunca
// recibe ni confía en un warehouse_id que mande el cliente.
function requirePickerWarehouse(...keys) {
  const wanted = keys.length ? keys : ["deposito.recibir"];
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ ok: false, error: "No autenticado" });
    }
    if (req.user.rol !== ROLES.ADMIN) {
      return res.status(403).json({ ok: false, error: "Acceso denegado" });
    }
    try {
      const { permissionExists } = require("./permissions");
      if (wanted.some((k) => !permissionExists(k))) {
        console.error(`❌ requirePickerWarehouse() con un permiso que no está en el catálogo: ${wanted.join(", ")}`);
        return res.status(500).json({ ok: false, error: "Permiso mal declarado" });
      }
      const mine = await permissionsOf(req);
      if (!wanted.some((k) => mine.includes(k))) {
        return res.status(403).json({ ok: false, error: `Permiso '${wanted.join(" o ")}' requerido` });
      }
      const row = await loadWarehouseAssignment(req.user.id);
      if (!row?.warehouse_id) {
        return res.status(400).json({ ok: false, error: "No tenés un depósito asignado: pedile a quien administra los usuarios que te asigne uno" });
      }
      if (!row.warehouse_active) {
        return res.status(400).json({
          ok: false,
          error: `El depósito asignado (${row.warehouse_name ?? row.warehouse_id}) está inactivo`,
        });
      }

      req.pickerWarehouseId = row.warehouse_id;
      next();
    } catch (err) {
      console.error("❌ Error verificando el depósito asignado:", err.message);
      return res.status(500).json({ ok: false, error: "Error verificando el depósito asignado" });
    }
  };
}

// Para endpoints que aceptan varios roles y necesitan mirar la capacidad
// adentro del handler (por ejemplo la ubicación de una tienda, que puede tocar
// un Admin o el Seller dueño). El nombre se valida contra la lista antes de
// entrar a la consulta: nunca llega texto del request.
async function adminHasCapability(userId, capability) {
  if (!CAPABILITIES.includes(capability)) throw new Error(`capacidad desconocida: ${capability}`);
  const { rows } = await pool.query(
    `SELECT ${capability} AS ok FROM public.admin_data WHERE user_id = $1 AND ${ACTIVE_ADMIN} LIMIT 1`,
    [userId]
  );
  return rows[0]?.ok === true;
}

// Ownership de recursos de un SELLER, no de una capacidad de ADMIN: viven acá
// porque son la misma pregunta ("¿puede este usuario tocar esto?"), solo que
// mirando una relación en vez de un flag. Reciben `db` (pool o client de una
// transacción en curso) en vez de usar el pool del módulo directamente, para
// poder llamarse dentro de una transacción ya abierta sin romper el aislamiento.

// ¿El usuario (SELLER) es dueño de esta tienda?
async function sellerOwnsStore(db, userId, storeId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.seller_has_stores shs
       JOIN public.seller_data sd ON sd.id = shs.seller_id
      WHERE sd.user_id = $1 AND shs.store_id = $2 LIMIT 1`,
    [userId, storeId]
  );
  return rows.length > 0;
}

// ¿El usuario (SELLER) es el dueño de este registro de seller? Usado para que
// un SELLER solo pueda pedir "mis tiendas" de su propio sellerId, no de otro.
async function sellerOwnsSeller(db, userId, sellerId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.seller_data WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [sellerId, userId]
  );
  return rows.length > 0;
}

// ¿El usuario (SELLER) es dueño de esta cuenta? Una cuenta (la de Mercado
// Libre, la de la API propia...) es suya si está vinculada a una de sus tiendas.
async function sellerOwnsAccount(db, userId, accountId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.store_has_accounts sha
       JOIN public.seller_has_stores shs ON shs.store_id = sha.store_id
       JOIN public.seller_data sd ON sd.id = shs.seller_id
      WHERE sd.user_id = $1 AND sha.account_id = $2 LIMIT 1`,
    [userId, accountId]
  );
  return rows.length > 0;
}

// ¿El envío le tocó a este usuario (DRIVER)? Es otra relación que la del
// vendedor: no «la tienda es mía» sino «el envío me lo asignaron», directo
// (deliveries.driver_id) o porque pasó por un recorrido suyo.
async function driverOwnsDelivery(db, userId, deliveryId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.driver_data dd
      WHERE dd.user_id = $1
        AND (EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = $2 AND d.driver_id = dd.id)
             OR EXISTS (SELECT 1 FROM public.route_stop_deliveries rsd
                          JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
                          JOIN public.routes r ON r.id = rs.route_id
                         WHERE rsd.delivery_id = $2 AND r.driver_id = dd.id))
      LIMIT 1`,
    [userId, deliveryId]
  );
  return rows.length > 0;
}

module.exports = {
  allowRoles, requireAdminPermit, requireProfile, requirePickerWarehouse, resolvePickerWarehouseId, assignedWarehouseId, adminHasCapability,
  loadWarehouseAssignment,
  sellerOwnsStore, sellerOwnsSeller, sellerOwnsAccount, driverOwnsDelivery,
  ROLES, CAPABILITIES, CAPABILITY_PROFILES, PROFILES,
};