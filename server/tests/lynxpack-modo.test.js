// Cobro y despacho en el mismo modo (current/lynxpack/modo.js): plata de
// verdad, alta de verdad; plata de prueba, alta de prueba.
//
// Las reglas se prueban con los adaptadores reales y el entorno armado a
// mano (todos leen el .env en cada llamada); el cobro y el despacho, con un
// Postgres y un Correo falsos.

const test = require("node:test");
const assert = require("node:assert/strict");

const VARIABLES = [
  "MP_ACCESS_TOKEN", "MP_SANDBOX", "LYNXPACK_SIMULAR_PAGO",
  "PAQAR_API_KEY", "PAQAR_AGREEMENT", "CORREO_DESPACHO_REAL", "PAQAR_PRODUCT_CATEGORY", "PAQAR_SELLER_ID",
  "ANDREANI_USER", "ANDREANI_PASSWORD", "ANDREANI_CLIENT_CODE", "ANDREANI_CONTRACT_DOMICILIO",
  "ANDREANI_CONTRACT_SUCURSAL", "ANDREANI_DESPACHO_REAL", "LYNXPACK_SENDER_DOC_NUMBER",
];

// Todo simulado salvo lo que se pida.
async function conEntorno(valores, fn) {
  const previo = Object.fromEntries(VARIABLES.map((v) => [v, process.env[v]]));
  for (const v of VARIABLES) process.env[v] = "";
  Object.assign(process.env, valores);
  try {
    return await fn();
  } finally {
    for (const v of VARIABLES) {
      if (previo[v] === undefined) delete process.env[v];
      else process.env[v] = previo[v];
    }
  }
}

const CORREO_REAL = { PAQAR_API_KEY: "k", PAQAR_AGREEMENT: "a", CORREO_DESPACHO_REAL: "true" };
const MP_REAL = { MP_ACCESS_TOKEN: "APP_USR-de-prueba" };

const silenciado = (fn) => async (...a) => {
  const { warn } = console;
  console.warn = () => {};
  try { return await fn(...a); } finally { console.warn = warn; }
};

const modo = require("../current/lynxpack/modo");
const pagos = require("../current/lynxpack/pagos");
const despacho = require("../current/lynxpack/despacho");

test("con el despacho de Correo real y sin Mercado Pago, no se simulan pagos ni se cobra por Correo", () =>
  conEntorno({ ...CORREO_REAL, LYNXPACK_SIMULAR_PAGO: "true" }, () => {
    assert.equal(modo.modoDeCobro(), "simulado");
    assert.equal(modo.puedeSimularPago(), false);
    assert.equal(modo.puedeSimularPago("correo"), false);
    assert.equal(modo.puedeCobrar("correo", "D").ok, false);
    assert.match(modo.puedeCobrar("correo", "D").motivo, /plata de prueba/);
    // Andreani sigue simulado de punta a punta.
    assert.equal(modo.puedeSimularPago("andreani"), true);
    assert.equal(modo.puedeCobrar("andreani", "D").ok, true);
  }));

test("sin el interruptor no se simula, aunque todo esté simulado", () =>
  conEntorno({}, () => {
    assert.equal(modo.modoDeCobro(), "simulado");
    assert.equal(modo.simulacionHabilitada(), false);
    assert.equal(modo.puedeSimularPago(), false);
    assert.equal(modo.puedeSimularPago("andreani"), false);
  }));

test("todo simulado y con el interruptor: se cobra y se simula", () =>
  conEntorno({ LYNXPACK_SIMULAR_PAGO: "true" }, () => {
    assert.equal(modo.puedeSimularPago(), true);
    assert.equal(modo.puedeCobrar("correo", "D").ok, true);
    assert.equal(modo.puedeCobrar("andreani", "S").ok, true);
  }));

test("Mercado Pago de producción con el despacho simulado no cobra", () =>
  conEntorno(MP_REAL, () => {
    assert.equal(modo.modoDeCobro(), "produccion");
    assert.equal(modo.puedeSimularPago(), false);

    const control = modo.puedeCobrar("correo", "D");
    assert.equal(control.ok, false);
    assert.match(control.motivo, /simulado/);
    // A la pantalla no va el nombre de ninguna variable.
    assert.doesNotMatch(control.mensaje, /[A-Z]{3,}_[A-Z]/);
  }));

test("Mercado Pago de producción con Correo real: cobra solo con la categoría de Paq.ar cargada", () =>
  conEntorno({ ...MP_REAL, ...CORREO_REAL }, () => {
    const sinCategoria = modo.puedeCobrar("correo", "D");
    assert.equal(sinCategoria.ok, false);
    assert.match(sinCategoria.motivo, /PAQAR_PRODUCT_CATEGORY/);

    process.env.PAQAR_PRODUCT_CATEGORY = "Otros";
    assert.equal(modo.puedeCobrar("correo", "D").ok, true);
  }));

test("Mercado Pago de producción con Andreani real: hace falta el contrato de la modalidad, no el CUIT de la empresa", () =>
  conEntorno({
    ...MP_REAL,
    ANDREANI_USER: "u", ANDREANI_PASSWORD: "p", ANDREANI_CLIENT_CODE: "CL1",
    ANDREANI_CONTRACT_DOMICILIO: "400006709", ANDREANI_DESPACHO_REAL: "true",
  }, () => {
    // El remitente es la tienda, con el documento de su ficha (opcional para
    // Andreani): sin LYNXPACK_SENDER_DOC_NUMBER igual se cobra.
    assert.equal(modo.puedeCobrar("andreani", "D").ok, true);
    assert.match(modo.puedeCobrar("andreani", "S").motivo, /ANDREANI_CONTRACT_SUCURSAL/);
  }));

test("MP_SANDBOX: el token es de prueba, así que cobra con el despacho simulado y no con el real", () =>
  conEntorno({ ...MP_REAL, MP_SANDBOX: "true" }, () => {
    assert.equal(modo.modoDeCobro(), "sandbox");
    assert.equal(modo.puedeCobrar("correo", "D").ok, true);
    // Sandbox no es simulado: el desenlace lo trae el webhook de verdad.
    assert.equal(modo.puedeSimularPago(), false);

    Object.assign(process.env, CORREO_REAL);
    assert.equal(modo.puedeCobrar("correo", "D").ok, false);
  }));

/* =========================
   Donde se aplica
   ========================= */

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

test("con el despacho real, una orden pagada con el simulador no sale; una pagada de verdad, sí", silenciado(async () => {
  const llamadas = [];
  const correo = {
    despachoSimulado: () => false,
    async crearEnvio(payload) {
      llamadas.push(payload);
      return { trackingNumber: "TN-REAL", externalId: "1" };
    },
  };
  const esPrevia = (t) => /SELECT status, carrier, payment_id FROM public\.lynxpack_orders/.test(t);

  const simulada = clienteFalso([
    { match: esPrevia, rows: [{ status: "pagada", carrier: "correo", payment_id: "SIMPAY-ABC-1" }] },
  ]);

  await assert.rejects(
    despacho.despacharOrden(simulada, { orderId: 42 }, { correo }),
    modo.ModoIncompatibleError
  );

  assert.equal(llamadas.length, 0);
  assert.ok(!simulada.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));

  const orden = {
    id: 43, status: "enviando", carrier: "correo", payment_id: "123456789", delivered_type: "S",
    product_type: "CP", declared_value: "1000", agency_id: "B0001", created_at: "2026-10-31T12:00:00Z",
    sender: { name: "Tienda", phone: "1", email: "t@x", address: { street: "A", number: "1", city: "Lanús", province: "Buenos Aires", postalCode: "1824" } },
    recipient: { name: "Ana", phone: "2", email: "a@x" },
  };
  const pagada = clienteFalso([
    { match: esPrevia, rows: [{ status: "pagada", carrier: "correo", payment_id: "123456789" }] },
    // Un pago de verdad: Mercado Pago lo marca live_mode (sin eso no sale).
    { match: (t) => /live_mode/.test(t), rows: [{ live_mode: "true" }] },
    { match: (t, p) => /UPDATE public\.lynxpack_orders/.test(t) && p[0] === "enviando", rows: [orden] },
    { match: (t) => /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(t), rows: [orden] },
    { match: (t) => /lynxpack_order_parcels/.test(t), rows: [{ weight_g: 1000, height_cm: 10, width_cm: 10, length_cm: 10 }] },
    { match: (t, p) => /UPDATE public\.lynxpack_orders/.test(t) && p[0] === "enviada", rows: [{ ...orden, status: "enviada" }] },
  ]);

  const resultado = await despacho.despacharOrden(pagada, { orderId: 43 }, { correo });

  assert.equal(resultado.ok, true);
  assert.equal(llamadas.length, 1);
}));

test("no se abre el cobro (ni se da el link) si el cobro y el despacho no están en el mismo modo", async () => {
  const preferencias = [];
  const mp = { async crearPreferencia(a) { preferencias.push(a); return { preferenceId: "P", initPoint: "https://x" }; } };
  const client = clienteFalso([
    {
      match: (t) => /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(t),
      rows: [{ id: 42, status: "cotizada", carrier: "correo", delivered_type: "D", price_amount: "100", price_currency: "ARS" }],
    },
    {
      match: (t) => /status = 'iniciado'/.test(t),
      rows: [{ init_point: "https://mp/viejo", preference_id: "V" }],
    },
  ]);

  // Mercado Pago de producción con el despacho de Correo simulado.
  const modoFalso = {
    mercadopago: { esSimulado: () => false },
    correo: { despachoSimulado: () => true },
    env: {},
  };

  await assert.rejects(
    pagos.iniciarPago(client, { orderId: 42 }, { mercadopago: mp, modo: modoFalso }),
    modo.ModoIncompatibleError
  );

  assert.equal(preferencias.length, 0);
  // Ni se buscó el link abierto para devolverlo, ni se escribió nada.
  assert.ok(!client.consultas.some((c) => /status = 'iniciado'|INSERT|UPDATE/.test(c.text)));
});

/* =========================
   Plata de verdad con el despacho simulado
   ========================= */

const esPreviaDespacho = (t) => /SELECT status, carrier, payment_id FROM public\.lynxpack_orders/.test(t);
const esLiveMode = (t) => /live_mode/.test(t) && /lynxpack_payments/.test(t);

// Una orden pagada con un pago real de Mercado Pago (id numérico) y el
// live_mode que guardó el webhook. `sinFila`: la fila de ese pago no está.
function despachoDeUnPago(liveMode, { sinFila = false } = {}) {
  const orden = {
    id: 44, status: "enviando", carrier: "correo", payment_id: "123456789", delivered_type: "S",
    product_type: "CP", declared_value: "1000", agency_id: "B0001", created_at: "2026-10-31T12:00:00Z",
    sender: { name: "Tienda", phone: "1", email: "t@x", address: { street: "A", number: "1", city: "Lanús", province: "Buenos Aires", postalCode: "1824" } },
    recipient: { name: "Ana", phone: "2", email: "a@x" },
  };

  return clienteFalso([
    { match: esPreviaDespacho, rows: [{ status: "pagada", carrier: "correo", payment_id: "123456789" }] },
    { match: esLiveMode, rows: sinFila ? [] : [{ live_mode: String(liveMode) }] },
    { match: (t, p) => /UPDATE public\.lynxpack_orders/.test(t) && p[0] === "enviando", rows: [orden] },
    { match: (t) => /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(t), rows: [orden] },
    { match: (t) => /lynxpack_order_parcels/.test(t), rows: [{ weight_g: 1000, height_cm: 10, width_cm: 10, length_cm: 10 }] },
    { match: (t, p) => /UPDATE public\.lynxpack_orders/.test(t) && p[0] === "enviada", rows: [{ ...orden, status: "enviada" }] },
  ]);
}

function correoQueAnota(simulado) {
  const llamadas = [];

  return {
    llamadas,
    despachoSimulado: () => simulado,
    async crearEnvio(payload) {
      llamadas.push(payload);
      return { trackingNumber: simulado ? "SIM000000001" : "TN-REAL", externalId: "1" };
    },
  };
}

test("un pago real (live_mode) con el despacho simulado no sale: no hay rótulo SIM", silenciado(async () => {
  const correo = correoQueAnota(true);
  const client = despachoDeUnPago(true);

  await assert.rejects(
    despacho.despacharOrden(client, { orderId: 44 }, { correo }),
    modo.ModoIncompatibleError
  );

  assert.equal(correo.llamadas.length, 0);
  assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));
}));

test("un pago real con el despacho real sale; sin live_mode (el simulador) tampoco se frena", silenciado(async () => {
  const real = correoQueAnota(false);
  assert.equal((await despacho.despacharOrden(despachoDeUnPago(true), { orderId: 44 }, { correo: real })).ok, true);
  assert.equal(real.llamadas.length, 1);

  const simulado = correoQueAnota(true);
  assert.equal((await despacho.despacharOrden(despachoDeUnPago(null), { orderId: 44 }, { correo: simulado })).ok, true);
  assert.equal(simulado.llamadas.length, 1);
}));

function aprobadoReal(extra = {}) {
  return {
    id: "999888777", status: "approved", statusDetail: "accredited", externalReference: "42",
    amount: 9000, currency: "ARS", raw: { live_mode: true }, ...extra,
  };
}

function cobroDeUnaOrden() {
  return clienteFalso([
    { match: (t) => /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(t),
      rows: [{ id: 42, status: "pago_pendiente", carrier: "correo", delivered_type: "D", price_amount: "9000.00", price_currency: "ARS" }] },
    { match: (t) => /UPDATE public\.lynxpack_payments/.test(t) && /mp_payment_id IS NULL/.test(t), rows: [{ id: 1 }] },
    { match: (t, p) => /UPDATE public\.lynxpack_orders/.test(t) && p[0] === "pagada", rows: [{ id: 42, status: "pagada" }] },
    { match: (t) => /SET alerta = \$2/.test(t), rows: [{ id: 1 }] },
  ]);
}

test("un aprobado real con el despacho simulado paga la orden y deja la alerta cobro_sin_despacho", silenciado(() =>
  conEntorno(MP_REAL, async () => {
    const avisos = [];
    const client = cobroDeUnaOrden();

    const resultado = await pagos.aplicarPago(client, aprobadoReal(), { notificar: async (a) => { avisos.push(a); } });
    await new Promise((r) => setImmediate(r));

    // La plata entró: la orden queda pagada (y se puede cancelar y reembolsar).
    assert.equal(resultado.accion, "transicion");
    assert.equal(resultado.hacia, "pagada");
    assert.equal(resultado.alerta, "cobro_sin_despacho");
    assert.match(pagos.ALERTAS.cobro_sin_despacho, /devolver/);

    const alerta = client.consultas.find((c) => /SET alerta = \$2/.test(c.text));
    assert.deepEqual(alerta.params, [1, "cobro_sin_despacho"]);
    assert.equal(avisos.length, 1);
    assert.equal(avisos[0].alerta, "cobro_sin_despacho");
  })));

test("el aprobado real con el despacho real, o uno sin live_mode, no deja alerta", silenciado(() =>
  conEntorno(MP_REAL, async () => {
    const despachoReal = { correo: { despachoSimulado: () => false } };

    const real = await pagos.aplicarPago(cobroDeUnaOrden(), aprobadoReal(), { notificar: async () => {}, modo: despachoReal });
    assert.equal(real.hacia, "pagada");
    assert.equal(real.alerta, undefined);

    const sinLiveMode = await pagos.aplicarPago(cobroDeUnaOrden(), aprobadoReal({ raw: {} }), { notificar: async () => {} });
    assert.equal(sinLiveMode.hacia, "pagada");
    assert.equal(sinLiveMode.alerta, undefined);
  })));

// LYNX-PAY-04: sin live_mode (o sin la fila del pago) no se sabe si la plata
// es de verdad; con el despacho real, el alta la pagaría Lynx.
test("un pago sin live_mode, o sin su fila, con el despacho real no sale de verdad; con el simulado, sí", silenciado(async () => {
  for (const client of [despachoDeUnPago(null), despachoDeUnPago(null, { sinFila: true })]) {
    const real = correoQueAnota(false);
    await assert.rejects(
      despacho.despacharOrden(client, { orderId: 44 }, { correo: real }),
      (e) => e instanceof modo.ModoIncompatibleError && /live_mode/.test(e.message)
    );
    assert.equal(real.llamadas.length, 0);
    assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));
  }

  const simulado = correoQueAnota(true);
  assert.equal((await despacho.despacharOrden(despachoDeUnPago(null, { sinFila: true }), { orderId: 44 }, { correo: simulado })).ok, true);
  assert.equal(simulado.llamadas.length, 1);
}));

test("un pago del sandbox (live_mode=false) con el despacho real no sale de verdad; con el simulado, sí", silenciado(async () => {
  const real = correoQueAnota(false);
  const client = despachoDeUnPago(false);

  await assert.rejects(
    despacho.despacharOrden(client, { orderId: 44 }, { correo: real }),
    modo.ModoIncompatibleError
  );

  assert.equal(real.llamadas.length, 0);
  assert.ok(!client.consultas.some((c) => /UPDATE public\.lynxpack_orders/.test(c.text)));

  const simulado = correoQueAnota(true);
  assert.equal((await despacho.despacharOrden(despachoDeUnPago(false), { orderId: 44 }, { correo: simulado })).ok, true);
  assert.equal(simulado.llamadas.length, 1);
}));
