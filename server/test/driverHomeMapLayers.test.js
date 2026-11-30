// Domicilio del chofer (/v2/driver-home) y capas del mapa (/v2/ops/map-layers):
// validación, quién puede leer y escribir, y el estado de cada parada. Sin
// base real: pool falso que contesta según la consulta.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const homeSvc = require("../current/driver/homeService");
const { createRouter: homeRouter } = require("../current/driver/home");
const layers = require("../current/ops/mapLayersService");
const { createRouter: dayRouter } = require("../current/ops/day");

function fakePool(over = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (/FROM public.driver_data WHERE user_id/.test(sql)) return { rows: over.noDriver ? [] : [{ id: 12 }] };
      if (/UPDATE public.driver_data/.test(sql)) {
        return { rows: params[4] === 404 ? [] : [{ driver_id: params[4], address: params[0], latitude: params[1], longitude: params[2], updated_by: params[3] }] };
      }
      if (/FROM public.driver_data dd WHERE dd.id/.test(sql)) return { rows: params[0] === 404 ? [] : [{ driver_id: params[0], address: "Av. Rivadavia 5000", latitude: -34.6, longitude: -58.43 }] };
      if (/home_latitude IS NOT NULL/.test(sql)) return { rows: [{ driver_id: 12, address: "Av. Rivadavia 5000", latitude: -34.6, longitude: -58.43, username: "chofer1" }] };
      if (/FROM public.store_data/.test(sql)) return { rows: [{ id: 1, name: "Tienda", latitude: -34.5, longitude: -58.4 }] };
      if (/FROM public.warehouses/.test(sql)) return { rows: [{ id: 2, name: "Depósito", type: "CROSSDOCK", latitude: -34.7, longitude: -58.5 }] };
      if (/FROM public.zones z/.test(sql)) return { rows: [{ id: 3, name: "Oeste", rings: [[[-34.6, -58.6], [-34.7, -58.6], [-34.7, -58.7]]] }] };
      if (/FROM public.routes r/.test(sql)) {
        return { rows: [
          { id: 10, type: "PICKUP", status: "PENDING", problems: 0 },
          { id: 11, type: "DELIVERY", status: "DONE", problems: 0 },
          { id: 12, type: "DELIVERY", status: "DONE", problems: 1 },
          { id: 13, type: "DELIVERY", status: "SKIPPED", problems: 0 },
        ] };
      }
      return { rows: [] };
    },
  };
}

async function withApp(mount, fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-rol"]) req.user = { id: 5, username: "pepe", rol: req.headers["x-rol"] };
    next();
  });
  mount(app);
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

const guard = (header) => (req, res, next) => (req.headers[header] ? next() : res.status(403).json({ ok: false }));
// Los permisos de /v2/ops (db_access, warehouse_access) se prueban contra una
// base real en gps-ops-permits-db.integration.test.js; acá dejan pasar.
const libre = (_req, _res, next) => next();
const opsGuards = { adminGuard: libre, historyGuard: libre };
const json = (method, body, headers) => ({ method, headers: { "Content-Type": "application/json", ...headers }, body: body && JSON.stringify(body) });

test("domicilio: validación", () => {
  assert.throws(() => homeSvc.parseHome({ address: "ab", latitude: -34.6, longitude: -58.4 }), /Escribí la dirección/);
  assert.throws(() => homeSvc.parseHome({ address: "Corrientes 1234" }), /ubicar el domicilio/);
  assert.throws(() => homeSvc.parseHome({ address: "Corrientes 1234", latitude: 40.4, longitude: -3.7 }), /fuera de Argentina/);
  assert.deepEqual(homeSvc.parseHome({ address: "  Corrientes 1234 ", latitude: "-34.6", longitude: "-58.4" }), { address: "Corrientes 1234", latitude: -34.6, longitude: -58.4 });
  assert.deepEqual(homeSvc.parseHome({ address: null }), { address: null, latitude: null, longitude: null });
});

test("domicilio: el chofer lee y guarda el suyo; sin ficha, 403", async () => {
  const pool = fakePool();
  const mount = (app) => app.use("/h", homeRouter({ pool, readGuard: guard("x-read"), writeGuard: guard("x-write"), searchAddress: async () => [] }));
  await withApp(mount, async (base) => {
    const d = { "x-rol": "DRIVER" };
    const got = await (await fetch(`${base}/h/me`, { headers: d })).json();
    assert.equal(got.home.address, "Av. Rivadavia 5000");
    const put = await fetch(`${base}/h/me`, json("PUT", { address: "Av. Rivadavia 5000", latitude: -34.6, longitude: -58.43 }, d));
    assert.equal(put.status, 200);
    const upd = pool.calls.find((c) => /UPDATE/.test(c.sql));
    assert.deepEqual(upd.params, ["Av. Rivadavia 5000", -34.6, -58.43, "pepe", 12]);
    assert.equal((await fetch(`${base}/h/me`, json("PUT", { address: "x" }, d))).status, 400);
    // Un admin no usa /me.
    assert.equal((await fetch(`${base}/h/me`, { headers: { "x-rol": "ADMIN" } })).status, 403);
  });
  await withApp((app) => app.use("/h", homeRouter({ pool: fakePool({ noDriver: true }), readGuard: guard("x-read"), writeGuard: guard("x-write") })), async (base) => {
    assert.equal((await fetch(`${base}/h/me`, { headers: { "x-rol": "DRIVER" } })).status, 403);
  });
});

test("domicilio: los admins con permiso leen todos y corrigen uno; los demás no", async () => {
  const pool = fakePool();
  const mount = (app) => app.use("/h", homeRouter({ pool, readGuard: guard("x-read"), writeGuard: guard("x-write"), searchAddress: async () => [] }));
  await withApp(mount, async (base) => {
    assert.equal((await fetch(`${base}/h`, { headers: { "x-rol": "ADMIN" } })).status, 403);
    assert.equal((await fetch(`${base}/h`, { headers: { "x-rol": "DRIVER" } })).status, 403);
    const list = await (await fetch(`${base}/h`, { headers: { "x-rol": "ADMIN", "x-read": "1" } })).json();
    assert.equal(list.homes.length, 1);
    assert.equal((await fetch(`${base}/h/12`, { headers: { "x-rol": "ADMIN", "x-read": "1" } })).status, 200);
    assert.equal((await fetch(`${base}/h/404`, { headers: { "x-rol": "ADMIN", "x-read": "1" } })).status, 404);

    const body = { address: "Mitre 100", latitude: -34.65, longitude: -58.6 };
    assert.equal((await fetch(`${base}/h/12`, json("PUT", body, { "x-rol": "ADMIN", "x-read": "1" }))).status, 403);
    assert.equal((await fetch(`${base}/h/12`, json("PUT", body, { "x-rol": "ADMIN", "x-write": "1" }))).status, 200);
    assert.equal((await fetch(`${base}/h/12`, json("PUT", { address: null }, { "x-rol": "ADMIN", "x-write": "1" }))).status, 200);
    const borrado = pool.calls.filter((c) => /UPDATE/.test(c.sql)).pop();
    assert.deepEqual(borrado.params.slice(0, 3), [null, null, null]);
  });
});

test("domicilio: el buscador de direcciones lo usan chofer y admin, sin datos del proveedor", async () => {
  const searchAddress = async (q) => [{ latitude: -34.6, longitude: -58.4, displayName: `${q.direccion}, CABA`, address: q.direccion, locality: "CABA", province: "CABA", confidence: "high", providerMetadata: { placeId: 1 } }];
  await withApp((app) => app.use("/h", homeRouter({ pool: fakePool(), readGuard: guard("x"), writeGuard: guard("x"), searchAddress })), async (base) => {
    const r = await (await fetch(`${base}/h/geo/search?direccion=Corrientes%201234`, { headers: { "x-rol": "DRIVER" } })).json();
    assert.equal(r.candidates[0].displayName, "Corrientes 1234, CABA");
    assert.equal(r.candidates[0].providerMetadata, undefined);
    assert.equal((await fetch(`${base}/h/geo/search?direccion=x`, { headers: { "x-rol": "SELLER" } })).status, 403);
  });
});

test("capas: estado de cada parada", () => {
  assert.equal(layers.stopState({ status: "PENDING", problems: 0 }), "PENDING");
  assert.equal(layers.stopState({ status: "ARRIVED", problems: 0 }), "PENDING");
  assert.equal(layers.stopState({ status: "DONE", problems: 0 }), "DONE");
  assert.equal(layers.stopState({ status: "DONE", problems: 2 }), "PROBLEM");
  assert.equal(layers.stopState({ status: "SKIPPED", problems: 0 }), "PROBLEM");
});

test("capas: GET /v2/ops/map-layers trae todo de una vez, solo para admins", async () => {
  const pool = fakePool();
  await withApp((app) => app.use("/ops", dayRouter({ pool, ...opsGuards })), async (base) => {
    const r = await (await fetch(`${base}/ops/map-layers?date=2026-10-23`, { headers: { "x-rol": "ADMIN" } })).json();
    assert.equal(r.ok, true);
    assert.equal(r.date, "2026-10-23");
    assert.equal(r.stores.length, 1);
    assert.equal(r.warehouses.length, 1);
    assert.equal(r.zones[0].rings.length, 1);
    assert.deepEqual(r.stops.map((s) => s.state), ["PENDING", "DONE", "PROBLEM", "PROBLEM"]);
    const q = pool.calls.find((c) => /FROM public.routes r/.test(c.sql));
    assert.equal(q.params[0], "2026-10-23");
    assert.match(q.sql, /status <> 'CANCELLED'/);

    assert.equal((await fetch(`${base}/ops/map-layers?date=23-10-2026`, { headers: { "x-rol": "ADMIN" } })).status, 400);
    assert.equal((await fetch(`${base}/ops/map-layers`, { headers: { "x-rol": "DRIVER" } })).status, 403);
  });
});

test("capas: una fecha que no existe (2026-02-31) es 400 sin llegar a la base", async () => {
  const pool = fakePool();
  await withApp((app) => app.use("/ops", dayRouter({ pool, ...opsGuards })), async (base) => {
    for (const bad of ["2026-02-31", "2026-13-01"]) {
      const res = await fetch(`${base}/ops/map-layers?date=${bad}`, { headers: { "x-rol": "ADMIN" } });
      assert.equal(res.status, 400, bad);
      assert.match((await res.json()).error, /fecha inválida/);
      assert.equal((await fetch(`${base}/ops/day?date=${bad}`, { headers: { "x-rol": "ADMIN" } })).status, 400, `/day ${bad}`);
    }
    assert.equal(pool.calls.length, 0);
  });
});

test("capas: un error de la base es 500 sin el texto de Postgres", async () => {
  const pool = { async query() { throw Object.assign(new Error('relation "public.zones" does not exist'), { code: "42P01" }); } };
  const orig = console.error;
  console.error = () => {};
  try {
    await withApp((app) => app.use("/ops", dayRouter({ pool, ...opsGuards })), async (base) => {
      for (const path of ["map-layers?date=2026-10-23", "day?date=2026-10-23", "deliveries/5/history"]) {
        const res = await fetch(`${base}/ops/${path}`, { headers: { "x-rol": "ADMIN" } });
        assert.equal(res.status, 500, path);
        const body = await res.json();
        assert.equal(body.error, "Error en el servidor", path);
        assert.doesNotMatch(JSON.stringify(body), /relation|public\./);
      }
      assert.equal((await fetch(`${base}/ops/deliveries/abc/history`, { headers: { "x-rol": "ADMIN" } })).status, 400);
    });
  } finally {
    console.error = orig;
  }
});

test("capas: sin ?date= es hoy en Buenos Aires, no la fecha del proceso", async () => {
  const claims = require("../current/routes/claimService");
  // 23-oct 22:30 en Buenos Aires = 24-oct 01:30 UTC.
  assert.equal(claims.todayAr(new Date("2026-10-24T01:30:00Z")), "2026-10-23");
  const pool = fakePool();
  await withApp((app) => app.use("/ops", dayRouter({ pool, ...opsGuards, today: () => claims.todayAr(new Date("2026-10-24T01:30:00Z")) })), async (base) => {
    const r = await (await fetch(`${base}/ops/map-layers`, { headers: { "x-rol": "ADMIN" } })).json();
    assert.equal(r.date, "2026-10-23");
  });
  // El router por defecto usa todayAr (no getTimezoneOffset del proceso).
  const src = require("node:fs").readFileSync(require.resolve("../current/ops/day"), "utf8");
  assert.doesNotMatch(src, /getTimezoneOffset/);
});

test("domicilio: «calle y número, localidad» se separa en la última coma si no llega localidad", () => {
  const split = homeSvc.splitAddressQuery;
  assert.deepEqual(split("Mitre 100, Haedo"), { direccion: "Mitre 100", localidad: "Haedo" });
  assert.deepEqual(split("Av. Rivadavia 5000, Caballito, CABA"), { direccion: "Av. Rivadavia 5000, Caballito", localidad: "CABA" });
  assert.deepEqual(split("Mitre 100, Haedo,  "), { direccion: "Mitre 100", localidad: "Haedo" });
  // Sin letras de un lado no es una localidad: viaja entero, como antes.
  assert.deepEqual(split("San Martín, 1250"), { direccion: "San Martín, 1250", localidad: "" });
  assert.deepEqual(split("Corrientes 1234"), { direccion: "Corrientes 1234", localidad: "" });
  // Si la app ya la mandó aparte, no se toca nada.
  assert.deepEqual(split("Mitre 100", "Haedo"), { direccion: "Mitre 100", localidad: "Haedo" });
  assert.deepEqual(split("Mitre 100, Haedo", "Morón"), { direccion: "Mitre 100, Haedo", localidad: "Morón" });
});

test("domicilio: el buscador manda calle y localidad por separado y tiene tope por usuario", async () => {
  const asked = [];
  const searchAddress = async (q) => { asked.push(q); return []; };
  const http = require("../utils/http");
  const searchLimit = http.perUserLimit({ max: 2, windowMs: 60000 });
  await withApp((app) => app.use("/h", homeRouter({ pool: fakePool(), readGuard: guard("x"), writeGuard: guard("x"), searchAddress, searchLimit })), async (base) => {
    const d = { "x-rol": "DRIVER" };
    assert.equal((await fetch(`${base}/h/geo/search?direccion=${encodeURIComponent("Mitre 100, Haedo")}`, { headers: d })).status, 200);
    assert.deepEqual(asked[0], { direccion: "Mitre 100", localidad: "Haedo", codigoPostal: undefined });
    assert.equal((await fetch(`${base}/h/geo/search?direccion=Mitre%20100&localidad=Haedo`, { headers: d })).status, 200);
    const third = await fetch(`${base}/h/geo/search?direccion=Mitre%20100`, { headers: d });
    assert.equal(third.status, 429);
    assert.equal(asked.length, 2, "la tercera no gasta cuota de LocationIQ");
  });
  // El router de verdad trae su propio tope.
  assert.ok(require("../current/driver/home").SEARCH_MAX > 0);
});
