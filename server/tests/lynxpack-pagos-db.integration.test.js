// El cobro contra un Postgres REAL: los índices únicos de pagos, la tabla de
// transiciones y las alertas tienen que decir lo mismo que las pruebas con
// el cliente falso.
//
// aplicarPago abre y cierra su propia transacción, así que no sirve el
// truco de deshacer todo al final: los datos llevan una marca y se borran.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test tests/

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

process.env.MP_ACCESS_TOKEN = "";

const pagos = require("../current/lynxpack/pagos");
const service = require("../current/lynxpack/service");

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const MARCA = `lp-pagos-db-${Date.now()}`;
// Ids de Mercado Pago numéricos y únicos para esta corrida.
const BASE_MP = String(Date.now()).slice(-10);
const usuarios = [];

test.after(async () => {
  if (!pool) return;
  if (usuarios.length) {
    const ordenes = `SELECT id FROM public.lynxpack_orders WHERE user_id = ANY($1::int[])`;
    await pool.query(`DELETE FROM public.lynxpack_payments WHERE order_id IN (${ordenes})`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_order_events WHERE order_id IN (${ordenes})`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_order_parcels WHERE order_id IN (${ordenes})`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_orders WHERE user_id = ANY($1::int[])`, [usuarios]);
    await pool.query(`DELETE FROM public.lynxpack_quotes WHERE user_id = ANY($1::int[])`, [usuarios]);
    await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [usuarios]);
  }
  await pool.end();
});

const PRECIO = 7755;

async function ordenNueva(client) {
  const marca = `${MARCA}-${usuarios.length}`;
  const { rows: [usuario] } = await client.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'SELLER') RETURNING id`,
    [marca, `${marca}@test.local`]
  );
  usuarios.push(usuario.id);

  const { rows: [quote] } = await client.query(
    `INSERT INTO public.lynxpack_quotes
       (user_id, postal_code_origin, postal_code_destination, delivered_type,
        weight_g, height_cm, width_cm, length_cm, volume_cm3, aforo_kg, billable_kg)
     VALUES ($1, '1846', '2000', 'D', 1000, 10, 10, 10, 1000, 1, 1) RETURNING id`,
    [usuario.id]
  );

  const persona = { name: "Ana", phone: "1", email: "a@x", address: { street: "A", number: "1", city: "Rosario", province: "Santa Fe", postalCode: "2000" } };

  return service.crearOrden(client, {
    userId: usuario.id,
    idempotencyKey: `${marca}-clave`,
    requestFingerprint: "a".repeat(64),
    quoteId: quote.id,
    carrier: "correo",
    productType: "CP",
    deliveredType: "D",
    priceAmount: PRECIO,
    declaredValue: 10000,
    postalCodeOrigin: "1846",
    postalCodeDestination: "2000",
    sender: persona,
    recipient: persona,
    parcels: [{ weight: 1000, height: 10, width: 10, length: 10, volumeCm3: 1000, aforoKg: 1, billableKg: 1 }],
  });
}

function mpFalso() {
  const preferencias = [];
  return {
    preferencias,
    async crearPreferencia(args) {
      preferencias.push(args);
      return { preferenceId: `PREF-${MARCA}-${args.orderId}`, initPoint: `https://mp.falso/${MARCA}/${args.orderId}`, raw: {} };
    },
  };
}

const pagoDeMp = (orderId, id, status, extra = {}) => ({
  id: `${BASE_MP}${id}`,
  status,
  statusDetail: extra.statusDetail ?? null,
  externalReference: String(orderId),
  amount: PRECIO,
  currency: "ARS",
  raw: { prueba: MARCA },
});

const avisos = [];
const deps = { notificar: async (aviso) => { avisos.push(aviso); } };

async function filas(client, orderId) {
  const { rows } = await client.query(
    `SELECT mp_payment_id, status, status_detail, alerta FROM public.lynxpack_payments WHERE order_id = $1 ORDER BY id`,
    [orderId]
  );
  return rows;
}

const estadoDe = async (client, orderId) =>
  (await client.query(`SELECT status, payment_id FROM public.lynxpack_orders WHERE id = $1`, [orderId])).rows[0];

test("rechazado y después aprobado en la misma preferencia: pagada, un solo aprobado; un segundo aprobado deja doble_cobro", { skip }, async () => {
  const client = await pool.connect();
  try {
    const orden = await ordenNueva(client);
    const mp = mpFalso();

    await pagos.iniciarPago(client, { orderId: orden.id }, { mercadopago: mp });
    assert.equal((await estadoDe(client, orden.id)).status, "pago_pendiente");

    // El comprador prueba una tarjeta que rebota...
    const rechazo = await pagos.aplicarPago(client, pagoDeMp(orden.id, 1, "rejected"), deps);
    assert.equal(rechazo.hacia, "pago_rechazado");

    // ...y en el mismo checkout paga con otra.
    const aprobado = await pagos.aplicarPago(client, pagoDeMp(orden.id, 2, "approved"), deps);
    assert.equal(aprobado.accion, "transicion");

    const pagada = await estadoDe(client, orden.id);
    assert.equal(pagada.status, "pagada");
    assert.equal(pagada.payment_id, `${BASE_MP}2`);
    assert.equal((await filas(client, orden.id)).filter((f) => f.status === "aprobado").length, 1);

    // Otro aprobado para la misma orden: la orden no se mueve y queda la alerta.
    const doble = await pagos.aplicarPago(client, pagoDeMp(orden.id, 3, "approved"), deps);
    assert.equal(doble.accion, "doble_aprobado");
    assert.equal((await estadoDe(client, orden.id)).status, "pagada");

    const tercero = (await filas(client, orden.id)).find((f) => f.mp_payment_id === `${BASE_MP}3`);
    assert.equal(tercero.status_detail, "aprobado_duplicado");
    assert.equal(tercero.alerta, "doble_cobro");

    // El mismo aviso otra vez no vuelve a avisar.
    await pagos.aplicarPago(client, pagoDeMp(orden.id, 3, "approved"), deps);
    await new Promise((r) => setImmediate(r));
    assert.equal(avisos.filter((a) => a.orderId === orden.id && a.alerta === "doble_cobro").length, 1);
    assert.equal(mp.preferencias.length, 1);
  } finally {
    client.release();
  }
});

test("reabrir el cobro tras un rechazo da el mismo link; un reembolso del pago de la orden la cancela", { skip }, async () => {
  const client = await pool.connect();
  try {
    const orden = await ordenNueva(client);
    const mp = mpFalso();

    const primero = await pagos.iniciarPago(client, { orderId: orden.id }, { mercadopago: mp });
    await pagos.aplicarPago(client, pagoDeMp(orden.id, 4, "rejected"), deps);

    const segundo = await pagos.iniciarPago(client, { orderId: orden.id, actorUserId: usuarios.at(-1) }, { mercadopago: mp });
    assert.equal(segundo.reutilizado, true);
    assert.equal(segundo.initPoint, primero.initPoint);
    assert.equal(mp.preferencias.length, 1);
    assert.equal((await estadoDe(client, orden.id)).status, "pago_pendiente");

    await pagos.aplicarPago(client, pagoDeMp(orden.id, 5, "approved"), deps);
    assert.equal((await estadoDe(client, orden.id)).status, "pagada");

    const reembolso = await pagos.aplicarPago(client, pagoDeMp(orden.id, 5, "refunded", { statusDetail: "refunded" }), deps);
    assert.equal(reembolso.hacia, "cancelada");
    assert.equal((await estadoDe(client, orden.id)).status, "cancelada");

    const fila = (await filas(client, orden.id)).find((f) => f.mp_payment_id === `${BASE_MP}5`);
    assert.equal(fila.status, "reembolsado");
    assert.equal(fila.alerta, "reembolsado");
  } finally {
    client.release();
  }
});

// LYNX-PAY-01: dos webhooks a la vez para la misma orden, con pagos
// distintos. El primero reclama el intento abierto y queda frenado justo
// antes del COMMIT; el segundo elige la misma fila y espera su candado.
// Postgres, al soltarlo, vuelve a mirar solo el WHERE de afuera del reclamo:
// con `id = (…)` solo, el segundo pisaba el pago del primero y el aprobado
// desaparecía de la tabla con la orden ya pagada por él.
async function esperarQueEspere(db, pid) {
  for (let i = 0; i < 250; i += 1) {
    const { rows: [{ n }] } = await db.query(`SELECT cardinality(pg_blocking_pids($1)) AS n`, [pid]);
    if (n > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("el segundo webhook nunca quedó esperando al primero");
}

async function carreraDeWebhooks(primerPago, segundoPago) {
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    const orden = await ordenNueva(a);
    await pagos.iniciarPago(a, { orderId: orden.id }, { mercadopago: mpFalso() });

    let soltar;
    let enCommit;
    const puerta = new Promise((r) => { soltar = r; });
    const llegoAlCommit = new Promise((r) => { enCommit = r; });
    const frenadoAntesDelCommit = {
      query: (texto, ...resto) => {
        if (texto !== "COMMIT") return a.query(texto, ...resto);
        enCommit();
        return puerta.then(() => a.query(texto, ...resto));
      },
    };

    const primero = pagos.aplicarPago(frenadoAntesDelCommit, primerPago(orden.id), deps);
    await Promise.race([llegoAlCommit, primero.then(() => { throw new Error("el primero terminó sin llegar al COMMIT"); })]);

    const { rows: [{ pid }] } = await b.query(`SELECT pg_backend_pid() AS pid`);
    const segundo = pagos.aplicarPago(b, segundoPago(orden.id), deps);
    await esperarQueEspere(a, pid);
    soltar();

    const [r1, r2] = await Promise.all([primero, segundo]);
    return { orden, r1, r2, filas: await filas(a, orden.id), estado: await estadoDe(a, orden.id) };
  } finally {
    a.release();
    b.release();
  }
}

test("carrera: un aprobado y un rechazado a la vez, cada pago queda en su fila y la orden pagada por el aprobado", { skip }, async () => {
  const { r1, filas: f, estado } = await carreraDeWebhooks(
    (orderId) => pagoDeMp(orderId, 6, "approved"),
    (orderId) => pagoDeMp(orderId, 7, "rejected")
  );

  assert.equal(r1.accion, "transicion");
  assert.equal(estado.status, "pagada");
  assert.equal(estado.payment_id, `${BASE_MP}6`);

  const aprobado = f.find((x) => x.mp_payment_id === `${BASE_MP}6`);
  const rechazado = f.find((x) => x.mp_payment_id === `${BASE_MP}7`);
  assert.ok(aprobado, "el aprobado sigue en la tabla");
  assert.equal(aprobado.status, "aprobado");
  assert.ok(rechazado, "el rechazado tiene su propia fila");
  assert.equal(rechazado.status, "rechazado");
});

test("carrera: dos aprobados distintos a la vez, el segundo queda como doble cobro y el primero no se pisa", { skip }, async () => {
  const { r2, filas: f, estado } = await carreraDeWebhooks(
    (orderId) => pagoDeMp(orderId, 8, "approved"),
    (orderId) => pagoDeMp(orderId, 9, "approved")
  );

  assert.equal(r2.accion, "doble_aprobado");
  assert.equal(estado.status, "pagada");
  assert.equal(estado.payment_id, `${BASE_MP}8`);

  const primero = f.find((x) => x.mp_payment_id === `${BASE_MP}8`);
  const segundo = f.find((x) => x.mp_payment_id === `${BASE_MP}9`);
  assert.equal(primero?.status, "aprobado");
  assert.equal(segundo?.status_detail, "aprobado_duplicado");
  assert.equal(segundo?.alerta, "doble_cobro");
  assert.equal(f.filter((x) => x.status === "aprobado").length, 1);
});
