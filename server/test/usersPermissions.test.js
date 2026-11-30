// Usuarios por permisos. A comprobar:
//   1. Por casillas, las rutas dejan pasar a los mismos que antes.
//   2. Cada permiso alcanza a su tipo de persona (chofer, vendedor, interno),
//      también al listar, crear, cambiar el tipo y tocar la contraseña.
//   3. Sobre un usuario interno que tiene más accesos que uno no se actúa.
//   4. Los accesos (casillas, perfil, roles) piden usuarios.accesos; nadie se
//      los cambia a sí mismo y nadie da lo que no tiene.
// Se saltea sin base.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit } = require("../auth/roles");

const TAG = `up${Date.now().toString(36)}`;
let server, base, dbOk = true;
const users = {};
const fichas = {};
const roles = {};

const ROLES = {
  ch: ["usuarios.choferes"],
  ve: ["usuarios.vendedores"],
  ad: ["usuarios.administradores"],
  ac: ["usuarios.accesos"],
  turbo: ["turbo.ver"],
};
const MANAGERS = ["ch", "ve", "ad", "ac"];
const N = "999999999";
const FICHA = { db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, warehouse_id: null };

// [guard de antes, método, ruta, roles que pasan, cuerpo]
const ROUTES = [
  ["/ref/us", "GET", "/v2/users", ["ch", "ve", "ad"]],
  ["/ref/us", "POST", "/v2/users", ["ch"], { rol: "DRIVER" }],
  ["/ref/us", "GET", `/v2/users/${N}`, ["ch", "ve", "ad"]],
  ["/ref/us", "PUT", `/v2/users/${N}/activate`, ["ch", "ve", "ad"]],
  ["/ref/us", "DELETE", `/v2/users/${N}`, ["ch", "ve", "ad"]],
  ["/ref/us", "GET", `/v2/users/${N}/devices`, ["ch", "ve", "ad"]],
  ["/ref/us", "GET", "/v2/admins", ["ad", "ac"]],
  ["/ref/us", "PUT", `/v2/admins/${N}`, ["ad", "ac"], { admin: { ...FICHA } }],
  ["/ref/us", "DELETE", `/v2/admins/${N}`, ["ad"]],
  ["/ref/us", "PUT", `/v2/admins/${N}/activate`, ["ad"]],
  ["/ref/us", "GET", "/v2/drivers", ["ch"]],
  ["/ref/us", "DELETE", `/v2/drivers/${N}`, ["ch"]],
  ["/ref/us", "PUT", `/v2/drivers/${N}/activate`, ["ch"]],
  ["/ref/us", "GET", `/v2/drivers/${N}/aliases`, ["ch"]],
  ["/ref/us", "GET", `/v2/drivers/${N}/legacy-envios`, ["ch"]],
  // La tarifa es dato de cobro: su propio permiso, no alcanza con administrar choferes (19-nov, RUT-06).
  ["/ref/us-fi", "PUT", `/v2/drivers/${N}/tariff`, []],
  ["/ref/us", "GET", "/v2/sellers", ["ve"]],
  ["/ref/us", "DELETE", `/v2/sellers/${N}`, ["ve"]],
  ["/ref/us", "PUT", `/v2/sellers/${N}/activate`, ["ve"]],
  ["/ref/us", "DELETE", `/v2/sellers/${N}/store`, ["ve"]],
  ["/ref/us", "DELETE", `/v2/stores/${N}/seller`, ["ve"]],
  ["/ref/us", "GET", "/v2/access/roles", ["ac"]],
  ["/ref/us", "GET", "/v2/access/catalog", ["ac"]],
];

async function createUser(name, rol, flags) {
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol, active)
     VALUES ($1, 'T', 'Usr', $2, 'x', $3, TRUE) RETURNING id`,
    [`${TAG}-${name}`, `${TAG}-${name}@example.invalid`, rol]
  );
  const id = Number(rows[0].id);
  if (rol === "ADMIN" && flags && flags.noFicha !== true) {
    const f = await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [id, flags.db === true, flags.us === true, flags.wh === true, flags.fi === true, flags.active !== false, flags.profile ?? null]
    );
    fichas[name] = Number(f.rows[0].id);
  }
  users[name] = id;
  return id;
}
async function createRole(name, permissions) {
  const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`${TAG} ${name}`]);
  const id = Number(rows[0].id);
  await pool.query(`INSERT INTO public.access_role_permissions (role_id, permission) SELECT $1, unnest($2::varchar[])`, [id, permissions]);
  roles[name] = id;
}
const assign = (user, role) =>
  pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [users[user], roles[role]]);

async function call(method, path, user, body, rol = "ADMIN") {
  // Desactivar a alguien le corta la sesión (token_version): se firma con la versión de hoy.
  const v = await pool.query(`SELECT token_version FROM public.users WHERE id = $1`, [users[user]]);
  const token = jwt.sign({ id: users[user], username: `${TAG}-${user}`, rol, ver: v.rows[0]?.token_version ?? 0 }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const status = async (...a) => (await call(...a)).status;

const FLAG_USERS = {
  db: { db: true }, us: { us: true }, wh: { wh: true }, fi: { fi: true },
  total: { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" },
  none: {}, off: { db: true, us: true, active: false }, noficha: { noFicha: true },
};

test.before(async () => {
  try {
    await pool.query("SELECT 1 FROM public.access_roles LIMIT 1");
  } catch {
    dbOk = false;
    return;
  }
  for (const [name, flags] of Object.entries(FLAG_USERS)) await createUser(name, "ADMIN", flags);
  for (const [name, permissions] of Object.entries(ROLES)) await createRole(name, permissions);
  for (const name of MANAGERS) {
    await createUser(`rol-${name}`, "ADMIN", {});
    await assign(`rol-${name}`, name);
  }
  await createUser("rol-off", "ADMIN", { active: false });
  for (const name of MANAGERS) await assign("rol-off", name);
  // Personas sobre las que se actúa.
  await createUser("chofer", "DRIVER");
  await createUser("vendedor", "SELLER");
  for (const t of ["int-a", "int-b", "int-c", "int-d", "int-e"]) await createUser(t, "ADMIN", {});
  await createUser("jefe", "ADMIN", { db: true, us: true, wh: true, fi: true, profile: "ADMIN_TOTAL" });

  const app = express();
  app.use(express.json());
  const ok = (_req, res) => res.json({ ok: true });
  app.all("/ref/us", verifyToken, requireAdminPermit("user_access"), ok);
  app.all("/ref/us-fi", verifyToken, requireAdminPermit("user_access", "finance_access"), ok);
  // Montadas igual que en index.js.
  app.use("/v2/users", verifyToken, require("../current/users"));
  app.use("/v2/admins", verifyToken, require("../current/admin"));
  app.use("/v2/drivers", verifyToken, require("../current/driver/drivers"));
  app.use("/v2/sellers", verifyToken, require("../current/seller/sellers"));
  app.use("/v2/stores", verifyToken, require("../current/seller/store"));
  app.use("/v2/access", verifyToken, require("../current/access/access"));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbOk) {
    await pool.query(`DELETE FROM public.access_roles WHERE name LIKE $1`, [`${TAG}%`]);
    await pool.query(`DELETE FROM public.users WHERE username LIKE $1`, [`${TAG}-%`]);
  }
  await pool.end();
});

const needsDb = (t) => { if (!dbOk) { t.skip("sin base de datos disponible"); return false; } return true; };
const passes = (code) => code !== 401 && code !== 403;

test("por casillas nada cambia en las rutas: pasa quien pasaba", async (t) => {
  if (!needsDb(t)) return;
  for (const user of Object.keys(FLAG_USERS)) {
    const before = {};
    for (const [ref, method, path, , body] of ROUTES) {
      before[ref] ??= passes(await status("GET", ref, user));
      const code = await status(method, path, user, body);
      assert.equal(passes(code), before[ref], `${user} ${method} ${path}: antes ${before[ref] ? "pasaba" : "403"}, ahora ${code}`);
    }
  }
});

test("cada rol abre solo las rutas de su tipo; ficha desactivada y vendedor, nada", async (t) => {
  if (!needsDb(t)) return;
  for (const [, method, path, allowed, body] of ROUTES) {
    for (const name of MANAGERS) {
      const code = await status(method, path, `rol-${name}`, body);
      assert.equal(passes(code), allowed.includes(name), `rol-${name} ${method} ${path}: ${code}`);
    }
    assert.equal(await status(method, path, "rol-off", body), 403, `rol-off ${method} ${path}`);
    assert.equal(await status(method, path, "vendedor", body, "SELLER"), 403, `vendedor ${method} ${path}`);
  }
});

test("cada permiso alcanza solo a su tipo de persona", async (t) => {
  if (!needsDb(t)) return;
  const targets = { ch: "chofer", ve: "vendedor", ad: "int-a" };
  for (const [role, own] of Object.entries(targets)) {
    for (const target of Object.values(targets)) {
      const mine = target === own;
      // change-password a otro ya no pasa nunca (NUC-07): se prueba abajo.
      for (const [method, sub] of [["GET", ""], ["GET", "/role"], ["PUT", "/activate"], ["PUT", "/reset-password"]]) {
        // Con permiso, la contraseña vacía no pasa la política (400) y no cambia nada.
        if (sub === "/reset-password" && mine) continue; // la pisaría de verdad (y lo dejaría con clave temporal)
        const code = await status(method, `/v2/users/${users[target]}${sub}`, `rol-${role}`, { password: "" });
        assert.equal(passes(code), mine, `rol-${role} ${method} ${target}${sub}: ${code}`);
      }
    }
    const list = await call("GET", "/v2/users", `rol-${role}`);
    const tipos = [...new Set(list.body.usuarios.map((u) => u.rol))];
    assert.deepEqual(tipos, [{ ch: "DRIVER", ve: "SELLER", ad: "ADMIN" }[role]], `rol-${role} lista ${tipos}`);
    assert.ok(list.body.usuarios.every((u) => !("password" in u)));
  }
  // Crear o convertir a un tipo que no es el propio.
  assert.equal(await status("POST", "/v2/users", "rol-ch", { rol: "ADMIN", username: `${TAG}-x`, password: "Abcdef123!" }), 403);
  assert.equal(await status("POST", "/v2/users", "rol-ad", { rol: "DRIVER", username: `${TAG}-y`, password: "Abcdef123!" }), 403);
  const u = { username: `${TAG}-chofer`, first_name: "T", last_name: "Usr", email: `${TAG}-chofer@example.invalid`, phone: null };
  assert.equal(await status("PUT", `/v2/users/${users.chofer}`, "rol-ch", { user: { ...u, rol: "ADMIN" } }), 403, "un chofer no pasa a interno");
  assert.equal(await status("PUT", `/v2/users/${users.chofer}`, "rol-ch", { user: { ...u, rol: "DRIVER" } }), 200);
  // Cada uno sigue pudiendo con lo propio aunque no administre a nadie.
  await pool.query(`UPDATE public.users SET active = TRUE WHERE username LIKE $1`, [`${TAG}-%`]); // el /activate de arriba los apagó
  assert.equal(await status("GET", `/v2/users/${users.chofer}`, "chofer", undefined, "DRIVER"), 200);
  assert.equal(await status("GET", `/v2/users/${users.vendedor}`, "chofer", undefined, "DRIVER"), 403);
});

test("sobre un usuario interno con más accesos no se actúa", async (t) => {
  if (!needsDb(t)) return;
  for (const actor of ["rol-ad", "us"]) {
    for (const [method, sub] of [["PUT", "/activate"], ["PUT", "/change-password"], ["PUT", "/reset-password"], ["DELETE", ""]]) {
      assert.equal(await status(method, `/v2/users/${users.jefe}${sub}`, actor, { password: "" }), 403, `${actor} ${method} jefe${sub}`);
    }
    assert.equal(await status("PUT", `/v2/admins/${fichas.jefe}/activate`, actor), 403);
    assert.equal(await status("DELETE", `/v2/admins/${fichas.jefe}`, actor), 403);
    assert.equal(await status("GET", `/v2/users/${users.jefe}`, actor), 200, "verlo sí");
  }
  // El que tiene todo sí; y a uno mismo, siempre.
  assert.equal(await status("PUT", `/v2/users/${users.jefe}/change-password`, "total", { password: "" }), 403, "a otro no se le cambia la clave, ni con todos los permisos");
  assert.equal(await status("PUT", `/v2/users/${users["rol-ad"]}/change-password`, "rol-ad", { password: "" }), 400);
  const { rows } = await pool.query(`SELECT active FROM public.users WHERE id = $1`, [users.jefe]);
  assert.equal(rows[0].active, true);
});

test("casillas y perfil: piden el permiso de accesos, no a uno mismo y no más de lo propio", async (t) => {
  if (!needsDb(t)) return;
  const put = (actor, target, ficha) => call("PUT", `/v2/admins/${fichas[target]}`, actor, { admin: { ...FICHA, ...ficha } });
  // Editar interno sin tocar accesos: alcanza con administradores.
  assert.equal((await put("rol-ad", "int-a", {})).status, 200);
  // Casillas congeladas (19-nov): darlas da 400 para cualquiera, aun para quien
  // las tiene todas. Los accesos nuevos se dan con roles.
  for (const [actor, target, ficha] of [["rol-ad", "int-a", { db_access: true }], ["rol-ac", "int-a", { db_access: true }],
    ["us", "int-b", { user_access: true }], ["total", "int-c", { db_access: true, finance_access: true }]]) {
    assert.equal((await put(actor, target, ficha)).status, 400, `${actor} da ${JSON.stringify(ficha)}`);
  }
  assert.equal((await put("rol-ac", "int-a", { profile: "PICKER", warehouse_access: false })).status, 200, "Picker no suma accesos");
  // Los perfiles siguen con sus reglas: no se da uno que no se tiene.
  assert.equal((await put("us", "int-c", { profile: "ADMIN_TOTAL" })).status, 403);
  assert.equal((await put("us", "int-c", { profile: "COORDINADOR" })).status, 403);
  assert.equal((await put("total", "int-c", { profile: "LIQUIDACIONES" })).status, 200);
  const self = await put("total", "total", { db_access: true, user_access: true, warehouse_access: true, finance_access: false, profile: "ADMIN_TOTAL" });
  assert.equal(self.status, 403);
  assert.match(self.body.error, /propios accesos/);
  // Quitarle casillas a quien puede más tampoco.
  assert.equal((await put("us", "jefe", {})).status, 403);
  const { rows } = await pool.query(`SELECT db_access, finance_access, profile FROM public.admin_data WHERE id = ANY($1::bigint[]) ORDER BY id`, [[fichas["int-a"], fichas.jefe]]);
  assert.deepEqual(rows[0], { db_access: false, finance_access: false, profile: "PICKER" });
  assert.deepEqual(rows[1], { db_access: true, finance_access: true, profile: "ADMIN_TOTAL" });
  // Alta de ficha: sin accesos, solo vacía.
  await createUser("nuevo", "ADMIN");
  assert.equal(await status("POST", "/v2/admins", "rol-ad", { userID: users.nuevo, db_access: true, user_access: false }), 400);
  assert.equal(await status("POST", "/v2/admins", "rol-ad", { userID: users.nuevo, db_access: false, user_access: false }), 201);
});

test("roles: no se arma ni se da un rol con permisos que uno no tiene, ni a uno mismo", async (t) => {
  if (!needsDb(t)) return;
  const mk = (actor, permissions, n) => call("POST", "/v2/access/roles", actor, { name: `${TAG} r${n}`, permissions });
  assert.equal((await mk("rol-ac", ["turbo.ver"], 1)).status, 403);
  const propio = await mk("rol-ac", ["usuarios.accesos"], 2);
  assert.equal(propio.status, 201);
  assert.equal((await call("PUT", `/v2/access/roles/${propio.body.role.id}`, "rol-ac", { permissions: ["usuarios.accesos", "turbo.ver"] })).status, 403);
  assert.equal((await call("PUT", `/v2/access/roles/${propio.body.role.id}`, "rol-ac", { permissions: [] })).status, 200, "sacar siempre se puede");
  const setRoles = (actor, target, ids) => status("PUT", `/v2/access/users/${users[target]}/roles`, actor, { role_ids: ids });
  assert.equal(await setRoles("rol-ac", "int-d", [roles.turbo]), 403, "da un rol con un permiso que no tiene");
  assert.equal(await setRoles("rol-ac", "int-d", [roles.ac]), 200);
  assert.equal(await setRoles("total", "int-d", [roles.ac, roles.turbo]), 200);
  // int-d ahora tiene turbo.ver, que rol-ac no tiene: ya no lo administra.
  assert.equal(await setRoles("rol-ac", "int-d", []), 403);
  assert.equal(await setRoles("rol-ac", "rol-ac", [roles.ac, roles.ad]), 403, "a uno mismo no");
  assert.equal(await setRoles("total", "total", [roles.turbo]), 403, "a uno mismo no, aunque tenga todo");
  assert.equal(await setRoles("rol-ac", "jefe", []), 403);
});
