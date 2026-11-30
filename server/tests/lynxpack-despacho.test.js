// Pruebas del despacho (current/lynxpack/despacho.js) y del adaptador
// simulado de Paq.ar.
//
// Como service.js, despacho.js recibe sus dependencias desde afuera: acá se
// le inyectan un Postgres falso que contesta lo programado y un Correo falso
// que anota lo que le piden. La segunda mitad recorre el ciclo completo
// contra el simulador real (utils/correo/paqar con el .env vacío), que es
// exactamente como corre el ambiente de desarrollo hoy.

const test = require("node:test");
const assert = require("node:assert/strict");

// Sin credenciales de Paq.ar el adaptador queda en modo simulado, tenga lo
// que tenga el .env del ambiente donde corran las pruebas.
process.env.PAQAR_API_KEY = "";
process.env.PAQAR_AGREEMENT = "";

const despacho = require("../current/lynxpack/despacho");
const service = require("../current/lynxpack/service");
const paqar = require("../utils/correo/paqar");
const simulado = require("../utils/correo/paqar/simulado");

const { ESTADOS } = service;

/* =========================
   Piezas falsas
   ========================= */

function ordenRow(extra = {}) {
  return {
    id: 42,
    status: "enviando",
    delivered_type: "D",
    product_type: "CP",
    declared_value: "15000.00",
    agency_id: null,
    created_at: "2026-08-24T15:00:00Z",
    tracking_number: null,
    sender: {
      name: "Depósito Central",
      phone: "1144445555",
      email: "deposito@ejemplo.com",
      address: {
        street: "Av. Siempreviva",
        number: "742",
        city: "Lanús",
        province: "Buenos Aires",
        postalCode: "1846",
      },
    },
    recipient: {
      name: "Ana Cliente",
      phone: "1166667777",
      email: "ana@ejemplo.com",
      address: {
        street: "Calle Falsa",
        number: "123",
        city: "Rosario",
        province: "Santa Fe",
        postalCode: "2000",
      },
    },
    ...extra,
  };
}

const BULTO = { weight_g: 1200, height_cm: 10, width_cm: 20, length_cm: 30 };

// Postgres falso: cada entrada del programa decide con (texto, params) y las
// respuestas se consumen en orden, así dos UPDATE seguidos pueden contestar
// distinto (enviando primero, enviada después).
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

      return { rows: respuesta.rows };
    },
  };
}

const esUpdateHacia = (estado) => (text, params) =>
  /UPDATE public\.lynxpack_orders/.test(text) && params[0] === estado;

const esSelectOrden = (text) =>
  /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(text);

const esSelectBultos = (text) => /lynxpack_order_parcels/.test(text);

function correoFalso({ falla } = {}) {
  const llamadas = [];

  return {
    llamadas,
    despachoSimulado: () => true,
    async crearEnvio(payload) {
      llamadas.push(payload);

      if (falla) throw new Error(falla);

      return { trackingNumber: "TN-FALSO-1", externalId: "9", raw: {} };
    },
    async etiquetas(items) {
      return items.map((item) => ({
        trackingNumber: item.trackingNumber,
        ok: item.trackingNumber === "TN-FALSO-1",
        fileBase64:
          item.trackingNumber === "TN-FALSO-1"
            ? Buffer.from("%PDF-falso").toString("base64")
            : null,
        fileName: "rotulo.pdf",
        detalle: item.trackingNumber === "TN-FALSO-1" ? "OK" : "ERROR: TN inexistente",
      }));
    },
  };
}

/* =========================
   despacharOrden
   ========================= */

test("el despacho exitoso reserva la orden, traduce y guarda el tracking", async () => {
  const correo = correoFalso();
  const client = clienteFalso([
    { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [ordenRow()] },
    { match: esSelectOrden, rows: [ordenRow()] },
    { match: esSelectBultos, rows: [BULTO] },
    {
      match: esUpdateHacia(ESTADOS.ENVIADA),
      rows: [ordenRow({ status: "enviada", tracking_number: "TN-FALSO-1" })],
    },
  ]);

  const resultado = await despacho.despacharOrden(
    client,
    { orderId: 42, actorUserId: 7 },
    { correo }
  );

  assert.equal(resultado.ok, true);
  assert.equal(resultado.trackingNumber, "TN-FALSO-1");

  // A Correo llegó la orden ya traducida al vocabulario de Paq.ar.
  assert.equal(correo.llamadas.length, 1);
  const payload = correo.llamadas[0];
  assert.equal(payload.order.deliveryType, "homeDelivery");
  assert.equal(payload.order.parcels[0].dimensions.depth, "30");
  assert.equal(payload.order.parcels[0].productWeight, "1200");

  // Y la transición final escribió el tracking en la orden.
  const updateFinal = client.consultas.find(
    (c) => /UPDATE/.test(c.text) && c.params[0] === ESTADOS.ENVIADA
  );
  assert.match(updateFinal.text, /tracking_number/);
  assert.ok(updateFinal.params.includes("TN-FALSO-1"));
});

test("si Correo falla, la orden queda en envio_fallido con el motivo y no se tira", async () => {
  const correo = correoFalso({ falla: "Paq.ar /orders respondió 400: Bad request" });
  const client = clienteFalso([
    { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [ordenRow()] },
    { match: esSelectOrden, rows: [ordenRow()] },
    { match: esSelectBultos, rows: [BULTO] },
    {
      match: esUpdateHacia(ESTADOS.ENVIO_FALLIDO),
      rows: [ordenRow({ status: "envio_fallido" })],
    },
  ]);

  const resultado = await despacho.despacharOrden(client, { orderId: 42 }, { correo });

  assert.equal(resultado.ok, false);
  assert.match(resultado.error, /400/);

  const updateFallo = client.consultas.find(
    (c) => /UPDATE/.test(c.text) && c.params[0] === ESTADOS.ENVIO_FALLIDO
  );
  assert.match(String(updateFallo.params[1]), /400/); // status_reason = motivo
});

test("una orden que no está pagada ni fallida no llega a Correo", async () => {
  const correo = correoFalso();
  const client = clienteFalso([
    // El UPDATE condicional no matchea ninguna fila...
    { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [] },
    // ...y la relectura muestra por qué: estaba apenas cotizada.
    { match: (text) => /SELECT status FROM/.test(text), rows: [{ status: "cotizada" }] },
  ]);

  await assert.rejects(
    despacho.despacharOrden(client, { orderId: 42 }, { correo }),
    service.TransicionInvalidaError
  );

  assert.equal(correo.llamadas.length, 0);
});

/* =========================
   rotuloDeOrden
   ========================= */

test("el rótulo de una orden despachada vuelve como PDF", async () => {
  const correo = correoFalso();
  const client = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ tracking_number: "TN-FALSO-1" })] },
  ]);

  const rotulo = await despacho.rotuloDeOrden(client, { orderId: 42 }, { correo });

  assert.equal(rotulo.ok, true);
  assert.ok(Buffer.isBuffer(rotulo.pdf));
  assert.equal(rotulo.pdf.toString().startsWith("%PDF"), true);
});

test("sin tracking number no hay rótulo que pedir", async () => {
  const correo = correoFalso();
  const client = clienteFalso([{ match: esSelectOrden, rows: [ordenRow()] }]);

  const rotulo = await despacho.rotuloDeOrden(client, { orderId: 42 }, { correo });

  assert.equal(rotulo.ok, false);
  assert.match(rotulo.error, /tracking/);
});

/* =========================
   La allowlist de columnas de cambiarEstado
   ========================= */

test("cambiarEstado solo escribe las columnas de la allowlist", async () => {
  const client = clienteFalso();

  await assert.rejects(
    service.cambiarEstado(client, {
      orderId: 42,
      hacia: ESTADOS.PAGADA,
      campos: { status: "enviada" }, // intento de pisar el estado por la ventana
    }),
    /no puede escribir/
  );

  await assert.rejects(
    service.cambiarEstado(client, {
      orderId: 42,
      hacia: ESTADOS.PAGADA,
      campos: { "price_amount = 0, payment_id": "x" }, // inyección por nombre de columna
    }),
    /no puede escribir/
  );

  // Y el corte es antes de tocar la base.
  assert.equal(client.consultas.length, 0);
});

/* =========================
   El ciclo completo contra el simulador
   ========================= */

test("el simulador recorre alta, rótulo, historial y cancelación", async () => {
  simulado._reiniciar();

  assert.equal(paqar.esSimulado(), true);

  const alta = await paqar.crearEnvio({
    order: { shippingData: { name: "Ana Cliente" } },
  });

  assert.match(alta.trackingNumber, /^SIM/);

  // Rótulos en lote: el TN real sale bien, el inventado informa SU error
  // sin romper el lote — el caso que el manual obliga a manejar.
  const rotulos = await paqar.etiquetas([
    { trackingNumber: alta.trackingNumber },
    { trackingNumber: "NO-EXISTE" },
  ]);

  assert.equal(rotulos.length, 2);
  assert.equal(rotulos[0].ok, true);
  assert.equal(
    Buffer.from(rotulos[0].fileBase64, "base64").toString().startsWith("%PDF"),
    true
  );
  assert.equal(rotulos[1].ok, false);
  assert.match(rotulos[1].detalle, /TN inexistente/);

  // Historial: el alta dejó la preimposición.
  const [historia] = await paqar.historial([alta.trackingNumber]);
  assert.equal(historia.quantity, 1);
  assert.equal(historia.events[0].statusId, "PRE");

  // Cancelación de la preimposición.
  const cancelacion = await paqar.cancelarEnvio(alta.trackingNumber);
  assert.equal(cancelacion.codigo, 200);
  assert.match(cancelacion.mensaje, /Cancelado/);

  const [historiaFinal] = await paqar.historial([alta.trackingNumber]);
  assert.equal(historiaFinal.events.at(-1).statusId, "CAN");

  // Cancelar algo que no existe falla como fallaría el real.
  await assert.rejects(paqar.cancelarEnvio("NO-EXISTE"), /inexistente/);
});

test("el simulador sabe fallar a pedido, para ensayar envio_fallido", async () => {
  simulado._reiniciar();

  await assert.rejects(
    paqar.crearEnvio({ order: { shippingData: { name: `Ana ${simulado.MARCA_DE_FALLO}` } } }),
    /400/
  );
});

test("las sucursales simuladas respetan el filtro por provincia", async () => {
  const todas = await paqar.sucursales();
  const santaFe = await paqar.sucursales({ stateId: "S" });

  assert.equal(todas.length >= 3, true);
  assert.equal(santaFe.length, 1);
  assert.equal(santaFe[0].agency_id, "SCQ");
});

test("Paq.ar: con credenciales las sucursales son reales, pero el alta sigue simulada salvo CORREO_DESPACHO_REAL=true", () => {
  const antes = { ...process.env };
  try {
    Object.assign(process.env, { PAQAR_API_KEY: "k", PAQAR_AGREEMENT: "a" });
    delete process.env.CORREO_DESPACHO_REAL;
    assert.equal(paqar.esSimulado(), false, "sucursales contra Paq.ar");
    assert.equal(paqar.despachoSimulado(), true, "sin la variable, el alta es simulada");
    process.env.CORREO_DESPACHO_REAL = "true";
    assert.equal(paqar.despachoSimulado(), false, "solo con true el alta es real");
    process.env.PAQAR_API_KEY = "";
    assert.equal(paqar.despachoSimulado(), true, "sin credenciales, todo simulado aunque diga true");
  } finally {
    for (const k of ["PAQAR_API_KEY", "PAQAR_AGREEMENT", "CORREO_DESPACHO_REAL"]) {
      if (antes[k] === undefined) delete process.env[k]; else process.env[k] = antes[k];
    }
  }
});

/* =========================
   Reintento: de un ADMIN, y confirmado si el fallo fue ambiguo (P6f)
   ========================= */

const esPrevia = (text) => /SELECT status, carrier, payment_id FROM public\.lynxpack_orders/.test(text);
const esUltimoFallo = (text) => /status_to = 'envio_fallido'/.test(text);

const silenciar = (fn) => async (...a) => {
  const { error } = console;
  console.error = () => {};
  try { return await fn(...a); } finally { console.error = error; }
};

test("un alta sin respuesta (o con 5xx) deja el fallo marcado ambiguo; un rechazo 4xx, no", silenciar(async () => {
  const casos = [
    [Object.assign(new Error("No se pudo conectar con Paq.ar (TimeoutError)"), { sinRespuesta: true }), true],
    [Object.assign(new Error("Paq.ar /orders respondió 503: x"), { status: 503 }), true],
    [new Error("Paq.ar aceptó el alta pero no informó trackingNumber: revisar la respuesta"), true],
    [Object.assign(new Error("Paq.ar /orders respondió 400: x"), { status: 400 }), false],
  ];

  for (const [falla, ambiguo] of casos) {
    const correo = { despachoSimulado: () => true, async crearEnvio() { throw falla; } };
    const client = clienteFalso([
      { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [ordenRow()] },
      { match: esSelectOrden, rows: [ordenRow()] },
      { match: esSelectBultos, rows: [BULTO] },
      { match: esUpdateHacia(ESTADOS.ENVIO_FALLIDO), rows: [ordenRow({ status: "envio_fallido" })] },
    ]);

    const resultado = await despacho.despacharOrden(client, { orderId: 42 }, { correo });

    assert.equal(resultado.ok, false);
    assert.equal(resultado.ambiguo, ambiguo, falla.message);
    const evento = client.consultas.find((c) => /INSERT INTO public\.lynxpack_order_events/.test(c.text) && c.params[2] === "envio_fallido");
    assert.deepEqual(JSON.parse(evento.params[6]), { ambiguo });
  }
}));

test("un despacho fallido no lo reintenta quien no es ADMIN; tras un fallo ambiguo hay que confirmar", async () => {
  const fallida = () =>
    clienteFalso([
      { match: esPrevia, rows: [{ status: "envio_fallido", carrier: "correo", payment_id: "123" }] },
      { match: esUltimoFallo, rows: [{ metadata: { ambiguo: true } }] },
      { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [ordenRow()] },
      { match: esSelectOrden, rows: [ordenRow()] },
      { match: esSelectBultos, rows: [BULTO] },
      { match: esUpdateHacia(ESTADOS.ENVIADA), rows: [ordenRow({ status: "enviada" })] },
    ]);
  const correo = correoFalso();

  await assert.rejects(
    despacho.despacharOrden(fallida(), { orderId: 42, puedeReintentar: false }, { correo }),
    despacho.ReintentoNoPermitidoError
  );
  await assert.rejects(
    despacho.despacharOrden(fallida(), { orderId: 42, puedeReintentar: true }, { correo }),
    despacho.ConfirmacionRequeridaError
  );
  assert.equal(correo.llamadas.length, 0);

  // Confirmado, sale; y la reserva es desde el estado que se miró.
  const client = fallida();
  const resultado = await despacho.despacharOrden(client, { orderId: 42, puedeReintentar: true, confirmoQueNoEntro: true }, { correo });
  assert.equal(resultado.ok, true);
  assert.equal(correo.llamadas.length, 1);
  const reserva = client.consultas.find((c) => esUpdateHacia(ESTADOS.ENVIANDO)(c.text, c.params));
  assert.deepEqual(reserva.params.at(-1), ["envio_fallido"]);
});

test("prevalidar: lo que el alta va a rechazar se sabe antes de crear la orden (P6b)", silenciar(async () => {
  const borrador = ordenRow({ status: undefined, carrier: "andreani", recipient: { ...ordenRow().recipient, document: { type: "DNI", number: "30123456" } } });
  const sinContrato = { contratoDe: () => null, despachoSimulado: () => false };
  const conContrato = { contratoDe: () => "400006709", despachoSimulado: () => false };

  assert.match(despacho.prevalidarDespacho(borrador, [BULTO], { andreani: sinContrato }), /contrato de Andreani/);
  assert.equal(despacho.prevalidarDespacho(borrador, [BULTO], { andreani: conContrato }), null);
  assert.equal(despacho.prevalidarDespacho(ordenRow(), [BULTO], { correo: correoFalso() }), null);
}));
