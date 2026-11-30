// GET /v2/routes/:id/plan/shape de punta a punta (10-nov): router real, permisos
// reales (allowRoles/requireAdminPermit), Postgres REAL y un Valhalla falso.
// El chofer obtiene el trazado de SU recorrido en el orden guardado; los
// endpoints del panel (/street/shape, /street/matrix) le siguen cerrados.
// Cada prueba corre en BEGIN … ROLLBACK.
//
// Se saltea sin TEST_PG_HOST:
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const svc = require("../current/routes/routeService");
const ops = require("../current/delivery/opsService");
const { createRouter } = require("../current/routes/routes");

// Valhalla falso: anota los puntos que le piden y contesta un tramo por par.
const valhallaCalls = [];
let valhallaMode = "ok";
const valhalla = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    valhallaCalls.push({ path: req.url, body });
    if (valhallaMode === "down") { res.writeHead(502); return res.end("bad gateway"); }
    const legs = (body.locations ?? []).slice(1).map((_, i) => ({ shape: `tramo${i}` }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ trip: { legs, summary: { length: legs.length * 1.5, time: legs.length * 90 } } }));
  });
});
test.before(async () => {
  await new Promise((r) => valhalla.listen(0, "127.0.0.1", r));
  process.env.VALHALLA_URL = `http://127.0.0.1:${valhalla.address().port}`;
});
test.after(() => { valhalla.close(); delete process.env.VALHALLA_URL; });
test.beforeEach(() => { valhallaCalls.length = 0; valhallaMode = "ok"; });

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
  } finally {
    try { await client.query("ROLLBACK"); } catch {}
    client.release();
  }
}

function txPool(client) {
  const inner = {
    query: (sql, params) => {
      const s = typeof sql === "string" ? sql.trim().toUpperCase() : "";
      if (s === "BEGIN") return client.query("SAVEPOINT shape_tx");
      if (s === "COMMIT") return client.query("RELEASE SAVEPOINT shape_tx");
      if (s === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT shape_tx");
      return client.query(sql, params);
    },
    release: () => {},
  };
  return { query: (sql, params) => client.query(sql, params), connect: async () => inner };
}

let seq = 0;
const tag = () => `${Date.now().toString(36)}s${(seq++).toString(36)}`;

async function mkDriver(db) {
  const u = tag();
  const user = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [`shape_${u}`, `shape_${u}@test.local`]
  )).rows[0].id;
  const driver = (await db.query(`INSERT INTO public.driver_data (user_id, active) VALUES ($1, true) RETURNING id::int AS id`, [user])).rows[0].id;
  return { id: driver, user_id: user, username: `shape_${u}` };
}

// Reparto cargado del chofer, con una parada por envío y cada envío con su ubicación.
async function reparto(db, driver, coords) {
  const warehouse = (await db.query(`SELECT id::int AS id FROM public.warehouses WHERE active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0].id;
  const store = (await db.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, active) VALUES ($1, 'Calle 1', true) RETURNING id::int AS id`, [`Tienda shape ${tag()}`]
  )).rows[0].id;
  const ids = [];
  for (const c of coords) {
    const id = (await db.query(
      `INSERT INTO public.deliveries (store_id, nombre_destinatario, direccion, codigo_postal, delivery_latitude, delivery_longitude, tracking)
       VALUES ($1, 'Comprador', 'Calle Falsa 123', '1425', $2, $3, $4) RETURNING id::int AS id`,
      [store, c ? c.lat : null, c ? c.lng : null, 92000000000 + Math.floor(Math.random() * 1e9)]
    )).rows[0].id;
    await db.query(`INSERT INTO public.delivery_status (delivery_id, status, ops_status) VALUES ($1, 'Entered', 'ENTERED')`, [id]);
    await ops.transition(db, id, "ARRIVED_WAREHOUSE", { source: "scanner", warehouseId: warehouse });
    ids.push(id);
  }
  const route = await svc.createRoute(db, { type: "DELIVERY", scheduled_date: "2026-09-07", created_by: "prueba", warehouse_id: warehouse });
  await svc.assignDriver(db, route.id, driver.id);
  for (const id of ids) await svc.addStop(db, route.id, { type: "DELIVERY", delivery_ids: [id] });
  await svc.setExpectedCount(db, route.id, ids.length);
  await svc.confirmLoad(db, route.id, ids.length, { driverId: driver.id });
  const stops = (await svc.getRoute(db, route.id)).stops.map((s) => s.id);
  return { routeId: route.id, stops };
}

// El router real con el usuario del token ya puesto (verifyToken lo hace en index.js).
async function as(db, user, fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: user.user_id, username: user.username, rol: "DRIVER", active: true }; next(); });
  app.use("/v2/routes", createRouter({ pool: txPool(db) }));
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}/v2/routes`;
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json() };
  };
  try { return await fn(call); } finally { server.close(); }
}

const A = { lat: -34.60, lng: -58.40 }, B = { lat: -34.61, lng: -58.41 }, C = { lat: -34.62, lng: -58.42 };

test("el chofer obtiene el trazado de su recorrido, en el orden guardado y con precisión 6", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const r = await reparto(db, d, [A, B, C]);
    await as(db, d, async (call) => {
      const s = await call("GET", `/${r.routeId}/plan/shape`);
      assert.equal(s.status, 200, JSON.stringify(s.json));
      assert.deepEqual(s.json.stop_ids, r.stops);
      assert.deepEqual(s.json.shapes, ["tramo0", "tramo1"]);
      assert.equal(s.json.precision, 6);
      assert.equal(s.json.km, 3);
      assert.equal(s.json.seconds, 180);
      assert.deepEqual(s.json.missing_stop_ids, []);
      assert.deepEqual(valhallaCalls[0].body.locations.map((l) => [l.lat, l.lon]), [[A.lat, A.lng], [B.lat, B.lng], [C.lat, C.lng]]);
    });
  })
);

test("no puede pedir el trazado de un recorrido ajeno; /street/shape y /street/matrix siguen cerrados para el chofer", { skip }, () =>
  tx(async (db) => {
    const owner = await mkDriver(db);
    const other = await mkDriver(db);
    const r = await reparto(db, owner, [A, B]);
    await as(db, other, async (call) => {
      const s = await call("GET", `/${r.routeId}/plan/shape`);
      assert.equal(s.status, 403);
      for (const path of ["/street/shape", "/street/matrix"]) {
        const adm = await call("POST", path, { points: [A, B] });
        assert.equal(adm.status, 403, `${path} sigue siendo del panel`);
      }
    });
    assert.equal(valhallaCalls.length, 0, "nada llegó a Valhalla");
  })
);

test("el trazado sigue al orden guardado: cambiar el orden y volver a pedirlo; un orden viejo da 409 ROUTE_CHANGED", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const r = await reparto(db, d, [A, B, C]);
    await as(db, d, async (call) => {
      const nuevo = [r.stops[2], r.stops[0], r.stops[1]];
      const saved = await call("PUT", `/${r.routeId}/stops/driver-order`, { stop_ids: nuevo, expected_stop_ids: r.stops });
      assert.equal(saved.status, 200, JSON.stringify(saved.json));
      assert.deepEqual(saved.json.route.stops.map((s) => s.id), nuevo, "quedó guardado");
      const stale = await call("PUT", `/${r.routeId}/stops/driver-order`, { stop_ids: r.stops, expected_stop_ids: r.stops });
      assert.equal(stale.status, 409);
      assert.equal(stale.json.code, "ROUTE_CHANGED");
      valhallaCalls.length = 0;
      const s = await call("GET", `/${r.routeId}/plan/shape`);
      assert.deepEqual(s.json.stop_ids, nuevo);
      assert.deepEqual(valhallaCalls[0].body.locations.map((l) => [l.lat, l.lon]), [[C.lat, C.lng], [A.lat, A.lng], [B.lat, B.lng]]);
    });
  })
);

test("sin ubicación suficiente → 422 con las paradas que faltan; Valhalla caído → 503 ROUTING_UNAVAILABLE", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const poca = await reparto(db, d, [A, null]);
    const r = await reparto(db, d, [A, B]);
    await as(db, d, async (call) => {
      const s = await call("GET", `/${poca.routeId}/plan/shape`);
      assert.equal(s.status, 422);
      assert.equal(s.json.code, "NOTHING_TO_ROUTE");
      assert.deepEqual(s.json.stop_ids, [poca.stops[1]]);
      valhallaMode = "down";
      const down = await call("GET", `/${r.routeId}/plan/shape`);
      assert.equal(down.status, 503);
      assert.equal(down.json.code, "ROUTING_UNAVAILABLE");
    });
  })
);

test("un recorrido largo (120 paradas) se pide en tramos de 50 que comparten la unión", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const coords = Array.from({ length: 120 }, (_, i) => ({ lat: -34.60 - i * 0.0005, lng: -58.40 }));
    const r = await reparto(db, d, coords);
    await as(db, d, async (call) => {
      const s = await call("GET", `/${r.routeId}/plan/shape`);
      assert.equal(s.status, 200, JSON.stringify(s.json));
      assert.equal(valhallaCalls.length, 3);
      assert.deepEqual(valhallaCalls.map((c) => c.body.locations.length), [50, 50, 22]);
      assert.equal(s.json.shapes.length, 119, "un tramo por par de paradas consecutivas");
      assert.equal(s.json.stop_ids.length, 120);
    });
  })
);

/* ---------- POST /:id/plan/shape-preview: el orden propuesto o manual, sin guardarlo ---------- */

const orderOf = async (db, routeId) => (await db.query(`SELECT id::int AS id FROM public.route_stops WHERE route_id = $1 ORDER BY sequence`, [routeId])).rows.map((x) => x.id);

test("vista previa: dibuja el orden pedido (original, optimizado o manual) y no guarda nada", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const r = await reparto(db, d, [A, B, C]);
    await as(db, d, async (call) => {
      for (const order of [r.stops, [r.stops[2], r.stops[1], r.stops[0]], [r.stops[1], r.stops[0], r.stops[2]]]) {
        valhallaCalls.length = 0;
        const s = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: order });
        assert.equal(s.status, 200, JSON.stringify(s.json));
        assert.deepEqual(s.json.stop_ids, order);
        assert.deepEqual(Object.keys(s.json).sort(), ["km", "missing_stop_ids", "ok", "precision", "route_id", "seconds", "shapes", "stop_ids"], "el mismo contrato que /plan/shape");
        const pos = { [r.stops[0]]: A, [r.stops[1]]: B, [r.stops[2]]: C };
        assert.deepEqual(valhallaCalls[0].body.locations.map((l) => [l.lat, l.lon]), order.map((id) => [pos[id].lat, pos[id].lng]));
      }
      // Confirmar después guarda el orden manual; la vista previa no lo había guardado.
      const manual = [r.stops[1], r.stops[0], r.stops[2]];
      assert.deepEqual(await orderOf(db, r.routeId), r.stops, "la vista previa no persiste");
      const saved = await call("PUT", `/${r.routeId}/stops/driver-order`, { stop_ids: manual, expected_stop_ids: r.stops });
      assert.equal(saved.status, 200);
      const g = await call("GET", `/${r.routeId}/plan/shape`);
      assert.deepEqual(g.json.stop_ids, manual, "el trazado guardado es el confirmado");
    });
  })
);

test("vista previa: ajeno 403; repetidas 400; faltantes o de otro recorrido 409 ROUTE_CHANGED; coordenadas del cliente se ignoran", { skip }, () =>
  tx(async (db) => {
    const owner = await mkDriver(db);
    const other = await mkDriver(db);
    const r = await reparto(db, owner, [A, B, C]);
    const otra = await reparto(db, owner, [A, B]);
    await as(db, other, async (call) => {
      const s = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: r.stops });
      assert.equal(s.status, 403);
    });
    await as(db, owner, async (call) => {
      const dup = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: [r.stops[0], r.stops[0], r.stops[1]] });
      assert.equal(dup.status, 400);
      const sinLista = await call("POST", `/${r.routeId}/plan/shape-preview`, {});
      assert.equal(sinLista.status, 400);
      const falta = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: r.stops.slice(0, 2) });
      assert.equal(falta.status, 409);
      assert.equal(falta.json.code, "ROUTE_CHANGED");
      const ajena = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: [r.stops[0], r.stops[1], otra.stops[0]] });
      assert.equal(ajena.status, 409);
      assert.equal(ajena.json.code, "ROUTE_CHANGED");
      assert.equal(valhallaCalls.length, 0, "nada inválido llega a Valhalla");
      const conCoords = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: r.stops, points: [{ lat: 1, lng: 1 }], locations: [{ lat: 1, lon: 1 }] });
      assert.equal(conCoords.status, 200);
      assert.deepEqual(valhallaCalls[0].body.locations.map((l) => [l.lat, l.lon]), [[A.lat, A.lng], [B.lat, B.lng], [C.lat, C.lng]]);
    });
  })
);

test("vista previa: el coordinador cambió el recorrido → 409 ROUTE_CHANGED; Valhalla caído → 503; sin ubicación → 422", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const r = await reparto(db, d, [A, B, C]);
    const poca = await reparto(db, d, [A, null]);
    await as(db, d, async (call) => {
      const [extra] = (await reparto(db, d, [C])).stops;
      await db.query(`UPDATE public.route_stops SET route_id = $1, sequence = 99 WHERE id = $2`, [r.routeId, extra]);
      const changed = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: r.stops });
      assert.equal(changed.status, 409);
      assert.equal(changed.json.code, "ROUTE_CHANGED");
      valhallaMode = "down";
      const down = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: [...r.stops, extra] });
      assert.equal(down.status, 503);
      assert.equal(down.json.code, "ROUTING_UNAVAILABLE");
      valhallaMode = "ok";
      const s = await call("POST", `/${poca.routeId}/plan/shape-preview`, { stop_ids: poca.stops });
      assert.equal(s.status, 422);
      assert.equal(s.json.code, "NOTHING_TO_ROUTE");
    });
  })
);

test("vista previa de un recorrido largo (120 paradas) en orden invertido: tramos de 50", { skip }, () =>
  tx(async (db) => {
    const d = await mkDriver(db);
    const coords = Array.from({ length: 120 }, (_, i) => ({ lat: -34.60 - i * 0.0005, lng: -58.40 }));
    const r = await reparto(db, d, coords);
    await as(db, d, async (call) => {
      const order = [...r.stops].reverse();
      const s = await call("POST", `/${r.routeId}/plan/shape-preview`, { stop_ids: order });
      assert.equal(s.status, 200, JSON.stringify(s.json));
      assert.deepEqual(s.json.stop_ids, order);
      assert.deepEqual(valhallaCalls.map((c) => c.body.locations.length), [50, 50, 22]);
      assert.equal(valhallaCalls[0].body.locations[0].lat, coords[119].lat);
    });
  })
);
