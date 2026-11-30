// Pruebas de Andreani como segundo transportista de LynxPack: la traducción
// (funciones puras), el simulador, la cotización conjunta con Correo y el
// despacho de una orden de Andreani con el mismo Postgres falso que usa
// lynxpack-despacho.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

// Sin cliente ni contratos, Andreani corre simulado, tenga lo que tenga el
// .env del ambiente donde corran las pruebas.
process.env.ANDREANI_CLIENT_CODE = "";
process.env.ANDREANI_CONTRACT_DOMICILIO = "";
process.env.ANDREANI_CONTRACT_SUCURSAL = "";

const t = require("../utils/andreani/translate");
const client = require("../utils/andreani/client");
const andreani = require("../utils/andreani");
const transportistas = require("../utils/transportistas");
const despacho = require("../current/lynxpack/despacho");
const service = require("../current/lynxpack/service");
const { mensajePublico } = require("../utils/errores");

const { ESTADOS } = service;

const VALOR = {
  postalCodeOrigin: "1846",
  postalCodeDestination: "1414",
  deliveredType: "ALL",
  dimensions: { weight: 1500, height: 10, width: 20, length: 30 },
};

/* =========================
   Traducción
   ========================= */

test("consulta de tarifa: un contrato por llamada, kilos y volumen del bulto", () => {
  const q = new URLSearchParams(t.consultaDeTarifa(VALOR, { cliente: "CL0001", contrato: "400001" }));
  assert.equal(q.get("cpDestino"), "1414");
  assert.equal(q.get("contrato"), "400001");
  assert.equal(q.get("cliente"), "CL0001");
  assert.equal(q.get("bultos[0][kilos]"), "1.5");
  assert.equal(q.get("bultos[0][volumen]"), "6000");
  assert.equal(q.get("bultos[0][valorDeclarado]"), null, "sin valor declarado no se manda");
});

test("tarifa → la misma forma que MiCorreo, con carrier y el total CON IVA", () => {
  // pesoAforado viene en gramos (verificado contra producción).
  const r = t.tarifaARate({ pesoAforado: "2100.00", tarifaSinIva: { total: "1000" }, tarifaConIva: { total: "1210" } }, "S");
  assert.deepEqual(
    { carrier: r.carrier, deliveredType: r.deliveredType, productType: r.productType, price: r.price, priceWithoutTax: r.priceWithoutTax, billableKg: r.billableKg, sla: r.sla },
    { carrier: "andreani", deliveredType: "S", productType: "ANDR", price: 1210, priceWithoutTax: 1000, billableKg: 2.1, sla: "-" }
  );
  assert.throws(() => t.tarifaARate({}, "D"), /tarifaConIva\.total/);
});

test("tarifa: expone el seguro (seguroDistribucion con IVA) que Andreani suma por el valor declarado", () => {
  const r = t.tarifaARate(
    { pesoAforado: "2100.00", tarifaSinIva: { total: "1000" }, tarifaConIva: { seguroDistribucion: "726", total: "1936" } },
    "D"
  );
  assert.equal(r.insurance, 726);
  assert.equal(t.tarifaARate({ tarifaConIva: { total: "1210" } }, "D").insurance, null);
});

test("documento: DNI de 7-8 dígitos o CUIT/CUIL de 11, limpiando puntos y guiones", () => {
  assert.deepEqual(t.normalizarDocumento({ number: "30.123.456" }), { type: "DNI", number: "30123456" });
  assert.deepEqual(t.normalizarDocumento({ type: "cuit", number: "20-30123456-7" }), { type: "CUIT", number: "20301234567" });
  assert.equal(t.normalizarDocumento({ number: "123" }), null);
  assert.equal(t.normalizarDocumento({ type: "PASAPORTE", number: "30123456" }), null);
  assert.equal(t.normalizarDocumento(null), null);
});

function ordenRow(extra = {}) {
  return {
    id: 77,
    status: "enviando",
    carrier: "andreani",
    delivered_type: "D",
    product_type: "ANDR",
    declared_value: "15000.00",
    agency_id: null,
    tracking_number: null,
    sender: {
      name: "Depósito Central", phone: "1144445555", email: "deposito@ejemplo.com",
      address: { street: "Av. Siempreviva", number: "742", city: "Lanús", province: "Buenos Aires", postalCode: "1846" },
    },
    recipient: {
      name: "Ana Cliente", phone: "1166667777", email: "ana@ejemplo.com",
      document: { type: "DNI", number: "30123456" },
      address: { street: "Calle Falsa", number: "123", floor: "2", apartment: "B", city: "CABA", province: "CABA", postalCode: "1414" },
    },
    ...extra,
  };
}
const BULTO = { weight_g: 1200, height_cm: 10, width_cm: 20, length_cm: 30 };

test("alta a domicilio: contrato, región ISO, documentos, piso/depto y bulto en kg/cm", () => {
  const p = t.ordenAAndreani(ordenRow(), [BULTO], { contrato: "400001", remitenteDocumento: { type: "CUIT", number: "30712345678" } });
  assert.equal(p.contrato, "400001");
  assert.equal(p.origen.postal.region, "AR-B");
  assert.equal(p.destino.postal.region, "AR-C");
  assert.deepEqual(p.destino.postal.componentesDeDireccion, [{ meta: "piso", contenido: "2" }, { meta: "departamento", contenido: "B" }]);
  assert.equal(p.remitente.documentoNumero, "30712345678");
  assert.equal(p.destinatario[0].documentoTipo, "DNI");
  assert.equal(p.destinatario[0].documentoNumero, "30123456");
  assert.deepEqual(p.bultos[0].kilos, 1.2);
  assert.equal(p.bultos[0].volumenCm, 6000);
  assert.equal(p.bultos[0].valorDeclaradoConImpuestos, 15000);
});

test("alta a sucursal: el destino es la sucursal, no una dirección; sin contrato no se arma; sin DNI sí, sin esos campos", () => {
  const p = t.ordenAAndreani(ordenRow({ delivered_type: "S", agency_id: "SIM1414A" }), [BULTO], { contrato: "400002" });
  assert.deepEqual(p.destino, { sucursal: { id: "SIM1414A" } });
  assert.throws(() => t.ordenAAndreani(ordenRow(), [BULTO], {}), /contrato/);
  // El documento del destinatario es opcional (Andreani, 21-oct).
  const sinDni = t.ordenAAndreani(ordenRow({ delivered_type: "S", agency_id: "SIM1414A", recipient: { name: "X" } }), [BULTO], { contrato: "1" });
  assert.equal(sinDni.destinatario[0].nombreCompleto, "X");
  assert.ok(!("documentoNumero" in sinDni.destinatario[0]));
  assert.ok(!("documentoTipo" in sinDni.destinatario[0]));
});

test("respuesta del alta: el número de envío del primer bulto", () => {
  assert.deepEqual(t.respuestaDeAlta({ bultos: [{ numeroDeEnvio: 360000123 }], agrupadorDeBultos: "9" }), { trackingNumber: "360000123", externalId: "9" });
  assert.throws(() => t.respuestaDeAlta({}), /numeroDeEnvio/);
});

test("errores de Andreani: al navegador va quién y el código, nunca la ruta ni el cuerpo", () => {
  assert.match(mensajePublico(new Error("Andreani /v1/tarifas respondió 400: Error: No se pudo obtener la tarifa")), /^Andreani rechazó el pedido \(HTTP 400\)/);
  assert.match(mensajePublico(new Error("No se pudo conectar con Andreani (ECONNRESET)")), /No se pudo conectar con Andreani/);
});

/* =========================
   Modo simulado
   ========================= */

test("modo: simulado mientras falten cliente o contratos; real con los datos; solo se ofrece lo contratado", () => {
  const antes = { ...process.env };
  try {
    process.env.ANDREANI_USER = "u"; process.env.ANDREANI_PASSWORD = "p";
    assert.equal(client.esSimulado(), true, "sin cliente ni contratos");
    process.env.ANDREANI_CLIENT_CODE = "CL1";
    assert.equal(client.esSimulado(), true, "sin ningún contrato");
    process.env.ANDREANI_CONTRACT_SUCURSAL = "400002";
    assert.equal(client.esSimulado(), false);
    assert.deepEqual(client.modalidades(), ["S"], "solo sucursal: domicilio no se ofrece");
  } finally {
    for (const k of ["ANDREANI_USER", "ANDREANI_PASSWORD", "ANDREANI_CLIENT_CODE", "ANDREANI_CONTRACT_SUCURSAL"]) {
      if (antes[k] === undefined) delete process.env[k]; else process.env[k] = antes[k];
    }
    process.env.ANDREANI_CLIENT_CODE = ""; process.env.ANDREANI_CONTRACT_SUCURSAL = "";
  }
});

test("con credenciales se cotiza en real, pero el alta sigue simulada salvo ANDREANI_DESPACHO_REAL=true", () => {
  const antes = { ...process.env };
  try {
    Object.assign(process.env, { ANDREANI_USER: "u", ANDREANI_PASSWORD: "p", ANDREANI_CLIENT_CODE: "1", ANDREANI_CONTRACT_DOMICILIO: "4" });
    delete process.env.ANDREANI_DESPACHO_REAL;
    assert.equal(andreani.esSimulado(), false, "cotizar va contra la API");
    assert.equal(andreani.despachoSimulado(), true, "sin la variable, el alta es simulada");
    process.env.ANDREANI_DESPACHO_REAL = "false";
    assert.equal(andreani.despachoSimulado(), true);
    process.env.ANDREANI_DESPACHO_REAL = "true";
    assert.equal(andreani.despachoSimulado(), false, "solo con true el alta es real");
    process.env.ANDREANI_CLIENT_CODE = "";
    assert.equal(andreani.despachoSimulado(), true, "sin credenciales, todo simulado aunque diga true");
  } finally {
    for (const k of ["ANDREANI_USER", "ANDREANI_PASSWORD", "ANDREANI_CLIENT_CODE", "ANDREANI_CONTRACT_DOMICILIO", "ANDREANI_DESPACHO_REAL"]) {
      if (antes[k] === undefined) delete process.env[k]; else process.env[k] = antes[k];
    }
  }
});

test("simulado: cotiza domicilio y sucursal con precios estables, más caro fuera de AMBA", async () => {
  assert.equal(andreani.esSimulado(), true);
  const a = await andreani.cotizar(VALOR);
  const b = await andreani.cotizar(VALOR);
  assert.deepEqual(a.rates.map((r) => r.deliveredType), ["D", "S"]);
  assert.deepEqual(a, b, "misma entrada, mismo precio");
  assert.ok(a.rates[0].price > a.rates[1].price, "domicilio más caro que sucursal");
  const lejos = await andreani.cotizar({ ...VALOR, postalCodeDestination: "5000", deliveredType: "D" });
  assert.equal(lejos.rates.length, 1);
  assert.ok(lejos.rates[0].price > a.rates[0].price);
});

test("simulado: sucursales del CP, alta con número de envío, rótulo PDF, y el fallo a pedido", async () => {
  const lista = await andreani.sucursales({ postalCode: "B1414ABC" });
  assert.equal(lista.length, 2);
  assert.ok(lista.every((s) => s.zipCode === "1414"));
  assert.equal((await andreani.buscarSucursal("SIM1414B")).name, "Andreani 1414 Norte (simulada)");
  assert.equal(await andreani.buscarSucursal("OTRA"), null);

  const payload = t.ordenAAndreani(ordenRow(), [BULTO], { contrato: "SIMULADO", remitenteDocumento: { number: "20000000001" } });
  const alta = await andreani.crearEnvio(payload);
  assert.match(alta.trackingNumber, /^SIMAND/);
  const [rotulo] = await andreani.etiquetas([{ trackingNumber: alta.trackingNumber }]);
  assert.equal(rotulo.ok, true);
  const pdf = Buffer.from(rotulo.fileBase64, "base64").toString("latin1");
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /ANDREANI/);
  assert.match(pdf, /Ana Cliente/);
  const [otro] = await andreani.etiquetas([{ trackingNumber: "NOEXISTE" }]);
  assert.equal(otro.ok, false);

  const fallo = t.ordenAAndreani(ordenRow({ recipient: { ...ordenRow().recipient, name: "Ana [FALLO]" } }), [BULTO], { contrato: "SIMULADO" });
  await assert.rejects(() => andreani.crearEnvio(fallo), /400/);
});

/* =========================
   Cotización conjunta
   ========================= */

const correoFalso = (impl) => ({ cotizar: impl });

test("cotizar junta las tarifas de los dos, cada una con su transportista", async () => {
  const r = await transportistas.cotizar(VALOR, {
    correo: correoFalso(async () => ({ customerId: "0001", validTo: "2026-09-26T10:00:00-03:00", rates: [{ deliveredType: "D", productType: "CP", price: 7000 }] })),
  });
  assert.deepEqual(r.rates.map((x) => `${x.carrier}:${x.productType}/${x.deliveredType}`), ["correo:CP/D", "andreani:ANDR/D", "andreani:ANDR/S"]);
  assert.equal(r.validTo, "2026-09-26T10:00:00-03:00");
  assert.deepEqual(r.errores, {});
});

test("si Correo falla, igual vuelven las de Andreani y el error se informa aparte", async () => {
  const r = await transportistas.cotizar(VALOR, { correo: correoFalso(async () => { throw new Error("MiCorreo /rates respondió 500: x"); }) });
  assert.deepEqual(r.rates.map((x) => x.carrier), ["andreani", "andreani"]);
  assert.match(r.errores.correo.message, /500/);
  assert.ok(r.validTo, "sin Correo, la cotización vale desde ahora");
});

test("una tarifa guardada sin carrier es de Correo (cotizaciones de antes de Andreani)", () => {
  assert.equal(transportistas.carrierDe({ productType: "CP" }), "correo");
  assert.equal(transportistas.carrierDe({ carrier: "andreani" }), "andreani");
});

/* =========================
   Despacho de una orden de Andreani
   ========================= */

function clienteFalso(programa = []) {
  const consultas = [];
  const pendientes = [...programa];
  return {
    consultas,
    async query(text, params) {
      consultas.push({ text, params });
      const i = pendientes.findIndex((p) => p.match(text, params ?? []));
      if (i === -1) return { rows: [] };
      const [r] = pendientes.splice(i, 1);
      return { rows: r.rows };
    },
  };
}
const esUpdateHacia = (estado) => (text, params) => /UPDATE public\.lynxpack_orders/.test(text) && params[0] === estado;
const esSelectOrden = (text) => /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(text);
const esSelectBultos = (text) => /lynxpack_order_parcels/.test(text);

function andreaniFalso({ falla } = {}) {
  const llamadas = [];
  return {
    llamadas,
    esSimulado: () => false,
    contratoDe: (m) => (m === "D" ? "400001" : "400002"),
    async crearEnvio(payload) {
      llamadas.push(payload);
      if (falla) throw new Error(falla);
      return { trackingNumber: "360000999", externalId: "5" };
    },
    async etiquetas(items) {
      return items.map((i) => ({ ok: true, trackingNumber: i.trackingNumber, fileName: "a.pdf", fileBase64: Buffer.from("%PDF-a").toString("base64") }));
    },
  };
}

test("una orden de Andreani se despacha por Andreani (no por Correo) con su contrato", async () => {
  const andr = andreaniFalso();
  const correo = { async crearEnvio() { throw new Error("no debería llamarse a Correo"); } };
  process.env.LYNXPACK_SENDER_DOC_NUMBER = "30712345678";
  const db = clienteFalso([
    { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [ordenRow()] },
    { match: esSelectOrden, rows: [ordenRow()] },
    { match: esSelectBultos, rows: [BULTO] },
    { match: esUpdateHacia(ESTADOS.ENVIADA), rows: [ordenRow({ status: "enviada", tracking_number: "360000999" })] },
  ]);
  const r = await despacho.despacharOrden(db, { orderId: 77, actorUserId: 1 }, { andreani: andr, correo });
  delete process.env.LYNXPACK_SENDER_DOC_NUMBER;
  assert.equal(r.ok, true);
  assert.equal(r.trackingNumber, "360000999");
  assert.equal(andr.llamadas[0].contrato, "400001");
  assert.equal(andr.llamadas[0].remitente.documentoNumero, "30712345678");
  const final = db.consultas.find((c) => /UPDATE/.test(c.text) && c.params[0] === ESTADOS.ENVIADA);
  assert.ok(final.params.includes("360000999"));
  assert.ok(final.params.some((p) => typeof p === "string" && p.includes("Andreani")), "el motivo nombra a Andreani");
});

test("si Andreani rechaza el alta, la orden queda en envio_fallido con el motivo saneado", async () => {
  const andr = andreaniFalso({ falla: "Andreani /v2/ordenes-de-envio respondió 400: detalle interno" });
  const db = clienteFalso([
    { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [ordenRow()] },
    { match: esSelectOrden, rows: [ordenRow()] },
    { match: esSelectBultos, rows: [BULTO] },
    { match: esUpdateHacia(ESTADOS.ENVIO_FALLIDO), rows: [ordenRow({ status: "envio_fallido" })] },
  ]);
  const r = await despacho.despacharOrden(db, { orderId: 77 }, { andreani: andr });
  assert.equal(r.ok, false);
  assert.match(r.error, /Andreani rechazó el pedido \(HTTP 400\)/);
  assert.doesNotMatch(r.error, /ordenes-de-envio|detalle interno/);
});

test("el rótulo de una orden de Andreani se pide a Andreani", async () => {
  const andr = andreaniFalso();
  const db = clienteFalso([
    { match: esSelectOrden, rows: [ordenRow({ status: "enviada", tracking_number: "360000999" })] },
    { match: esSelectBultos, rows: [BULTO] },
  ]);
  const r = await despacho.rotuloDeOrden(db, { orderId: 77 }, { andreani: andr, correo: { async etiquetas() { throw new Error("no"); } } });
  assert.equal(r.ok, true);
  assert.equal(r.pdf.toString(), "%PDF-a");
});

/* =========================
   4-nov: padrón real, seguimiento
   ========================= */

test("padrón: /v1/localidades se lee con codigosPostales y se queda con las del CP", () => {
  const data = [
    { localidad: "CABA - CABALLITO", provincia: "CAPITAL FEDERAL", codigosPostales: ["1414"] },
    { localidad: "C.A.B.A.", provincia: "BUENOS AIRES", codigosPostales: ["1414"] },
    { localidad: "C.A.B.A.", provincia: "CAPITAL FEDERAL", codigosPostales: ["1414"] },
    { localidad: "RUEDA", provincia: "SANTA FE", codigosPostales: ["2923"] },
  ];
  assert.deepEqual(t.localidadesDelPadron(data, "1414"), ["CABA - CABALLITO", "C.A.B.A."]);
  assert.deepEqual(t.localidadesDelPadron({ localidades: ["Rosario"] }, "2000"), ["Rosario"]);
  assert.deepEqual(t.localidadesDelPadron(null, "2000"), []);
});

test("padrón: la consulta real usa codigosPostales (con codigoPostal Andreani devuelve el país)", async () => {
  const client = require("../utils/andreani/client");
  const original = client.request;
  const pedidas = [];
  client.request = async (ruta) => {
    pedidas.push(ruta);
    return [{ localidad: "ROSARIO", codigosPostales: ["2000"] }, { localidad: "RUEDA", codigosPostales: ["2923"] }];
  };
  try {
    const op = require("../utils/andreani/operaciones");
    assert.deepEqual(await op.localidades({ postalCode: "2000" }), ["ROSARIO"]);
    assert.equal(pedidas[0], "/v1/localidades?codigosPostales=2000");
  } finally {
    client.request = original;
  }
});

test("seguimiento de Andreani: las trazas se leen tolerantes y salen en la forma común", () => {
  const eventos = t.trazasAEventos({
    eventos: [
      { Fecha: "2026-11-04T10:00:00", Estado: "Pendiente de ingreso", Sucursal: "", Motivo: "" },
      { fecha: "2026-11-05T09:00:00", estado: "En distribución", sucursal: { nombre: "PALERMO" }, motivo: "Visita", submotivo: "1ra" },
    ],
  });
  assert.deepEqual(eventos, [
    { date: "2026-11-04T10:00:00", status: "Pendiente de ingreso", place: null, detail: null },
    { date: "2026-11-05T09:00:00", status: "En distribución", place: "PALERMO", detail: "Visita · 1ra" },
  ]);
  assert.deepEqual(t.trazasAEventos([]), []);
  assert.deepEqual(t.trazasAEventos(null), []);
});

test("seguimiento de Correo: el historial de Paq.ar sale en la forma común", () => {
  const { historialAEventos } = require("../utils/correo/translate");
  assert.deepEqual(
    historialAEventos({
      trackingNumber: "X1",
      events: [{ facility: "CTP-BUE GRANDES CLIENTES", statusId: "PRE", status: "preImposicion", date: "2017-05-17T15:50:00-03:00", sign: "" }],
    }),
    [{ date: "2017-05-17T15:50:00-03:00", status: "preImposicion", place: "CTP-BUE GRANDES CLIENTES", detail: null }]
  );
  assert.deepEqual(historialAEventos({ events: [] }), []);
  assert.deepEqual(historialAEventos(undefined), []);
});
