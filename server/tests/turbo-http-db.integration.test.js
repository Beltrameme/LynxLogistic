// Rutas HTTP de /v2/turbo (current/turbo/turbo.js) contra un Postgres REAL:
// el contrato que usa el panel (qué campos son obligatorios, qué códigos
// devuelve). Mismo patrón que gps-ops-permits-db: el guardia de db_access
// usa el pool de la aplicación, así que el admin se crea COMMITEADO y se
// borra al final. Lo que se manda no escribe nada (envíos inexistentes).
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

// requireAdminPermit usa el pool de la aplicación: se lo apunta a la base de
// prueba ANTES de requerir el router.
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

const creados = [];
async function coordinador() {
  const marca = `turbo-http-test-${Date.now()}-${creados.length}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  creados.push(rows[0].id);
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
     VALUES ($1, TRUE, FALSE, FALSE, FALSE, TRUE)`,
    [rows[0].id]
  );
  return { id: rows[0].id, username: marca, rol: "ADMIN" };
}

test.after(async () => {
  if (!pool) return;
  if (creados.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::bigint[])`, [creados]);
  await pool.end();
  await require("../config/database").pool.end().catch(() => {});
});

// El router real con el pool que se le pase (por defecto, el de la prueba) y
// avisos que no salen; verifyToken se simula con una cabecera.
async function withApp(fn, { routerPool = pool } = {}) {
  const { createRouter } = require("../current/turbo/turbo");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"]) req.user = JSON.parse(req.headers["x-test-user"]);
    next();
  });
  app.use("/v2/turbo", createRouter({ pool: routerPool, notify: async () => {}, notifyAdmins: async () => {} }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, user, body) => {
    const r = await fetch(base + path, {
      // Sin usuario no va la cabecera: es un pedido sin sesión.
      method, headers: { "content-type": "application/json", ...(user ? { "x-test-user": JSON.stringify(user) } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    await fn(call);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

// Un envío que no existe: si pasa la validación de la ruta, contesta 404.
const NO_EXISTE = 2147483000;

test("POST /dispatches/manual: expected_driver_id es obligatorio (null = lo vio sin chofer)", { skip }, async () => {
  const yo = await coordinador();
  await withApp(async (call) => {
    const sin = await call("POST", "/v2/turbo/dispatches/manual", yo, { delivery_id: NO_EXISTE, driver_id: 1 });
    assert.equal(sin.status, 400);
    assert.equal(sin.body.code, "EXPECTED_REQUIRED");
    const malo = await call("POST", "/v2/turbo/dispatches/manual", yo, { delivery_id: NO_EXISTE, driver_id: 1, expected_driver_id: "x" });
    assert.equal(malo.status, 400);
    const conNull = await call("POST", "/v2/turbo/dispatches/manual", yo, { delivery_id: NO_EXISTE, driver_id: 1, expected_driver_id: null });
    assert.equal(conNull.status, 404, "con la clave en null pasa la validación y llega al envío");
    assert.equal(conNull.body.code, "NOT_FOUND");
  });
});

test("GET /today con una fecha que no existe: 400, no el error de Postgres", { skip }, async () => {
  const yo = await coordinador();
  await withApp(async (call) => {
    const r = await call("GET", "/v2/turbo/today?date=2026-02-30", yo);
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "BAD_VALUE");
  });
});

test("GET /dispatches con una fecha que no existe o mal escrita: 400, no el error de Postgres", { skip }, async () => {
  const yo = await coordinador();
  await withApp(async (call) => {
    for (const fecha of ["2026-02-30", "xx"]) {
      const r = await call("GET", `/v2/turbo/dispatches?date=${fecha}`, yo);
      assert.equal(r.status, 400, fecha);
      assert.equal(r.body.code, "BAD_VALUE", fecha);
    }
    assert.equal((await call("GET", "/v2/turbo/dispatches?date=2026-02-28", yo)).status, 200);
  });
});

test("un id más grande que un bigint: 400, no un 500 con el texto de Postgres", { skip }, async () => {
  const yo = await coordinador();
  await withApp(async (call) => {
    for (const [method, path] of [
      ["GET", "/v2/turbo/dispatches/100000000000000000000"],
      ["GET", "/v2/turbo/dispatches/100000000000000000000/offers"],
      ["GET", "/v2/turbo/dispatches/9223372036854775808/offers"],
      ["POST", "/v2/turbo/dispatches/100000000000000000000/reoffer"],
      ["GET", "/v2/turbo/store-drivers/100000000000000000000"],
    ]) {
      const r = await call(method, path, yo, method === "POST" ? {} : undefined);
      assert.equal(r.status, 400, `${method} ${path}`);
      assert.doesNotMatch(JSON.stringify(r.body), /out of range|bigint/, path);
    }
  });
});

test("un error no previsto (la base) sale como «Error interno», sin el texto de Postgres", { skip }, async () => {
  const yo = await coordinador();
  const boom = () => {
    const e = new Error('relation "public.turbo_config" does not exist');
    e.code = "42P01";
    throw e;
  };
  const roto = {
    query: async () => boom(),
    connect: async () => ({ query: async () => boom(), release() {} }),
  };
  await withApp(async (call) => {
    for (const path of ["/v2/turbo/live", "/v2/turbo/today", "/v2/turbo/config", "/v2/turbo/dispatches", "/v2/turbo/store-drivers"]) {
      const r = await call("GET", path, yo);
      assert.equal(r.status, 500, path);
      assert.equal(r.body.error, "Error interno", path);
      assert.equal(r.body.code, undefined, `${path}: sin el código de Postgres`);
    }
  }, { routerPool: roto });
});

test("/today, /live y la ficha del chofer usan una sola conexión del pool por pedido", { skip }, async () => {
  const yo = await coordinador();
  const chofer = (await pool.query(`SELECT id::int AS id FROM public.driver_data ORDER BY id LIMIT 1`)).rows[0]?.id;
  const uso = { connect: 0, query: 0 };
  const contado = {
    query: (...args) => { uso.query++; return pool.query(...args); },
    connect: async () => { uso.connect++; return pool.connect(); },
  };
  await withApp(async (call) => {
    for (const path of ["/v2/turbo/today", "/v2/turbo/live", ...(chofer ? [`/v2/turbo/live/driver/${chofer}`] : [])]) {
      uso.connect = 0; uso.query = 0;
      const r = await call("GET", path, yo);
      assert.equal(r.status, 200, path);
      assert.deepEqual(uso, { connect: 1, query: 0 }, `${path}: una conexión, nada suelto en el pool`);
    }
  }, { routerPool: contado });
});

/* =========================
   Permisos por rol (T10): quién llega a cada ruta
   ========================= */

// Un usuario COMMITEADO del rol pedido (lo borra test.after). ADMIN lleva su
// ficha con o sin db_access; DRIVER, con ficha de chofer si se pide.
async function conRol(rol, { db = false, ficha = false } = {}) {
  const marca = `turbo-http-rol-${rol.toLowerCase()}-${Date.now()}-${creados.length}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  creados.push(rows[0].id);
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
       VALUES ($1, $2, FALSE, $3, FALSE, TRUE)`,
      [rows[0].id, db, !db]
    );
  }
  if (rol === "DRIVER" && ficha) await pool.query(`INSERT INTO public.driver_data (user_id, vehiculo, active) VALUES ($1, 'Moto', TRUE)`, [rows[0].id]);
  return { id: rows[0].id, username: marca, rol };
}

// Las rutas del coordinador (db_access). Los cuerpos no escriben nada aunque
// el guardia fallara: ids que no existen o cuerpos que la ruta rechaza (400).
test("POST /dispatches/offer: delivery_id y driver_id obligatorios; un chofer que no existe, 404", { skip }, async () => {
  const yo = await coordinador();
  await withApp(async (call) => {
    const sin = await call("POST", "/v2/turbo/dispatches/offer", yo, { delivery_id: NO_EXISTE });
    assert.equal(sin.status, 400);
    const malo = await call("POST", "/v2/turbo/dispatches/offer", yo, { delivery_id: NO_EXISTE, driver_id: "x" });
    assert.equal(malo.status, 400);
    const nadie = await call("POST", "/v2/turbo/dispatches/offer", yo, { delivery_id: NO_EXISTE, driver_id: NO_EXISTE });
    assert.equal(nadie.status, 404, "pasa la validación y llega al chofer");
    assert.equal(nadie.body.code, "DRIVER_NOT_FOUND");
  });
});

const RUTAS_COORDINADOR = [
  ["GET", "/v2/turbo/config"],
  ["PUT", "/v2/turbo/config", { nada: 1 }],
  ["GET", "/v2/turbo/windows"],
  ["PUT", "/v2/turbo/windows", {}],
  ["GET", "/v2/turbo/windows/suggest?starts_at=09:00"],
  ["GET", "/v2/turbo/store-drivers"],
  ["GET", `/v2/turbo/store-drivers/${NO_EXISTE}`],
  ["PUT", "/v2/turbo/store-drivers/x", {}],
  ["GET", "/v2/turbo/dispatches"],
  ["GET", `/v2/turbo/dispatches/${NO_EXISTE}/offers`],
  ["POST", "/v2/turbo/dispatches/x/reoffer", {}],
  ["POST", "/v2/turbo/dispatches", {}],
  ["POST", "/v2/turbo/dispatches/manual", {}],
  ["POST", "/v2/turbo/dispatches/offer", {}],
  // Turbo · En vivo.
  ["GET", "/v2/turbo/today"],
  ["GET", "/v2/turbo/live"],
  ["GET", `/v2/turbo/live/driver/${NO_EXISTE}`],
];
const RUTAS_CHOFER = [
  ["GET", "/v2/turbo/offers/mine"],
  ["POST", "/v2/turbo/offers/x/accept", {}],
  ["POST", "/v2/turbo/offers/x/decline", {}],
];

test("permisos: las rutas del coordinador dan 403 a un admin sin db_access, al chofer y al vendedor, y 401 sin sesión", { skip }, async () => {
  const yo = await coordinador();
  const otros = { picker: await conRol("ADMIN"), chofer: await conRol("DRIVER", { ficha: true }), vendedor: await conRol("SELLER") };
  const desvios = [];
  await withApp(async (call) => {
    for (const [method, path, body] of RUTAS_COORDINADOR) {
      const c = await call(method, path, yo, body);
      if ([401, 403].includes(c.status) || !c.body) desvios.push(`${method} ${path}: el coordinador recibió ${c.status}`);
      for (const [quien, u] of Object.entries(otros)) {
        const r = await call(method, path, u, body);
        if (r.status !== 403) desvios.push(`${method} ${path}: ${quien} recibió ${r.status}`);
      }
      const anon = await call(method, path, undefined, body);
      if (anon.status !== 401) desvios.push(`${method} ${path}: sin sesión recibió ${anon.status}`);
    }
  });
  assert.deepEqual(desvios, []);
});

// Un admin con db_access y el perfil pedido (COMMITEADO, lo borra test.after).
async function conPerfil(profile) {
  const u = await coordinador();
  await pool.query(`UPDATE public.admin_data SET profile = $2 WHERE user_id = $1`, [u.id, profile]);
  return u;
}

// La vista de Turbo · En vivo es una sola para todos: la cambia quien configura
// Turbo (turbo.configurar; con la casilla de datos lo tiene). Chofer y vendedor
// no. Llega a las pantallas con /live. Se restaura la que había (la fila es compartida).
test("PUT /config/vista: la cambia quien configura Turbo, valida los valores y /live la devuelve", { skip }, async () => {
  const total = await conPerfil("ADMIN_TOTAL");
  const coord = await conPerfil("COORDINADOR");
  const sinPerfil = await coordinador();
  const antes = (await pool.query(`SELECT vivo_popup, vivo_lista FROM public.turbo_config WHERE id = 1`)).rows[0];
  try {
    await withApp(async (call) => {
      const cambio = { vivo_popup: "dos_pasos", vivo_lista: "tabla" };
      assert.equal((await call("PUT", "/v2/turbo/config/vista", sinPerfil, cambio)).status, 200, "con la casilla de datos, turbo.configurar");
      for (const u of [await conRol("DRIVER", { ficha: true }), await conRol("SELLER")]) {
        assert.equal((await call("PUT", "/v2/turbo/config/vista", u, cambio)).status, 403);
      }
      assert.equal((await call("PUT", "/v2/turbo/config/vista", undefined, cambio)).status, 401);

      const ok = await call("PUT", "/v2/turbo/config/vista", total, cambio);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.config.vivo_popup, "dos_pasos");
      assert.equal(ok.body.config.vivo_lista, "tabla");
      const vivo = await call("GET", "/v2/turbo/live", coord);
      assert.equal(vivo.status, 200);
      assert.deepEqual(vivo.body.config.vista, { popup: "dos_pasos", lista: "tabla" });

      const malo = await call("PUT", "/v2/turbo/config/vista", total, { vivo_lista: "kanban" });
      assert.equal(malo.status, 400);
      assert.equal(malo.body.code, "BAD_VALUE");
      const otroCampo = await call("PUT", "/v2/turbo/config/vista", total, { radius_km: 3 });
      assert.equal(otroCampo.status, 400);
      assert.equal(otroCampo.body.code, "BAD_FIELD");
      // Por el PUT general (db_access) la vista no entra.
      const porConfig = await call("PUT", "/v2/turbo/config", coord, { vivo_popup: "acordeon" });
      assert.equal(porConfig.status, 400);
      assert.equal((await call("GET", "/v2/turbo/config", coord)).body.config.vivo_popup, "dos_pasos");
    });
  } finally {
    await pool.query(`UPDATE public.turbo_config SET vivo_popup = $1, vivo_lista = $2 WHERE id = 1`, [antes.vivo_popup, antes.vivo_lista]);
  }
});

test("permisos: las rutas del chofer dan 403 a los que no son choferes y 401 sin sesión; el detalle, 403 al vendedor", { skip }, async () => {
  const chofer = await conRol("DRIVER", { ficha: true });
  const otros = { coordinador: await coordinador(), picker: await conRol("ADMIN"), vendedor: await conRol("SELLER") };
  const desvios = [];
  await withApp(async (call) => {
    for (const [method, path, body] of RUTAS_CHOFER) {
      const c = await call(method, path, chofer, body);
      if ([401, 403].includes(c.status)) desvios.push(`${method} ${path}: el chofer recibió ${c.status}`);
      for (const [quien, u] of Object.entries(otros)) {
        const r = await call(method, path, u, body);
        if (r.status !== 403) desvios.push(`${method} ${path}: ${quien} recibió ${r.status}`);
      }
      const anon = await call(method, path, undefined, body);
      if (anon.status !== 401) desvios.push(`${method} ${path}: sin sesión recibió ${anon.status}`);
    }
    const detalle = `/v2/turbo/dispatches/${NO_EXISTE}`;
    if ((await call("GET", detalle, otros.vendedor)).status !== 403) desvios.push(`GET ${detalle}: el vendedor no recibió 403`);
    if ((await call("GET", detalle, undefined)).status !== 401) desvios.push(`GET ${detalle}: sin sesión no recibió 401`);
  });
  assert.deepEqual(desvios, []);
});

test("permisos: los Turbos programados de la tienda los ve solo un vendedor (200); el resto, 403, y sin sesión, 401", { skip }, async () => {
  const vendedor = await conRol("SELLER");
  const otros = { coordinador: await coordinador(), chofer: await conRol("DRIVER", { ficha: true }) };
  await withApp(async (call) => {
    const v = await call("GET", "/v2/turbo/seller/scheduled", vendedor);
    assert.equal(v.status, 200);
    assert.ok(Array.isArray(v.body.turbos));
    for (const u of Object.values(otros)) assert.equal((await call("GET", "/v2/turbo/seller/scheduled", u)).status, 403);
    assert.equal((await call("GET", "/v2/turbo/seller/scheduled", undefined)).status, 401);
  });
});
