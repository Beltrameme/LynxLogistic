// Localidad de la tienda (27-nov-2026, informe de Lautaro punto 11) contra
// un Postgres REAL: POST y PUT de /v2/stores (current/seller/store.js) y la
// parada de una colecta, que congela «calle, localidad». Mismo patrón que
// store-turbo-http-db: el router usa el pool de la aplicación, así que el
// admin y las tiendas se crean COMMITEADOS y se borran al final.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { direccionConLocalidad } = require("../current/routes/storeAddress");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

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

test("direccionConLocalidad: «calle, localidad», sin repetirla si la dirección ya la trae", () => {
  assert.equal(direccionConLocalidad("Belgrano 1234", "Banfield"), "Belgrano 1234, Banfield");
  assert.equal(direccionConLocalidad("Belgrano 1234, Banfield", "banfield"), "Belgrano 1234, Banfield");
  assert.equal(direccionConLocalidad("Belgrano 1234", null), "Belgrano 1234");
  assert.equal(direccionConLocalidad("  ", "Lanús"), "Lanús");
  assert.equal(direccionConLocalidad(null, "  "), null);
});

const usuarios = [];
const tiendas = [];
async function admin() {
  const marca = `store-localidad-test-${Date.now()}-${usuarios.length}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  usuarios.push(rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
     VALUES ($1, TRUE, TRUE, FALSE, FALSE, TRUE)`,
    [rows[0].id]
  );
  return { id: rows[0].id, username: marca, rol: "ADMIN" };
}
const fila = async (id) =>
  (await pool.query(`SELECT direccion, localidad, cliente, latitude, longitude FROM public.store_data WHERE id = $1`, [id])).rows[0];

test.after(async () => {
  if (!pool) return;
  if (tiendas.length) {
    await pool.query(`DELETE FROM public.route_stop_pickups WHERE store_id = ANY($1::bigint[])`, [tiendas]);
    await pool.query(`DELETE FROM public.store_services WHERE store_id = ANY($1::bigint[])`, [tiendas]);
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::bigint[])`, [tiendas]);
  }
  if (usuarios.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::bigint[])`, [usuarios]);
  await pool.end();
  await require("../config/database").pool.end().catch(() => {});
});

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
  const call = (method) => async (path, user, body) => {
    const r = await fetch(base + path, {
      method, headers: { "content-type": "application/json", "x-test-user": JSON.stringify(user) },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    await fn({ post: call("POST"), put: call("PUT"), get: call("GET") });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("POST /v2/stores: sin localidad 400; con localidad la guarda limpia", { skip }, async () => {
  const yo = await admin();
  await withApp(async ({ post }) => {
    const sin = await post("/v2/stores", yo, { nombre_fantasia: "Tienda sin localidad", direccion: "Belgrano 1234", codigo_postal: "1828" });
    assert.equal(sin.status, 400);
    assert.match(sin.body.error, /localidad/i);
    const vacia = await post("/v2/stores", yo, { nombre_fantasia: "Tienda localidad vacía", direccion: "Belgrano 1234", localidad: "   " });
    assert.equal(vacia.status, 400);
    const larga = await post("/v2/stores", yo, { nombre_fantasia: "Tienda localidad larga", localidad: "x".repeat(121) });
    assert.equal(larga.status, 400);

    const ok = await post("/v2/stores", yo, { nombre_fantasia: "Tienda con localidad", direccion: "Belgrano 1234", codigo_postal: "1828", localidad: "  Banfield   Oeste " });
    assert.equal(ok.status, 201);
    const id = Number(ok.body.storeID);
    tiendas.push(id);
    assert.equal((await fila(id)).localidad, "Banfield Oeste");
  });
});

test("PUT /v2/stores/:id: vacía 400; sin el campo queda la que había; completarla no borra la ubicación, cambiarla sí", { skip }, async () => {
  const yo = await admin();
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, latitude, longitude)
     VALUES ('Tienda vieja sin localidad', 'Belgrano 1234', 1828, -34.75, -58.39) RETURNING id::int AS id`
  );
  const id = rows[0].id;
  tiendas.push(id);
  const base = { tarifaID: null, nombre_fantasia: "Tienda vieja sin localidad", categoria: null, direccion: "Belgrano 1234", codigo_postal: "1828" };
  await withApp(async ({ put }) => {
    assert.equal((await put(`/v2/stores/${id}`, yo, { store: { ...base, localidad: "" } })).status, 400);

    // Completarla por primera vez: la ubicación confirmada sigue valiendo.
    assert.equal((await put(`/v2/stores/${id}`, yo, { store: { ...base, localidad: "Banfield" } })).status, 200);
    let f = await fila(id);
    assert.equal(f.localidad, "Banfield");
    assert.equal(Number(f.latitude), -34.75, "completar la localidad no invalida la ubicación");

    // Un pedido que no trae el campo (cliente viejo) no la borra.
    assert.equal((await put(`/v2/stores/${id}`, yo, { store: base })).status, 200);
    f = await fila(id);
    assert.equal(f.localidad, "Banfield");
    assert.equal(Number(f.latitude), -34.75);

    // Cambiarla: la ubicación ya no corresponde.
    assert.equal((await put(`/v2/stores/${id}`, yo, { store: { ...base, localidad: "Lomas de Zamora" } })).status, 200);
    f = await fila(id);
    assert.equal(f.localidad, "Lomas de Zamora");
    assert.equal(f.latitude, null, "cambiar la localidad invalida la ubicación, como la dirección");
  });
});

test("la parada de una colecta congela «calle, localidad»", { skip }, async () => {
  const svc = require("../current/routes/routeService");
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, localidad)
     VALUES ('Tienda colecta localidad', 'Belgrano 1234', 1828, 'Banfield') RETURNING id::int AS id`
  );
  const id = rows[0].id;
  tiendas.push(id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const route = await svc.createRoute(client, {
      type: "PICKUP", scheduled_date: "2026-11-30", created_by: "prueba", notes: `localidad ${Date.now()}`,
      stops: [{ type: "PICKUP", store_id: id }],
    });
    const snap = await client.query(
      `SELECT p.address_snapshot FROM public.route_stop_pickups p JOIN public.route_stops rs ON rs.id = p.route_stop_id WHERE rs.route_id = $1`,
      [route.id]
    );
    assert.equal(snap.rows[0].address_snapshot, "Belgrano 1234, Banfield");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

// Cliente de la tienda (informe de Lautaro punto 6): opcional, se guarda
// limpio, un pedido sin el campo no lo toca y vacío lo borra.
test("cliente de la tienda: alta, edición, sin el campo queda, vacío lo borra y /clientes lo sugiere", { skip }, async () => {
  const yo = await admin();
  const marca = `ZZ CLIENTE ${Date.now()}`;
  await withApp(async ({ post, put, get }) => {
    const ok = await post("/v2/stores", yo, { nombre_fantasia: "Tienda cliente 1", localidad: "Banfield", cliente: `  ${marca}  ` });
    assert.equal(ok.status, 201);
    const id = Number(ok.body.storeID);
    tiendas.push(id);
    assert.equal((await fila(id)).cliente, marca);
    const sin = await post("/v2/stores", yo, { nombre_fantasia: "Tienda cliente 2", localidad: "Banfield" });
    tiendas.push(Number(sin.body.storeID));
    assert.equal((await fila(Number(sin.body.storeID))).cliente, null);
    assert.equal((await post("/v2/stores", yo, { nombre_fantasia: "x", localidad: "Banfield", cliente: "x".repeat(121) })).status, 400);

    const base = { tarifaID: null, nombre_fantasia: "Tienda cliente 1", categoria: null, direccion: null, codigo_postal: null, localidad: "Banfield" };
    assert.equal((await put(`/v2/stores/${id}`, yo, { store: base })).status, 200);
    assert.equal((await fila(id)).cliente, marca, "sin el campo no se toca");
    assert.equal((await put(`/v2/stores/${Number(sin.body.storeID)}`, yo, { store: { ...base, nombre_fantasia: "Tienda cliente 2", cliente: marca } })).status, 200);

    const sug = await get("/v2/stores/clientes", yo);
    assert.equal(sug.status, 200);
    assert.deepEqual(sug.body.clientes.find((c) => c.cliente === marca), { cliente: marca, tiendas: 2 });

    assert.equal((await put(`/v2/stores/${id}`, yo, { store: { ...base, cliente: "" } })).status, 200);
    assert.equal((await fila(id)).cliente, null, "vacío lo borra");
  });
});
