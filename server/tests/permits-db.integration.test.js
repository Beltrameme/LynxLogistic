// Quién puede llevar cada capacidad, contra un Postgres REAL.
//
// warehouse_access dejó de ser exclusiva del rol ADMIN: el operario de planta
// escanea desde el teléfono y la app solo le abre el stack del chofer, así que
// exigir ADMIN dejaba la pantalla de Planta sin nadie que pudiera usarla.
// db_access y user_access siguen siendo de la conducción.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

// El middleware usa el pool de la aplicación, no uno que le pasemos: se lo
// apunta a la base de prueba ANTES de requerirlo. dotenv no pisa lo que ya
// está en el entorno, así que esto gana.
if (HAS_DB) {
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
}

const { requireAdminPermit, CAPABILITY_PROFILES, ROLES } = require("../auth/roles");

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

// El middleware abre su propia conexión, así que estos usuarios tienen que
// estar COMMITEADOS: no sirve la transacción que usan las otras pruebas. Se
// borran al final y el borrado arrastra el perfil (ON DELETE CASCADE).
const creados = [];
async function usuario(rol, perfil = null) {
  const marca = `permit-test-${Date.now()}-${creados.length}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  const id = rows[0].id;
  creados.push(id);
  if (perfil === "admin_data") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access) VALUES ($1, $2, $3, $4)`,
      [id, false, false, true]
    );
  } else if (perfil === "admin_data_finance") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access) VALUES ($1, FALSE, FALSE, FALSE, TRUE)`,
      [id]
    );
  } else if (perfil === "driver_data") {
    await pool.query(`INSERT INTO public.driver_data (user_id, warehouse_access) VALUES ($1, TRUE)`, [id]);
  } else if (perfil === "driver_data_sin_permiso") {
    await pool.query(`INSERT INTO public.driver_data (user_id) VALUES ($1)`, [id]);
  }
  return { id, rol };
}

test.after(async () => {
  if (!pool) return;
  if (creados.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::bigint[])`, [creados]);
  await pool.end();
});

// Corre el middleware con un req/res de mentira y devuelve qué contestó.
function correr(middleware, user) {
  return new Promise((resolve) => {
    const res = {
      code: null,
      status(c) { this.code = c; return this; },
      json(body) { resolve({ status: this.code, body }); },
    };
    middleware({ user }, res, () => resolve({ status: 200, body: null }));
  });
}

const permitDeposito = requireAdminPermit("warehouse_access");

// La casilla de depósito de un chofer se retiró: no entra con ni sin ella.
test("el chofer con warehouse_access ya no entra a las pantallas de depósito", { skip }, async () => {
  for (const tabla of ["driver_data", "driver_data_sin_permiso"]) {
    const u = await usuario(ROLES.DRIVER, tabla);
    const r = await correr(permitDeposito, u);
    assert.equal(r.status, 403, tabla);
    assert.equal(r.body.error, "Acceso denegado");
  }
});

test("el chofer sin perfil tampoco entra", { skip }, async () => {
  const u = await usuario(ROLES.DRIVER, null);
  const r = await correr(permitDeposito, u);
  assert.equal(r.status, 403);
});

test("el admin con la capacidad sigue entrando (el panel no se rompe)", { skip }, async () => {
  const u = await usuario(ROLES.ADMIN, "admin_data");
  const r = await correr(permitDeposito, u);
  assert.equal(r.status, 200, `esperaba pasar y contestó ${r.status}: ${JSON.stringify(r.body)}`);
});

test("un SELLER no entra al depósito", { skip }, async () => {
  const u = await usuario(ROLES.SELLER, null);
  const r = await correr(permitDeposito, u);
  assert.equal(r.status, 403);
});

const permitLiquidaciones = requireAdminPermit("finance_access");

test("finance_access arranca en FALSE: un admin sin habilitar no entra a Liquidaciones", { skip }, async () => {
  const u = await usuario(ROLES.ADMIN, "admin_data");
  const r = await correr(permitLiquidaciones, u);
  assert.equal(r.status, 403, `esperaba 403 (finance_access=false por default) y contestó ${r.status}: ${JSON.stringify(r.body)}`);
});

test("un admin con finance_access habilitado a mano sí entra a Liquidaciones", { skip }, async () => {
  const u = await usuario(ROLES.ADMIN, "admin_data_finance");
  const r = await correr(permitLiquidaciones, u);
  assert.equal(r.status, 200, `esperaba pasar y contestó ${r.status}: ${JSON.stringify(r.body)}`);
});

test("finance_access es exclusiva de ADMIN, igual que db_access/user_access", { skip }, async () => {
  const u = await usuario(ROLES.DRIVER, "driver_data");
  const r = await correr(permitLiquidaciones, u);
  assert.equal(r.status, 403, "finance_access dejó pasar a un DRIVER");
});

test("db_access y user_access siguen siendo solo de ADMIN", { skip }, async () => {
  // Un chofer con la fila puesta a mano igual no pasa: el rol no figura en el
  // mapa, así que ni se consulta la base.
  const u = await usuario(ROLES.DRIVER, "driver_data");
  for (const cap of ["db_access", "user_access"]) {
    const r = await correr(requireAdminPermit(cap), u);
    assert.equal(r.status, 403, `${cap} dejó pasar a un DRIVER`);
    assert.equal(r.body.error, "Acceso denegado");
  }
});

test("el mapa de capacidades no se abre solo", () => {
  assert.deepEqual(Object.keys(CAPABILITY_PROFILES.db_access), [ROLES.ADMIN]);
  assert.deepEqual(Object.keys(CAPABILITY_PROFILES.user_access), [ROLES.ADMIN]);
  assert.deepEqual(Object.keys(CAPABILITY_PROFILES.warehouse_access), [ROLES.ADMIN]);
  assert.deepEqual(Object.keys(CAPABILITY_PROFILES.finance_access), [ROLES.ADMIN]);
});

test("una capacidad que no existe es error de programación, no permiso abierto", { skip }, async () => {
  const u = await usuario(ROLES.ADMIN, "admin_data");
  const r = await correr(requireAdminPermit("no_existe"), u);
  assert.equal(r.status, 500);
});
