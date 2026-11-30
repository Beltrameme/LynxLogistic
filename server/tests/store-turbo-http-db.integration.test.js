// PUT /v2/stores/:id/turbo-enabled (current/seller/store.js) contra un
// Postgres REAL: la marca «tiene envíos Turbo» de la ficha de la tienda, que
// decide qué tiendas dibuja Turbo · En vivo. Mismo patrón que turbo-http-db:
// el router y el guardia de db_access usan el pool de la aplicación, así que
// los admins y la tienda se crean COMMITEADOS y se borran al final.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

// El router usa el pool de la aplicación: se lo apunta a la base de prueba
// ANTES de requerirlo.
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

const usuarios = [];
const tiendas = [];
async function admin({ dbAccess }) {
  const marca = `store-turbo-test-${Date.now()}-${usuarios.length}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  usuarios.push(rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
     VALUES ($1, $2, TRUE, FALSE, FALSE, TRUE)`,
    [rows[0].id, dbAccess]
  );
  return { id: rows[0].id, username: marca, rol: "ADMIN" };
}
async function tienda() {
  const { rows } = await pool.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ('Tienda turbo http') RETURNING id::int AS id`);
  tiendas.push(rows[0].id);
  return rows[0].id;
}
const marca = async (id) => (await pool.query(`SELECT turbo_enabled FROM public.store_data WHERE id = $1`, [id])).rows[0].turbo_enabled;

test.after(async () => {
  if (!pool) return;
  if (tiendas.length) await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::bigint[])`, [tiendas]);
  if (usuarios.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::bigint[])`, [usuarios]);
  await pool.end();
  await require("../config/database").pool.end().catch(() => {});
});

// verifyToken se simula con una cabecera.
async function withApp(fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"]) req.user = JSON.parse(req.headers["x-test-user"]);
    next();
  });
  app.use("/v2/stores", require("../current/seller/store"));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = async (path, user, body) => {
    const r = await fetch(base + path, {
      method: "PUT", headers: { "content-type": "application/json", ...(user ? { "x-test-user": JSON.stringify(user) } : {}) },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    await fn(put);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("PUT /:id/turbo-enabled: arranca en false, guarda el valor que llega y solo true la marca", { skip }, async () => {
  const yo = await admin({ dbAccess: true });
  const id = await tienda();
  assert.equal(await marca(id), false, "una tienda nueva arranca sin marcar");
  await withApp(async (put) => {
    const si = await put(`/v2/stores/${id}/turbo-enabled`, yo, { turbo_enabled: true });
    assert.equal(si.status, 200);
    assert.deepEqual(si.body, { ok: true, turbo_enabled: true });
    assert.equal(await marca(id), true);
    // Otra vez true: queda marcada (no la invierte, como /activate).
    assert.equal((await put(`/v2/stores/${id}/turbo-enabled`, yo, { turbo_enabled: true })).status, 200);
    assert.equal(await marca(id), true);
    const texto = await put(`/v2/stores/${id}/turbo-enabled`, yo, { turbo_enabled: "true" });
    assert.equal(texto.body.turbo_enabled, false, "solo el booleano true la marca");
    assert.equal(await marca(id), false);
  });
});

test("PUT /:id/turbo-enabled: sin db_access 403 y no toca nada; tienda inexistente 404", { skip }, async () => {
  const sinPermiso = await admin({ dbAccess: false });
  const yo = await admin({ dbAccess: true });
  const id = await tienda();
  await withApp(async (put) => {
    assert.equal((await put(`/v2/stores/${id}/turbo-enabled`, sinPermiso, { turbo_enabled: true })).status, 403);
    assert.equal(await marca(id), false);
    assert.equal((await put(`/v2/stores/${id}/turbo-enabled`, null, { turbo_enabled: true })).status, 401);
    const no = await put(`/v2/stores/2147483000/turbo-enabled`, yo, { turbo_enabled: true });
    assert.equal(no.status, 404);
    assert.equal(no.body.ok, false);
  });
});
