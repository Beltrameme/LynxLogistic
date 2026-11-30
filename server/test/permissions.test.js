// Permisos por acción: catálogo, puente desde el modelo viejo y guard can().
// Parte pura (sin base) + parte HTTP contra un Express mínimo que compara, para
// cada combinación de capacidades y perfil, la respuesta del guard nuevo con
// la de los guards de siempre. La parte HTTP se saltea sin DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const { requireAdminPermit, requireProfile, PROFILES } = require("../auth/roles");
const {
  CATALOG, KEYS, LEGACY, permissionExists, legacyPermissions, computeEffective, effectivePermissions, can, legacyGrants,
} = require("../auth/permissions");

const admin = (over = {}) => ({
  rol: "ADMIN",
  admin: { db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, active: true, ...over },
  driver: null,
});
const ANY_ADMIN_KEYS = CATALOG.filter((p) => p.legacy === LEGACY.ANY_ADMIN).map((p) => p.key);

// --- catálogo ----------------------------------------------------------------

test("catálogo: claves únicas, con formato modulo.accion, módulo y descripción", () => {
  assert.equal(new Set(KEYS).size, KEYS.length, "hay claves repetidas");
  for (const p of CATALOG) {
    assert.match(p.key, /^[a-z]+\.[a-z_]+$/, `clave mal formada: ${p.key}`);
    assert.ok(p.module && p.description, `falta módulo o descripción en ${p.key}`);
    assert.ok(Object.values(LEGACY).includes(p.legacy), `regla heredada desconocida en ${p.key}`);
  }
  assert.equal(permissionExists("turbo.ver"), true);
  assert.equal(permissionExists("no.existe"), false);
});

test("catálogo: todo permiso que usa el menú del panel existe", (t) => {
  const menu = path.join(__dirname, "..", "..", "src", "components", "layout", "adminMenu.ts");
  if (!fs.existsSync(menu)) return t.skip("el fuente del panel no está montado en este entorno");
  // `permission` es una clave o una lista de claves.
  const used = [...fs.readFileSync(menu, "utf8").matchAll(/permission:\s*(\[[^\]]+\]|"[^"]+")/g)]
    .flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((k) => k[1]));
  assert.ok(used.length > 10, "no se encontraron permisos en adminMenu.ts");
  for (const key of used) assert.ok(permissionExists(key), `el menú usa un permiso que no está en el catálogo: ${key}`);
});

// --- puente (puro) -------------------------------------------------------------

test("puente: un admin sin capacidades solo tiene lo que hoy ve cualquier admin", () => {
  assert.deepEqual(legacyPermissions(admin()), ANY_ADMIN_KEYS);
});

test("puente: cada capacidad abre exactamente sus permisos", () => {
  const extra = (ctx) => legacyPermissions(ctx).filter((k) => !ANY_ADMIN_KEYS.includes(k));
  // La casilla de depósito: ver y administrar, pero no operar (eso es del perfil Picker).
  assert.deepEqual(extra(admin({ warehouse_access: true })), ["deposito.ver", "deposito.estanterias", "deposito.ubicaciones", "deposito.baul"]);
  assert.deepEqual(extra(admin({ profile: "PICKER" })), ["colectas.recibir", "deposito.recibir", "deposito.baul_operar"]);
  assert.deepEqual(extra(admin({ profile: "COORDINADOR" })).filter((k) => !k.startsWith("reportes.")), ["envios.devoluciones", "envios.estado", "colectas.recibir", "colectas.conciliar"]);
  // finance_access: ver y corregir liquidaciones, y aprobar reportes (lo que ya permitía).
  assert.deepEqual(extra(admin({ finance_access: true })), ["liquidaciones.ver", "liquidaciones.ajustar", "reportes.aprobar"]);
  // user_access: además de los usuarios, asignar chofer y cambiar la tienda de un envío (lo que ya permitía).
  assert.deepEqual(extra(admin({ user_access: true })), ["envios.asignar", "usuarios.choferes", "usuarios.choferes_cobro", "usuarios.vendedores", "usuarios.administradores", "usuarios.accesos"]);
  const db = extra(admin({ db_access: true }));
  assert.ok(db.includes("turbo.ver") && db.includes("colectas.ver") && db.includes("tiendas.gestionar"));
  assert.ok(!db.includes("usuarios.accesos") && !db.includes("liquidaciones.ver") && !db.includes("deposito.ver"));
  assert.ok(!db.includes("asistente.gestionar"), "el asistente pide además perfil Administrador total");
});

test("puente: reportes por perfil; asistente solo Administrador total con db_access", () => {
  for (const profile of ["COORDINADOR", "LIQUIDACIONES", "ADMIN_TOTAL"]) {
    assert.ok(legacyPermissions(admin({ profile })).includes("reportes.ver"), profile);
  }
  assert.ok(!legacyPermissions(admin({ profile: "PICKER" })).includes("reportes.ver"));
  assert.ok(!legacyPermissions(admin()).includes("reportes.ver"));
  assert.ok(legacyPermissions(admin({ profile: "ADMIN_TOTAL", db_access: true })).includes("asistente.gestionar"));
  assert.ok(!legacyPermissions(admin({ profile: "ADMIN_TOTAL" })).includes("asistente.gestionar"));
  assert.ok(!legacyPermissions(admin({ profile: "COORDINADOR", db_access: true })).includes("asistente.gestionar"));
});

test("puente: los permisos nuevos del 19-nov conservan a quien hoy puede", () => {
  const has = (ctx, key) => legacyPermissions(ctx).includes(key);
  // Devoluciones: hoy por perfil Coordinador o Administrador total, no por casilla.
  assert.ok(has(admin({ profile: "COORDINADOR" }), "envios.devoluciones"));
  assert.ok(has(admin({ profile: "ADMIN_TOTAL" }), "envios.devoluciones"));
  assert.ok(!has(admin({ db_access: true }), "envios.devoluciones"), "la casilla de datos sola no alcanza");
  assert.ok(!has(admin({ profile: "PICKER" }), "envios.devoluciones"));
  // Dispositivos e integraciones de API: hoy la casilla de datos.
  for (const key of ["usuarios.dispositivos", "integraciones.api"]) {
    assert.ok(has(admin({ db_access: true }), key), key);
    assert.ok(!has(admin({ user_access: true }), key), key);
  }
  // Avisos masivos: solo Administrador total con la casilla de datos.
  assert.ok(has(admin({ profile: "ADMIN_TOTAL", db_access: true }), "avisos.enviar"));
  assert.ok(!has(admin({ profile: "COORDINADOR", db_access: true }), "avisos.enviar"));
  assert.ok(!has(admin({ db_access: true }), "avisos.enviar"));
});

test("puente: ficha desactivada o inexistente no ejerce capacidades ni perfil", () => {
  const todo = { db_access: true, user_access: true, warehouse_access: true, finance_access: true, profile: "ADMIN_TOTAL" };
  assert.deepEqual(legacyPermissions(admin({ ...todo, active: false })), ANY_ADMIN_KEYS);
  assert.deepEqual(legacyPermissions({ rol: "ADMIN", admin: null, driver: null }), ANY_ADMIN_KEYS);
});

test("puente: chofer (aun con la casilla vieja de depósito) y vendedor, nada", () => {
  assert.deepEqual(legacyPermissions({ rol: "DRIVER", driver: { warehouse_access: true } }), []);
  assert.deepEqual(legacyPermissions({ rol: "DRIVER", driver: { warehouse_access: false } }), []);
  assert.deepEqual(legacyPermissions({ rol: "SELLER" }), []);
  assert.deepEqual(legacyPermissions(null), []);
});

test("efectivos: los roles suman, no quitan, y se ignoran claves fuera del catálogo", () => {
  const out = computeEffective(admin({ warehouse_access: true }), ["turbo.ver", "permiso.retirado", "deposito.ver"]);
  assert.ok(out.includes("turbo.ver") && out.includes("deposito.ver"));
  assert.ok(!out.includes("envios.lynxpack"), "LynxPack sale de la casilla de datos, no de la de depósito");
  assert.ok(!out.includes("permiso.retirado"));
  assert.deepEqual(out, KEYS.filter((k) => out.includes(k)), "sale en el orden del catálogo, sin repetidos");
});

test("efectivos: los roles no valen con la ficha desactivada ni para choferes o vendedores", () => {
  assert.deepEqual(computeEffective(admin({ active: false }), ["turbo.ver"]), ANY_ADMIN_KEYS);
  assert.deepEqual(computeEffective({ rol: "DRIVER", driver: { warehouse_access: false } }, ["turbo.ver"]), []);
  assert.deepEqual(computeEffective({ rol: "SELLER" }, ["turbo.ver"]), []);
});

// --- can(): errores de declaración (sin base) -------------------------------------

function fakeRes() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

test("can(): una clave que no existe o una lista vacía es 500, nunca una ruta abierta", async () => {
  for (const guard of [can("no.existe"), can(), can("turbo.ver", "tampoco.existe")]) {
    const res = fakeRes();
    let passed = false;
    await guard({ user: { id: 1, rol: "ADMIN" } }, res, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(res.statusCode, 500);
  }
});

test("can(): sin usuario autenticado es 401", async () => {
  const res = fakeRes();
  let passed = false;
  await can("turbo.ver")({}, res, () => { passed = true; });
  assert.equal(passed, false);
  assert.equal(res.statusCode, 401);
});

// --- HTTP con base: el guard nuevo contra los de siempre ---------------------------

let dbAvailable = true;
let tablesAvailable = true;
let server;
let base;

// Cada regla heredada con el guard viejo que hoy protege esas pantallas.
const OLD_GUARD = {
  [LEGACY.DB]: requireAdminPermit("db_access"),
  [LEGACY.USERS]: requireAdminPermit("user_access"),
  [LEGACY.WAREHOUSE]: requireAdminPermit("warehouse_access"),
  [LEGACY.FINANCE]: requireAdminPermit("finance_access"),
  [LEGACY.REPORT_PROFILE]: requireProfile(PROFILES.COORDINADOR, PROFILES.LIQUIDACIONES, PROFILES.ADMIN_TOTAL),
  [LEGACY.REPORT_REVIEWER]: requireProfile(PROFILES.LIQUIDACIONES, PROFILES.ADMIN_TOTAL),
  [LEGACY.TOTAL_ADMIN]: [requireAdminPermit("db_access"), requireProfile(PROFILES.ADMIN_TOTAL)],
  [LEGACY.COORD_PROFILE]: requireProfile(PROFILES.COORDINADOR, PROFILES.ADMIN_TOTAL),
};
const COMPARABLE = CATALOG.filter((p) => OLD_GUARD[p.legacy]);

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  try {
    await pool.query("SELECT 1 FROM public.access_user_roles LIMIT 1");
  } catch {
    tablesAvailable = false;
  }
  const app = express();
  app.use(express.json());
  app.use(verifyToken);
  const ok = (_req, res) => res.json({ ok: true });
  COMPARABLE.forEach((p, i) => {
    app.get(`/nuevo/${i}`, can(p.key), ok);
    app.get(`/viejo/${i}`, OLD_GUARD[p.legacy], ok);
  });
  app.get("/cualquiera-de-dos", can("usuarios.accesos", "liquidaciones.ver"), ok);
  // El router real de auth, para probar GET /v2/auth/capabilities tal cual sale.
  app.use("/v2/auth", require("../auth/auth"));
  app.get("/mis-permisos", async (req, res) => res.json({ permissions: await effectivePermissions(req.user) }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  await pool.end();
});

const sign = (payload) => jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
const call = (p, token) => fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${token}` } });

async function withUser(t, rol, data, fn) {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const username = `test-permisos-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [username, `${username}@test.local`, rol]
  );
  const userId = rows[0].id;
  try {
    if (rol === "ADMIN" && data) {
      const d = { db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, active: true, ...data };
      await pool.query(
        `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, active) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [userId, d.db_access, d.user_access, d.warehouse_access, d.finance_access, d.profile, d.active]
      );
    }
    await fn(userId, sign({ id: userId, rol }));
  } finally {
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

const CASES = [
  ["sin nada", {}],
  ["solo db_access", { db_access: true }],
  ["solo user_access", { user_access: true }],
  ["solo warehouse_access", { warehouse_access: true }],
  ["solo finance_access", { finance_access: true }],
  ["Picker", { warehouse_access: true, profile: "PICKER" }],
  ["Coordinador con todo", { db_access: true, user_access: true, warehouse_access: true, finance_access: true, profile: "COORDINADOR" }],
  ["Liquidaciones", { finance_access: true, profile: "LIQUIDACIONES" }],
  ["Administrador total", { db_access: true, user_access: true, warehouse_access: true, finance_access: true, profile: "ADMIN_TOTAL" }],
  ["Administrador total sin db_access", { profile: "ADMIN_TOTAL" }],
  ["ficha desactivada con todo", { db_access: true, user_access: true, warehouse_access: true, finance_access: true, profile: "ADMIN_TOTAL", active: false }],
];

for (const [name, data] of CASES) {
  test(`comparación viejo/nuevo — admin ${name}: can() responde igual que el guard de siempre`, async (t) => {
    await withUser(t, "ADMIN", data, async (_id, token) => {
      // Lo único distinto del guard viejo: lo que la casilla trae incluido
      // (IMPLIES vale también para lo heredado desde el 19-nov-2026). Eso pasa.
      const ctx = { rol: "ADMIN", admin: { db_access: false, user_access: false, warehouse_access: false, finance_access: false, profile: null, active: true, ...data } };
      const incluidos = new Set(computeEffective(ctx, []).filter((k) => !legacyGrants(CATALOG.find((p) => p.key === k), ctx)));
      for (let i = 0; i < COMPARABLE.length; i++) {
        const [nuevo, viejo] = await Promise.all([call(`/nuevo/${i}`, token), call(`/viejo/${i}`, token)]);
        if (incluidos.has(COMPARABLE[i].key)) { assert.notEqual(nuevo.status, 403, `${COMPARABLE[i].key} viene incluido`); continue; }
        assert.equal(nuevo.status, viejo.status, `${COMPARABLE[i].key} (${COMPARABLE[i].legacy}): nuevo ${nuevo.status}, viejo ${viejo.status}`);
      }
    });
  });
}

test("comparación viejo/nuevo — admin sin fila en admin_data: todo lo comparable se niega en los dos", async (t) => {
  await withUser(t, "ADMIN", null, async (_id, token) => {
    for (let i = 0; i < COMPARABLE.length; i++) {
      const [nuevo, viejo] = await Promise.all([call(`/nuevo/${i}`, token), call(`/viejo/${i}`, token)]);
      assert.equal(nuevo.status, 403, COMPARABLE[i].key);
      assert.equal(viejo.status, 403, COMPARABLE[i].key);
    }
  });
});

test("can(a, b) deja pasar con cualquiera de los dos y niega sin ninguno", async (t) => {
  await withUser(t, "ADMIN", { finance_access: true }, async (_id, token) => {
    assert.equal((await call("/cualquiera-de-dos", token)).status, 200);
  });
  await withUser(t, "ADMIN", { db_access: true }, async (_id, token) => {
    assert.equal((await call("/cualquiera-de-dos", token)).status, 403);
  });
});

test("un vendedor no pasa ningún can()", async (t) => {
  await withUser(t, "SELLER", null, async (_id, token) => {
    assert.equal((await call("/nuevo/0", token)).status, 403);
    assert.deepEqual((await (await call("/mis-permisos", token)).json()).permissions, []);
  });
});

test("un rol suma permisos al usuario, y deja de sumar si la ficha se desactiva", async (t) => {
  if (dbAvailable && !tablesAvailable) return t.skip("faltan las tablas access_* (migración sin aplicar)");
  await withUser(t, "ADMIN", { warehouse_access: true }, async (userId, token) => {
    const turbo = COMPARABLE.findIndex((p) => p.key === "turbo.ver");
    assert.equal((await call(`/nuevo/${turbo}`, token)).status, 403, "sin el rol no tiene turbo.ver");

    const name = `test-rol-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const { rows } = await pool.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [name]);
    const roleId = rows[0].id;
    try {
      await pool.query(
        `INSERT INTO public.access_role_permissions (role_id, permission) VALUES ($1, 'turbo.ver'), ($1, 'permiso.retirado')`,
        [roleId]
      );
      await pool.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [userId, roleId]);

      assert.equal((await call(`/nuevo/${turbo}`, token)).status, 200, "el rol le da turbo.ver");
      const { permissions } = await (await call("/mis-permisos", token)).json();
      assert.ok(permissions.includes("turbo.ver") && permissions.includes("deposito.ver"));
      assert.ok(!permissions.includes("permiso.retirado") && !permissions.includes("turbo.despachar"));
      assert.equal((await call(`/viejo/${turbo}`, token)).status, 403, "el guard viejo no cambia: sigue pidiendo db_access");

      await pool.query(`UPDATE public.admin_data SET active = FALSE WHERE user_id = $1`, [userId]);
      assert.equal((await call(`/nuevo/${turbo}`, token)).status, 403, "ficha desactivada: el rol ya no otorga");
    } finally {
      await pool.query(`DELETE FROM public.access_roles WHERE id = $1`, [roleId]);
    }
  });
});

test("GET /v2/auth/capabilities suma la lista efectiva sin cambiar lo que ya devolvía", async (t) => {
  await withUser(t, "ADMIN", { warehouse_access: true, profile: "PICKER" }, async (_id, token) => {
    const res = await call("/v2/auth/capabilities", token);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.capabilities, {
      db_access: false, user_access: false, warehouse_access: true, finance_access: false, profile: "PICKER",
    });
    assert.deepEqual(body.permissions, (await (await call("/mis-permisos", token)).json()).permissions);
    assert.ok(body.permissions.includes("deposito.recibir") && !body.permissions.includes("turbo.ver"));
  });
});
