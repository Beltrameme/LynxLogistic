// Etapa A -- seguimiento público y etiqueta de envíos NATIVOS desde la WebApp:
//   GET  /v2/deliveries/:id/tracking       (solo lectura)
//   POST /v2/deliveries/:id/tracking       (habilita: código + token si faltan, idempotente)
//   GET  /v2/deliveries/:id/label/preview  (solo lectura)
//   POST /v2/deliveries                    (el alta del panel nace con token)
// Mismo patrón HTTP real que deliveryDetailOwnership.test.js: verifyToken +
// el router de /v2/deliveries contra Postgres real.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
process.env.PUBLIC_TRACKING_BASE_URL = "https://seguimiento.test";

const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const deliveryRoutes = require("../current/delivery/delivery");
const labels = require("../current/delivery/labelService");
const { ensureTrackingToken } = require("../current/delivery/trackingToken");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;

const created = { userIds: [], sellerIds: [], storeIds: [], deliveryIds: [], tariffIds: [], accountIds: [] };
const F = {}; // fixtures

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let seq = 0;
const marca = () => `trk-link-test-${Date.now()}-${++seq}`;

async function crearUsuario(rol, { adminFlags = true } = {}) {
  const username = marca();
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [username, `${username}@test.local`, rol]
  );
  const id = rows[0].id;
  created.userIds.push(id);
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
       VALUES ($1, $2, $2, $2, FALSE, TRUE)`,
      [id, adminFlags]
    );
  }
  return { id, token: jwt.sign({ id, username, rol, active: true }, JWT_SECRET) };
}

async function crearSeller(storeIds) {
  const u = await crearUsuario("SELLER");
  const { rows } = await pool.query(`INSERT INTO public.seller_data (user_id, active) VALUES ($1, true) RETURNING id`, [u.id]);
  created.sellerIds.push(rows[0].id);
  for (const s of storeIds) {
    await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [rows[0].id, s]);
  }
  return u;
}

async function crearStore(tarifaId = null) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active, tarifa_id) VALUES ($1, true, $2) RETURNING id`,
    [`TRK-LINK-STORE-${marca()}`, tarifaId]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

async function crearDelivery({ storeId, method, tracking = null, idVentaMl = null, code = false, token = false, ref = null }) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (store_id, method, tracking, id_venta_ml, nombre_destinatario, direccion, codigo_postal, cantidad_bultos)
     VALUES ($1, $2, $3, $4, 'Destinatario Test', 'Calle Falsa 123', '1001', 1) RETURNING id`,
    [storeId, method, tracking, idVentaMl]
  );
  const id = Number(rows[0].id);
  created.deliveryIds.push(id);
  await pool.query(`INSERT INTO public.delivery_status (delivery_id, fecha_wynflex) VALUES ($1, NOW())`, [id]);
  if (code) await labels.ensureCode(pool, id);
  if (token) await ensureTrackingToken(pool, id);
  if (ref) {
    await pool.query(`INSERT INTO public.delivery_external_refs (delivery_id, provider, external_id) VALUES ($1, $2, $3)`, [id, ref.provider, ref.externalId]);
  }
  return id;
}

// Todo lo que una consulta NO debería tocar.
async function huella(id) {
  const { rows } = await pool.query(
    `SELECT d.lynx_code, ds.ops_status, ds.label_printed_at, ds.updated_at,
            (SELECT COUNT(*)::int FROM public.delivery_tracking_tokens t WHERE t.delivery_id = d.id) AS tokens,
            (SELECT string_agg(t.token, ',' ORDER BY t.id) FROM public.delivery_tracking_tokens t WHERE t.delivery_id = d.id) AS token_list,
            (SELECT COUNT(*)::int FROM public.delivery_ops_events e WHERE e.delivery_id = d.id) AS eventos,
            (SELECT COUNT(*)::int FROM public.delivery_webhook_pending w WHERE w.delivery_id = d.id) AS webhooks
       FROM public.deliveries d LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id
      WHERE d.id = $1`,
    [id]
  );
  return rows[0];
}

async function get(path, token) {
  const res = await fetch(`${baseUrl}${path}`, { headers: auth(token) });
  return { res, json: await res.json().catch(() => ({})) };
}
async function post(path, token, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { ...auth(token), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { res, json: await res.json().catch(() => ({})) };
}

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }

  const app = express();
  app.use(express.json());
  app.use("/v2/deliveries", verifyToken, deliveryRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });

  F.storeA = await crearStore();
  F.storeB = await crearStore();
  F.admin = await crearUsuario("ADMIN");
  F.adminSinPermisos = await crearUsuario("ADMIN", { adminFlags: false });
  F.driver = await crearUsuario("DRIVER");
  F.sellerA = await crearSeller([F.storeA]);

  F.apiNativo = await crearDelivery({ storeId: F.storeA, method: "external", code: true, token: true });
  F.manualSinToken = await crearDelivery({ storeId: F.storeA, method: "manual", code: true });
  F.manualSinCodigo = await crearDelivery({ storeId: F.storeA, method: "manual" });
  // Mercado Libre: 'Manual' con mayúscula + tracking, y un LP que le pusieron al imprimir.
  F.mlConCodigo = await crearDelivery({ storeId: F.storeA, method: "Manual", tracking: Date.now(), code: true });
  F.lightdata = await crearDelivery({ storeId: F.storeA, method: "lightdata", ref: { provider: "lightdata", externalId: `LD-${marca()}` } });
  // method nativo pero con identidad de proveedor registrada: no cuenta como nativo.
  F.nativoConRef = await crearDelivery({ storeId: F.storeA, method: "external", ref: { provider: "lightdata", externalId: `LD-${marca()}` } });
  F.otraTienda = await crearDelivery({ storeId: F.storeB, method: "external", code: true, token: true });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (!dbAvailable) return;
  const ids = created.deliveryIds;
  if (ids.length) {
    for (const t of ["delivery_tracking_tokens", "delivery_external_refs", "delivery_webhook_pending", "delivery_ops_events", "delivery_promises", "delivery_financials", "delivery_status"]) {
      await pool.query(`DELETE FROM public.${t} WHERE delivery_id = ANY($1::int[])`, [ids]);
    }
    await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [ids]);
  }
  if (created.sellerIds.length) {
    await pool.query(`DELETE FROM public.seller_has_stores WHERE seller_id = ANY($1::int[])`, [created.sellerIds]);
    await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
  }
  if (created.userIds.length) {
    await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
    await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
  }
  if (created.storeIds.length) {
    await pool.query(`DELETE FROM public.store_has_accounts WHERE store_id = ANY($1::int[])`, [created.storeIds]);
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
  }
  if (created.accountIds.length) await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
  if (created.tariffIds.length) {
    await pool.query(`DELETE FROM public.tariff_postal_codes WHERE tariff_id = ANY($1::int[])`, [created.tariffIds]);
    await pool.query(`DELETE FROM public.tariffs WHERE id = ANY($1::int[])`, [created.tariffIds]);
  }
  await pool.end();
});

/* ---------------- GET /:id/tracking ---------------- */

test("GET tracking: nativo de la API devuelve código, QR real y el link del token existente, sin escribir nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await huella(F.apiNativo);
  const { res, json } = await get(`/v2/deliveries/${F.apiNativo}/tracking`, F.admin.token);
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(res.headers.get("cache-control"), "no-store");
  const tr = json.tracking;
  assert.equal(tr.lynx_code, antes.lynx_code);
  assert.equal(tr.qr_payload, `LYNX:PKG:${antes.lynx_code}`);
  assert.match(tr.qr_svg, /^<svg[^>]+viewBox=/);
  assert.equal(tr.origin, "api");
  assert.equal(tr.public_status, "READY_TO_PRINT");
  assert.equal(tr.tracking_enabled, true);
  assert.equal(tr.tracking_configured, true);
  assert.equal(tr.tracking_url, `https://seguimiento.test/track/${antes.token_list}`);
  // Dos consultas seguidas: mismo link, nada nuevo en la base.
  const otra = await get(`/v2/deliveries/${F.apiNativo}/tracking`, F.admin.token);
  assert.equal(otra.json.tracking.tracking_url, tr.tracking_url);
  assert.deepEqual(await huella(F.apiNativo), antes);
});

test("GET tracking: nativo sin token responde tracking_enabled=false y NO crea el token", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await huella(F.manualSinToken);
  const { res, json } = await get(`/v2/deliveries/${F.manualSinToken}/tracking`, F.admin.token);
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.tracking.origin, "webapp");
  assert.equal(json.tracking.tracking_enabled, false);
  assert.equal(json.tracking.tracking_url, null);
  assert.deepEqual(await huella(F.manualSinToken), antes);
  assert.equal(antes.tokens, 0);
});

test("GET tracking: sin PUBLIC_TRACKING_BASE_URL informa tracking_configured=false y link null", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const base = process.env.PUBLIC_TRACKING_BASE_URL;
  delete process.env.PUBLIC_TRACKING_BASE_URL;
  try {
    const { res, json } = await get(`/v2/deliveries/${F.apiNativo}/tracking`, F.admin.token);
    assert.equal(res.status, 200);
    assert.equal(json.tracking.tracking_enabled, true);
    assert.equal(json.tracking.tracking_configured, false);
    assert.equal(json.tracking.tracking_url, null);
  } finally {
    process.env.PUBLIC_TRACKING_BASE_URL = base;
  }
});

test("NOT_NATIVE: ML con código LP, LightData y método nativo con referencia de proveedor -> 409 en GET, POST y preview, sin escribir", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const id of [F.mlConCodigo, F.lightdata, F.nativoConRef]) {
    const antes = await huella(id);
    for (const r of [
      await get(`/v2/deliveries/${id}/tracking`, F.admin.token),
      await post(`/v2/deliveries/${id}/tracking`, F.admin.token),
      await get(`/v2/deliveries/${id}/label/preview`, F.admin.token),
    ]) {
      assert.equal(r.res.status, 409, `${id}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.code, "NOT_NATIVE");
    }
    assert.deepEqual(await huella(id), antes, `el envío ${id} no debe cambiar`);
  }
});

test("GET tracking: id inexistente 404, id inválido 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  assert.equal((await get(`/v2/deliveries/999999999/tracking`, F.admin.token)).res.status, 404);
  assert.equal((await get(`/v2/deliveries/abc/tracking`, F.admin.token)).res.status, 400);
});

/* ---------------- permisos y alcance ---------------- */

test("SELLER: ve el seguimiento de su tienda; el de otra tienda es 403 en los tres endpoints, sin escribir", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const propio = await get(`/v2/deliveries/${F.apiNativo}/tracking`, F.sellerA.token);
  assert.equal(propio.res.status, 200, JSON.stringify(propio.json));
  assert.ok(propio.json.tracking.tracking_url);

  const antes = await huella(F.otraTienda);
  for (const r of [
    await get(`/v2/deliveries/${F.otraTienda}/tracking`, F.sellerA.token),
    await post(`/v2/deliveries/${F.otraTienda}/tracking`, F.sellerA.token),
    await get(`/v2/deliveries/${F.otraTienda}/label/preview`, F.sellerA.token),
  ]) {
    assert.equal(r.res.status, 403, JSON.stringify(r.json));
    assert.ok(!JSON.stringify(r.json).includes("/track/"), "nunca filtra el link ajeno");
  }
  assert.deepEqual(await huella(F.otraTienda), antes);
});

test("SELLER: un envío ajeno que además no es nativo sigue siendo 403 (no revela el origen)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const ajenoMl = await crearDelivery({ storeId: F.storeB, method: "Automatico", tracking: Date.now() + 1 });
  const r = await get(`/v2/deliveries/${ajenoMl}/tracking`, F.sellerA.token);
  assert.equal(r.res.status, 403);
});

test("DRIVER y ADMIN sin permisos de Envíos: 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  for (const token of [F.driver.token, F.adminSinPermisos.token]) {
    assert.equal((await get(`/v2/deliveries/${F.apiNativo}/tracking`, token)).res.status, 403);
    assert.equal((await post(`/v2/deliveries/${F.manualSinToken}/tracking`, token)).res.status, 403);
    assert.equal((await get(`/v2/deliveries/${F.apiNativo}/label/preview`, token)).res.status, 403);
  }
  assert.equal((await huella(F.manualSinToken)).tokens, 0, "un 403 no habilita nada");
});

/* ---------------- GET /:id/label/preview ---------------- */

test("preview: devuelve la etiqueta con el código existente y no marca impresa, ni cambia estado, ni encola webhook", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await huella(F.apiNativo);
  const { res, json } = await get(`/v2/deliveries/${F.apiNativo}/label/preview`, F.admin.token);
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.label.code, antes.lynx_code);
  assert.equal(json.label.svgs.length, 1);
  assert.ok(json.label.svgs[0].includes(antes.lynx_code));
  assert.equal(json.label.a4Cells.length, 1);
  assert.deepEqual(await huella(F.apiNativo), antes);
  assert.equal(antes.label_printed_at, null);
});

test("preview: nativo sin código responde 409 NO_CODE y NO genera el código", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await huella(F.manualSinCodigo);
  const { res, json } = await get(`/v2/deliveries/${F.manualSinCodigo}/label/preview`, F.admin.token);
  assert.equal(res.status, 409);
  assert.equal(json.code, "NO_CODE");
  assert.deepEqual(await huella(F.manualSinCodigo), antes);
  assert.equal(antes.lynx_code, null);
});

/* ---------------- POST /:id/tracking ---------------- */

test("POST tracking: habilita un nativo histórico (token), es idempotente y nunca regenera", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await huella(F.manualSinToken);
  const primero = await post(`/v2/deliveries/${F.manualSinToken}/tracking`, F.admin.token);
  assert.equal(primero.res.status, 200, JSON.stringify(primero.json));
  assert.deepEqual(primero.json.tracking.created, { lynx_code: false, token: true });
  assert.ok(primero.json.tracking.tracking_url);

  const segundo = await post(`/v2/deliveries/${F.manualSinToken}/tracking`, F.sellerA.token);
  assert.equal(segundo.res.status, 200, JSON.stringify(segundo.json));
  assert.deepEqual(segundo.json.tracking.created, { lynx_code: false, token: false });
  assert.equal(segundo.json.tracking.tracking_url, primero.json.tracking.tracking_url);

  const h = await huella(F.manualSinToken);
  assert.equal(h.tokens, 1, "un solo token, nunca uno nuevo por consulta");
  assert.equal(h.ops_status, antes.ops_status, "habilitar el seguimiento no cambia el estado operativo");
  assert.equal(h.eventos, antes.eventos);
  assert.equal(h.webhooks, antes.webhooks);
  assert.equal(h.label_printed_at, null);
  assert.equal(h.lynx_code, antes.lynx_code);
});

test("POST tracking: un envío que ya tenía token no cambia (no regenera)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const antes = await huella(F.apiNativo);
  const { res, json } = await post(`/v2/deliveries/${F.apiNativo}/tracking`, F.admin.token);
  assert.equal(res.status, 200);
  assert.deepEqual(json.tracking.created, { lynx_code: false, token: false });
  assert.deepEqual(await huella(F.apiNativo), antes);
});

test("POST tracking: nativo sin código recibe código y token una sola vez", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const { res, json } = await post(`/v2/deliveries/${F.manualSinCodigo}/tracking`, F.admin.token);
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.deepEqual(json.tracking.created, { lynx_code: true, token: true });
  assert.match(json.tracking.lynx_code, /^LP\d{9}$/);
  const h = await huella(F.manualSinCodigo);
  assert.equal(h.lynx_code, json.tracking.lynx_code);
  assert.equal(h.tokens, 1);
});

test("POST tracking: dos pedidos simultáneos dejan un único token activo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ storeId: F.storeA, method: "manual", code: true });
  const rs = await Promise.all([1, 2, 3, 4].map(() => post(`/v2/deliveries/${id}/tracking`, F.admin.token)));
  for (const r of rs) assert.equal(r.res.status, 200, JSON.stringify(r.json));
  const urls = new Set(rs.map((r) => r.json.tracking.tracking_url));
  assert.equal(urls.size, 1, "todos devuelven el mismo link");
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM public.delivery_tracking_tokens WHERE delivery_id = $1`, [id]);
  assert.equal(rows[0].n, 1);
});

/* ---------------- alta del panel ---------------- */

test("POST /v2/deliveries (alta del panel): el envío nativo nace con código Lynx y token de seguimiento", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const nombre = `TRK-LINK-TARIFA-${marca()}`.slice(0, 50);
  const tar = await pool.query(
    `INSERT INTO public.tariffs (name, type, price_caba, price_gba1, price_gba2, price_gba3) VALUES ($1,'STORE',1000,2000,3000,4000) RETURNING id`,
    [nombre]
  );
  created.tariffIds.push(tar.rows[0].id);
  await pool.query(`INSERT INTO public.tariff_postal_codes (tariff_id, postal_code, tier) VALUES ($1,'1001','CABA')`, [tar.rows[0].id]);
  const store = await crearStore(tar.rows[0].id);
  const acc = await pool.query(`INSERT INTO public.account_data (provider, display_name, active) VALUES ('otros',$1,true) RETURNING id`, [`TRK-${marca()}`]);
  created.accountIds.push(acc.rows[0].id);
  await pool.query(`INSERT INTO public.store_has_accounts (store_id, account_id) VALUES ($1,$2)`, [store, acc.rows[0].id]);

  const { res, json } = await post(`/v2/deliveries`, F.admin.token, {
    store_id: store, account_id: acc.rows[0].id, nombre_destinatario: "Alta Panel",
    direccion: "Av. Test 1", codigo_postal: "1001", localidad: "CABA", provincia: "Buenos Aires", tipo_envio: "otro",
  });
  assert.equal(res.status, 201, JSON.stringify(json));
  created.deliveryIds.push(Number(json.deliveryID));
  assert.match(json.lynx_code, /^LP\d{9}$/);
  assert.match(json.tracking_url, /^https:\/\/seguimiento\.test\/track\/[A-Za-z0-9_-]{32}$/);

  const info = await get(`/v2/deliveries/${json.deliveryID}/tracking`, F.admin.token);
  assert.equal(info.res.status, 200, JSON.stringify(info.json));
  assert.equal(info.json.tracking.origin, "webapp");
  assert.equal(info.json.tracking.tracking_url, json.tracking_url, "el GET devuelve el token creado en el alta");
});
