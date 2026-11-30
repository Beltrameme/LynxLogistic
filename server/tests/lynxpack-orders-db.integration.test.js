// Las rutas de órdenes de LynxPack contra un Postgres REAL (mismo patrón que
// gps-ops-permits-db): el router de verdad, con req.user puesto desde una
// cabecera en lugar de verifyToken. Cobro y despacho, simulados.
//
// Los datos llevan una marca y se borran al final.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

// El pool de la aplicación apunta a la base de prueba ANTES de requerir el
// router. El remitente de la cuenta sale del entorno en cada alta.
if (HAS_DB) {
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
}
Object.assign(process.env, {
  MP_ACCESS_TOKEN: "",
  // La simulación de pagos solo existe con el interruptor (como en lynxtest).
  LYNXPACK_SIMULAR_PAGO: "true",
  ANDREANI_CLIENT_CODE: "",
  PAQAR_API_KEY: "",
  LYNXPACK_SENDER_NAME: "Wynflex",
  LYNXPACK_SENDER_PHONE: "1100000000",
  LYNXPACK_SENDER_EMAIL: "envios@wynflex.test",
  LYNXPACK_SENDER_STREET: "Av. Hipólito Yrigoyen",
  LYNXPACK_SENDER_NUMBER: "100",
  LYNXPACK_SENDER_CITY: "Lanús",
  LYNXPACK_SENDER_PROVINCE: "Buenos Aires",
  LYNXPACK_SENDER_POSTAL_CODE: "1824",
});

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const MARCA = `lp-orders-db-${Date.now()}`;
const usuarios = [];
const tiendas = [];

test.after(async () => {
  if (!pool) return;
  if (usuarios.length) {
    const ordenes = `SELECT id FROM public.lynxpack_orders WHERE user_id = ANY($1::int[])`;
    await pool.query(`DELETE FROM public.lynxpack_payments WHERE order_id IN (${ordenes})`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_order_events WHERE order_id IN (${ordenes})`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_order_parcels WHERE order_id IN (${ordenes})`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_orders WHERE user_id = ANY($1::int[])`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_quotes WHERE user_id = ANY($1::int[])`, [usuarios]);
  }
  if (tiendas.length) {
    await pool.query(`DELETE FROM public.lynxpack_senders WHERE store_id = ANY($1::int[])`, [tiendas]);
    await pool.query(`DELETE FROM public.seller_has_stores WHERE store_id = ANY($1::int[])`, [tiendas]);
    await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [tiendas]);
  }
  if (usuarios.length) {
    await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [usuarios]);
  }
  await pool.end();
  await require("../config/database").pool.end().catch(() => {});
});

async function usuario(rol, { db = false } = {}) {
  const marca = `${MARCA}-${usuarios.length}`;
  const { rows: [fila] } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  usuarios.push(fila.id);
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
       VALUES ($1, $2, FALSE, FALSE, FALSE, TRUE)`,
      [fila.id, db]
    );
  }
  // En lynxtest el remitente de un vendedor es su tienda: cada SELLER tiene
  // una, en el CP de origen de las cotizaciones de esta prueba.
  if (rol === "SELLER") {
    const { rows: [seller] } = await pool.query(
      `INSERT INTO public.seller_data (user_id, razon_social, cuit) VALUES ($1, 'Tienda de Prueba SRL', 30712345679) RETURNING id`,
      [fila.id]
    );
    const { rows: [tienda] } = await pool.query(
      `INSERT INTO public.store_data (nombre_fantasia, codigo_postal, active) VALUES ($1, 1824, TRUE) RETURNING id::int AS id`,
      [`${marca} tienda`]
    );
    tiendas.push(tienda.id);
    await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [seller.id, tienda.id]);
    return { id: fila.id, username: marca, rol, storeId: tienda.id };
  }
  return { id: fila.id, username: marca, rol };
}

// El remitente de la tienda, en el CP de origen cotizado (1824).
const REMITENTE = {
  name: "Tienda de Prueba", phone: "1140000000", email: "tienda@test.local",
  address: { street: "Hipólito Yrigoyen", number: "4000", city: "Lanús", province: "Buenos Aires", postalCode: "1824" },
};

async function cotizacion(userId, { rates, declaredValue = null, destino = "2000" }) {
  const { rows: [fila] } = await pool.query(
    `INSERT INTO public.lynxpack_quotes
       (user_id, postal_code_origin, postal_code_destination, delivered_type,
        weight_g, height_cm, width_cm, length_cm, volume_cm3, aforo_kg, billable_kg, rates, declared_value)
     VALUES ($1, '1824', $2, 'D', 1000, 10, 10, 10, 1000, 1, 1, $3, $4) RETURNING id`,
    [userId, destino, JSON.stringify(rates), declaredValue]
  );
  return fila.id;
}

const TARIFA_CORREO = { carrier: "correo", productType: "CP", deliveredType: "D", service: "Clásico", price: 5000 };
const TARIFA_ANDREANI = { carrier: "andreani", productType: "ANDR", deliveredType: "D", service: "Andreani a domicilio", price: 6000 };

const destinatario = (extra = {}) => ({
  name: "Ana Pérez",
  phone: "3410000000",
  email: "ana@test.local",
  address: { street: "Córdoba", number: "1000", city: "Rosario", province: "Santa Fe", postalCode: "2000" },
  ...extra,
});

let claves = 0;

async function conApp(fn) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"]) req.user = JSON.parse(req.headers["x-test-user"]);
    next();
  });
  app.use("/v2/lynxpack", require("../current/lynxpack"));

  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const pedir = async (method, path, user, body) => {
    // Un alta de un vendedor sale con su tienda como remitente.
    if (method === "POST" && path === "/v2/lynxpack/orders" && user.storeId && body && !body.sender) {
      body = { ...body, storeId: user.storeId, sender: REMITENTE };
    }
    const r = await fetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        "x-test-user": JSON.stringify(user),
        "idempotency-key": `${MARCA}-clave-${(claves += 1)}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    await fn(pedir);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

/* =========================
   P2: el valor declarado sale de la cotización
   ========================= */

test("alta: el valor declarado es el de la cotización; si la orden pide otro, 409", { skip }, async () => {
  const vendedor = await usuario("SELLER");
  const quoteId = await cotizacion(vendedor.id, { rates: [TARIFA_CORREO], declaredValue: 15000 });
  const alta = (extra) => ({ quoteId, carrier: "correo", productType: "CP", deliveredType: "D", recipient: destinatario(), ...extra });

  await conApp(async (pedir) => {
    const otro = await pedir("POST", "/v2/lynxpack/orders", vendedor, alta({ declaredValue: 20000 }));
    assert.equal(otro.status, 409);
    assert.match(otro.body.error, /cotizá con ese valor/);

    const sinValor = await pedir("POST", "/v2/lynxpack/orders", vendedor, alta({}));
    assert.equal(sinValor.status, 201, JSON.stringify(sinValor.body));
    assert.equal(sinValor.body.order.declaredValue, 15000);

    const mismo = await pedir("POST", "/v2/lynxpack/orders", vendedor, alta({ declaredValue: 15000 }));
    assert.equal(mismo.status, 201);
  });
});

test("alta: con Andreani, una cotización sin valor declarado no da orden (el precio no tiene el seguro)", { skip }, async () => {
  const vendedor = await usuario("SELLER");
  const quoteId = await cotizacion(vendedor.id, { rates: [TARIFA_ANDREANI] });

  await conApp(async (pedir) => {
    const r = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
      quoteId,
      carrier: "andreani",
      productType: "ANDR",
      deliveredType: "D",
      declaredValue: 15000,
      recipient: destinatario({ document: { type: "DNI", number: "30123456" } }),
    });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /valor declarado/);
  });
});

/* =========================
   P6f: el reintento del despacho es de Lynx
   P6b: cancelar y reembolsar; prevalidar antes de cobrar
   ========================= */

// Una orden de Correo pagada con el simulador, cuyo despacho falla (el
// simulador de Paq.ar rechaza a "[FALLO]" con un 400).
async function ordenPagadaQueFalla(pedir, vendedor) {
  const quoteId = await cotizacion(vendedor.id, { rates: [TARIFA_CORREO], declaredValue: 15000 });
  const alta = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
    quoteId, carrier: "correo", productType: "CP", deliveredType: "D",
    recipient: destinatario({ name: "Ana [FALLO]" }),
  });
  assert.equal(alta.status, 201, JSON.stringify(alta.body));
  const id = alta.body.order.id;

  assert.equal((await pedir("POST", `/v2/lynxpack/orders/${id}/pagar`, vendedor)).status, 200);
  const pago = await pedir("POST", `/v2/lynxpack/orders/${id}/simular-pago`, vendedor, { resultado: "aprobado" });
  assert.equal(pago.body.order.status, "pagada");

  const despacho = await pedir("POST", `/v2/lynxpack/orders/${id}/despachar`, vendedor);
  assert.equal(despacho.status, 502);
  assert.equal(despacho.body.order.status, "envio_fallido");
  return id;
}

const silenciado = (fn) => async (...a) => {
  const { warn, error } = console;
  console.warn = console.error = () => {};
  try { return await fn(...a); } finally { Object.assign(console, { warn, error }); }
};

test("despacho fallido: el vendedor no lo reintenta (409); un admin que opera LynxPack, sí", { skip }, silenciado(async () => {
  const vendedor = await usuario("SELLER");
  const sinPermiso = await usuario("ADMIN");
  const operador = await usuario("ADMIN", { db: true });

  await conApp(async (pedir) => {
    const id = await ordenPagadaQueFalla(pedir, vendedor);

    const delVendedor = await pedir("POST", `/v2/lynxpack/orders/${id}/despachar`, vendedor);
    assert.equal(delVendedor.status, 409);
    assert.equal(delVendedor.body.codigo, "reintento_de_lynx");

    // Un admin sin db_access ni siquiera entra a LynxPack (S7): 403.
    assert.equal((await pedir("POST", `/v2/lynxpack/orders/${id}/despachar`, sinPermiso)).status, 403);

    // El admin lo reintenta (el simulador vuelve a rechazarlo: 502, no 409).
    const delOperador = await pedir("POST", `/v2/lynxpack/orders/${id}/despachar`, operador);
    assert.equal(delOperador.status, 502);
    assert.equal(delOperador.body.order.status, "envio_fallido");
  });
}));

test("cancelar y reembolsar: solo un admin que opera LynxPack; devuelve el pago y cancela la orden", { skip }, silenciado(async () => {
  const vendedor = await usuario("SELLER");
  const operador = await usuario("ADMIN", { db: true });

  await conApp(async (pedir) => {
    const id = await ordenPagadaQueFalla(pedir, vendedor);
    const ruta = `/v2/lynxpack/orders/${id}/cancelar-y-reembolsar`;

    assert.equal((await pedir("POST", ruta, vendedor, { motivo: "el transportista no la toma" })).status, 403);
    assert.equal((await pedir("POST", ruta, operador, { motivo: "" })).status, 400);

    const r = await pedir("POST", ruta, operador, { motivo: "el transportista no la toma" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.order.status, "cancelada");
    assert.ok(r.body.order.payments.some((p) => p.status === "reembolsado"));

    // Una vez cancelada, no hay nada más que reembolsar.
    assert.equal((await pedir("POST", ruta, operador, { motivo: "de nuevo, por las dudas" })).status, 409);
  });
}));

test("alta: con el cobro en producción y el despacho simulado, la orden ni se crea (se prevalida antes de cobrar)", { skip }, silenciado(async () => {
  const vendedor = await usuario("SELLER");
  const quoteId = await cotizacion(vendedor.id, { rates: [TARIFA_CORREO], declaredValue: 15000 });

  const previo = process.env.MP_ACCESS_TOKEN;
  process.env.MP_ACCESS_TOKEN = "APP_USR-token-de-mentira";
  try {
    await conApp(async (pedir) => {
      const r = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
        quoteId, carrier: "correo", productType: "CP", deliveredType: "D", recipient: destinatario(),
      });
      assert.equal(r.status, 409);
      assert.equal(r.body.codigo, "cobro_deshabilitado");
    });
  } finally {
    process.env.MP_ACCESS_TOKEN = previo;
  }

  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM public.lynxpack_orders WHERE user_id = $1`, [vendedor.id]);
  assert.equal(rows[0].n, 0);
}));

/* =========================
   4-nov: cancelar y reembolsar una orden ENVIADA (alta + etiqueta, sin
   entregar el paquete), y su seguimiento
   ========================= */

// Una orden pagada con el simulador y despachada (simulado): queda «enviada»
// con número de envío.
async function ordenEnviada(pedir, vendedor, carrier) {
  const andreani = carrier === "andreani";
  const quoteId = await cotizacion(vendedor.id, { rates: [andreani ? TARIFA_ANDREANI : TARIFA_CORREO], declaredValue: 15000 });
  const alta = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
    quoteId,
    carrier,
    productType: andreani ? "ANDR" : "CP",
    deliveredType: "D",
    recipient: destinatario(),
    // En el padrón (simulado) de Andreani, el 1824 es Lanús Este u Oeste.
    ...(andreani ? { storeId: vendedor.storeId, sender: { ...REMITENTE, address: { ...REMITENTE.address, city: "Lanús Este" } } } : {}),
  });
  assert.equal(alta.status, 201, JSON.stringify(alta.body));
  const id = alta.body.order.id;

  assert.equal((await pedir("POST", `/v2/lynxpack/orders/${id}/pagar`, vendedor)).status, 200);
  const pago = await pedir("POST", `/v2/lynxpack/orders/${id}/simular-pago`, vendedor, { resultado: "aprobado" });
  assert.equal(pago.body.order.status, "pagada");

  const despacho = await pedir("POST", `/v2/lynxpack/orders/${id}/despachar`, vendedor);
  assert.equal(despacho.status, 200, JSON.stringify(despacho.body));
  assert.equal(despacho.body.order.status, "enviada");
  assert.ok(despacho.body.order.trackingNumber);
  return { id, trackingNumber: despacho.body.order.trackingNumber };
}

test("enviada de Correo: se ve el estado, y cancelar y reembolsar anula la preimposición", { skip }, silenciado(async () => {
  const vendedor = await usuario("SELLER");
  const operador = await usuario("ADMIN", { db: true });

  await conApp(async (pedir) => {
    const { id } = await ordenEnviada(pedir, vendedor, "correo");

    const estado = await pedir("GET", `/v2/lynxpack/orders/${id}/seguimiento`, vendedor);
    assert.equal(estado.status, 200, JSON.stringify(estado.body));
    assert.ok(estado.body.events.length >= 1);
    assert.equal(typeof estado.body.events[0].status, "string");

    const r = await pedir("POST", `/v2/lynxpack/orders/${id}/cancelar-y-reembolsar`, operador, { motivo: "prueba de punta a punta" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.order.status, "cancelada");
    assert.ok(r.body.order.payments.some((p) => p.status === "reembolsado"));

    // El simulador de Paq.ar registra la cancelación en el historial.
    const despues = await pedir("GET", `/v2/lynxpack/orders/${id}/seguimiento`, vendedor);
    assert.ok(despues.body.events.some((e) => /CANCELACION/i.test(e.status)));
  });
}));

test("enviada de Andreani: cancelar y reembolsar pide confirmar que el paquete no se entrega", { skip }, silenciado(async () => {
  const vendedor = await usuario("SELLER");
  const operador = await usuario("ADMIN", { db: true });

  await conApp(async (pedir) => {
    const { id } = await ordenEnviada(pedir, vendedor, "andreani");
    const ruta = `/v2/lynxpack/orders/${id}/cancelar-y-reembolsar`;

    const estado = await pedir("GET", `/v2/lynxpack/orders/${id}/seguimiento`, vendedor);
    assert.equal(estado.status, 200, JSON.stringify(estado.body));
    assert.ok(estado.body.events.length >= 1);

    const sinConfirmar = await pedir("POST", ruta, operador, { motivo: "prueba de punta a punta" });
    assert.equal(sinConfirmar.status, 409);
    assert.equal(sinConfirmar.body.code, "ANDREANI_CONFIRMAR");

    const r = await pedir("POST", ruta, operador, { motivo: "prueba de punta a punta", anuladoEnAndreani: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.order.status, "cancelada");
  });
}));

test("alta de Andreani sin documento del destinatario: se crea", { skip }, async () => {
  const vendedor = await usuario("SELLER");
  const quoteId = await cotizacion(vendedor.id, { rates: [TARIFA_ANDREANI], declaredValue: 15000 });

  await conApp(async (pedir) => {
    const r = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
      quoteId, carrier: "andreani", productType: "ANDR", deliveredType: "D",
      storeId: vendedor.storeId, sender: { ...REMITENTE, address: { ...REMITENTE.address, city: "Lanús Este" } },
      recipient: destinatario(),
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));

    const malo = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
      quoteId, carrier: "andreani", productType: "ANDR", deliveredType: "D",
      storeId: vendedor.storeId, sender: { ...REMITENTE, address: { ...REMITENTE.address, city: "Lanús Este" } },
      recipient: destinatario({ document: { type: "DNI", number: "12" } }),
    });
    assert.equal(malo.status, 400);
    assert.match(malo.body.error ?? JSON.stringify(malo.body), /documento del destinatario/);
  });
});
