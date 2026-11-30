// LynxPack y el remitente contra un Postgres REAL (mismo patrón que
// gps-ops-permits-db): quién entra a /v2/lynxpack (auditoría 31-oct, S7) y
// qué devuelven los remitentes. El router de verdad, con req.user puesto
// desde una cabecera en lugar de verifyToken.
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
// router.
if (HAS_DB) {
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
}
Object.assign(process.env, { MP_ACCESS_TOKEN: "", ANDREANI_CLIENT_CODE: "", PAQAR_API_KEY: "" });

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const MARCA = `lp-rem-db-${Date.now()}`;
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
  if (usuarios.length) await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [usuarios]);
  await pool.end();
  await require("../config/database").pool.end().catch(() => {});
});

async function usuario(rol, { db = false, finance = false } = {}) {
  const marca = `${MARCA}-${usuarios.length}`;
  const { rows: [fila] } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', $3) RETURNING id`,
    [marca, `${marca}@test.local`, rol]
  );
  usuarios.push(fila.id);
  if (rol === "ADMIN") {
    await pool.query(
      `INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, active)
       VALUES ($1, $2, FALSE, FALSE, $3, TRUE)`,
      [fila.id, db, finance]
    );
  }
  return { id: fila.id, username: marca, rol };
}

// Un SELLER con su ficha (razón social y CUIT) y una tienda.
async function vendedorConTienda({ razonSocial = "Mates del Sur SRL", cuit = "30712345679", cp = 1828 } = {}) {
  const vendedor = await usuario("SELLER");
  const { rows: [seller] } = await pool.query(
    `INSERT INTO public.seller_data (user_id, razon_social, cuit) VALUES ($1, $2, $3) RETURNING id`,
    [vendedor.id, razonSocial, cuit]
  );
  const { rows: [tienda] } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, codigo_postal, direccion, active) VALUES ($1, $2, 'Belgrano 1234, Banfield', TRUE) RETURNING id::int AS id`,
    [`${MARCA} tienda ${tiendas.length}`, cp]
  );
  tiendas.push(tienda.id);
  await pool.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [seller.id, tienda.id]);
  return { vendedor, tienda: tienda.id };
}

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
   S7: quién opera LynxPack y qué devuelven los remitentes
   ========================= */

test("un ADMIN sin db_access no entra a LynxPack (403); con db_access y el SELLER, sí", { skip }, async () => {
  const picker = await usuario("ADMIN");
  const liquidaciones = await usuario("ADMIN", { finance: true });
  const operador = await usuario("ADMIN", { db: true });
  const { vendedor } = await vendedorConTienda();

  await conApp(async (pedir) => {
    for (const ruta of ["/v2/lynxpack/orders", "/v2/lynxpack/quotes", "/v2/lynxpack/senders"]) {
      assert.equal((await pedir("GET", ruta, picker)).status, 403, `sin capacidad ${ruta}`);
      assert.equal((await pedir("GET", ruta, liquidaciones)).status, 403, `finance_access ${ruta}`);
      assert.equal((await pedir("GET", ruta, operador)).status, 200, `db_access ${ruta}`);
      assert.equal((await pedir("GET", ruta, vendedor)).status, 200, `SELLER ${ruta}`);
    }
  });
});

test("la lista de remitentes no trae datos del vendedor; el de una tienda, solo si es propia", { skip }, async () => {
  const { vendedor, tienda } = await vendedorConTienda();
  const otro = await vendedorConTienda({ razonSocial: "Otra SA", cuit: "30700000001" });

  await conApp(async (pedir) => {
    const lista = await pedir("GET", "/v2/lynxpack/senders", vendedor);
    assert.equal(lista.status, 200);
    assert.deepEqual(lista.body.stores.map((s) => s.id), [tienda]);
    assert.deepEqual(Object.keys(lista.body.stores[0]).sort(), ["id", "name", "saved"]);
    assert.ok(!JSON.stringify(lista.body).includes("30712345679"), "la lista no trae el CUIT");

    const propia = await pedir("GET", `/v2/lynxpack/senders/${tienda}`, vendedor);
    assert.equal(propia.status, 200);
    assert.equal(propia.body.store.sender.name, "Mates del Sur SRL");

    assert.equal((await pedir("GET", `/v2/lynxpack/senders/${otro.tienda}`, vendedor)).status, 404);
  });
});

/* =========================
   T8: la identidad del remitente sale de la ficha
   ========================= */

async function cotizacion(userId, { origen = "1828", destino = "2000" } = {}) {
  const { rows: [fila] } = await pool.query(
    `INSERT INTO public.lynxpack_quotes
       (user_id, postal_code_origin, postal_code_destination, delivered_type,
        weight_g, height_cm, width_cm, length_cm, volume_cm3, aforo_kg, billable_kg, rates)
     VALUES ($1, $2, $3, 'D', 1000, 10, 10, 10, 1000, 1, 1, $4) RETURNING id`,
    [userId, origen, destino, JSON.stringify([{ carrier: "correo", productType: "CP", deliveredType: "D", service: "Clásico", price: 5000 }])]
  );
  return fila.id;
}

const DIRECCION_TIENDA = { street: "Belgrano", number: "1234", city: "Banfield", province: "Buenos Aires", postalCode: "1828" };
const DESTINATARIO = {
  name: "Ana Pérez", phone: "3410000000", email: "ana@test.local",
  address: { street: "Córdoba", number: "1000", city: "Rosario", province: "Santa Fe", postalCode: "2000" },
};

test("el remitente de una tienda firma con la razón social y el CUIT de la ficha, diga lo que diga el formulario", { skip }, async () => {
  const { vendedor, tienda } = await vendedorConTienda();
  const quoteId = await cotizacion(vendedor.id);

  // Un guardado viejo con otro nombre tampoco manda.
  await pool.query(
    `INSERT INTO public.lynxpack_senders (store_id, sender) VALUES ($1, $2)`,
    [tienda, JSON.stringify({ name: "Nombre Viejo", phone: "1", email: "v@x", document: { type: "CUIT", number: "20111111112" }, address: DIRECCION_TIENDA })]
  );

  await conApp(async (pedir) => {
    const detalle = await pedir("GET", `/v2/lynxpack/senders/${tienda}`, vendedor);
    assert.equal(detalle.body.store.sender.name, "Mates del Sur SRL");
    assert.deepEqual(detalle.body.store.sender.document, { type: "CUIT", number: "30712345679" });

    const alta = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
      quoteId, carrier: "correo", productType: "CP", deliveredType: "D", declaredValue: 15000,
      storeId: tienda,
      sender: {
        name: "Otra Empresa SA", phone: "1155550000", email: "ventas@mates.test",
        document: { type: "CUIT", number: "20111111112" }, address: DIRECCION_TIENDA,
      },
      recipient: DESTINATARIO,
    });

    assert.equal(alta.status, 201, JSON.stringify(alta.body));
    assert.equal(alta.body.order.sender.name, "Mates del Sur SRL");
    assert.deepEqual(alta.body.order.sender.document, { type: "CUIT", number: "30712345679" });
    // Lo de contacto y la dirección sí son del formulario.
    assert.equal(alta.body.order.sender.phone, "1155550000");
  });
});

test("una tienda del SELLER que Lynx desactivó no se usa como remitente: ni el detalle ni el alta", { skip }, async () => {
  const { vendedor, tienda } = await vendedorConTienda();
  const quoteId = await cotizacion(vendedor.id);
  await pool.query(`UPDATE public.store_data SET active = FALSE WHERE id = $1`, [tienda]);

  await conApp(async (pedir) => {
    // La lista ya no la mostraba; el detalle y el alta, pedidos directo, sí.
    assert.deepEqual((await pedir("GET", "/v2/lynxpack/senders", vendedor)).body.stores, []);
    assert.equal((await pedir("GET", `/v2/lynxpack/senders/${tienda}`, vendedor)).status, 404);

    const alta = await pedir("POST", "/v2/lynxpack/orders", vendedor, {
      quoteId, carrier: "correo", productType: "CP", deliveredType: "D", declaredValue: 15000,
      storeId: tienda,
      sender: { name: "Mates del Sur SRL", phone: "1155550000", email: "ventas@mates.test", address: DIRECCION_TIENDA },
      recipient: DESTINATARIO,
    });
    assert.equal(alta.status, 404, JSON.stringify(alta.body));
  });

  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM public.lynxpack_orders WHERE user_id = $1`, [vendedor.id]);
  assert.equal(rows[0].n, 0);
});

/* =========================
   P6c: la localidad, contra el padrón de Andreani (simulado)
   ========================= */

test("Andreani: una localidad que no está en el padrón del CP da 409; la del padrón pasa, escrita como en el padrón", { skip }, async () => {
  const { vendedor, tienda } = await vendedorConTienda();
  // Con el valor declarado en la cotización: desde P2, en Andreani el alta no
  // sale de una cotización sin él.
  const { rows: [quote] } = await pool.query(
    `INSERT INTO public.lynxpack_quotes
       (user_id, postal_code_origin, postal_code_destination, delivered_type,
        weight_g, height_cm, width_cm, length_cm, volume_cm3, aforo_kg, billable_kg, rates, declared_value)
     VALUES ($1, '1828', '2000', 'D', 1000, 10, 10, 10, 1000, 1, 1, $2, 15000) RETURNING id`,
    [vendedor.id, JSON.stringify([{ carrier: "andreani", productType: "ANDR", deliveredType: "D", service: "Andreani a domicilio", price: 6000 }])]
  );
  const alta = (recipientCity, senderCity = "Banfield") => ({
    quoteId: quote.id, carrier: "andreani", productType: "ANDR", deliveredType: "D", declaredValue: 15000,
    storeId: tienda,
    sender: { name: "x", phone: "1155550000", email: "ventas@mates.test", address: { ...DIRECCION_TIENDA, city: senderCity } },
    recipient: {
      ...DESTINATARIO,
      document: { type: "DNI", number: "30123456" },
      address: { ...DESTINATARIO.address, city: recipientCity },
    },
  });

  await conApp(async (pedir) => {
    const destinatario = await pedir("POST", "/v2/lynxpack/orders", vendedor, alta("Funes"));
    assert.equal(destinatario.status, 409, JSON.stringify(destinatario.body));
    assert.equal(destinatario.body.codigo, "localidad_fuera_de_padron");
    assert.match(destinatario.body.error, /destinatario.*Rosario/);

    const remitente = await pedir("POST", "/v2/lynxpack/orders", vendedor, alta("Rosario", "Lomas de Zamora"));
    assert.equal(remitente.status, 409);
    assert.match(remitente.body.error, /remitente/);

    const bien = await pedir("POST", "/v2/lynxpack/orders", vendedor, alta("rosario", "banfield"));
    assert.equal(bien.status, 201, JSON.stringify(bien.body));
    assert.equal(bien.body.order.recipient.address.city, "Rosario");
    assert.equal(bien.body.order.sender.address.city, "Banfield");

    const selector = await pedir("GET", "/v2/lynxpack/localities?carrier=andreani&postalCode=2000", vendedor);
    assert.deepEqual(selector.body.localities, ["Rosario"]);
    assert.equal(selector.body.padron, true);
  });
});

/* =========================
   «Cobros a revisar»: también Liquidaciones
   ========================= */

test("Cobros a revisar: Liquidaciones (finance_access) los ve y los resuelve sin operar LynxPack; un admin sin capacidad, no", { skip }, async () => {
  const liquidaciones = await usuario("ADMIN", { finance: true });
  const sinCapacidad = await usuario("ADMIN");
  // Una alerta que no existe: si el guardia deja pasar, la ruta contesta 404.
  const resolver = "/v2/lynxpack/orders/2147483000/alertas/2147483000/resolver";

  await conApp(async (pedir) => {
    assert.equal((await pedir("GET", "/v2/lynxpack/orders/alertas", liquidaciones)).status, 200);
    assert.equal((await pedir("POST", resolver, liquidaciones)).status, 404);
    // El resto de LynxPack sigue siendo de quien tiene db_access.
    assert.equal((await pedir("GET", "/v2/lynxpack/orders", liquidaciones)).status, 403);

    assert.equal((await pedir("GET", "/v2/lynxpack/orders/alertas", sinCapacidad)).status, 403);
    assert.equal((await pedir("POST", resolver, sinCapacidad)).status, 403);
  });
});
