// Permisos por acción (base del modelo de roles). Ver propuesta "Usuarios,
// roles y permisos en Lynx": un permiso es una acción sobre un módulo, un rol
// es un paquete de permisos y un usuario puede tener varios roles. El código
// pregunta siempre por un permiso (can("turbo.ver")), nunca por el nombre de
// un rol o de un perfil.
//
// ESTA ETAPA NO LE CAMBIA EL ACCESO A NADIE. La lista efectiva de un usuario
// sale de dos fuentes que se suman:
//
//   1. Lo que ya tiene hoy (puente "heredado"): los cuatro booleanos de
//      admin_data, el perfil y la ficha activa se traducen a permisos con la
//      misma regla que hoy aplican requireAdminPermit / requireProfile y los
//      guards de ruta del panel. Usuarios.tsx sigue editando esos campos y
//      nada más: no hay doble escritura.
//   2. Los roles nuevos (access_user_roles -> access_role_permissions), que
//      arrancan vacíos. Solo suman; no existe el "denegar".
//
// Cuando un módulo se migra, sus permisos dejan de heredarse de un booleano y
// pasan a venir solo de roles. Hasta entonces requireAdminPermit,
// requireProfile y requirePickerWarehouse siguen siendo los que deciden en
// las rutas que ya existen.
const { pool } = require("../config/database");
const { ROLES, PROFILES } = require("./roles");

// Reglas del puente. Cada una dice de dónde sale HOY el acceso a esa pantalla.
const LEGACY = {
  // Pantallas que hoy no piden ninguna capacidad: las ve cualquier ADMIN.
  ANY_ADMIN: "cualquier_admin",
  DB: "db_access",
  USERS: "user_access",
  WAREHOUSE: "warehouse_access",
  FINANCE: "finance_access",
  // Reportes Operativos: perfil Coordinador, Liquidaciones o Administrador total.
  REPORT_PROFILE: "perfil_reportes",
  // Ver los reportes de todos (no solo los propios): perfil Liquidaciones o Administrador total.
  REPORT_REVIEWER: "perfil_revisor",
  // Casilla de datos y además perfil Administrador total (material del
  // asistente, avisos masivos).
  TOTAL_ADMIN: "db_access+ADMIN_TOTAL",
  // Operar el depósito (recibir, ubicar, cargar el baúl): perfil Picker.
  PICKER: "perfil_picker",
  // Recepción física de una colecta: Coordinador, Administrador total o Picker.
  RECEPTION_PROFILE: "perfil_recepcion",
  // Conciliar colectas: Coordinador o Administrador total.
  COORD_PROFILE: "perfil_coordinacion",
};

const REPORT_PROFILES = [PROFILES.COORDINADOR, PROFILES.LIQUIDACIONES, PROFILES.ADMIN_TOTAL];
const REPORT_REVIEWERS = [PROFILES.LIQUIDACIONES, PROFILES.ADMIN_TOTAL];
const RECEPTION_PROFILES = [PROFILES.COORDINADOR, PROFILES.ADMIN_TOTAL, PROFILES.PICKER];
const COORD_PROFILES = [PROFILES.COORDINADOR, PROFILES.ADMIN_TOTAL];

// Catálogo. Vive en el código porque un permiso sin un chequeo que lo use no
// sirve: no se crean desde la pantalla. `legacy` es la regla del puente y
// se quita de cada permiso cuando su módulo se migra a roles.
const CATALOG = [
  // La lista se veía con cualquier ADMIN, pero sus datos pedían db_access:
  // sin la casilla la pantalla abría con error. Ahora sale de db_access.
  { key: "envios.ver", module: "Envíos", description: "Ver la lista de envíos, el detalle y el historial", legacy: LEGACY.DB },
  { key: "envios.editar", module: "Envíos", description: "Editar datos, estado e importes de un envío, y borrarlo", legacy: LEGACY.DB },
  // Asignar chofer o cambiar la tienda pedía la casilla de usuarios; se conserva.
  { key: "envios.asignar", module: "Envíos", description: "Asignar o quitar chofer y cambiar la tienda o la cuenta", legacy: LEGACY.USERS },
  // Carga y Etiquetas estaban en el menú de cualquier ADMIN, pero adentro
  // necesitan la lista de tiendas y las etiquetas, que piden db_access: sin la
  // casilla la pantalla quedaba vacía. Se conserva db_access; con un rol se
  // puede dar sin esa casilla (las rutas que usan aceptan este permiso).
  { key: "envios.cargar", module: "Envíos", description: "Cargar envíos e imprimir etiquetas", legacy: LEGACY.DB },
  // Marcar devolución o cambio pedía el perfil Coordinador o Administrador
  // total (requireProfile): se conserva a quien lo tiene.
  { key: "envios.devoluciones", module: "Envíos", description: "Marcar un envío como devolución o cambio, con su nota", legacy: LEGACY.COORD_PROFILE },
  // Etapa B: cambiar a mano el estado de los envíos nativos (Estado de
  // envíos). Coordinador o Administrador total, como conciliar colectas.
  { key: "envios.estado", module: "Envíos", description: "Cambiar a mano el estado de los envíos de la API y del panel", legacy: LEGACY.COORD_PROFILE },
  // LynxPack: el menú lo mostraba a cualquier ADMIN, pero todo el módulo pide
  // db_access (current/lynxpack/index.js): sin la casilla la pantalla fallaba.
  { key: "envios.lynxpack", module: "Envíos", description: "Cotizar, despachar y administrar órdenes de LynxPack", legacy: LEGACY.DB },
  // Devolver la plata por Mercado Pago es aparte de operar: hoy sale de la
  // misma casilla, con roles se da por separado (auditoría 19-nov, RUT-05).
  { key: "envios.lynxpack_reembolsar", module: "Envíos", description: "Cancelar y reembolsar órdenes pagadas de LynxPack", legacy: LEGACY.DB },

  { key: "operacion.ver", module: "Operación en vivo", description: "Ver la operación del día y la torre de control", legacy: LEGACY.DB },
  { key: "choferes.ver_mapa", module: "Operación en vivo", description: "Ver a los choferes en el mapa", legacy: LEGACY.DB },
  { key: "choferes.configurar_gps", module: "Operación en vivo", description: "Cambiar el horario del GPS de los choferes", legacy: LEGACY.DB },

  // Recorridos del día y Colectas fijas se veían con cualquier ADMIN, pero
  // todo lo que cargan pedía db_access: sin la casilla la pantalla abría con
  // errores. Ahora el permiso (y el menú) sale de db_access.
  { key: "recorridos.ver", module: "Recorridos", description: "Ver los recorridos de reparto", legacy: LEGACY.DB },
  { key: "recorridos.gestionar", module: "Recorridos", description: "Crear y editar repartos, asignar chofer, ofrecer y borrar", legacy: LEGACY.DB },

  { key: "colectas.ver", module: "Colectas", description: "Ver las colectas y su seguimiento en vivo", legacy: LEGACY.DB },
  { key: "colectas.gestionar", module: "Colectas", description: "Crear y editar colectas, asignar chofer y pedir confirmación", legacy: LEGACY.DB },
  { key: "colectas.fijas", module: "Colectas", description: "Ver y administrar las colectas fijas", legacy: LEGACY.DB },
  // Recibir y conciliar pedían un perfil por nombre; se conserva a quien lo tiene.
  { key: "colectas.recibir", module: "Colectas", description: "Hacer la recepción física de una colecta y cerrarla", legacy: LEGACY.RECEPTION_PROFILE },
  { key: "colectas.conciliar", module: "Colectas", description: "Conciliar colectas: aprobar, marcar diferencia, anular, corregir la declaración y atribuir bultos", legacy: LEGACY.COORD_PROFILE },

  // Depósito: un permiso por tarea. QUÉ puede hacer alguien sale de acá; EN
  // QUÉ depósito lo hace es un dato del usuario (admin_data.warehouse_id).
  // Recibir y cargar el baúl piden además un depósito asignado y activo
  // (requirePickerWarehouse). La casilla de depósito de un chofer ya no vale.
  { key: "deposito.ver", module: "Depósito", description: "Ver las estanterías, su contenido y los envíos mal ubicados, e imprimir etiquetas", legacy: LEGACY.WAREHOUSE },
  { key: "deposito.estanterias", module: "Depósito", description: "Crear y editar estanterías, sus zonas, códigos postales y choferes", legacy: LEGACY.WAREHOUSE },
  { key: "deposito.recibir", module: "Depósito", description: "Recibir, mover y ubicar bultos en el depósito asignado (planta y app)", legacy: LEGACY.PICKER },
  { key: "deposito.ubicaciones", module: "Depósito", description: "Corregir la ubicación de un envío y los códigos postales", legacy: LEGACY.WAREHOUSE },
  { key: "deposito.baul", module: "Depósito", description: "Consultar el baúl de los choferes", legacy: LEGACY.WAREHOUSE },
  { key: "deposito.baul_operar", module: "Depósito", description: "Cargar efectivo y bultos en el baúl de un chofer, desde el depósito asignado", legacy: LEGACY.PICKER },
  { key: "deposito.baul_configurar", module: "Depósito", description: "Configurar el baúl, limpiar devoluciones y anular movimientos", legacy: LEGACY.DB },

  { key: "turbo.ver", module: "Turbo", description: "Ver los Turbo de hoy en vivo", legacy: LEGACY.DB },
  { key: "turbo.despachar", module: "Turbo", description: "Ver y gestionar los despachos Turbo", legacy: LEGACY.DB },
  { key: "turbo.configurar", module: "Turbo", description: "Cambiar la configuración de Turbo", legacy: LEGACY.DB },

  { key: "liquidaciones.ver", module: "Liquidaciones", description: "Ver y exportar las liquidaciones de tiendas y choferes", legacy: LEGACY.FINANCE },
  { key: "liquidaciones.ajustar", module: "Liquidaciones", description: "Corregir importes y cargar ajustes y premios", legacy: LEGACY.FINANCE },
  { key: "liquidaciones.gestionar", module: "Liquidaciones", description: "Carga manual y totales", legacy: LEGACY.DB },
  // Vaciar la tabla de envíos viejos (legacy.envios), base de Liquidaciones,
  // Performance y la Torre de control. Pedía la casilla de datos; queda solo
  // para el Administrador total (decisión del 19-nov-2026).
  { key: "liquidaciones.reiniciar", module: "Liquidaciones", description: "Vaciar la base de envíos viejos (legacy), con confirmación escrita", legacy: LEGACY.TOTAL_ADMIN },

  // Performance se veía con cualquier ADMIN, pero sus datos pedían db_access:
  // sin la casilla la pantalla abría con error. Ahora sale de db_access.
  { key: "performance.ver", module: "Reportes", description: "Ver Performance", legacy: LEGACY.DB },
  { key: "reportes.ver", module: "Reportes", description: "Crear reportes operativos y ver los propios", legacy: LEGACY.REPORT_PROFILE },
  { key: "reportes.ver_todos", module: "Reportes", description: "Ver los reportes operativos de todos", legacy: LEGACY.REPORT_REVIEWER },
  { key: "reportes.aprobar", module: "Reportes", description: "Aprobar o rechazar reportes operativos", legacy: LEGACY.FINANCE },

  // Usuarios: un permiso por tipo de persona y uno aparte para dar accesos.
  { key: "usuarios.choferes", module: "Usuarios", description: "Ver, crear y editar choferes, y restablecer su contraseña", legacy: LEGACY.USERS },
  // Lo que decide cuánto, por qué y a qué cuenta se le paga: aparte de
  // administrar choferes. Hoy sale de la misma casilla (auditoría 19-nov, RUT-06).
  { key: "usuarios.choferes_cobro", module: "Usuarios", description: "Cambiar los datos de cobro del chofer: CBU, alias, comisión, tarifa y su usuario y alias de LightData", legacy: LEGACY.USERS },
  { key: "usuarios.vendedores", module: "Usuarios", description: "Ver, crear y editar vendedores, vincularlos a tiendas y restablecer su contraseña", legacy: LEGACY.USERS },
  { key: "usuarios.administradores", module: "Usuarios", description: "Ver, crear y editar usuarios internos y restablecer su contraseña (sin darles accesos)", legacy: LEGACY.USERS },
  // Los teléfonos de los choferes (ver, bloquear, ubicar) pedían db_access.
  { key: "usuarios.dispositivos", module: "Usuarios", description: "Ver, bloquear y ubicar los teléfonos de los choferes", legacy: LEGACY.DB },
  { key: "usuarios.accesos", module: "Usuarios", description: "Crear y editar roles, y dar roles, casillas y perfil a usuarios internos", legacy: LEGACY.USERS },
  { key: "tiendas.gestionar", module: "Configuración", description: "Crear y editar tiendas, sus cuentas y horarios", legacy: LEGACY.DB },
  // Aparte de tiendas.gestionar: el token de la API externa es una credencial.
  { key: "tiendas.credenciales", module: "Configuración", description: "Ver, generar y borrar el token de la API externa de una tienda, y desvincular Mercado Libre", legacy: LEGACY.DB },
  { key: "precios.gestionar", module: "Configuración", description: "Editar las listas de precios", legacy: LEGACY.DB },
  { key: "zonas.gestionar", module: "Configuración", description: "Editar las zonas", legacy: LEGACY.DB },
  { key: "depositos.gestionar", module: "Configuración", description: "Crear y editar depósitos", legacy: LEGACY.DB },
  { key: "sistema.monitoreo", module: "Configuración", description: "Ver el monitor de LightData y las sugerencias y errores, y cerrar o ignorar sus pendientes", legacy: LEGACY.DB },
  // Webhooks de la API externa: pedían db_access.
  { key: "integraciones.api", module: "Configuración", description: "Ver y administrar los webhooks de la API externa y reintentar sus envíos", legacy: LEGACY.DB },
  // Avisos con texto libre a todos los choferes, vendedores o internos. Hoy
  // los manda cualquiera con db_access y nadie los usa: arrancan solo para el
  // Administrador total (decisión del 19-nov-2026).
  { key: "avisos.enviar", module: "Configuración", description: "Mandar avisos masivos a choferes, vendedores o usuarios internos", legacy: LEGACY.TOTAL_ADMIN },
  { key: "asistente.gestionar", module: "Configuración", description: "Cambiar el material del asistente", legacy: LEGACY.TOTAL_ADMIN },
];

const KEYS = CATALOG.map((p) => p.key);
const KEY_SET = new Set(KEYS);

// Un permiso de gestionar trae el de ver de su módulo: así el menú y las
// pantallas preguntan solo por «ver» y un rol no queda a medias.
const IMPLIES = {
  "envios.editar": ["envios.ver"],
  "envios.asignar": ["envios.ver"],
  "envios.estado": ["envios.ver"],
  "recorridos.gestionar": ["recorridos.ver"],
  "colectas.gestionar": ["colectas.ver"],
  "colectas.conciliar": ["colectas.ver"],
  "deposito.estanterias": ["deposito.ver"],
  "deposito.recibir": ["deposito.ver"],
  "deposito.baul_operar": ["deposito.baul"],
  "deposito.baul_configurar": ["deposito.baul"],
  "liquidaciones.ajustar": ["liquidaciones.ver"],
  "reportes.ver_todos": ["reportes.ver"],
  "reportes.aprobar": ["reportes.ver", "reportes.ver_todos"],
};

// Una lista de permisos más todo lo que traen incluido (IMPLIES). Vale igual
// para lo heredado y para lo de roles (auditoría 19-nov-2026, punto 3: antes
// solo los roles traían lo incluido, y al Picker nuevo le faltaba «ver»).
function withImplied(keys) {
  const out = new Set(keys);
  for (const key of keys) for (const implied of IMPLIES[key] ?? []) out.add(implied);
  return [...out];
}

function permissionExists(key) {
  return KEY_SET.has(key);
}

// Lo que da el perfil Picker por sí solo (operar el depósito y recibir
// colectas). El perfil Picker lo pudo dar siempre cualquiera que dé accesos,
// sin tenerlo: por eso estos permisos tampoco cuentan para «tiene accesos que
// vos no tenés» ni para «no podés dar lo que no tenés» (auth/userScope.js y
// current/access/access.js). Se calcula del catálogo, no se escribe a mano.
const PICKER_PROFILE_RULES = [LEGACY.PICKER, LEGACY.RECEPTION_PROFILE];
// Con lo que traen incluido: el perfil Picker también da ver el depósito y
// consultar el baúl.
const PICKER_PROFILE_KEYS = withImplied(CATALOG.filter((p) => PICKER_PROFILE_RULES.includes(p.legacy)).map((p) => p.key));

// ¿El puente le da hoy este permiso a este usuario? `ctx`:
//   { rol, admin: { db_access, user_access, warehouse_access, finance_access,
//                   profile, active } | null }
// Función pura: es la que la prueba automática compara contra los guards viejos.
function legacyGrants(permission, ctx) {
  const rule = permission?.legacy;
  if (!ctx || !rule) return false;
  const isAdmin = ctx.rol === ROLES.ADMIN;
  if (rule === LEGACY.ANY_ADMIN) return isAdmin;

  // Solo usuarios internos. La casilla de depósito de un chofer
  // (driver_data.warehouse_access) quedó de cuando el operario de planta era
  // un chofer: ya no da nada, ni acá ni en requireAdminPermit.
  if (!isAdmin) return false;

  // Ficha de admin desactivada: no ejerce ninguna capacidad ni perfil
  // (mismo criterio que ACTIVE_ADMIN en roles.js).
  const a = ctx.admin;
  if (!a || a.active === false) return false;

  switch (rule) {
    case LEGACY.DB: return a.db_access === true;
    case LEGACY.USERS: return a.user_access === true;
    case LEGACY.WAREHOUSE: return a.warehouse_access === true;
    case LEGACY.FINANCE: return a.finance_access === true;
    case LEGACY.REPORT_PROFILE: return REPORT_PROFILES.includes(a.profile);
    case LEGACY.REPORT_REVIEWER: return REPORT_REVIEWERS.includes(a.profile);
    case LEGACY.TOTAL_ADMIN: return a.db_access === true && a.profile === PROFILES.ADMIN_TOTAL;
    case LEGACY.PICKER: return a.profile === PROFILES.PICKER;
    case LEGACY.RECEPTION_PROFILE: return RECEPTION_PROFILES.includes(a.profile);
    case LEGACY.COORD_PROFILE: return COORD_PROFILES.includes(a.profile);
    default: return false;
  }
}

// Permisos que el usuario ya tiene hoy, traducidos del modelo viejo.
function legacyPermissions(ctx) {
  return CATALOG.filter((p) => legacyGrants(p, ctx)).map((p) => p.key);
}

// Suma lo heredado y lo que otorgan los roles. `rolePermissions` son las
// keys leídas de access_role_permissions para los roles del usuario.
function computeEffective(ctx, rolePermissions = []) {
  const out = new Set(legacyPermissions(ctx));
  // Los roles nuevos, en esta etapa, solo valen para usuarios internos
  // (ADMIN) con la ficha activa. Choferes y vendedores quedan fuera: su
  // acceso depende de ser dueños del envío o de la tienda, que es alcance.
  const activeAdmin = ctx?.rol === ROLES.ADMIN && ctx.admin && ctx.admin.active !== false;
  if (activeAdmin) {
    for (const key of rolePermissions) {
      // Una clave que ya no está en el catálogo (permiso retirado) se ignora.
      if (!KEY_SET.has(key)) continue;
      out.add(key);
    }
  }
  const all = new Set(withImplied([...out]));
  return KEYS.filter((c) => all.has(c));
}

async function loadContext(user, db = pool) {
  const ctx = { rol: user.rol, admin: null, driver: null };
  if (user.rol === ROLES.ADMIN) {
    const { rows } = await db.query(
      `SELECT db_access, user_access, warehouse_access, finance_access, profile,
              (active IS NOT FALSE) AS active
         FROM public.admin_data WHERE user_id = $1 LIMIT 1`,
      [user.id]
    );
    ctx.admin = rows[0] ?? null;
  }
  return ctx;
}

let warnedMissingTables = false;
async function loadRolePermissions(userId, db = pool) {
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT rp.permission
         FROM public.access_user_roles ur
         JOIN public.access_role_permissions rp ON rp.role_id = ur.role_id
        WHERE ur.user_id = $1`,
      [userId]
    );
    return rows.map((r) => r.permission);
  } catch (err) {
    // 42P01 = la tabla no existe: el código se desplegó antes que la
    // migración. Sin tablas no hay roles que otorguen nada, así que la
    // respuesta correcta es "ninguno" y el panel sigue andando con lo
    // heredado. Cualquier otro error sí se propaga.
    if (err.code !== "42P01") throw err;
    if (!warnedMissingTables) {
      warnedMissingTables = true;
      console.error("⚠️ Faltan las tablas access_* (migración sin aplicar): los roles no otorgan permisos todavía.");
    }
    return [];
  }
}

// Lista efectiva de permisos de un usuario ({ id, rol }), en el orden del
// catálogo. Única fuente para el servidor, la web y la app.
async function effectivePermissions(user, db = pool) {
  if (!user?.id || !user?.rol) return [];
  const ctx = await loadContext(user, db);
  const fromRoles = user.rol === ROLES.ADMIN ? await loadRolePermissions(user.id, db) : [];
  return computeEffective(ctx, fromRoles);
}

// Solo lo heredado de la ficha (casillas, perfil), sin roles: lo usa la
// pantalla de Usuarios para mostrar qué agrega cada rol.
async function legacyPermissionsOf(user, db = pool) {
  if (!user?.id || !user?.rol) return [];
  return legacyPermissions(await loadContext(user, db));
}

// Lo que el usuario tendría con la ficha activa. Sirve para comparar «quién
// tiene más accesos» sin que una ficha desactivada lo esconda.
async function potentialPermissions(user, db = pool) {
  if (!user?.id || !user?.rol) return [];
  const ctx = await loadContext(user, db);
  if (ctx.admin) ctx.admin = { ...ctx.admin, active: true };
  const fromRoles = user.rol === ROLES.ADMIN ? await loadRolePermissions(user.id, db) : [];
  // Los roles cuentan aunque no tenga ficha: con solo crearle una se
  // despertarían (auditoría 19-nov, NUC-04).
  const all = new Set(withImplied([...computeEffective(ctx, fromRoles), ...fromRoles.filter((k) => KEY_SET.has(k))]));
  return KEYS.filter((k) => all.has(k));
}

// Guard único. can("a") exige ese permiso; can("a", "b") deja pasar con
// cualquiera de los dos (OR), igual que requireAdminPermit con varios permits.
// La lista se calcula una vez por pedido y queda en req.permissions.
function can(...keys) {
  return async (req, res, next) => {
    if (!keys.length || keys.some((c) => !KEY_SET.has(c))) {
      // Error de programación: una clave mal escrita no puede dejar la ruta
      // abierta ni confundirse con "sin permiso".
      console.error(`❌ can() con un permiso que no está en el catálogo: ${keys.join(", ") || "(vacío)"}`);
      return res.status(500).json({ ok: false, error: "Permiso mal declarado" });
    }
    if (!req.user) {
      return res.status(401).json({ ok: false, error: "No autenticado" });
    }
    try {
      if (!req.permissions) req.permissions = await effectivePermissions(req.user);
      if (!keys.some((c) => req.permissions.includes(c))) {
        return res.status(403).json({ ok: false, error: `Permiso '${keys.join(" o ")}' requerido` });
      }
      next();
    } catch (err) {
      // Ante un error se niega: nunca se deja pasar por no poder verificar.
      console.error("❌ Error verificando permisos:", err.message);
      return res.status(500).json({ ok: false, error: "Error verificando permisos" });
    }
  };
}

// ¿El usuario tiene alguno de estos permisos? Para los chequeos que no son
// un middleware (una ruta que además atiende a choferes, por ejemplo).
async function hasAny(user, ...keys) {
  if (!keys.length || keys.some((c) => !KEY_SET.has(c))) {
    throw new Error(`hasAny() con un permiso que no está en el catálogo: ${keys.join(", ") || "(vacío)"}`);
  }
  const list = await effectivePermissions(user);
  return keys.some((c) => list.includes(c));
}

// Para una ruta de un módulo que TODAVÍA no se migró pero que necesita una
// pantalla ya migrada: pasa quien tiene alguno de los permisos; el resto
// sigue por el guard de siempre, sin cambios. No le quita el acceso a nadie.
function canOr(legacyGuard, ...keys) {
  return async (req, res, next) => {
    if (typeof legacyGuard !== "function" || !keys.length || keys.some((c) => !KEY_SET.has(c))) {
      console.error(`❌ canOr() mal declarado: ${keys.join(", ") || "(vacío)"}`);
      return res.status(500).json({ ok: false, error: "Permiso mal declarado" });
    }
    if (!req.user) return res.status(401).json({ ok: false, error: "No autenticado" });
    try {
      if (!req.permissions) req.permissions = await effectivePermissions(req.user);
    } catch (err) {
      console.error("❌ Error verificando permisos:", err.message);
      return res.status(500).json({ ok: false, error: "Error verificando permisos" });
    }
    if (keys.some((c) => req.permissions.includes(c))) return next();
    return legacyGuard(req, res, next);
  };
}

// Para las rutas que comparten administrador con chofer o vendedor: al ADMIN le
// pide alguno de estos permisos; a los demás los deja seguir, porque la ruta
// ya controla que sea lo propio (sellerOwnsStore, driverOwnsDelivery, etc.).
function canIfAdmin(...keys) {
  const guard = can(...keys);
  return (req, res, next) => (req.user?.rol === ROLES.ADMIN ? guard(req, res, next) : next());
}

module.exports = {
  CATALOG, KEYS, LEGACY, IMPLIES, PICKER_PROFILE_KEYS, withImplied, permissionExists,
  legacyGrants, legacyPermissions, legacyPermissionsOf, computeEffective, effectivePermissions, potentialPermissions, can, canOr, canIfAdmin, hasAny,
};
