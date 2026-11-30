// Roles y su asignación a usuarios (pantalla Configuración → Roles y ficha
// del usuario). Un rol es un paquete de permisos del catálogo
// (auth/permissions.js); un usuario interno puede tener varios y sus
// permisos se suman a los que ya trae de la ficha de administrador.
//
//   GET    /catalog                  permisos disponibles, agrupados por módulo
//   GET    /roles                    roles con sus permisos y cantidad de usuarios
//   POST   /roles                    crear { name, description?, permissions[] }
//   PUT    /roles/:id                editar (cualquiera de los tres campos)
//   DELETE /roles/:id                eliminar (solo si nadie lo tiene asignado)
//
// Un rol se toca (editar o eliminar) con la misma regla que una persona:
// nadie que lo tenga puede tener más accesos que uno, uno no lo tiene, y uno
// tiene todo lo que el rol da. Los permisos de un rol del sistema no se
// cambian. GET /roles devuelve en `locked` el motivo si no se puede tocar.
//   GET    /roles/:id/users          usuarios que lo tienen
//   GET    /users/:userId/roles      roles del usuario + su lista efectiva
//   PUT    /users/:userId/roles      reemplazar { role_ids[] }
//
// Todas piden el permiso usuarios.accesos. Además: nadie se cambia sus
// propios roles, nadie da un permiso que no tiene y nadie toca los roles de
// un usuario que puede más que él.
const express = require("express");
const { pool } = require("../../config/database");
const { ROLES } = require("../../auth/roles");
const {
  CATALOG, permissionExists, can, effectivePermissions, legacyPermissionsOf, PICKER_PROFILE_KEYS, withImplied } = require("../../auth/permissions");
const { permissionsOf, outranks, isSelf, OUTRANKS_MESSAGE } = require("../../auth/userScope");

const router = express.Router();
router.use(can("usuarios.accesos"));

const NAME_MAX = 80;
const DESCRIPTION_MAX = 300;

class AccessError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "AccessError";
    this.statusCode = statusCode;
  }
}

function fail(res, err) {
  if (err instanceof AccessError) return res.status(err.statusCode).json({ ok: false, error: err.message });
  // Índice único sobre lower(name): dos roles con el mismo nombre.
  if (err.code === "23505") return res.status(409).json({ ok: false, error: "Ya existe un rol con ese nombre" });
  console.error("❌ /v2/access", err);
  return res.status(500).json({ ok: false, error: "Error administrando roles" });
}

// Solo se puede dar lo que uno tiene, contando lo que cada permiso trae
// incluido (dar «aprobar reportes» también da «ver todos los reportes»).
async function assertCanGrant(req, keys) {
  const mine = await permissionsOf(req);
  // Salvo lo que da el perfil Picker, que siempre se pudo dar sin tenerlo.
  const extra = withImplied([...new Set(keys)].filter(permissionExists)).filter((k) => permissionExists(k) && !mine.includes(k) && !PICKER_PROFILE_KEYS.includes(k));
  if (extra.length) throw new AccessError(`No podés dar permisos que no tenés: ${extra.join(", ")}`, 403);
}

const toId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

function cleanName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) throw new AccessError("El rol necesita un nombre");
  if (name.length > NAME_MAX) throw new AccessError(`El nombre no puede pasar de ${NAME_MAX} caracteres`);
  return name;
}

function cleanDescription(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new AccessError("La descripción tiene que ser un texto");
  const description = value.trim();
  if (description.length > DESCRIPTION_MAX) throw new AccessError(`La descripción no puede pasar de ${DESCRIPTION_MAX} caracteres`);
  return description || null;
}

// Solo se guardan permisos que existen en el catálogo: uno inventado no
// abriría nada, pero quedaría en la base esperando a que alguien lo cree.
function cleanPermissions(value) {
  if (!Array.isArray(value)) throw new AccessError("permissions tiene que ser una lista");
  const unknown = value.filter((k) => typeof k !== "string" || !permissionExists(k));
  if (unknown.length) throw new AccessError(`Permisos que no existen: ${unknown.map(String).join(", ")}`);
  return [...new Set(value)];
}

const ROLE_SELECT = `
  SELECT r.id::int AS id, r.name, r.description, r.is_system, r.created_at, r.updated_at,
         COALESCE((SELECT array_agg(rp.permission ORDER BY rp.permission)
                     FROM public.access_role_permissions rp WHERE rp.role_id = r.id), '{}') AS permissions,
         (SELECT count(*)::int FROM public.access_user_roles ur WHERE ur.role_id = r.id) AS users_count
    FROM public.access_roles r`;

// Un permiso retirado del catálogo puede seguir en la tabla: no se muestra.
const present = (role) => ({ ...role, permissions: role.permissions.filter(permissionExists) });

async function getRole(db, roleId) {
  const { rows } = await db.query(`${ROLE_SELECT} WHERE r.id = $1`, [roleId]);
  if (!rows[0]) throw new AccessError("El rol no existe", 404);
  return present(rows[0]);
}

async function setRolePermissions(db, roleId, permissions) {
  await db.query(`DELETE FROM public.access_role_permissions WHERE role_id = $1`, [roleId]);
  if (permissions.length) {
    await db.query(
      `INSERT INTO public.access_role_permissions (role_id, permission)
       SELECT $1, unnest($2::varchar[])`,
      [roleId, permissions]
    );
  }
}

async function inTransaction(work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Por qué el que pide no puede tocar este rol (null = puede). Es la regla de
// la ficha de una persona aplicada a cada una de las que tienen el rol: si
// no, editar el rol servía para sacarle accesos a quien puede más.
async function roleHolders(db, roleIds) {
  const { rows } = await db.query(
    `SELECT ur.role_id::int AS role_id, u.id::int AS id, u.rol
       FROM public.access_user_roles ur JOIN public.users u ON u.id = ur.user_id
      WHERE ur.role_id = ANY($1::int[])`,
    [roleIds]
  );
  const byRole = new Map(roleIds.map((id) => [id, []]));
  for (const r of rows) byRole.get(r.role_id).push({ id: r.id, rol: r.rol });
  return byRole;
}

async function lockReason(req, role, holders, outranksCache = new Map()) {
  if (holders.some((u) => isSelf(req, u.id))) return "Es un rol tuyo: lo edita otra persona que dé accesos.";
  const mine = await permissionsOf(req);
  if (withImplied(role.permissions).some((k) => !mine.includes(k) && !PICKER_PROFILE_KEYS.includes(k))) return "Da permisos que no tenés.";
  for (const u of holders) {
    if (!outranksCache.has(u.id)) outranksCache.set(u.id, await outranks(req, u));
    if (outranksCache.get(u.id)) return "Lo tiene alguien con más accesos que vos.";
  }
  return null;
}

async function assertCanTouchRole(req, db, role) {
  const holders = (await roleHolders(db, [role.id])).get(role.id);
  const reason = await lockReason(req, role, holders);
  if (reason) throw new AccessError(`No podés modificar este rol. ${reason}`, 403);
}

router.get("/catalog", (_req, res) => {
  // Sin `legacy`: de dónde sale hoy cada permiso es un detalle interno.
  // `free`: los del perfil Picker, que cualquiera que da accesos puede dar
  // aunque no los tenga (así el panel no los bloquea; auditoría 19-nov, PAN-11).
  res.json({ ok: true, permissions: CATALOG.map(({ key, module, description }) => ({ key, module, description })), free: PICKER_PROFILE_KEYS });
});

router.get("/roles", async (req, res) => {
  try {
    const { rows } = await pool.query(`${ROLE_SELECT} ORDER BY lower(r.name)`);
    const roles = rows.map(present);
    const holders = await roleHolders(pool, roles.map((r) => r.id));
    const cache = new Map();
    for (const role of roles) role.locked = await lockReason(req, role, holders.get(role.id), cache);
    res.json({ ok: true, roles, free: PICKER_PROFILE_KEYS });
  } catch (err) { fail(res, err); }
});

router.post("/roles", async (req, res) => {
  try {
    const name = cleanName(req.body?.name);
    const description = cleanDescription(req.body?.description);
    const permissions = cleanPermissions(req.body?.permissions ?? []);
    await assertCanGrant(req, permissions);
    const role = await inTransaction(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO public.access_roles (name, description) VALUES ($1, $2) RETURNING id`,
        [name, description]
      );
      await setRolePermissions(db, rows[0].id, permissions);
      return getRole(db, rows[0].id);
    });
    res.status(201).json({ ok: true, role });
  } catch (err) { fail(res, err); }
});

router.put("/roles/:id", async (req, res) => {
  try {
    const roleId = toId(req.params.id);
    if (!roleId) throw new AccessError("Rol inválido");
    const body = req.body ?? {};
    const role = await inTransaction(async (db) => {
      // FOR UPDATE: dos ediciones a la vez del mismo rol no se pisan.
      await db.query(`SELECT 1 FROM public.access_roles WHERE id = $1 FOR UPDATE`, [roleId]);
      const before = await getRole(db, roleId);
      await assertCanTouchRole(req, db, before);
      if (body.permissions !== undefined && before.is_system) {
        throw new AccessError("Es un rol del sistema: solo se le cambian el nombre y la descripción", 409);
      }
      if (body.permissions !== undefined) {
        // Sacar permisos siempre se puede; agregar, solo los propios.
        await assertCanGrant(req, cleanPermissions(body.permissions).filter((k) => !before.permissions.includes(k)));
      }
      if (body.name !== undefined) {
        await db.query(`UPDATE public.access_roles SET name = $2, updated_at = NOW() WHERE id = $1`, [roleId, cleanName(body.name)]);
      }
      if (body.description !== undefined) {
        await db.query(`UPDATE public.access_roles SET description = $2, updated_at = NOW() WHERE id = $1`, [roleId, cleanDescription(body.description)]);
      }
      if (body.permissions !== undefined) {
        await setRolePermissions(db, roleId, cleanPermissions(body.permissions));
        await db.query(`UPDATE public.access_roles SET updated_at = NOW() WHERE id = $1`, [roleId]);
      }
      return getRole(db, roleId);
    });
    res.json({ ok: true, role });
  } catch (err) { fail(res, err); }
});

router.delete("/roles/:id", async (req, res) => {
  try {
    const roleId = toId(req.params.id);
    if (!roleId) throw new AccessError("Rol inválido");
    await inTransaction(async (db) => {
      const role = await getRole(db, roleId);
      if (role.is_system) throw new AccessError("Este rol es del sistema y no se puede eliminar", 409);
      await assertCanTouchRole(req, db, role);
      // Borrarlo con gente asignada les sacaría permisos a todos de un
      // saque y sin aviso: primero hay que quitárselo a cada uno.
      if (role.users_count > 0) {
        throw new AccessError(
          `El rol está asignado a ${role.users_count} usuario${role.users_count === 1 ? "" : "s"}. Quitáselo antes de eliminarlo.`,
          409
        );
      }
      await db.query(`DELETE FROM public.access_roles WHERE id = $1`, [roleId]);
    });
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

router.get("/roles/:id/users", async (req, res) => {
  try {
    const roleId = toId(req.params.id);
    if (!roleId) throw new AccessError("Rol inválido");
    await getRole(pool, roleId);
    const { rows } = await pool.query(
      `SELECT u.id::int AS user_id, u.username, u.first_name, u.last_name, u.active, ur.assigned_at
         FROM public.access_user_roles ur
         JOIN public.users u ON u.id = ur.user_id
        WHERE ur.role_id = $1
        ORDER BY lower(u.username)`,
      [roleId]
    );
    res.json({ ok: true, users: rows });
  } catch (err) { fail(res, err); }
});

// Usuarios internos activos, para asignarles un rol desde Roles: quien da
// accesos no siempre administra internos (auditoría 19-nov, PAN-14).
router.get("/internal-users", async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id::int AS user_id, u.username, u.first_name, u.last_name, u.active,
              coalesce((SELECT json_agg(json_build_object('id', r.id::int, 'name', r.name) ORDER BY lower(r.name))
                          FROM public.access_user_roles ur JOIN public.access_roles r ON r.id = ur.role_id
                         WHERE ur.user_id = u.id), '[]'::json) AS roles
         FROM public.users u WHERE u.rol = 'ADMIN' AND u.active IS NOT FALSE
        ORDER BY lower(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '') || ' ' || u.username)`
    );
    res.json({ ok: true, users: rows });
  } catch (err) { fail(res, err); }
});

async function getInternalUser(db, userId) {
  const { rows } = await db.query(`SELECT id, rol FROM public.users WHERE id = $1`, [userId]);
  if (!rows[0]) throw new AccessError("El usuario no existe", 404);
  return rows[0];
}

router.get("/users/:userId/roles", async (req, res) => {
  try {
    const userId = toId(req.params.userId);
    if (!userId) throw new AccessError("Usuario inválido");
    const user = await getInternalUser(pool, userId);
    const { rows } = await pool.query(
      `SELECT role_id::int AS role_id FROM public.access_user_roles WHERE user_id = $1 ORDER BY role_id`,
      [userId]
    );
    // `inherited` = lo que ya trae de la ficha (casillas y perfil);
    // `effective` = eso más lo que suman sus roles. La pantalla muestra la
    // diferencia para que se vea qué agrega cada rol.
    const [effective, inherited] = await Promise.all([
      effectivePermissions(user),
      legacyPermissionsOf(user),
    ]);
    res.json({ ok: true, role_ids: rows.map((r) => r.role_id), effective, inherited });
  } catch (err) { fail(res, err); }
});

router.put("/users/:userId/roles", async (req, res) => {
  try {
    const userId = toId(req.params.userId);
    if (!userId) throw new AccessError("Usuario inválido");
    const raw = req.body?.role_ids;
    if (!Array.isArray(raw)) throw new AccessError("role_ids tiene que ser una lista");
    const roleIds = [...new Set(raw.map(toId))];
    if (roleIds.includes(null)) throw new AccessError("role_ids tiene un rol inválido");

    if (isSelf(req, userId)) throw new AccessError("No podés cambiar tus propios roles", 403);
    await inTransaction(async (db) => {
      const user = await getInternalUser(db, userId);
      if (await outranks(req, user)) throw new AccessError(OUTRANKS_MESSAGE, 403);
      const had = await db.query(`SELECT role_id::int AS id FROM public.access_user_roles WHERE user_id = $1`, [userId]);
      const added = roleIds.filter((id) => !had.rows.some((r) => r.id === id));
      if (added.length) {
        const perms = await db.query(`SELECT DISTINCT permission FROM public.access_role_permissions WHERE role_id = ANY($1::bigint[])`, [added]);
        await assertCanGrant(req, perms.rows.map((r) => r.permission));
      }
      // Los roles valen solo para usuarios internos: el acceso de choferes
      // y vendedores sale de ser dueños del envío o de la tienda.
      if (user.rol !== ROLES.ADMIN && roleIds.length) {
        throw new AccessError("Los roles solo se asignan a usuarios administradores");
      }
      if (roleIds.length) {
        const { rows } = await db.query(`SELECT id::int AS id FROM public.access_roles WHERE id = ANY($1::bigint[])`, [roleIds]);
        const found = new Set(rows.map((r) => r.id));
        const missing = roleIds.filter((id) => !found.has(id));
        if (missing.length) throw new AccessError(`Roles que no existen: ${missing.join(", ")}`);
      }
      // Los que ya tenía conservan quién y cuándo se los asignó.
      await db.query(
        `DELETE FROM public.access_user_roles WHERE user_id = $1 AND NOT (role_id = ANY($2::bigint[]))`,
        [userId, roleIds]
      );
      if (roleIds.length) {
        await db.query(
          `INSERT INTO public.access_user_roles (user_id, role_id, assigned_by)
           SELECT $1, unnest($2::bigint[]), $3
           ON CONFLICT (user_id, role_id) DO NOTHING`,
          [userId, roleIds, req.user.id]
        );
      }
    });
    res.json({ ok: true, role_ids: roleIds.sort((a, b) => a - b) });
  } catch (err) { fail(res, err); }
});

module.exports = router;
