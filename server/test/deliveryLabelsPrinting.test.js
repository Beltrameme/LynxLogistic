// Test de integración HTTP end-to-end del módulo Admin → Envíos →
// Impresión de etiquetas (ver auditoría "LYNX — Impresión de
// etiquetas"): monta solo verifyToken/verifyStoreToken + el router de
// /v2/deliveries y le pega con fetch real, mismo patrón que
// storeExternalApi.test.js y lightdata.routes.test.js.
//
// Alcance: SOLO etiquetas propias Lynx (criterio canónico: tracking IS
// NULL). No toca LynxPack/Andreani/Correo -- fuera de alcance explícito.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");

require("dotenv").config();
const { pool } = require("../config/database");
const { verifyToken, verifyStoreToken } = require("../auth/middleware");
const deliveryRoutes = require("../current/delivery/delivery");

const JWT_SECRET = process.env.JWT_SECRET;

let dbAvailable = true;
let server;
let baseUrl;
let adminToken;

const created = { deliveryIds: [], storeIds: [], userIds: [], sellerIds: [] };

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

async function crearStore(nombre) {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, active) VALUES ($1, true) RETURNING id`,
    [nombre]
  );
  created.storeIds.push(rows[0].id);
  return rows[0].id;
}

// Seller real, vinculado SOLO a las Stores que se le pasen -- mismo
// patrón que manualDeliveryIntake.test.js.
async function crearSeller(storeIds = []) {
  const stamp = Date.now() + Math.random();
  const username = `test-labels-seller-${stamp}`;
  const user = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','SELLER') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = user.rows[0].id;
  created.userIds.push(userId);
  const seller = await pool.query(`INSERT INTO public.seller_data (user_id, active) VALUES ($1, true) RETURNING id`, [userId]);
  const sellerId = seller.rows[0].id;
  created.sellerIds.push(sellerId);
  for (const storeId of storeIds) {
    await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1,$2)`, [sellerId, storeId]);
  }
  return jwt.sign({ id: userId, username, rol: "SELLER", active: true }, JWT_SECRET);
}

// Delivery mínimo, insertado directo (no vía API externa: ese flujo ya
// tiene su propia suite en storeExternalApi.test.js). `tracking` es el
// criterio canónico de "candidato a etiqueta Lynx" -- NULL = candidato,
// con valor = vino de Mercado Libre, nunca debe aparecer en este módulo.
async function crearDelivery({ storeId, tracking = null, fechaWynflex = new Date(), nombreDestinatario = "Destinatario Test", cantidadBultos = 1 }) {
  const { rows } = await pool.query(
    `INSERT INTO public.deliveries (method, store_id, nombre_destinatario, direccion, codigo_postal, localidad, tracking, origen, cantidad_bultos)
     VALUES ('manual', $1, $2, 'Calle Test 123', '1001', 'CABA', $3, 'particular', $4) RETURNING id`,
    [storeId, nombreDestinatario, tracking, cantidadBultos]
  );
  const id = rows[0].id;
  created.deliveryIds.push(id);
  await pool.query(
    `INSERT INTO public.delivery_status (delivery_id, status, fecha_wynflex) VALUES ($1, 'Pendiente', $2)`,
    [id, fechaWynflex]
  );
  return id;
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const admin = await pool.query(
    `SELECT u.id, u.token_version FROM public.users u JOIN public.admin_data ad ON ad.user_id = u.id
      WHERE u.rol = 'ADMIN' AND ad.db_access = true AND u.active = true LIMIT 1`
  );
  if (!admin.rows.length) {
    dbAvailable = false;
    return;
  }
  // ver = token_version: verifyToken rechaza un token sin la versión vigente
  // del usuario (una base con claves ya cambiadas daba 401 en todo el archivo).
  adminToken = jwt.sign({ id: admin.rows[0].id, username: "admin-test", rol: "ADMIN", active: true, ver: admin.rows[0].token_version ?? 0 }, JWT_SECRET);

  const app = express();
  app.use(express.json());
  app.use("/v2/deliveries", (req, res, next) => {
    // Un solo mount que acepta tanto JWT admin/seller normal como Store
    // External Token -- igual que en producción, donde verifyToken ya
    // decodifica cualquier JWT válido y requireAdminPermit es quien
    // realmente filtra por capacidad (ver auth/roles.js).
    verifyToken(req, res, next);
  }, deliveryRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.deliveryIds.length) {
      await pool.query(`DELETE FROM public.deliveries WHERE id = ANY($1::int[])`, [created.deliveryIds]);
    }
    if (created.sellerIds.length) {
      await pool.query(`DELETE FROM public.seller_has_stores WHERE seller_id = ANY($1::int[])`, [created.sellerIds]);
      await pool.query(`DELETE FROM public.seller_data WHERE id = ANY($1::int[])`, [created.sellerIds]);
    }
    if (created.userIds.length) {
      await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    }
    if (created.storeIds.length) {
      await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    }
    await pool.end();
  }
});

let storeX, storeY, dCandidata, dML, dOtraStore, dVieja, sellerXToken, dMultiBultoX;

test.before(async () => {
  if (!dbAvailable) return;

  storeX = await crearStore(`TEST-LABELS-X-${Date.now()}`);
  storeY = await crearStore(`TEST-LABELS-Y-${Date.now()}`);

  const hoy = new Date();
  const haceDiez = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);

  dCandidata = await crearDelivery({ storeId: storeX, tracking: null, fechaWynflex: hoy, nombreDestinatario: "Juan Candidato" });
  dML = await crearDelivery({ storeId: storeX, tracking: 48100000001, fechaWynflex: hoy, nombreDestinatario: "Envío de ML" });
  dOtraStore = await crearDelivery({ storeId: storeY, tracking: null, fechaWynflex: hoy, nombreDestinatario: "Cliente Store Y" });
  dVieja = await crearDelivery({ storeId: storeX, tracking: null, fechaWynflex: haceDiez, nombreDestinatario: "Envío Viejo" });
  dMultiBultoX = await crearDelivery({ storeId: storeX, tracking: null, fechaWynflex: hoy, nombreDestinatario: "Multi Bulto Seller", cantidadBultos: 3 });

  // Seller real vinculado SOLO a storeX (via seller_has_stores) -- para
  // probar el scope nuevo del módulo de impresión.
  sellerXToken = await crearSeller([storeX]);
});

test("GET /v2/deliveries/labels: solo aparecen candidatos (tracking IS NULL), nunca los de ML", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels?store_id=${storeX}`, { headers: authHeaders(adminToken) });
  const json = await res.json();
  assert.equal(res.status, 200);
  const ids = json.deliveries.map((d) => d.id);
  assert.ok(ids.includes(dCandidata), "el candidato (tracking NULL) debe aparecer");
  assert.ok(!ids.includes(dML), "el envío de ML (con tracking) NUNCA debe aparecer en este módulo");
});

test("GET /v2/deliveries/labels: filtro store_id aísla correctamente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels?store_id=${storeX}`, { headers: authHeaders(adminToken) });
  const json = await res.json();
  const ids = json.deliveries.map((d) => d.id);
  assert.ok(!ids.includes(dOtraStore), "no debe incluir envíos de otra Store");
});

test("GET /v2/deliveries/labels: filtro de fecha excluye envíos fuera de rango", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  // La fecha "de hoy" se toma del propio valor guardado para dCandidata
  // (vía ::date del lado del server) -- evita cualquier ambigüedad entre
  // la zona horaria del proceso de test y la de la sesión de Postgres
  // (fecha_wynflex es timestamp SIN zona).
  const stored = await pool.query(`SELECT fecha_wynflex::date AS d FROM public.delivery_status WHERE delivery_id = $1`, [dCandidata]);
  const today = stored.rows[0].d.toISOString().slice(0, 10);
  const res = await fetch(
    `${baseUrl}/v2/deliveries/labels?store_id=${storeX}&date_from=${today}&date_to=${today}`,
    { headers: authHeaders(adminToken) }
  );
  const json = await res.json();
  const ids = json.deliveries.map((d) => d.id);
  assert.ok(ids.includes(dCandidata), "el de hoy debe aparecer filtrando por hoy");
  assert.ok(!ids.includes(dVieja), "el de hace 10 días no debe aparecer filtrando por hoy");
});

test("GET /v2/deliveries/labels: filtro impreso=false muestra pendientes", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels?store_id=${storeX}&printed=false`, { headers: authHeaders(adminToken) });
  const json = await res.json();
  const ids = json.deliveries.map((d) => d.id);
  assert.ok(ids.includes(dCandidata), "antes de imprimir, debe aparecer como pendiente");
});

// Bug corregido (ver "LYNX — cambio mínimo External API/etiquetas"):
// /labels/print YA NO marca label_printed_at por sí solo -- antes lo hacía
// dentro del mismo POST que trae las etiquetas, es decir ANTES de que el
// frontend confirmara que la ventana de impresión se abrió de verdad. Ahora
// marcar es un paso aparte (/labels/mark-printed), que el frontend llama
// recién después de abrir la ventana con éxito.
test("POST /v2/deliveries/labels/print: NO marca label_printed_at por sí solo", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const printRes = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dCandidata] }),
  });
  const printJson = await printRes.json();
  assert.equal(printRes.status, 200, JSON.stringify(printJson));
  assert.equal(printJson.labels.length, 1);
  assert.ok(printJson.labels[0].svg?.startsWith("<svg"), "debe devolver el SVG real de labelService");

  const after = await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [dCandidata]);
  assert.equal(after.rows[0].label_printed_at, null, "traer la etiqueta nunca debe marcarla como impresa por sí solo");
});

test("POST /v2/deliveries/labels/mark-printed: marca label_printed_at y pasa a aparecer con impreso=true", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const markRes = await fetch(`${baseUrl}/v2/deliveries/labels/mark-printed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dCandidata] }),
  });
  const markJson = await markRes.json();
  assert.equal(markRes.status, 200, JSON.stringify(markJson));
  assert.ok(markJson.marked.includes(dCandidata));

  const printedRes = await fetch(`${baseUrl}/v2/deliveries/labels?store_id=${storeX}&printed=true`, { headers: authHeaders(adminToken) });
  const printedJson = await printedRes.json();
  assert.ok(printedJson.deliveries.some((d) => d.id === dCandidata), "debe aparecer en impreso=true");

  const pendingRes = await fetch(`${baseUrl}/v2/deliveries/labels?store_id=${storeX}&printed=false`, { headers: authHeaders(adminToken) });
  const pendingJson = await pendingRes.json();
  assert.ok(!pendingJson.deliveries.some((d) => d.id === dCandidata), "ya no debe aparecer en impreso=false");
});

test("POST /v2/deliveries/labels/mark-printed: reimpresión permitida, no bloquea", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const before = await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [dCandidata]);
  const firstPrintedAt = before.rows[0].label_printed_at;
  assert.ok(firstPrintedAt, "precondición: ya debe estar impreso por el test anterior");

  await new Promise((r) => setTimeout(r, 20));

  const markRes = await fetch(`${baseUrl}/v2/deliveries/labels/mark-printed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dCandidata] }),
  });
  assert.equal(markRes.status, 200, "reimprimir un envío ya impreso debe seguir funcionando");

  const after = await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [dCandidata]);
  assert.ok(
    new Date(after.rows[0].label_printed_at).getTime() >= new Date(firstPrintedAt).getTime(),
    "la marca se actualiza a la fecha de la reimpresión, nunca se bloquea"
  );
});

test("POST /v2/deliveries/labels/mark-printed: nunca marca un envío de ML (tracking IS NOT NULL)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/mark-printed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dML] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(!json.marked.includes(dML));
});

test("lote: cantidad_bultos=3 devuelve 3 SVG con el mismo lynx_code, uno por cada POST /labels/print", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const dMultiBulto = await crearDelivery({ storeId: storeX, tracking: null, nombreDestinatario: "Multi Bulto", cantidadBultos: 3 });
  created.deliveryIds.push(dMultiBulto);

  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dMultiBulto] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  const label = json.labels[0];
  assert.equal(label.cantidad_bultos, 3);
  assert.equal(label.svgs.length, 3);
  assert.match(label.svgs[0], /BULTO 1\/3/);
  assert.match(label.svgs[1], /BULTO 2\/3/);
  assert.match(label.svgs[2], /BULTO 3\/3/);
  assert.ok(label.svgs.every((s) => s.includes(label.code)), "las 3 etiquetas comparten el mismo lynx_code");
});

test("Etapa C: el vendedor imprime de a uno y el envío pasa a «en preparación» una sola vez; el admin no lo marca", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const printedAt = async (id) => (await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].label_printed_at;

  const dAdmin = await crearDelivery({ storeId: storeX, nombreDestinatario: "Etapa C admin" });
  const rAdmin = await fetch(`${baseUrl}/v2/deliveries/${dAdmin}/label`, { method: "POST", headers: authHeaders(adminToken) });
  assert.equal(rAdmin.status, 200);
  assert.equal(await printedAt(dAdmin), null, "el admin no marca");

  const dSeller = await crearDelivery({ storeId: storeX, nombreDestinatario: "Etapa C vendedor" });
  const r1 = await fetch(`${baseUrl}/v2/deliveries/${dSeller}/label`, { method: "POST", headers: authHeaders(sellerXToken) });
  assert.equal(r1.status, 200);
  const first = await printedAt(dSeller);
  assert.ok(first, "la primera del vendedor marca");

  const r2 = await fetch(`${baseUrl}/v2/deliveries/${dSeller}/label.svg`, { headers: authHeaders(sellerXToken) });
  assert.equal(r2.status, 200);
  await r2.text();
  assert.equal((await printedAt(dSeller)).getTime(), first.getTime(), "reimprimir no cambia la fecha");
});

test("GET /:id/label.svg?bulto=N: sirve el bulto pedido, default bulto 1", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const dMultiBulto = await crearDelivery({ storeId: storeX, tracking: null, nombreDestinatario: "Multi Bulto 2", cantidadBultos: 2 });
  created.deliveryIds.push(dMultiBulto);

  const sinParam = await fetch(`${baseUrl}/v2/deliveries/${dMultiBulto}/label.svg`, { headers: authHeaders(adminToken) });
  assert.match(await sinParam.text(), /BULTO 1\/2/);

  const bulto2 = await fetch(`${baseUrl}/v2/deliveries/${dMultiBulto}/label.svg?bulto=2`, { headers: authHeaders(adminToken) });
  assert.match(await bulto2.text(), /BULTO 2\/2/);
});

test("POST /v2/deliveries/labels/print: nunca genera etiqueta para un envío de ML", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dML] }),
  });
  const json = await res.json();
  assert.equal(res.status, 404);
  assert.match(json.error, /válido/);
});

test("POST /v2/deliveries/labels/print: lote mixto imprime los válidos e informa los saltados", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [dCandidata, dML] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.labels.length, 1);
  assert.equal(json.skipped, 1);
});

test("POST /v2/deliveries/labels/print: sin ids responde 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(adminToken) },
    body: JSON.stringify({ ids: [] }),
  });
  assert.equal(res.status, 400);
});

test("seguridad: sin token es rechazado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels`);
  assert.equal(res.status, 401);
});

// Ver "LYNX — Seller, módulo de impresión de etiquetas": un SELLER YA NO
// se rechaza acá con 403 -- entra, pero queda limitado a las Stores que
// tenga vinculadas (seller_has_stores). Sin ninguna Store vinculada, ve
// una lista vacía -- nunca los envíos de otras Stores. Fixture propio con
// cero Stores a propósito: un SELLER cualquiera de `lynx_dev` podría
// tener Stores reales vinculadas, acá hace falta uno garantizado sin
// ninguna.
test("seguridad: SELLER sin Stores vinculadas ve lista vacía, nunca 403 ni envíos ajenos", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const sellerSinStoresToken = await crearSeller([]);
  const res = await fetch(`${baseUrl}/v2/deliveries/labels`, { headers: authHeaders(sellerSinStoresToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.deepEqual(json.deliveries, []);
});

test("seguridad: un Store External Token NUNCA puede usar el endpoint admin de etiquetas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const storeToken = jwt.sign({ type: "store_external", store_id: storeX, tarifa_id: null }, JWT_SECRET);
  const res = await fetch(`${baseUrl}/v2/deliveries/labels`, { headers: authHeaders(storeToken) });
  // verifyToken ya no acepta un token de API de tienda como sesión (tiene
  // su propia puerta, verifyStoreToken): se corta antes, con 401. Son
  // superficies distintas aunque comparten labelService.
  assert.equal(res.status, 401);
});

// ---------------------------------------------------------------------
// SELLER — scope por Store (seller_has_stores) -- ver "LYNX — Seller,
// módulo de impresión de etiquetas". sellerXToken está vinculado SOLO a
// storeX (ver fixtures arriba) -- nunca a storeY.
// ---------------------------------------------------------------------

test("SELLER: GET /labels ve los envíos de su Store (storeX), nunca los de una ajena (storeY)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels`, { headers: authHeaders(sellerXToken) });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  const ids = json.deliveries.map((d) => d.id);
  assert.ok(ids.includes(dCandidata), "debe ver el candidato de su propia Store");
  assert.ok(!ids.includes(dOtraStore), "nunca debe ver el envío de storeY, aunque sea un candidato válido");
  assert.ok(!ids.includes(dML), "sigue sin ver envíos de ML, mismo criterio que Admin");
});

test("SELLER: pasar store_id=storeY explícito no filtra nada ajeno (la intersección server-side lo vacía)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels?store_id=${storeY}`, { headers: authHeaders(sellerXToken) });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(json.deliveries, [], "pedir explícitamente la Store ajena nunca debe devolver nada");
});

test("SELLER: POST /labels/print imprime un Delivery de su Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(sellerXToken) },
    body: JSON.stringify({ ids: [dCandidata] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.labels.length, 1);
  assert.ok(json.labels[0].svg?.startsWith("<svg"));
});

test("SELLER: manipulación directa del id -- pedir un Delivery de storeY vía /labels/print lo saltea, nunca lo imprime", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(sellerXToken) },
    body: JSON.stringify({ ids: [dOtraStore] }),
  });
  const json = await res.json();
  assert.equal(res.status, 404, JSON.stringify(json));
  assert.match(json.error, /válido/);
});

test("SELLER: lote mixto (propio + ajeno) imprime solo el propio, el ajeno queda saltado", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(sellerXToken) },
    body: JSON.stringify({ ids: [dCandidata, dOtraStore] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.labels.length, 1);
  assert.equal(json.labels[0].delivery_id, dCandidata);
  assert.equal(json.skipped, 1);
});

test("SELLER: multi-bulto (3) -- una sola acción devuelve las 3 etiquetas, mismo lynx_code, thermal y A4", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(sellerXToken) },
    body: JSON.stringify({ ids: [dMultiBultoX] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  const label = json.labels[0];
  assert.equal(label.cantidad_bultos, 3);
  assert.equal(label.svgs.length, 3, "thermal: las 3 páginas en una sola acción");
  assert.equal(label.a4Cells.length, 3, "A4: las 3 celdas en una sola acción");
  assert.ok(label.svgs.every((s) => s.includes(label.code)));
  assert.ok(label.a4Cells.every((s) => s.includes(label.code)));
});

test("SELLER: POST /labels/mark-printed marca un Delivery de su Store", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels/mark-printed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(sellerXToken) },
    body: JSON.stringify({ ids: [dCandidata] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.ok(json.marked.includes(dCandidata));
});

test("SELLER: manipulación directa del id -- /labels/mark-printed NUNCA marca un Delivery de storeY", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const before = await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [dOtraStore]);
  assert.equal(before.rows[0].label_printed_at, null, "precondición: todavía no impreso");

  const res = await fetch(`${baseUrl}/v2/deliveries/labels/mark-printed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders(sellerXToken) },
    body: JSON.stringify({ ids: [dOtraStore] }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.ok(!json.marked.includes(dOtraStore));

  const after = await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [dOtraStore]);
  assert.equal(after.rows[0].label_printed_at, null, "nunca debe quedar marcado como impreso por un Seller ajeno");
});

test("SELLER: GET /:id/label.svg de un Delivery de storeY -> 403 (ya existía, se reconfirma)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/${dOtraStore}/label.svg`, { headers: authHeaders(sellerXToken) });
  assert.equal(res.status, 403);
});

test("ADMIN: sigue viendo y pudiendo imprimir Deliveries de CUALQUIER Store, sin scope (comportamiento sin cambios)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const res = await fetch(`${baseUrl}/v2/deliveries/labels`, { headers: authHeaders(adminToken) });
  const json = await res.json();
  const ids = json.deliveries.map((d) => d.id);
  assert.ok(ids.includes(dCandidata) && ids.includes(dOtraStore), "ADMIN ve storeX y storeY sin restricción, igual que siempre");
});

test("auditoría B9: reimprimir no pisa la fecha de la primera impresión ni encola otro aviso", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const id = await crearDelivery({ storeId: storeX, nombreDestinatario: "B9 reimpresión" });
  const mark = () => fetch(`${baseUrl}/v2/deliveries/labels/mark-printed`, {
    method: "POST", headers: { "Content-Type": "application/json", ...authHeaders(adminToken) }, body: JSON.stringify({ ids: [id] }),
  });
  assert.equal((await mark()).status, 200);
  const first = (await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].label_printed_at;
  assert.ok(first);
  await pool.query(`DELETE FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id]);
  const r = await mark();
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).marked, [id], "sigue contando como impreso");
  const again = (await pool.query(`SELECT label_printed_at FROM public.delivery_status WHERE delivery_id = $1`, [id])).rows[0].label_printed_at;
  assert.equal(again.getTime(), first.getTime());
  const pend = (await pool.query(`SELECT count(*)::int AS n FROM public.delivery_webhook_pending WHERE delivery_id = $1`, [id])).rows[0].n;
  assert.equal(pend, 0);
});
