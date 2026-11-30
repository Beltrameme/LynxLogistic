// Poller + cliente de Mercado Libre contra un Mercado Libre FALSO (servidor
// HTTP local) y un Postgres REAL. A diferencia de las otras pruebas de
// integración, estas confirman de verdad (usan el pool de la aplicación) y
// limpian lo que crean al terminar.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

if (HAS_DB) {
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  // Una zona distinta de la de la base: el cursor no puede depender de ella.
  process.env.TZ = "Asia/Kolkata";
  // utils/push configura web-push al cargarse; claves de prueba, nunca se envía nada.
  const keys = require("web-push").generateVAPIDKeys();
  process.env.VAPID_EMAIL = process.env.VAPID_EMAIL || "mailto:test@example.com";
  process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || keys.privateKey;
}

const fake = {
  orders: new Map(),       // seller -> [orden]
  ordersStatus: new Map(), // seller -> status HTTP forzado
  shipments: new Map(),    // id -> shipment
  shipmentStatus: new Map(), // id -> status HTTP forzado
  searchRequests: [],
  refreshCalls: 0,
};

let server, pool, ml, poller;
const created = { accounts: [], stores: [] };

const uniq = () => Math.floor(Math.random() * 1e9);
const shipId = () => 46000000000 + uniq();

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

test.before(async () => {
  if (!HAS_DB) return;
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const n = ++fake.refreshCalls;
      await new Promise((r) => setTimeout(r, 80));
      return json(res, 200, { access_token: `new_${n}`, refresh_token: `ref_${n}`, expires_in: 21600 });
    }
    if (url.pathname === "/orders/search") {
      const seller = url.searchParams.get("seller");
      fake.searchRequests.push(Object.fromEntries(url.searchParams));
      if (fake.ordersStatus.has(seller)) return json(res, fake.ordersStatus.get(seller), { message: "forced" });
      const all = fake.orders.get(seller) ?? [];
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 50);
      return json(res, 200, { results: all.slice(offset, offset + limit), paging: { total: all.length, offset, limit } });
    }
    const m = url.pathname.match(/^\/shipments\/(\d+)$/);
    if (m) {
      if (fake.shipmentStatus.has(m[1])) return json(res, fake.shipmentStatus.get(m[1]), { message: "forced" });
      const s = fake.shipments.get(m[1]);
      return s ? json(res, 200, s) : json(res, 404, { message: "not found" });
    }
    json(res, 404, { message: "?" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.ML_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  ({ pool } = require("../config/database"));
  ml = require("../utils/mercadolibre");
  poller = require("../utils/poller");
});

test.after(async () => {
  if (!HAS_DB) return;
  try {
    if (created.accounts.length) {
      await pool.query(`DELETE FROM public.deliveries WHERE account_id = ANY($1::int[])`, [created.accounts]);
      await pool.query(`DELETE FROM public.delivery_external_refs WHERE delivery_id NOT IN (SELECT id FROM public.deliveries)`);
      await pool.query(`DELETE FROM public.mercado_token WHERE account_id = ANY($1::int[])`, [created.accounts]);
      await pool.query(`DELETE FROM public.store_has_accounts WHERE account_id = ANY($1::int[])`, [created.accounts]);
      await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accounts]);
    }
    if (created.stores.length) await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.stores]);
  } finally {
    await pool.end();
    await new Promise((r) => server.close(r));
  }
});

// Vendedor con cuenta, tienda y token (vigente salvo que se pida lo contrario).
async function seller({ expired = false, cursorAgoMs = 3600000 } = {}) {
  const userId = 800000000 + uniq();
  const store = (await pool.query(`INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id::int AS id`, [`ML Test ${userId}`])).rows[0].id;
  const acc = (await pool.query(
    `INSERT INTO public.account_data (provider, display_name, auto_entry, active, ml_user_id) VALUES ('Mercadolibre', $1, TRUE, TRUE, $2) RETURNING id::int AS id`,
    [`ML Test ${userId}`, userId])).rows[0].id;
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1, $2)`, [store, acc]);
  const exp = Math.floor(Date.now() / 1000) + (expired ? -100 : 21600);
  await pool.query(`INSERT INTO public.mercado_token (account_id, user_id, access_token, refresh_token, expires_at) VALUES ($1, $2, 'tok', 'ref', $3)`, [acc, userId, exp]);
  await ml.commitPollCursor(acc, new Date(Date.now() - cursorAgoMs));
  created.accounts.push(acc);
  created.stores.push(store);
  return { userId, acc, store };
}

const cursorMs = async (acc) =>
  Number((await pool.query(
    `SELECT EXTRACT(EPOCH FROM (last_polled AT TIME ZONE current_setting('TimeZone'))) * 1000 AS ms FROM public.account_data WHERE id = $1`, [acc])).rows[0].ms);

function shipment(id, over = {}) {
  return {
    id, order_id: id + 1, logistic_type: "self_service", status: "ready_to_ship", date_created: new Date().toISOString(), tags: [],
    receiver_address: { receiver_name: "Ana", address_line: "Corrientes 1234", zip_code: "1414", latitude: -34.59, longitude: -58.42, municipality: { name: "CABA" }, city: { name: "Buenos Aires" }, comment: null },
    substatus_history: [], status_history: [], ...over,
  };
}
const order = (shippingId, at) => ({ id: shippingId + 7, date_created: new Date(at).toISOString(), shipping: { id: shippingId } });
const deliveriesOf = async (store) => (await pool.query(`SELECT tracking::text AS tr FROM public.deliveries WHERE store_id = $1 ORDER BY id`, [store])).rows.map((r) => r.tr);

test("account_data.last_polled tiene zona horaria (TIMESTAMPTZ)", { skip }, async () => {
  const { rows } = await pool.query(
    `SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'account_data' AND column_name = 'last_polled'`);
  assert.equal(rows[0].data_type, "timestamp with time zone");
});

test("syncClient trae todas las páginas (antes solo las primeras 50), de la más vieja a la más nueva", { skip }, async () => {
  const s = await seller();
  const now = Date.now();
  fake.orders.set(String(s.userId), Array.from({ length: 120 }, (_, i) => order(shipId(), now - 600000 + i * 1000)));
  fake.searchRequests.length = 0;
  const r = await ml.syncClient(s.userId);
  assert.equal(r.data.length, 120);
  assert.deepEqual(fake.searchRequests.map((q) => q.offset), ["0", "50", "100"]);
  assert.equal(fake.searchRequests[0].sort, "date_asc");
  assert.equal(r.truncated, false);
});

test("syncClient: un error de Mercado Libre ya no se lee como una lista vacía", { skip }, async () => {
  const s = await seller();
  fake.ordersStatus.set(String(s.userId), 401);
  await assert.rejects(ml.syncClient(s.userId), (e) => e.upstreamStatus === 401 && e.statusCode === 502);
});

test("el cursor se lee y se escribe como instante real aunque Node tenga otra zona horaria", { skip }, async () => {
  const s = await seller();
  const at = new Date(Date.now() - 2 * 3600000);
  await ml.commitPollCursor(s.acc, at);
  fake.orders.set(String(s.userId), []);
  const now = new Date();
  const r = await ml.syncClient(s.userId, { now });
  const esperado = at.getTime() - 10 * 60000;
  assert.ok(Math.abs(r.from.getTime() - esperado) < 1000, `desvío de ${(r.from.getTime() - esperado) / 3600000} h`);
  assert.equal(r.polledUntil.getTime(), now.getTime(), "hasta el instante en que se pidió, no hasta que termine el ciclo");
});

test("saveDelivery: una dirección protegida incompleta ya no pierde el envío", { skip }, async () => {
  const s = await seller();
  const id = shipId();
  fake.shipments.set(String(id), shipment(id, { receiver_address: { receiver_name: "Ana", address_line: "Corrientes 1234" }, substatus_history: null, tags: undefined }));
  const r = await ml.saveDelivery(s.userId, id, "poller");
  assert.equal(r.success, true);
  const { rows } = await pool.query(`SELECT localidad, provincia, store_id::int AS store FROM public.deliveries WHERE id = $1`, [r.delivery]);
  assert.deepEqual(rows[0], { localidad: null, provincia: null, store: s.store });
});

test("saveDelivery: un error de ML no se interpreta como un envío", { skip }, async () => {
  const s = await seller();
  const id = shipId();
  fake.shipmentStatus.set(String(id), 403);
  await assert.rejects(ml.saveDelivery(s.userId, id, "poller"), (e) => e.upstreamStatus === 403);
  assert.deepEqual(await deliveriesOf(s.store), []);
});

test("saveDelivery: lo que ya entró por LightData (referencia, sin tracking) no se duplica", { skip }, async () => {
  const s = await seller();
  const id = shipId();
  const d = (await pool.query(`INSERT INTO public.deliveries (store_id, account_id, tipo_envio, origen) VALUES ($1, $2, 'flex', 'LightData') RETURNING id::int AS id`, [s.store, s.acc])).rows[0].id;
  await pool.query(`INSERT INTO public.delivery_external_refs (delivery_id, provider, external_id) VALUES ($1, 'mercadolibre', $2)`, [d, String(id)]);
  fake.shipments.set(String(id), shipment(id));
  const r = await ml.saveDelivery(s.userId, id, "poller");
  assert.deepEqual([r.skipped, r.reason, r.delivery], [true, "duplicate tracking", d]);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM public.deliveries WHERE store_id = $1`, [s.store])).rows[0].n, 1);
});

test("saveDelivery: el mismo envío pedido a la vez por varios caminos se crea una sola vez", { skip }, async () => {
  const s = await seller();
  const id = shipId();
  fake.shipments.set(String(id), shipment(id));
  const out = await Promise.allSettled([1, 2, 3, 4].map(() => ml.saveDelivery(s.userId, id, "poller")));
  assert.equal(out.filter((o) => o.status === "fulfilled" && o.value.success).length, 1);
  for (const o of out) if (o.status === "rejected") assert.ok(ml.isBenignSaveError(o.reason), o.reason?.message);
  assert.deepEqual(await deliveriesOf(s.store), [String(id)]);
});

test("refresh del token: pedidos simultáneos hacen UN solo refresco (el token es de un solo uso)", { skip }, async () => {
  const s = await seller({ expired: true });
  fake.refreshCalls = 0;
  const out = await Promise.all([1, 2, 3, 4, 5].map(() => ml.validToken(s.userId)));
  assert.equal(fake.refreshCalls, 1);
  assert.equal(new Set(out.map((o) => o.access_token)).size, 1);
  const { rows } = await pool.query(`SELECT access_token, refresh_token FROM public.mercado_token WHERE user_id = $1`, [s.userId]);
  assert.equal(rows[0].access_token, out[0].access_token);
});

test("poller: una cuenta que falla no corta a las demás ni mueve su cursor; la sana sí avanza", { skip }, async () => {
  const mala = await seller();
  const buena = await seller();
  const now = Date.now();
  fake.ordersStatus.set(String(mala.userId), 403);
  const ids = [shipId(), shipId()];
  fake.orders.set(String(buena.userId), ids.map((id, i) => order(id, now - 300000 + i * 1000)));
  for (const id of ids) fake.shipments.set(String(id), shipment(id));
  const antesMala = await cursorMs(mala.acc);
  const antesBuena = await cursorMs(buena.acc);

  const r = await poller.importDelivery();

  assert.equal(r.success, "false");
  assert.equal(r.summary.failedAccounts >= 1, true);
  assert.deepEqual((await deliveriesOf(buena.store)).sort(), ids.map(String).sort());
  assert.equal(await cursorMs(mala.acc), antesMala, "la cuenta que falló no avanza");
  assert.ok((await cursorMs(buena.acc)) > antesBuena + 1000, "la sana avanza");
});

test("poller: un envío que falla frena el cursor justo antes de él y se recupera en el ciclo siguiente", { skip }, async () => {
  // importDelivery recorre TODAS las cuentas con ingreso automático: se
  // sueltan las fallas forzadas de las pruebas anteriores.
  fake.ordersStatus.clear();
  fake.orders.clear();
  const s = await seller();
  const now = Date.now();
  const [a, b, c] = [shipId(), shipId(), shipId()];
  const tB = now - 200000;
  fake.orders.set(String(s.userId), [order(a, now - 300000), order(b, tB), order(c, now - 100000)]);
  for (const id of [a, b, c]) fake.shipments.set(String(id), shipment(id));
  fake.shipmentStatus.set(String(b), 403);

  const r1 = await poller.importDelivery();
  assert.equal(r1.success, "false");
  assert.deepEqual((await deliveriesOf(s.store)).sort(), [String(a), String(c)].sort());
  assert.ok(Math.abs((await cursorMs(s.acc)) - (tB - 1)) < 5, "el cursor queda justo antes del envío fallado");

  fake.shipmentStatus.delete(String(b));
  const r2 = await poller.importDelivery();
  assert.equal(r2.success, "true");
  assert.deepEqual((await deliveriesOf(s.store)).sort(), [String(a), String(b), String(c)].sort(), "entró sin duplicar los otros");
  assert.ok((await cursorMs(s.acc)) > now - 1000, "y el cursor avanzó");
});

test("poller: una falla permanente se da por perdida pasado el plazo (no relee la ventana para siempre)", { skip }, async () => {
  const s = await seller();
  const viejo = shipId();
  const hace20h = Date.now() - 20 * 3600000;
  fake.orders.set(String(s.userId), [order(viejo, hace20h)]);
  fake.shipments.set(String(viejo), shipment(viejo));
  fake.shipmentStatus.set(String(viejo), 403);
  await ml.commitPollCursor(s.acc, new Date(hace20h - 60000));
  await poller.importDelivery();
  assert.ok((await cursorMs(s.acc)) > hace20h + 3600000, "el cursor pasó de largo");
});

test("poller: el update de estados no se corta por un envío con error y usa el origen correcto", { skip }, async () => {
  const s = await seller();
  const [x, y] = [shipId(), shipId()];
  for (const id of [x, y]) { fake.shipments.set(String(id), shipment(id)); await ml.saveDelivery(s.userId, id, "manual"); }
  fake.shipmentStatus.set(String(x), 403);
  fake.shipments.set(String(y), shipment(y, { status: "shipped" }));
  await poller.updateDelivery();
  const { rows } = await pool.query(
    `SELECT d.tracking::text AS tr, ds.status_ml FROM public.deliveries d JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.store_id = $1 ORDER BY d.id`, [s.store]);
  assert.deepEqual(rows.map((r) => [r.tr, r.status_ml]), [[String(x), "ready_to_ship"], [String(y), "shipped"]]);
});
