// Pruebas de la máquina de estados de las órdenes de LynxPack.
//
// Corren con el runner que trae Node (`node --test`), sin dependencias nuevas
// y sin base de datos: `service.js` recibe el cliente de Postgres desde afuera,
// así que acá se le pasa uno falso que anota lo que se le pidió.
//
// Lo que se prueba no es que las funciones anden, es que la tabla de
// transiciones diga lo que dice el roadmap y que el eje del dinero sea de ida:
// es el lugar donde un error no se nota hasta que se cobra dos veces.

const test = require("node:test");
const assert = require("node:assert/strict");

const service = require("../current/lynxpack/service");

const { ESTADOS } = service;

// La tabla del roadmap, escrita de nuevo a mano. Si alguien cambia
// `service.js`, esta copia no se mueve sola y la prueba falla: es el punto.
const TRANSICIONES_ESPERADAS = {
  cotizada:       ["pago_pendiente"],
  pago_pendiente: ["pagada", "pago_rechazado"],
  pagada:         ["enviando", "cancelada"],
  enviando:       ["enviada", "envio_fallido"],
  // Reintentar el despacho, o cancelar devolviendo la plata.
  envio_fallido:  ["enviando", "cancelada"],
  // Reintentable por decisión de negocio (24-ago-2026): el rechazo no
  // obliga a crear otra orden. Y el aprobado de un reintento dentro de la
  // misma preferencia la paga (solo desde aplicarPago).
  pago_rechazado: ["pago_pendiente", "pagada"],
  // Cancelar y reembolsar con el envío ya dado de alta, antes de que el
  // paquete entre al transportista (4-nov).
  enviada:        ["cancelada"],
  cancelada:      [],
};

/* =========================
   La tabla
   ========================= */

test("la tabla de transiciones es exactamente la documentada", () => {
  assert.deepEqual(
    Object.keys(service.TRANSICIONES).sort(),
    Object.keys(TRANSICIONES_ESPERADAS).sort()
  );

  for (const [estado, destinos] of Object.entries(TRANSICIONES_ESPERADAS)) {
    assert.deepEqual(
      [...service.transicionesDesde(estado)].sort(),
      [...destinos].sort(),
      `los destinos de '${estado}' no son los documentados`
    );
  }
});

test("toda transición no documentada es inválida", () => {
  const estados = Object.keys(TRANSICIONES_ESPERADAS);
  let invalidasProbadas = 0;

  for (const desde of estados) {
    for (const hacia of estados) {
      const documentada = TRANSICIONES_ESPERADAS[desde].includes(hacia);

      assert.equal(
        service.esTransicionValida(desde, hacia),
        documentada,
        `'${desde}' → '${hacia}' debería ser ${documentada ? "válida" : "inválida"}`
      );

      if (!documentada) invalidasProbadas += 1;
    }
  }

  // 8 estados: 64 pares, 12 documentados.
  assert.equal(invalidasProbadas, 52);
});

test("un estado inventado no es válido ni como origen ni como destino", () => {
  assert.equal(service.esEstado("pagada_casi"), false);
  assert.deepEqual(service.transicionesDesde("pagada_casi"), []);
  assert.equal(service.esTransicionValida("pagada_casi", ESTADOS.PAGADA), false);
  assert.equal(service.esTransicionValida(ESTADOS.PAGADA, "despachadisima"), false);
});

test("el único estado final es «cancelada» y no tiene salida", () => {
  assert.deepEqual(
    [...service.ESTADOS_TERMINALES].sort(),
    ["cancelada"]
  );

  for (const estado of service.ESTADOS_TERMINALES) {
    assert.equal(service.esTerminal(estado), true);
    assert.deepEqual(service.transicionesDesde(estado), []);
  }
});

test("desde el estado inicial se llega a todos los demás", () => {
  const alcanzables = alcanzablesDesde(service.ESTADO_INICIAL);

  for (const estado of Object.keys(TRANSICIONES_ESPERADAS)) {
    if (estado === service.ESTADO_INICIAL) continue;

    assert.ok(
      alcanzables.has(estado),
      `'${estado}' quedó aislado: no se llega desde '${service.ESTADO_INICIAL}'`
    );
  }
});

/* =========================
   La invariante del dinero
   ========================= */

test("una vez pagada, ningún camino vuelve al eje del cobro", () => {
  for (const estado of service.ESTADOS_CON_PAGO) {
    const alcanzables = alcanzablesDesde(estado);

    assert.equal(
      alcanzables.has(ESTADOS.PAGO_PENDIENTE),
      false,
      `desde '${estado}' se vuelve a 'pago_pendiente': se podría cobrar de nuevo`
    );

    // `pagada` es alcanzable desde sí misma solo si hay un ciclo que la
    // atraviese; no debería haberlo.
    assert.equal(
      alcanzables.has(ESTADOS.PAGADA),
      false,
      `desde '${estado}' se vuelve a 'pagada': el pago se aprobaría dos veces`
    );
  }
});

test("un despacho fallido se reintenta o se cancela (devolviendo la plata), nada más", () => {
  assert.equal(service.esTransicionValida(ESTADOS.ENVIO_FALLIDO, ESTADOS.ENVIANDO), true);

  assert.deepEqual(
    service.transicionesDesde(ESTADOS.ENVIO_FALLIDO),
    [ESTADOS.ENVIANDO, ESTADOS.CANCELADA],
    "un despacho fallido solo puede reintentarse o cancelarse"
  );
});

function alcanzablesDesde(inicio) {
  const vistos = new Set();
  const pendientes = [...service.transicionesDesde(inicio)];

  while (pendientes.length) {
    const estado = pendientes.pop();

    if (vistos.has(estado)) continue;

    vistos.add(estado);
    pendientes.push(...service.transicionesDesde(estado));
  }

  return vistos;
}

/* =========================
   La huella de idempotencia
   ========================= */

test("la huella no depende del orden de las claves", () => {
  const a = { quoteId: 7, recipient: { name: "Ana", phone: "11" } };
  const b = { recipient: { phone: "11", name: "Ana" }, quoteId: 7 };

  assert.equal(service.huellaDePedido(a), service.huellaDePedido(b));
});

test("la huella cambia si cambia cualquier dato del pedido", () => {
  const base = { quoteId: 7, declaredValue: 1000, productType: "CP" };

  assert.notEqual(
    service.huellaDePedido(base),
    service.huellaDePedido({ ...base, declaredValue: 1001 })
  );

  assert.notEqual(
    service.huellaDePedido(base),
    service.huellaDePedido({ ...base, productType: "EP" })
  );
});

test("la huella distingue el arreglo del objeto y el nulo del ausente", () => {
  assert.notEqual(service.huellaDePedido({ a: [1, 2] }), service.huellaDePedido({ a: [2, 1] }));
  assert.notEqual(service.huellaDePedido({ a: 1 }), service.huellaDePedido({ a: "1" }));
});

/* =========================
   El cambio de estado contra la base
   ========================= */

// Cliente de Postgres de mentira: anota cada consulta y devuelve lo que se le
// haya programado para el primer patrón que coincida.
function clienteFalso(programa = []) {
  const consultas = [];

  return {
    consultas,
    textos: () => consultas.map((c) => c.text),
    async query(text, params) {
      consultas.push({ text, params });

      const respuesta = programa.find((p) => p.match.test(text));

      return respuesta ? { rows: respuesta.rows } : { rows: [] };
    },
  };
}

test("una transición válida escribe con el estado esperado en el WHERE", async () => {
  const client = clienteFalso([
    { match: /UPDATE public\.lynxpack_orders/, rows: [{ id: 42, status: "pagada" }] },
  ]);

  const orden = await service.cambiarEstado(client, {
    orderId: 42,
    hacia: ESTADOS.PAGADA,
    motivo: "Pago aprobado",
    actorUserId: null,
  });

  assert.equal(orden.status, "pagada");

  const update = client.consultas.find((c) => /UPDATE public\.lynxpack_orders/.test(c.text));

  // La escritura tiene que ser condicional: sin esto, dos avisos simultáneos
  // de Mercado Pago avanzarían la orden dos veces.
  assert.match(update.text, /AND status = ANY/);

  // Y el conjunto permitido tiene que ser el de la tabla, no cualquiera:
  // `pagada` sale del cobro abierto o del rechazado (el aprobado de un
  // reintento dentro de la misma preferencia).
  assert.deepEqual([...update.params.at(-1)].sort(), [ESTADOS.PAGO_PENDIENTE, ESTADOS.PAGO_RECHAZADO]);

  assert.deepEqual(client.textos().filter((t) => t === "BEGIN").length, 1);
  assert.deepEqual(client.textos().filter((t) => t === "COMMIT").length, 1);
});

test("una transición válida deja el evento con el estado del que se venía", async () => {
  const client = clienteFalso([
    { match: /UPDATE public\.lynxpack_orders/, rows: [{ id: 42, status: "pago_rechazado" }] },
  ]);

  await service.cambiarEstado(client, {
    orderId: 42,
    hacia: ESTADOS.PAGO_RECHAZADO,
    motivo: "Pago rechazado",
  });

  const evento = client.consultas.find((c) =>
    /INSERT INTO public\.lynxpack_order_events/.test(c.text)
  );

  assert.equal(evento.params[1], ESTADOS.PAGO_PENDIENTE); // status_from
  assert.equal(evento.params[2], ESTADOS.PAGO_RECHAZADO); // status_to
  assert.equal(evento.params[5], "sistema");              // actor
});

test("cuando el destino admite varios orígenes, el evento no inventa cuál fue", async () => {
  const client = clienteFalso([
    { match: /UPDATE public\.lynxpack_orders/, rows: [{ id: 42, status: "enviando" }] },
  ]);

  await service.cambiarEstado(client, { orderId: 42, hacia: ESTADOS.ENVIANDO });

  const update = client.consultas.find((c) => /UPDATE public\.lynxpack_orders/.test(c.text));

  assert.deepEqual(
    [...update.params.at(-1)].sort(),
    [ESTADOS.ENVIO_FALLIDO, ESTADOS.PAGADA]
  );

  const evento = client.consultas.find((c) =>
    /INSERT INTO public\.lynxpack_order_events/.test(c.text)
  );

  assert.equal(evento.params[1], null);
  assert.match(evento.params[6], /origenesPosibles/);
});

test("una transición inválida deshace y explica qué se podía hacer", async () => {
  // El UPDATE no afecta ninguna fila; la orden está en 'cancelada'.
  const client = clienteFalso([
    { match: /UPDATE public\.lynxpack_orders/, rows: [] },
    { match: /SELECT status FROM public\.lynxpack_orders/, rows: [{ status: "cancelada" }] },
  ]);

  await assert.rejects(
    () => service.cambiarEstado(client, { orderId: 42, hacia: ESTADOS.ENVIANDO }),
    (error) => {
      assert.equal(error.name, "TransicionInvalidaError");
      assert.equal(error.desde, "cancelada");
      assert.equal(error.hacia, "enviando");
      assert.deepEqual(error.permitidas, []);
      assert.match(error.message, /es un estado final/);
      return true;
    }
  );

  assert.equal(client.textos().includes("ROLLBACK"), true);
  assert.equal(client.textos().includes("COMMIT"), false);

  // Y no se registró ningún evento de un cambio que no ocurrió.
  assert.equal(
    client.textos().some((t) => /INSERT INTO public\.lynxpack_order_events/.test(t)),
    false
  );
});

test("una orden que no existe se distingue de una transición inválida", async () => {
  const client = clienteFalso([
    { match: /UPDATE public\.lynxpack_orders/, rows: [] },
    { match: /SELECT status FROM public\.lynxpack_orders/, rows: [] },
  ]);

  await assert.rejects(
    () => service.cambiarEstado(client, { orderId: 99, hacia: ESTADOS.PAGADA }),
    (error) => {
      assert.equal(error.name, "OrdenNoEncontradaError");
      assert.equal(error.orderId, 99);
      return true;
    }
  );
});

test("un estado destino inventado falla antes de tocar la base", async () => {
  const client = clienteFalso();

  await assert.rejects(
    () => service.cambiarEstado(client, { orderId: 42, hacia: "reembolsada" }),
    { name: "TransicionInvalidaError" }
  );

  assert.equal(client.consultas.length, 0);
});

test("los campos extra viajan en el mismo UPDATE que el estado", async () => {
  const client = clienteFalso([
    { match: /UPDATE public\.lynxpack_orders/, rows: [{ id: 42, status: "pagada" }] },
  ]);

  await service.cambiarEstado(client, {
    orderId: 42,
    hacia: ESTADOS.PAGADA,
    campos: { payment_id: "MP-123" },
  });

  const update = client.consultas.find((c) => /UPDATE public\.lynxpack_orders/.test(c.text));

  // El identificador del pago y el estado se escriben juntos: no puede quedar
  // una orden pagada sin saber con qué pago.
  assert.match(update.text, /payment_id = \$4/);
  assert.equal(update.params[3], "MP-123");
  assert.deepEqual([...update.params.at(-1)].sort(), [ESTADOS.PAGO_PENDIENTE, ESTADOS.PAGO_RECHAZADO]);
});

/* =========================
   El alta
   ========================= */

test("el alta de una orden de tienda no guarda el remitente: eso pasa al pagar", async () => {
  const client = clienteFalso([
    { match: /INSERT INTO public\.lynxpack_orders/, rows: [{ id: 8, status: "cotizada", store_id: 7 }] },
  ]);

  await service.crearOrden(client, {
    userId: 3,
    idempotencyKey: "clave-de-prueba-2",
    requestFingerprint: "f".repeat(64),
    quoteId: 11,
    productType: "CP",
    deliveredType: "D",
    priceAmount: 7755,
    declaredValue: 20000,
    postalCodeOrigin: "1828",
    postalCodeDestination: "5000",
    sender: { name: "Mates del Sur SRL" },
    storeId: 7,
    recipient: { name: "Ana" },
    parcels: [
      { weight: 1000, height: 10, width: 10, length: 10, volumeCm3: 1000, aforoKg: 0.25, billableKg: 1 },
    ],
  });

  assert.ok(!client.consultas.some((c) => /lynxpack_senders/.test(c.text)));
});

test("el alta nace cotizada, con un bulto y su evento, en una transacción", async () => {
  const client = clienteFalso([
    { match: /INSERT INTO public\.lynxpack_orders/, rows: [{ id: 7, status: "cotizada" }] },
  ]);

  const orden = await service.crearOrden(client, {
    userId: 3,
    idempotencyKey: "clave-de-prueba",
    requestFingerprint: "f".repeat(64),
    quoteId: 11,
    productType: "CP",
    deliveredType: "D",
    priceAmount: 7755,
    declaredValue: 20000,
    postalCodeOrigin: "1000",
    postalCodeDestination: "5000",
    sender: { name: "Depósito" },
    recipient: { name: "Ana" },
    parcels: [
      { weight: 1000, height: 10, width: 10, length: 10, volumeCm3: 1000, aforoKg: 0.25, billableKg: 1 },
    ],
  });

  assert.equal(orden.id, 7);

  const insertOrden = client.consultas.find((c) =>
    /INSERT INTO public\.lynxpack_orders/.test(c.text)
  );

  // El estado inicial lo pone el servicio, no quien llama.
  assert.equal(insertOrden.params[4], service.ESTADO_INICIAL);

  const bulto = client.consultas.find((c) =>
    /INSERT INTO public\.lynxpack_order_parcels/.test(c.text)
  );

  assert.equal(bulto.params[0], 7);
  assert.equal(bulto.params[1], 1000);

  const evento = client.consultas.find((c) =>
    /INSERT INTO public\.lynxpack_order_events/.test(c.text)
  );

  assert.equal(evento.params[1], null);                    // no venía de ningún lado
  assert.equal(evento.params[2], service.ESTADO_INICIAL);
  assert.equal(evento.params[4], 3);                       // actor_user_id
  assert.equal(evento.params[5], "usuario");

  assert.equal(client.textos().filter((t) => t === "BEGIN").length, 1);
  assert.equal(client.textos().filter((t) => t === "COMMIT").length, 1);
});

test("si falla el bulto, no queda una orden a medias", async () => {
  const client = {
    consultas: [],
    textos: () => client.consultas.map((c) => c.text),
    async query(text, params) {
      client.consultas.push({ text, params });

      if (/INSERT INTO public\.lynxpack_orders/.test(text)) {
        return { rows: [{ id: 7 }] };
      }

      if (/INSERT INTO public\.lynxpack_order_parcels/.test(text)) {
        throw new Error("peso fuera de rango");
      }

      return { rows: [] };
    },
  };

  await assert.rejects(
    () =>
      service.crearOrden(client, {
        userId: 3,
        idempotencyKey: "clave-de-prueba",
        requestFingerprint: "f".repeat(64),
        quoteId: 11,
        productType: "CP",
        deliveredType: "D",
        priceAmount: 7755,
        declaredValue: 20000,
        postalCodeOrigin: "1000",
        postalCodeDestination: "5000",
        sender: {},
        recipient: {},
        parcels: [{ weight: 0, height: 10, width: 10, length: 10, volumeCm3: 0, aforoKg: 0, billableKg: 0 }],
      }),
    /peso fuera de rango/
  );

  assert.equal(client.textos().includes("ROLLBACK"), true);
  assert.equal(client.textos().includes("COMMIT"), false);
});
