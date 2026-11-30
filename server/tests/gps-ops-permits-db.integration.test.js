// GPS de los choferes (/v2/driver-locations) y Operación del día (/v2/ops):
// quién los ve, contra un Postgres REAL (mismo patrón que permits-db).
//
// Antes pedían allowRoles("ADMIN"), que solo mira el rol del token: un PICKER
// (ADMIN con perfil de planta) o un admin con la ficha desactivada veían la
// posición y el recorrido de todos los choferes. Ahora piden db_access, como
// Turbo en vivo; el historial de un envío, db_access o warehouse_access.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

// requireAdminPermit usa el pool de la aplicación: se lo apunta a la base de
// prueba ANTES de requerir los routers.
if (HAS_DB) {
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
}

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

// El guardia abre su propia conexión: los usuarios tienen que estar
// COMMITEADOS. Se borran al final y el borrado arrastra la ficha.
const creados = [];
async function admin({ db = false, warehouse = false, finance = false, active = true, profile = null }) {
  const marca = `gps-ops-test-${Date.now()}-${creados.length}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  const id = rows[0].id;
  creados.push(id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active, profile)
     VALUES ($1, $2, FALSE, $3, $4, $5, $6)`,
    [id, db, warehouse, finance, active, profile]
  );
  return { id, username: marca, rol: "ADMIN" };
}

test.after(async () => {
  if (!pool) return;
  if (creados.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::bigint[])`, [creados]);
  await pool.end();
  await require("../config/database").pool.end().catch(() => {});
});

// Los routers reales, con sus guardias por defecto; verifyToken se simula
// poniendo req.user desde una cabecera.
async function withApp(fn) {
  const { createRouter: locations } = require("../current/driver/locations");
  const { createRouter: ops } = require("../current/ops/day");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"]) req.user = JSON.parse(req.headers["x-test-user"]);
    next();
  });
  app.use("/v2/driver-locations", locations({ pool }));
  app.use("/v2/ops", ops({ pool }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, user) => (await fetch(base + path, { headers: { "x-test-user": JSON.stringify(user) } })).status;
  const put = async (path, user, body) => {
    const r = await fetch(base + path, { method: "PUT", headers: { "Content-Type": "application/json", "x-test-user": JSON.stringify(user) }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  try {
    await fn(get, put);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const GPS_Y_OPERACION = [
  "/v2/driver-locations/last",
  "/v2/driver-locations/1/last",
  "/v2/driver-locations/1/history",
  "/v2/ops/day",
  "/v2/ops/map-layers",
];
// Un envío que no existe: si el guardia deja pasar, contesta 404.
const HISTORIAL = "/v2/ops/deliveries/2147483000/history";

test("un PICKER sin db_access y un admin desactivado no ven el GPS ni la Operación del día", { skip }, async () => {
  const picker = await admin({ warehouse: true, profile: "PICKER" });
  const apagado = await admin({ db: true, warehouse: true, active: false });
  await withApp(async (get) => {
    for (const path of GPS_Y_OPERACION) {
      assert.equal(await get(path, picker), 403, `PICKER ${path}`);
      assert.equal(await get(path, apagado), 403, `desactivado ${path}`);
    }
  });
});

test("un admin con db_access sí los ve", { skip }, async () => {
  const conduccion = await admin({ db: true });
  await withApp(async (get) => {
    assert.equal(await get("/v2/driver-locations/last", conduccion), 200);
    assert.equal(await get("/v2/driver-locations/1/history", conduccion), 200);
    assert.equal(await get("/v2/ops/day", conduccion), 200);
    assert.equal(await get("/v2/ops/map-layers", conduccion), 200);
  });
});

test("historial de un envío: planta (warehouse_access) o db_access; sin ninguna, o desactivado, 403", { skip }, async () => {
  const picker = await admin({ warehouse: true, profile: "PICKER" });
  const conduccion = await admin({ db: true });
  const liquidaciones = await admin({ finance: true, profile: "LIQUIDACIONES" });
  const apagado = await admin({ db: true, warehouse: true, active: false });
  await withApp(async (get) => {
    assert.equal(await get(HISTORIAL, picker), 404);
    assert.equal(await get(HISTORIAL, conduccion), 404);
    assert.equal(await get(HISTORIAL, liquidaciones), 403);
    assert.equal(await get(HISTORIAL, apagado), 403);
  });
});

// Franja horaria del GPS (A3): la ven y la cambian solo los admins con
// db_access, como el resto del GPS. Se deja como estaba al terminar.
test("la franja horaria del GPS: solo un admin con db_access la ve y la cambia", { skip }, async () => {
  const picker = await admin({ warehouse: true, profile: "PICKER" });
  const apagado = await admin({ db: true, warehouse: true, active: false });
  const conduccion = await admin({ db: true });
  const { rows: [antes] } = await pool.query(`SELECT * FROM public.driver_tracking_config WHERE id = 1`);
  assert.ok(antes, "la migración crea la fila");
  try {
    await withApp(async (get, put) => {
      const nueva = { activo: true, desde: "06:30", hasta: "23:00" };
      for (const quien of [picker, apagado]) {
        assert.equal(await get("/v2/driver-locations/config", quien), 403);
        assert.equal((await put("/v2/driver-locations/config", quien, nueva)).status, 403);
      }
      const { rows: [igual] } = await pool.query(`SELECT starts_at::text, ends_at::text FROM public.driver_tracking_config WHERE id = 1`);
      assert.deepEqual([igual.starts_at, igual.ends_at], [String(antes.starts_at), String(antes.ends_at)], "sin permiso no cambió nada");

      assert.equal(await get("/v2/driver-locations/config", conduccion), 200);
      const r = await put("/v2/driver-locations/config", conduccion, nueva);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual([r.json.config.activo, r.json.config.desde, r.json.config.hasta, r.json.config.updated_by], [true, "06:30", "23:00", conduccion.username]);
    });
  } finally {
    await pool.query(
      `UPDATE public.driver_tracking_config SET active = $1, starts_at = $2, ends_at = $3, updated_by = $4, updated_at = $5 WHERE id = 1`,
      [antes.active, antes.starts_at, antes.ends_at, antes.updated_by, antes.updated_at]
    );
  }
});
