// Reconsulta de dirección a Mercado Libre (geoService.fetchMlAddress y
// applyMlAddress, por receiveService.prefetchGeo) contra un Mercado Libre
// FALSO (servidor HTTP local) y un Postgres REAL. Lo que se defiende:
// esperar a Mercado Libre no retiene una conexión del pool con una
// transacción abierta, y un Mercado Libre que no contesta no cuelga la
// recepción. prefetchGeo abre sus propias transacciones, así que estas
// pruebas confirman de verdad y limpian lo que crean al terminar.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

if (HAS_DB) {
  // validToken usa el pool de la aplicación.
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  // utils/push configura web-push al cargarse; claves de prueba, nunca se envía nada.
  const keys = require("web-push").generateVAPIDKeys();
  process.env.VAPID_EMAIL = process.env.VAPID_EMAIL || "mailto:test@example.com";
  process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || keys.privateKey;
}

const LARGA = `Corrientes 1234 ${"x".repeat(300)}`;
const fake = {
  hang: new Set(),   // envíos para los que Mercado Libre nunca contesta
  beforeReply: null, // lo que hace el ML falso antes de contestar
};

let server, pool, recv;
const created = { deliveries: [], users: [] };
const uniq = () => Math.floor(Math.random() * 1e9);

test.before(async () => {
  if (!HAS_DB) return;
  server = http.createServer(async (req, res) => {
    const m = new URL(req.url, "http://x").pathname.match(/^\/shipments\/(\d+)$/);
    if (!m) { res.writeHead(404); return res.end("{}"); }
    if (fake.hang.has(m[1])) return;
    try {
      if (fake.beforeReply) await fake.beforeReply();
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ message: err.message }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: Number(m[1]),
      receiver_address: { address_line: LARGA, zip_code: "1414", latitude: -34.59, longitude: -58.42 },
    }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  // geoService lee ML_BASE_URL al cargarse: antes del require.
  process.env.ML_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  ({ pool } = require("../config/database"));
  recv = require("../current/warehouse/receiveService");
});

test.after(async () => {
  if (!HAS_DB) return;
  // Primero se cortan los pedidos colgados: liberan lo que los esperaba.
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  try {
    await pool.query(`DELETE FROM public.delivery_status WHERE delivery_id = ANY($1::int[])`, [created.deliveries]);
    await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveries]);
    await pool.query(`DELETE FROM public.mercado_token WHERE user_id = ANY($1::bigint[])`, [created.users]);
  } finally {
    await pool.end();
  }
});

// Un envío de Mercado Libre pendiente de geolocalización (sin coordenadas),
// con el token del vendedor vigente.
async function envioPendiente() {
  const userId = 810000000 + uniq();
  const tracking = String(47000000000 + uniq());
  await pool.query(
    `INSERT INTO public.mercado_token (user_id, access_token, refresh_token, expires_at) VALUES ($1, 'tok', 'ref', $2)`,
    [userId, Math.floor(Date.now() / 1000) + 21600]
  );
  created.users.push(userId);
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (tracking, usuario_ml_id, direccion, codigo_postal, nombre_destinatario)
     VALUES ($1::bigint, $2, 'Protegida', '1414', 'Ana') RETURNING id::int AS id`,
    [tracking, userId]
  );
  const id = rows[0].id;
  created.deliveries.push(id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id, geo_status) VALUES ($1, 'pending')`, [id]);
  return { id, tracking };
}

const silenciado = async (fn) => {
  const orig = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = orig; }
};

test("ML que nunca contesta: con un tope de 300 ms, la reconsulta vuelve en menos de 1 s y el envío sigue pendiente", { skip, timeout: 10000 }, async () => {
  process.env.ML_ADDRESS_TIMEOUT_MS = "300";
  try {
    const e = await envioPendiente();
    fake.hang.add(e.tracking);

    const t0 = Date.now();
    const refreshGeo = await silenciado(() => recv.prefetchGeo(pool, e.id, { actor: "test" }));
    const ms = Date.now() - t0;

    assert.ok(ms < 1000, `tardó ${ms} ms`);
    assert.deepEqual(await refreshGeo(), { status: "pending", retried: false });
  } finally {
    delete process.env.ML_ADDRESS_TIMEOUT_MS;
  }
});

test("esperar a ML no retiene la conexión: con un pool de una sola, ML puede usar la base mientras tanto", { skip, timeout: 15000 }, async () => {
  const { Pool } = require("pg");
  const uno = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432),
    max: 1, connectionTimeoutMillis: 2000,
  });
  const e = await envioPendiente();
  let usóLaBase = false;
  fake.beforeReply = async () => { await uno.query("SELECT 1"); usóLaBase = true; };
  try {
    const refreshGeo = await silenciado(() => recv.prefetchGeo(uno, e.id, { actor: "test" }));

    assert.equal(usóLaBase, true, "mientras se esperaba a ML, la única conexión estaba libre");
    assert.deepEqual(await refreshGeo(), { status: "resolved", retried: true });
    const { rows } = await pool.query(
      `SELECT char_length(d.direccion) AS largo, d.delivery_latitude AS lat, ds.geo_status, ds.geo_source, ds.geo_resolved_by
         FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`, [e.id]);
    // address_line más largo que la columna: entra recortado, no rompe el UPDATE.
    assert.deepEqual(rows[0], { largo: 255, lat: -34.59, geo_status: "resolved", geo_source: "retry", geo_resolved_by: "test" });
  } finally {
    fake.beforeReply = null;
    await uno.end();
  }
});
