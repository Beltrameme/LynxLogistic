// Pruebas del cobro (current/lynxpack/pagos.js) y del adaptador de Mercado
// Pago (utils/mercadopago.js).
//
// El contrato que se defiende: del webhook solo se toma el id (el estado se
// lee de vuelta de la API), reprocesar no cambia nada, un aprobado por otro
// monto no paga la orden, y ningún desenlace de Mercado Pago puede sacar a
// una orden del eje del envío ni "despagar" una pagada.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// Sin token, el adaptador queda en modo simulado pase lo que pase en el .env.
process.env.MP_ACCESS_TOKEN = "";
delete process.env.MP_WEBHOOK_SECRET;

const mercadopago = require("../utils/mercadopago");
const pagos = require("../current/lynxpack/pagos");
const service = require("../current/lynxpack/service");

const { ESTADOS } = service;

/* =========================
   Piezas falsas
   ========================= */

function ordenRow(extra = {}) {
  return {
    id: 42,
    status: "cotizada",
    product_type: "CP",
    delivered_type: "D",
    price_amount: "7755.00",
    price_currency: "ARS",
    declared_value: "15000.00",
    ...extra,
  };
}

// El mismo Postgres falso de las pruebas del despacho: matchers con
// (texto, params) y respuestas que se consumen en orden.
function clienteFalso(programa = []) {
  const consultas = [];
  const pendientes = [...programa];

  return {
    consultas,
    async query(text, params) {
      consultas.push({ text, params });

      const indice = pendientes.findIndex((p) => p.match(text, params ?? []));

      if (indice === -1) return { rows: [] };

      const [respuesta] = pendientes.splice(indice, 1);

      // Una entrada con `error` hace fallar la consulta como lo haría
      // Postgres: es la única forma de probar los caminos que existen para
      // atajar el choque contra un índice único.
      if (respuesta.error) throw respuesta.error;

      return { rows: respuesta.rows };
    },
  };
}

const esSelectOrden = (text) =>
  /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(text);

const esUpdateHacia = (estado) => (text, params) =>
  /UPDATE public\.lynxpack_orders/.test(text) && params[0] === estado;

const esCount = (text) => /COUNT\(\*\)/.test(text);

// La capa 1: el link de la orden (una sola preferencia por orden).
const esIntentoAbierto = (text) => /init_point IS NOT NULL/.test(text);

const esAlerta = (text) => /UPDATE public\.lynxpack_payments/.test(text) && /SET alerta = \$2/.test(text);

const esPasoPorId = (text) =>
  /UPDATE public\.lynxpack_payments/.test(text) && /WHERE mp_payment_id = \$1 AND order_id = \$5/.test(text);

// El aviso a Liquidaciones sale en una promesa aparte, después del COMMIT.
const enseguida = () => new Promise((r) => setImmediate(r));

function avisosFalsos() {
  const avisos = [];
  return { avisos, notificar: async (aviso) => { avisos.push(aviso); } };
}

const esInsertPago = (text) => /INSERT INTO public\.lynxpack_payments/.test(text);

const esReclamoDeIntento = (text) =>
  /UPDATE public\.lynxpack_payments/.test(text) && /mp_payment_id IS NULL/.test(text);

const esEvidenciaDuplicado = (text) =>
  /INSERT INTO public\.lynxpack_payments/.test(text) && /aprobado_duplicado/.test(text);

// El choque contra un índice único, tal como lo reporta node-postgres.
function choqueUnico(constraint) {
  const error = new Error(`duplicate key value violates unique constraint "${constraint}"`);

  error.code = "23505";
  error.constraint = constraint;

  return error;
}

function mpFalso(pago) {
  const llamadas = { crearPreferencia: [], obtenerPago: [] };

  return {
    llamadas,
    async crearPreferencia(args) {
      llamadas.crearPreferencia.push(args);

      return {
        preferenceId: "PREF-1",
        initPoint: "https://mp.falso/checkout/PREF-1",
        raw: {},
      };
    },
    async obtenerPago(paymentId) {
      llamadas.obtenerPago.push(paymentId);
      return pago;
    },
  };
}

/* =========================
   iniciarPago
   ========================= */

test("abrir el cobro de una orden cotizada crea la preferencia y pasa a pago_pendiente", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow()] },
    { match: esCount, rows: [{ n: 0 }] },
    {
      match: esUpdateHacia(ESTADOS.PAGO_PENDIENTE),
      rows: [ordenRow({ status: "pago_pendiente" })],
    },
  ]);

  const resultado = await pagos.iniciarPago(
    client,
    { orderId: 42, actorUserId: 7 },
    { mercadopago: mp }
  );

  assert.equal(resultado.reutilizado, false);
  assert.equal(resultado.initPoint, "https://mp.falso/checkout/PREF-1");

  // La preferencia lleva el monto congelado y la clave de idempotencia.
  const pedido = mp.llamadas.crearPreferencia[0];
  assert.equal(pedido.amount, 7755);
  assert.equal(pedido.orderId, 42);
  assert.match(pedido.idempotencyKey, /^lynxpack-orden-42-intento-1$/);

  // Quedó la fila del intento y la transición.
  assert.ok(client.consultas.some((c) => esInsertPago(c.text)));
  assert.ok(client.consultas.some((c) => esUpdateHacia(ESTADOS.PAGO_PENDIENTE)(c.text, c.params)));
});

test("reabrir un cobro abierto devuelve el mismo link y no llama a Mercado Pago", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    {
      match: esIntentoAbierto,
      rows: [{ init_point: "https://mp.falso/checkout/VIEJO", preference_id: "VIEJA" }],
    },
  ]);

  const resultado = await pagos.iniciarPago(client, { orderId: 42 }, { mercadopago: mp });

  assert.equal(resultado.reutilizado, true);
  assert.equal(resultado.initPoint, "https://mp.falso/checkout/VIEJO");
  assert.equal(mp.llamadas.crearPreferencia.length, 0);
});

test("una orden rechazada admite reintentar el pago sobre la MISMA orden", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_rechazado" })] },
    { match: esCount, rows: [{ n: 1 }] },
    {
      match: esUpdateHacia(ESTADOS.PAGO_PENDIENTE),
      rows: [ordenRow({ status: "pago_pendiente" })],
    },
  ]);

  const resultado = await pagos.iniciarPago(client, { orderId: 42, actorUserId: 7 }, { mercadopago: mp });

  assert.equal(resultado.reutilizado, false);
  assert.equal(mp.llamadas.crearPreferencia.length, 1);
  // Segundo intento → otra clave de idempotencia hacia Mercado Pago.
  assert.match(mp.llamadas.crearPreferencia[0].idempotencyKey, /intento-2$/);

  const transicion = client.consultas.find((c) =>
    esUpdateHacia(ESTADOS.PAGO_PENDIENTE)(c.text, c.params)
  );
  assert.match(String(transicion.params[1]), /Reintento/);
});

test("con la cotización vencida no se abre el cobro ni se llama a Mercado Pago", async () => {
  const mp = mpFalso();
  const vieja = new Date(Date.now() - 31 * 60_000).toISOString();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ quote_id: 9 })] },
    {
      match: (t) => /SELECT created_at FROM public\.lynxpack_quotes/.test(t),
      rows: [{ created_at: vieja }],
    },
  ]);

  await assert.rejects(
    pagos.iniciarPago(client, { orderId: 42 }, { mercadopago: mp }),
    pagos.CotizacionVencidaError
  );

  assert.equal(mp.llamadas.crearPreferencia.length, 0);
});

test("una cotización fresca pasa el control de vigencia", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ quote_id: 9 })] },
    {
      match: (t) => /SELECT created_at FROM public\.lynxpack_quotes/.test(t),
      rows: [{ created_at: new Date().toISOString() }],
    },
    { match: esCount, rows: [{ n: 0 }] },
    {
      match: esUpdateHacia(ESTADOS.PAGO_PENDIENTE),
      rows: [ordenRow({ status: "pago_pendiente" })],
    },
  ]);

  const resultado = await pagos.iniciarPago(client, { orderId: 42 }, { mercadopago: mp });

  assert.equal(resultado.reutilizado, false);
  assert.equal(mp.llamadas.crearPreferencia.length, 1);
});

test("una orden que ya está pagada no vuelve a cobrar", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada" })] },
  ]);

  await assert.rejects(
    pagos.iniciarPago(client, { orderId: 42 }, { mercadopago: mp }),
    service.TransicionInvalidaError
  );

  assert.equal(mp.llamadas.crearPreferencia.length, 0);
});

/* =========================
   procesarPago
   ========================= */

function pagoDeMp(extra = {}) {
  return {
    id: "111222333",
    status: "approved",
    statusDetail: "accredited",
    externalReference: "42",
    amount: 7755,
    currency: "ARS",
    raw: {},
    ...extra,
  };
}

test("un pago aprobado marca la orden pagada y guarda el payment_id", async () => {
  const mp = mpFalso(pagoDeMp());
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
    { match: esUpdateHacia(ESTADOS.PAGADA), rows: [ordenRow({ status: "pagada" })] },
  ]);

  const resultado = await pagos.procesarPago(
    client,
    { paymentId: "111222333" },
    { mercadopago: mp }
  );

  assert.equal(resultado.ok, true);
  assert.equal(resultado.accion, "transicion");
  assert.equal(resultado.hacia, ESTADOS.PAGADA);

  const transicion = client.consultas.find((c) =>
    esUpdateHacia(ESTADOS.PAGADA)(c.text, c.params)
  );
  assert.match(transicion.text, /payment_id/);
  assert.ok(transicion.params.includes("111222333"));
});

test("un pago rechazado deja la orden en pago_rechazado", async () => {
  const mp = mpFalso(pagoDeMp({ status: "rejected", statusDetail: "cc_rejected" }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
    {
      match: esUpdateHacia(ESTADOS.PAGO_RECHAZADO),
      rows: [ordenRow({ status: "pago_rechazado" })],
    },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp });

  assert.equal(resultado.ok, true);
  assert.equal(resultado.hacia, ESTADOS.PAGO_RECHAZADO);
});

test("un pago pendiente registra la fila y no toca la orden", async () => {
  const mp = mpFalso(pagoDeMp({ status: "pending", statusDetail: null }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp });

  assert.equal(resultado.ok, true);
  assert.equal(resultado.accion, "sin_transicion");
  assert.equal(
    client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)),
    false
  );
});

test("reprocesar un aprobado sobre una orden ya pagada es un no-op declarado", async () => {
  const mp = mpFalso(pagoDeMp());
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada" })] },
    // guardarPago: el UPDATE por mp_payment_id ya la encuentra.
    { match: (t) => /WHERE mp_payment_id = \$1/.test(t), rows: [{ id: 1 }] },
    // la transición condicional no matchea y la relectura dice 'pagada'
    { match: (t) => /SELECT status FROM/.test(t), rows: [{ status: "pagada" }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp });

  assert.equal(resultado.ok, true);
  assert.equal(resultado.accion, "ya_procesado");
});

test("un aprobado sobre una orden rechazada la pasa a pagada (reintento en la misma preferencia)", async () => {
  const mp = mpFalso(pagoDeMp());
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_rechazado" })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
    { match: esUpdateHacia(ESTADOS.PAGADA), rows: [ordenRow({ status: "pagada" })] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp });

  assert.equal(resultado.ok, true);
  assert.equal(resultado.accion, "transicion");
  assert.equal(resultado.hacia, ESTADOS.PAGADA);

  // La escritura condicional acepta `pago_rechazado` como origen (último
  // parámetro del UPDATE).
  const transicion = client.consultas.find((c) => esUpdateHacia(ESTADOS.PAGADA)(c.text, c.params));
  assert.ok(transicion.params.at(-1).includes(ESTADOS.PAGO_RECHAZADO));
});

test("reabrir el cobro de una orden rechazada devuelve el MISMO link y no llama a crearPreferencia", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_rechazado" })] },
    // El intento rechazado usó el link y su fila ya no está `iniciado`.
    {
      match: esIntentoAbierto,
      rows: [{ status: "rechazado", init_point: "https://mp.falso/checkout/PREF-1", preference_id: "PREF-1" }],
    },
    { match: esUpdateHacia(ESTADOS.PAGO_PENDIENTE), rows: [ordenRow({ status: "pago_pendiente" })] },
  ]);

  const resultado = await pagos.iniciarPago(client, { orderId: 42, actorUserId: 7 }, { mercadopago: mp });

  assert.equal(resultado.reutilizado, true);
  assert.equal(resultado.initPoint, "https://mp.falso/checkout/PREF-1");
  assert.equal(mp.llamadas.crearPreferencia.length, 0);
  assert.ok(!client.consultas.some((c) => esInsertPago(c.text)));

  // La orden vuelve a cobro, con el mismo link.
  const transicion = client.consultas.find((c) => esUpdateHacia(ESTADOS.PAGO_PENDIENTE)(c.text, c.params));
  assert.match(String(transicion.params[1]), /Reintento/);
});

test("un rechazo que llega con la orden ya pagada es un rechazo tardío, no un conflicto", async () => {
  const mp = mpFalso(pagoDeMp({ id: "999", status: "rejected", statusDetail: "cc_rejected_other_reason" }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada", payment_id: "111222333" })] },
    { match: (t) => /SELECT status FROM/.test(t), rows: [{ status: "pagada" }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "999" }, { mercadopago: mp });

  assert.equal(resultado.ok, true);
  assert.equal(resultado.accion, "rechazo_tardio");
  assert.equal(resultado.alerta, undefined);
});

test("un aprobado sobre una orden cancelada deja la alerta aprobado_sin_orden y avisa", async () => {
  const mp = mpFalso(pagoDeMp());
  const { avisos, notificar } = avisosFalsos();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "cancelada" })] },
    { match: esReclamoDeIntento, rows: [{ id: 1, status: "aprobado" }] },
    { match: (t) => /SELECT status FROM/.test(t), rows: [{ status: "cancelada" }] },
    { match: esAlerta, rows: [{ id: 1 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp, notificar });
  await enseguida();

  assert.equal(resultado.accion, "conflicto");
  assert.equal(resultado.alerta, "aprobado_sin_orden");

  // La alerta se escribe antes del COMMIT, en la transacción del pago.
  const textos = client.consultas.map((c) => c.text);
  const alerta = client.consultas.find((c) => esAlerta(c.text));
  assert.deepEqual(alerta.params, [1, "aprobado_sin_orden"]);
  assert.ok(textos.findIndex((t) => esAlerta(t)) < textos.indexOf("COMMIT"));

  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].alerta, "aprobado_sin_orden");
  assert.equal(avisos[0].orderId, 42);
});

test("un aprobado por otro monto no paga la orden", async () => {
  const mp = mpFalso(pagoDeMp({ amount: 100 }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp });

  assert.equal(resultado.ok, false);
  assert.equal(resultado.accion, "monto_distinto");
  assert.equal(resultado.alerta, "monto_distinto");
  assert.equal(
    client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)),
    false
  );
});

test("un pago sin orden de referencia se descarta con motivo", async () => {
  const mp = mpFalso(pagoDeMp({ externalReference: "otra-cosa" }));
  const client = clienteFalso();

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp });

  assert.equal(resultado.ok, false);
  assert.equal(resultado.accion, "descartado");
});

/* =========================
   La firma del webhook
   ========================= */

test("la firma correcta valida y la adulterada no", () => {
  process.env.MP_WEBHOOK_SECRET = "secreto-de-prueba";

  const ts = "1724500000";
  const dataId = "111222333";
  const xRequestId = "req-abc";
  const manifiesto = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const v1 = crypto.createHmac("sha256", "secreto-de-prueba").update(manifiesto).digest("hex");

  const buena = mercadopago.validarFirmaWebhook({
    xSignature: `ts=${ts},v1=${v1}`,
    xRequestId,
    dataId,
  });

  assert.equal(buena.valida, true);

  const mala = mercadopago.validarFirmaWebhook({
    xSignature: `ts=${ts},v1=${"0".repeat(64)}`,
    xRequestId,
    dataId,
  });

  assert.equal(mala.valida, false);

  const incompleta = mercadopago.validarFirmaWebhook({
    xSignature: `ts=${ts}`,
    xRequestId,
    dataId,
  });

  assert.equal(incompleta.valida, false);

  delete process.env.MP_WEBHOOK_SECRET;
});

test("sin secreto configurado la firma no se exige (y se avisa por qué)", () => {
  delete process.env.MP_WEBHOOK_SECRET;

  const resultado = mercadopago.validarFirmaWebhook({
    xSignature: undefined,
    xRequestId: undefined,
    dataId: "1",
  });

  assert.equal(resultado.valida, true);
  assert.match(resultado.motivo, /sin secreto/);
});

/* =========================
   El modo simulado
   ========================= */

test("el simulador fabrica el pago con el desenlace pedido y lo sirve como la API", async () => {
  mercadopago._reiniciarSimulado();

  assert.equal(mercadopago.esSimulado(), true);

  const id = mercadopago.simularResultado({ orderId: 42, resultado: "aprobado", amount: 7755 });

  assert.match(id, /^SIMPAY-/);

  const pago = await mercadopago.obtenerPago(id);

  assert.equal(pago.status, "approved");
  assert.equal(pago.externalReference, "42");
  assert.equal(pago.amount, 7755);

  assert.throws(
    () => mercadopago.simularResultado({ orderId: 1, resultado: "explotado" }),
    /desconocido/
  );

  await assert.rejects(mercadopago.obtenerPago("SIMPAY-NO-EXISTE"), /no conoce/);
});

test("la preferencia simulada tiene la forma de la real", async () => {
  const preferencia = await mercadopago.crearPreferencia({
    orderId: 42,
    titulo: "prueba",
    amount: 7755,
  });

  assert.ok(preferencia.preferenceId.startsWith("SIMPREF-42"));
  assert.match(preferencia.initPoint, /^simulado:\/\//);
});

/* =========================
   Doble cobro
   =========================

   Dos pagos aprobados para la misma orden es plata que hay que devolver: la
   orden no se toca y el segundo queda marcado para que lo mire una persona.
   La defensa vive en la base (el índice "aprobado, uno solo por orden") y el
   código tiene que reaccionar igual venga por donde venga el choque. Estos
   caminos no estaban probados, y el del reclamo estaba roto: la excepción se
   escapaba y el webhook contestaba 500 para siempre. */

test("un SEGUNDO aprobado detectado al reclamar el intento abierto queda como doble cobro", async () => {
  const pago = {
    id: "MP-2",
    status: "approved",
    statusDetail: "accredited",
    externalReference: "42",
    amount: 7755,
    currency: "ARS",
    raw: {},
  };

  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada" })] },
    // La fila de este pago todavía no existe...
    { match: (text) => /UPDATE public\.lynxpack_payments/.test(text) && /SET status = \$2/.test(text), rows: [] },
    // ...y al reclamar el intento abierto choca con "aprobado, uno solo por orden".
    { match: esReclamoDeIntento, error: choqueUnico("ux_lynxpack_payments_aprobado") },
    {
      match: esEvidenciaDuplicado,
      rows: [{ id: 9, status: "pendiente", status_detail: "aprobado_duplicado" }],
    },
  ]);

  const resultado = await pagos.procesarPago(
    client,
    { paymentId: "MP-2" },
    { mercadopago: mpFalso(pago) }
  );

  assert.equal(resultado.ok, false);
  assert.equal(resultado.accion, "doble_aprobado");
  assert.match(resultado.motivo, /hay que devolver uno/);

  // El choque se atajó con un savepoint: sin eso, dentro de la transacción la
  // consulta siguiente fallaría con "current transaction is aborted".
  assert.ok(client.consultas.some((c) => /ROLLBACK TO SAVEPOINT/.test(c.text)));

  // Y la orden no se movió.
  assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));
});

test("un SEGUNDO aprobado detectado al insertar también queda como doble cobro", async () => {
  const pago = {
    id: "MP-3",
    status: "approved",
    statusDetail: "accredited",
    externalReference: "42",
    amount: 7755,
    currency: "ARS",
    raw: {},
  };

  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada" })] },
    { match: (text) => /UPDATE public\.lynxpack_payments/.test(text) && /SET status = \$2/.test(text), rows: [] },
    { match: esReclamoDeIntento, rows: [] },
    { match: esInsertPago, error: choqueUnico("ux_lynxpack_payments_aprobado") },
    {
      match: esEvidenciaDuplicado,
      rows: [{ id: 10, status: "pendiente", status_detail: "aprobado_duplicado" }],
    },
  ]);

  const resultado = await pagos.procesarPago(
    client,
    { paymentId: "MP-3" },
    { mercadopago: mpFalso(pago) }
  );

  assert.equal(resultado.accion, "doble_aprobado");
});

test("el pago y la transición de la orden se escriben en una sola transacción", async () => {
  const pago = {
    id: "MP-4",
    status: "approved",
    statusDetail: "accredited",
    externalReference: "42",
    amount: 7755,
    currency: "ARS",
    raw: {},
  };

  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    { match: esReclamoDeIntento, rows: [{ id: 11, status: "aprobado" }] },
    { match: esUpdateHacia(ESTADOS.PAGADA), rows: [ordenRow({ status: "pagada" })] },
  ]);

  const resultado = await pagos.procesarPago(
    client,
    { paymentId: "MP-4" },
    { mercadopago: mpFalso(pago) }
  );

  assert.equal(resultado.accion, "transicion");

  const textos = client.consultas.map((c) => c.text);

  // Un solo BEGIN y un solo COMMIT: la transición ya no abre la suya aparte.
  assert.equal(textos.filter((x) => x === "BEGIN").length, 1);
  assert.equal(textos.filter((x) => x === "COMMIT").length, 1);
  assert.ok(textos.indexOf("BEGIN") < textos.findIndex((x) => /UPDATE public\.lynxpack_orders/.test(x)));
});

test("dos cobros abiertos a la vez: la base dirime y se devuelve el link que ganó", async () => {
  const mp = mpFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow()] },
    // Capa 1: cuando este pedido mira, todavía no hay ningún intento abierto.
    { match: esIntentoAbierto, rows: [] },
    { match: esCount, rows: [{ n: 0 }] },
    // El otro pedido insertó primero: el índice único rechaza este.
    { match: esInsertPago, error: choqueUnico("ux_lynxpack_payments_abierto") },
    // Y se devuelve el link del que ganó, en vez de reventar con un 500.
    {
      match: esIntentoAbierto,
      rows: [{ init_point: "https://mp.falso/checkout/GANADOR", preference_id: "PREF-GANADOR" }],
    },
  ]);

  const resultado = await pagos.iniciarPago(
    client,
    { orderId: 42, actorUserId: 7 },
    { mercadopago: mp }
  );

  assert.equal(resultado.reutilizado, true);
  assert.equal(resultado.initPoint, "https://mp.falso/checkout/GANADOR");

  // La orden no se movió dos veces: el que perdió la carrera no transiciona.
  assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));
});

test("con credenciales reales y sin secreto, el webhook NO se acepta", () => {
  delete process.env.MP_WEBHOOK_SECRET;
  process.env.MP_ACCESS_TOKEN = "APP_USR-token-de-mentira";

  try {
    const resultado = mercadopago.validarFirmaWebhook({
      xSignature: undefined,
      xRequestId: undefined,
      dataId: "1",
    });

    assert.equal(resultado.valida, false);
    assert.match(resultado.motivo, /MP_WEBHOOK_SECRET/);
  } finally {
    process.env.MP_ACCESS_TOKEN = "";
  }
});

/* =========================
   Plata que vuelve, disputas y alertas
   =========================

   Un reembolso o un contracargo del pago que pagó la orden la cancelan si el
   envío no salió; una disputa no desaprueba el pago; lo que no se puede
   aplicar solo queda como alerta en la fila del pago, y se avisa una vez. */

test("un reembolso del pago de la orden la cancela, deja la fila reembolsado y avisa", async () => {
  const mp = mpFalso(pagoDeMp({ status: "refunded", statusDetail: "refunded" }));
  const { avisos, notificar } = avisosFalsos();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada", payment_id: "111222333" })] },
    { match: esPasoPorId, rows: [{ id: 1, status: "reembolsado" }] },
    { match: esUpdateHacia(ESTADOS.CANCELADA), rows: [ordenRow({ status: "cancelada" })] },
    { match: esAlerta, rows: [{ id: 1 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "111222333" }, { mercadopago: mp, notificar });
  await enseguida();

  assert.equal(resultado.accion, "transicion");
  assert.equal(resultado.hacia, ESTADOS.CANCELADA);
  assert.equal(resultado.alerta, "reembolsado");

  const fila = client.consultas.find((c) => esPasoPorId(c.text));
  assert.equal(fila.params[1], "reembolsado");
  assert.equal(avisos.length, 1);
});

test("un reembolso con el envío ya en camino no cancela la orden: queda la alerta", async () => {
  const mp = mpFalso(pagoDeMp({ status: "charged_back", statusDetail: "settled" }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "enviada", payment_id: "111222333" })] },
    { match: esPasoPorId, rows: [{ id: 1, status: "contracargo" }] },
    { match: (t) => /SELECT status FROM/.test(t), rows: [{ status: "enviada" }] },
    { match: esAlerta, rows: [{ id: 1 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "111222333" }, { mercadopago: mp, ...avisosFalsos() });

  assert.equal(resultado.ok, false);
  assert.equal(resultado.accion, "reembolso_con_envio");
  assert.equal(resultado.alerta, "contracargo");
});

test("devolver el SEGUNDO cobro de un doble cobro no cancela la orden", async () => {
  const mp = mpFalso(pagoDeMp({ id: "MP-2", status: "refunded", statusDetail: "refunded" }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada", payment_id: "111222333" })] },
    { match: esPasoPorId, rows: [{ id: 9, status: "reembolsado", status_detail: "refunded" }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "MP-2" }, { mercadopago: mp, ...avisosFalsos() });

  assert.equal(resultado.ok, true);
  assert.equal(resultado.accion, "sin_transicion");
  assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));
});

test("una disputa (in_mediation) no baja la fila aprobada: queda la alerta en_disputa", async () => {
  const mp = mpFalso(pagoDeMp({ status: "in_mediation", statusDetail: null }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada", payment_id: "111222333" })] },
    { match: esPasoPorId, rows: [{ id: 1, status: "aprobado" }] },
    { match: esAlerta, rows: [{ id: 1 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "111222333" }, { mercadopago: mp, ...avisosFalsos() });

  assert.equal(resultado.accion, "sin_transicion");
  assert.equal(resultado.alerta, "en_disputa");

  // El estado de la fila no se pisa: el UPDATE deja el que tenía.
  const fila = client.consultas.find((c) => esPasoPorId(c.text));
  assert.equal(fila.params[1], null);
  assert.match(fila.text, /COALESCE\(\$2, status\)/);
  assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));
});

test("un estado que Mercado Pago agregue se guarda con alerta en vez de descartarse", async () => {
  const mp = mpFalso(pagoDeMp({ status: "estado_nuevo_de_mp", statusDetail: null }));
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente" })] },
    { match: esInsertPago, rows: [{ id: 5, status: "pendiente" }] },
    { match: esAlerta, rows: [{ id: 5 }] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mp, ...avisosFalsos() });

  assert.equal(resultado.accion, "estado_desconocido");
  assert.equal(resultado.alerta, "estado_desconocido");
  assert.ok(client.consultas.some((c) => esInsertPago(c.text) && c.params[2] === "pendiente"));
});

test("el doble cobro deja la alerta doble_cobro; reprocesar el mismo aviso no vuelve a avisar", async () => {
  const pago = pagoDeMp({ id: "MP-2" });
  const { avisos, notificar } = avisosFalsos();
  const programa = (alerta) => [
    { match: esSelectOrden, rows: [ordenRow({ status: "pagada", payment_id: "111222333" })] },
    { match: esReclamoDeIntento, error: choqueUnico("ux_lynxpack_payments_aprobado") },
    { match: esEvidenciaDuplicado, rows: [{ id: 9, status: "pendiente", status_detail: "aprobado_duplicado" }] },
    // La segunda vez la fila ya tiene esa alerta: el UPDATE no toca nada.
    { match: esAlerta, rows: alerta ? [{ id: 9 }] : [] },
  ];

  const primero = await pagos.procesarPago(clienteFalso(programa(true)), { paymentId: "MP-2" }, { mercadopago: mpFalso(pago), notificar });
  const segundo = await pagos.procesarPago(clienteFalso(programa(false)), { paymentId: "MP-2" }, { mercadopago: mpFalso(pago), notificar });
  await enseguida();

  assert.equal(primero.alerta, "doble_cobro");
  assert.equal(segundo.alerta, "doble_cobro");
  assert.equal(avisos.length, 1);
});

/* =========================
   La preferencia: vence, cobro inmediato, marca blanca
   ========================= */

test("la preferencia vence con la cotización y el título no dice el transportista", async () => {
  const mp = mpFalso();
  const creada = new Date(Date.now() - 5 * 60_000);
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ quote_id: 9, carrier: "andreani", product_type: "ANDR" })] },
    {
      match: (t) => /SELECT created_at FROM public\.lynxpack_quotes/.test(t),
      rows: [{ created_at: creada.toISOString() }],
    },
    { match: esCount, rows: [{ n: 0 }] },
    { match: esUpdateHacia(ESTADOS.PAGO_PENDIENTE), rows: [ordenRow({ status: "pago_pendiente" })] },
  ]);

  await pagos.iniciarPago(client, { orderId: 42 }, { mercadopago: mp });

  const pedido = mp.llamadas.crearPreferencia[0];
  assert.equal(pedido.titulo, "Envío Wynflex #42");
  assert.doesNotMatch(pedido.titulo, /ANDR|Andreani|Correo|LynxPack/i);
  assert.equal(pedido.venceEn.getTime(), creada.getTime() + 30 * 60_000);
});

test("el cuerpo de la preferencia lleva el vencimiento y binary_mode", async () => {
  const previo = { fetch: globalThis.fetch, token: process.env.MP_ACCESS_TOKEN };
  const cuerpos = [];
  globalThis.fetch = async (_url, opciones) => {
    cuerpos.push(JSON.parse(opciones.body));
    return new Response(JSON.stringify({ id: "PREF-9", init_point: "https://mp/checkout/PREF-9" }), { status: 201 });
  };
  process.env.MP_ACCESS_TOKEN = "APP_USR-token-de-mentira";

  try {
    await mercadopago.crearPreferencia({
      orderId: 42,
      titulo: "Envío Wynflex #42",
      amount: 7755,
      venceEn: new Date("2026-10-31T17:30:00Z"),
    });
  } finally {
    globalThis.fetch = previo.fetch;
    process.env.MP_ACCESS_TOKEN = previo.token ?? "";
  }

  assert.equal(cuerpos[0].expires, true);
  // En hora argentina, como los ejemplos de Mercado Pago.
  assert.equal(cuerpos[0].expiration_date_to, "2026-10-31T14:30:00.000-03:00");
  assert.equal(cuerpos[0].binary_mode, true);
  assert.equal(cuerpos[0].items[0].title, "Envío Wynflex #42");
});

/* =========================
   Reembolso (cancelar y reembolsar, P6b)
   ========================= */

test("reembolsar: en real, POST /v1/payments/{id}/refunds con la clave por orden; en simulado, marca el pago", async () => {
  const previo = { fetch: globalThis.fetch, token: process.env.MP_ACCESS_TOKEN };
  const pedidos = [];
  globalThis.fetch = async (url, opciones) => {
    pedidos.push({ url, opciones });
    return new Response(JSON.stringify({ id: 777, status: "approved" }), { status: 201 });
  };
  process.env.MP_ACCESS_TOKEN = "APP_USR-token-de-mentira";

  try {
    const reembolso = await mercadopago.reembolsar("111222333", { idempotencyKey: "lynxpack-reembolso-orden-42" });
    assert.equal(reembolso.id, "777");
    await assert.rejects(mercadopago.reembolsar("SIMPAY-X", {}), (e) => e.status === 404);
  } finally {
    globalThis.fetch = previo.fetch;
    process.env.MP_ACCESS_TOKEN = previo.token ?? "";
  }

  assert.equal(pedidos.length, 1);
  assert.match(pedidos[0].url, /\/v1\/payments\/111222333\/refunds$/);
  assert.equal(pedidos[0].opciones.method, "POST");
  assert.equal(pedidos[0].opciones.headers["X-Idempotency-Key"], "lynxpack-reembolso-orden-42");

  mercadopago._reiniciarSimulado();
  const id = mercadopago.simularResultado({ orderId: 42, resultado: "aprobado", amount: 100 });
  await mercadopago.reembolsar(id, { idempotencyKey: "k" });
  assert.equal((await mercadopago.obtenerPago(id)).status, "refunded");
});

/* =========================
   El remitente de la tienda se guarda al pagar (S7)
   ========================= */

test("un aprobado de una orden de tienda guarda su remitente, en la transacción del pago", async () => {
  const remitente = { name: "Mates del Sur SRL", phone: "1155550000", email: "v@m.test" };
  const pagada = ordenRow({ status: "pagada", store_id: 7, user_id: 3, sender: remitente });
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente", store_id: 7, user_id: 3, sender: remitente })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
    { match: esUpdateHacia(ESTADOS.PAGADA), rows: [pagada] },
  ]);

  const resultado = await pagos.procesarPago(client, { paymentId: "x" }, { mercadopago: mpFalso(pagoDeMp()) });

  assert.equal(resultado.accion, "transicion");

  const textos = client.consultas.map((c) => c.text);
  const guardado = client.consultas.find((c) => /INSERT INTO public\.lynxpack_senders/.test(c.text));
  assert.ok(guardado, "no se guardó el remitente de la tienda");
  assert.deepEqual(guardado.params, [7, JSON.stringify(remitente), 3]);
  assert.ok(textos.indexOf(guardado.text) < textos.indexOf("COMMIT"));

  // Un rechazo no guarda nada.
  const rechazo = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "pago_pendiente", store_id: 7 })] },
    { match: esReclamoDeIntento, rows: [{ id: 1 }] },
    { match: esUpdateHacia(ESTADOS.PAGO_RECHAZADO), rows: [ordenRow({ status: "pago_rechazado", store_id: 7 })] },
  ]);
  await pagos.procesarPago(rechazo, { paymentId: "y" }, { mercadopago: mpFalso(pagoDeMp({ status: "rejected" })) });
  assert.ok(!rechazo.consultas.some((c) => /lynxpack_senders/.test(c.text)));
});
