// Quién entra a /v2/lynxpack y qué devuelve el detalle de una orden. Se
// monta el router real sobre express con un Postgres falso (el pool de la
// aplicación contesta lo programado): estas pruebas miran las guardias y la
// forma de la respuesta, no la base.

const test = require("node:test");
const assert = require("node:assert/strict");

// Todo simulado salvo lo que pida cada prueba.
for (const v of [
  "MP_ACCESS_TOKEN", "MP_SANDBOX", "PAQAR_API_KEY", "PAQAR_AGREEMENT", "CORREO_DESPACHO_REAL",
  "ANDREANI_USER", "ANDREANI_PASSWORD", "ANDREANI_DESPACHO_REAL",
]) process.env[v] = "";

const db = require("../config/database");

const estado = { permisos: {}, orden: null, pagos: [], alertas: [] };

// Las capacidades del admin salen de la ficha (auth/permissions.js) y de las
// dos consultas de roles.js:
// adminHasCapability ("SELECT db_access AS ok …") y requireAdminPermit
// ("SELECT (db_access OR finance_access) AS granted …").
function responder(text, params) {
  // La ficha que lee auth/permissions.js para armar la lista de permisos
  // (las casillas se traducen a permisos con el puente heredado), sin roles.
  if (/FROM public\.admin_data WHERE user_id = \$1 LIMIT 1/.test(text) && /db_access, user_access, warehouse_access, finance_access/.test(text)) {
    const p = estado.permisos;
    return { rows: [{ db_access: p.db_access === true, user_access: p.user_access === true, warehouse_access: p.warehouse_access === true, finance_access: p.finance_access === true, profile: null, active: true }] };
  }
  if (/FROM public\.access_user_roles/.test(text)) return { rows: [] };
  const capacidad = text.match(/SELECT (\w+) AS ok FROM public\.admin_data/);
  if (capacidad) return { rows: [{ ok: estado.permisos[capacidad[1]] === true }] };

  const permiso = text.match(/SELECT \(([^)]+)\) AS granted FROM public\.admin_data/);
  if (permiso) {
    return { rows: [{ granted: permiso[1].split(" OR ").some((p) => estado.permisos[p.trim()] === true) }] };
  }

  if (/FROM public\.lynxpack_payments p\s+JOIN public\.lynxpack_orders o/.test(text)) return { rows: estado.alertas };
  if (/SELECT \* FROM public\.lynxpack_orders WHERE id/.test(text)) return { rows: estado.orden ? [estado.orden] : [] };
  if (/SELECT \* FROM public\.lynxpack_payments\s+WHERE order_id = \$1 ORDER BY id/.test(text)) return { rows: estado.pagos };
  if (/count\(\*\)::int AS total FROM public\.lynxpack_orders/.test(text)) return { rows: [{ total: estado.orden ? 1 : 0 }] };
  if (/FROM public\.lynxpack_orders/.test(text) && /ORDER BY created_at DESC/.test(text)) return { rows: estado.orden ? [estado.orden] : [] };

  if (/^\s*UPDATE public\.lynxpack_orders/.test(text) && estado.orden) {
    estado.orden = { ...estado.orden, status: params[0], status_reason: params[1] };
    return { rows: [estado.orden] };
  }

  return { rows: [] };
}

db.pool.query = async (text, params) => responder(text, params);
db.pool.connect = async () => ({ query: async (text, params) => responder(text, params), release() {} });

const express = require("express");
const LynxPack = require("../current/lynxpack");

let usuario = null;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.user = usuario; next(); });
app.use("/v2/lynxpack", LynxPack);

let server;
let base;

test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}/v2/lynxpack`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function ordenFila(extra = {}) {
  return {
    id: 5, user_id: 777, status: "enviando", carrier: "correo", product_type: "CP", delivered_type: "D",
    price_amount: "9000.00", price_currency: "ARS", quote_id: 1, declared_value: "35000",
    sender: { name: "Tienda", phone: "11", email: "t@x" },
    recipient: { name: "Ana Cliente", phone: "1166667777", email: "ana@x" },
    created_at: "2026-10-21T13:00:00Z", updated_at: "2026-10-21T13:00:00Z",
    ...extra,
  };
}

// Quién pide y con qué capacidades de admin_data.
function como(rol, permisos = {}, id = 999) {
  usuario = { id, rol };
  estado.permisos = permisos;
}

async function pedir(metodo, ruta, body) {
  const respuesta = await fetch(base + ruta, {
    method: metodo,
    headers: { "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await respuesta.json(); } catch { /* sin cuerpo */ }
  return { status: respuesta.status, json };
}

const silenciado = (fn) => async (...a) => {
  const { warn, error } = console;
  console.warn = () => {};
  console.error = () => {};
  try { return await fn(...a); } finally { console.warn = warn; console.error = error; }
};

/* =========================
   Quién opera LynxPack
   ========================= */

test("un ADMIN sin db_access (un PICKER) no lista, no ve, no cotiza ni destraba órdenes", silenciado(async () => {
  como("ADMIN", { warehouse_access: true });
  estado.orden = ordenFila({ status: "enviando" });
  estado.pagos = [];

  assert.equal((await pedir("GET", "/orders")).status, 403);
  assert.equal((await pedir("GET", "/orders/5")).status, 403);
  assert.equal((await pedir("POST", "/quotes", {})).status, 403);
  assert.equal((await pedir("POST", "/orders/5/marcar-fallido", { motivo: "prueba de acceso" })).status, 403);
  assert.equal(estado.orden.status, "enviando");
}));

test("Liquidaciones (finance_access sin db_access) ve y resuelve «Cobros a revisar», y nada más", silenciado(async () => {
  como("ADMIN", { finance_access: true });
  estado.orden = ordenFila();
  estado.alertas = [];

  assert.equal((await pedir("GET", "/orders/alertas")).status, 200);
  // Pasa la guardia: el 404 es de la ruta (ese pago no tiene alerta abierta).
  assert.equal((await pedir("POST", "/orders/5/alertas/1/resolver")).status, 404);
  assert.equal((await pedir("GET", "/orders")).status, 403);
  assert.equal((await pedir("GET", "/orders/5")).status, 403);
}));

test("el ADMIN con db_access opera: lista y destraba", silenciado(async () => {
  como("ADMIN", { db_access: true });
  estado.orden = ordenFila({ status: "enviando" });
  estado.pagos = [];

  const lista = await pedir("GET", "/orders");
  assert.equal(lista.status, 200);
  assert.equal(lista.json.orders.length, 1);

  const destrabada = await pedir("POST", "/orders/5/marcar-fallido", { motivo: "prueba de acceso" });
  assert.equal(destrabada.status, 200);
  assert.equal(estado.orden.status, "envio_fallido");
}));

test("el SELLER no necesita capacidad: entra y ve lo suyo", silenciado(async () => {
  como("SELLER", {}, 777);
  estado.orden = ordenFila();
  estado.pagos = [];

  assert.equal((await pedir("GET", "/orders")).status, 200);
  assert.equal((await pedir("GET", "/orders/5")).status, 200);
}));

/* =========================
   El link de pago de una orden
   ========================= */

const LINK_MP = "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=FALSO";

function intentoConLink() {
  return [{ id: 1, order_id: 5, status: "iniciado", amount: "9000", currency: "ARS", init_point: LINK_MP,
    created_at: "2026-10-21T13:00:00Z" }];
}

test("con el cobro deshabilitado, /pagar da 409 y el detalle de la orden tampoco entrega el link viejo", silenciado(async () => {
  // Mercado Pago de producción con el despacho de Correo simulado (modo.js).
  process.env.MP_ACCESS_TOKEN = "APP_USR-falso-de-prueba";

  try {
    como("ADMIN", { db_access: true });
    estado.orden = ordenFila({ status: "pago_pendiente" });
    estado.pagos = intentoConLink();

    const pagar = await pedir("POST", "/orders/5/pagar");
    assert.equal(pagar.status, 409);
    assert.equal(pagar.json.codigo, "cobro_deshabilitado");

    const detalle = await pedir("GET", "/orders/5");
    assert.equal(detalle.status, 200);
    assert.equal(detalle.json.order.payments.length, 1);
    assert.equal(detalle.json.order.payments[0].initPoint, undefined);
  } finally {
    process.env.MP_ACCESS_TOKEN = "";
  }
}));

test("el link sale solo con la orden en pago_pendiente y el cobro habilitado", silenciado(async () => {
  como("ADMIN", { db_access: true });
  estado.pagos = intentoConLink();

  estado.orden = ordenFila({ status: "pago_pendiente" });
  const pendiente = await pedir("GET", "/orders/5");
  assert.equal(pendiente.json.order.payments[0].initPoint, LINK_MP);

  // Una orden ya enviada con un intento que nunca se pagó: el link no se da.
  estado.orden = ordenFila({ status: "enviada", tracking_number: "SIM1" });
  const enviada = await pedir("GET", "/orders/5");
  assert.equal(enviada.json.order.payments[0].initPoint, undefined);
}));

test("«Cobros a revisar» muestra el cobro real sin despacho con su texto", silenciado(async () => {
  como("ADMIN", { finance_access: true });
  estado.alertas = [{
    id: 1, order_id: 5, mp_payment_id: "999888777", status: "aprobado", status_detail: "accredited",
    amount: "9000", currency: "ARS", alerta: "cobro_sin_despacho", alerta_resuelta_at: null,
    updated_at: "2026-11-01T12:00:00Z", order_status: "pagada", price_amount: "9000",
  }];

  const respuesta = await pedir("GET", "/orders/alertas");
  assert.equal(respuesta.status, 200);
  assert.equal(respuesta.json.alertas[0].alerta, "cobro_sin_despacho");
  assert.match(respuesta.json.alertas[0].descripcion, /despacho simulado/);
}));
