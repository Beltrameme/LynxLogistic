// El remitente de LynxPack es el cliente (Nico, 21-oct): la tienda que
// envía, o la empresa solo en un despacho propio. Pruebas de las reglas del
// alta (validarAlta), del remitente sugerido de una tienda y del documento
// del remitente que se le manda a Andreani.

const test = require("node:test");
const assert = require("node:assert/strict");

// Sin cliente ni contratos, Andreani corre simulado.
process.env.ANDREANI_CLIENT_CODE = "";
process.env.ANDREANI_CONTRACT_DOMICILIO = "";
process.env.ANDREANI_CONTRACT_SUCURSAL = "";

const { validarAlta } = require("../current/lynxpack/orders");
const remitentes = require("../current/lynxpack/remitentes");
const t = require("../utils/andreani/translate");
const despacho = require("../current/lynxpack/despacho");
const service = require("../current/lynxpack/service");

const { ESTADOS } = service;

const EMPRESA = {
  LYNXPACK_SENDER_NAME: "Lynx Logística",
  LYNXPACK_SENDER_PHONE: "1140000000",
  LYNXPACK_SENDER_EMAIL: "envios@lynx.test",
  LYNXPACK_SENDER_STREET: "Av. Depósito",
  LYNXPACK_SENDER_NUMBER: "100",
  LYNXPACK_SENDER_CITY: "Lanús",
  LYNXPACK_SENDER_PROVINCE: "Buenos Aires",
  LYNXPACK_SENDER_POSTAL_CODE: "1824",
  LYNXPACK_SENDER_DOC_NUMBER: "30712345678",
};

// Corre fn con el remitente de la empresa en el entorno y lo restaura al
// terminar (también si fn es asíncrona).
function conEmpresa(fn) {
  const antes = {};
  for (const [k, v] of Object.entries(EMPRESA)) { antes[k] = process.env[k]; process.env[k] = v; }
  const restaurar = () => {
    for (const k of Object.keys(EMPRESA)) { if (antes[k] === undefined) delete process.env[k]; else process.env[k] = antes[k]; }
  };
  let r;
  try { r = fn(); } catch (e) { restaurar(); throw e; }
  if (r && typeof r.then === "function") return r.finally(restaurar);
  restaurar();
  return r;
}

const TIENDA = {
  name: "Mates del Sur SRL",
  phone: "1155550000",
  email: "ventas@matesdelsur.test",
  address: { street: "Belgrano", number: "1234", city: "Banfield", province: "Buenos Aires", postalCode: "1828" },
};

function cuerpo(extra = {}) {
  return {
    quoteId: 12,
    carrier: "correo",
    productType: "CP",
    deliveredType: "S",
    declaredValue: 20000,
    agencyId: "B0001",
    recipient: { name: "Ana", phone: "1166667777", email: "ana@ejemplo.test" },
    ...extra,
  };
}
const HEADERS = { "idempotency-key": "clave-de-prueba-123" };

test("una tienda como remitente: va el remitente del formulario, sin mezclarlo con el de la empresa", () => {
  conEmpresa(() => {
    const { errores, valor } = validarAlta(cuerpo({ storeId: 7, sender: TIENDA }), HEADERS, { rol: "ADMIN" });
    assert.deepEqual(errores, []);
    assert.equal(valor.senderSource, "store");
    assert.equal(valor.storeId, 7);
    assert.equal(valor.sender.name, "Mates del Sur SRL");
    assert.equal(valor.sender.address.postalCode, "1828");
    assert.equal(valor.sender.document, undefined, "la empresa no le presta su CUIT a la tienda");
  });
});

test("una tienda con remitente incompleto no se completa con los datos de la empresa", () => {
  conEmpresa(() => {
    const { errores } = validarAlta(cuerpo({ storeId: 7, sender: { name: "Mates del Sur" } }), HEADERS, { rol: "ADMIN" });
    assert.ok(errores.some((e) => /phone en el remitente/.test(e)));
    assert.ok(errores.some((e) => /dirección de el remitente|street en la dirección de el remitente/.test(e)));
  });
});

test("el ADMIN sin tienda despacha con el remitente propio (como antes), con el CUIT de la empresa", () => {
  conEmpresa(() => {
    const { errores, valor } = validarAlta(cuerpo(), HEADERS, { rol: "ADMIN" });
    assert.deepEqual(errores, []);
    assert.equal(valor.senderSource, "own");
    assert.equal(valor.storeId, null);
    assert.equal(valor.sender.name, "Lynx Logística");
    assert.deepEqual(valor.sender.document, { type: "CUIT", number: "30712345678" });
  });
});

test("un SELLER no puede pedir el remitente propio ni mandar tienda y propio a la vez", () => {
  conEmpresa(() => {
    const seller = validarAlta(cuerpo({ ownSender: true, sender: TIENDA }), HEADERS, { rol: "SELLER" });
    assert.ok(seller.errores.some((e) => /Solo un administrador/.test(e)));
    const ambos = validarAlta(cuerpo({ ownSender: true, storeId: 7, sender: TIENDA }), HEADERS, { rol: "ADMIN" });
    assert.ok(ambos.errores.some((e) => /no los dos/.test(e)));
  });
});

test("un SELLER sin storeId queda en «tienda» y la ruta resuelve cuál (la única que tenga)", () => {
  const { errores, valor } = validarAlta(cuerpo({ sender: TIENDA }), HEADERS, { rol: "SELLER" });
  assert.deepEqual(errores, []);
  assert.equal(valor.senderSource, "store");
  assert.equal(valor.storeId, null);
});

test("documento del remitente: opcional, y si viene se normaliza o se rechaza", () => {
  const ok = validarAlta(cuerpo({ storeId: 7, sender: { ...TIENDA, document: { type: "cuit", number: "30-71234567-8" } } }), HEADERS, { rol: "ADMIN" });
  assert.deepEqual(ok.errores, []);
  assert.deepEqual(ok.valor.sender.document, { type: "CUIT", number: "30712345678" });
  const mal = validarAlta(cuerpo({ storeId: 7, sender: { ...TIENDA, document: { type: "DNI", number: "12" } } }), HEADERS, { rol: "ADMIN" });
  assert.ok(mal.errores.some((e) => /documento del remitente/.test(e)));
  const storeIdMal = validarAlta(cuerpo({ storeId: "abc", sender: TIENDA }), HEADERS, { rol: "ADMIN" });
  assert.ok(storeIdMal.errores.some((e) => /tienda remitente no es válida/.test(e)));
});

test("remitente sugerido de una tienda sin guardado: lo que se sabe de la ficha, sin adivinar la calle", () => {
  const r = remitentes.remitenteDeLaFicha({
    nombre_fantasia: "Mates del Sur", razon_social: "Mates del Sur SRL", cuit: "30712345679",
    email: "ventas@matesdelsur.test", phone: "1155550000", postal_code_norm: "1828", codigo_postal: 1828,
  });
  assert.equal(r.name, "Mates del Sur SRL");
  assert.deepEqual(r.document, { type: "CUIT", number: "30712345679" });
  assert.equal(r.address.postalCode, "1828");
  assert.equal(r.address.street, "");
  const sinCuit = remitentes.remitenteDeLaFicha({ nombre_fantasia: "Kiosco", cuit: null, codigo_postal: 1414 });
  assert.equal(sinCuit.name, "Kiosco");
  assert.equal(sinCuit.document, undefined);
  assert.equal(sinCuit.address.postalCode, "1414");
});

/* ---------- Andreani: el documento del remitente ---------- */

function ordenRow(extra = {}) {
  return {
    id: 91, status: "enviando", carrier: "andreani", delivered_type: "S", product_type: "ANDR",
    declared_value: "15000.00", agency_id: "SIM1414A", tracking_number: null, store_id: 7,
    sender: TIENDA,
    recipient: { name: "Ana", phone: "1166667777", email: "ana@ejemplo.test", document: { type: "DNI", number: "30123456" } },
    ...extra,
  };
}
const BULTO = { weight_g: 1200, height_cm: 10, width_cm: 20, length_cm: 30 };

test("alta de Andreani sin documento del remitente: no se mandan los campos", () => {
  const p = t.ordenAAndreani(ordenRow(), [BULTO], { contrato: "400002", remitenteDocumento: null });
  assert.equal(p.remitente.nombreCompleto, "Mates del Sur SRL");
  assert.equal("documentoTipo" in p.remitente, false);
  assert.equal("documentoNumero" in p.remitente, false);
  assert.equal(p.origen.postal.codigoPostal, "1828", "el paquete sale de la dirección de la tienda");
});

function clienteFalso(programa = []) {
  const pendientes = [...programa];
  return {
    async query(text, params) {
      const i = pendientes.findIndex((p) => p.match(text, params ?? []));
      if (i === -1) return { rows: [] };
      const [r] = pendientes.splice(i, 1);
      return { rows: r.rows };
    },
  };
}
const esUpdateHacia = (estado) => (text, params) => /UPDATE public\.lynxpack_orders/.test(text) && params[0] === estado;

function andreaniFalso() {
  const llamadas = [];
  return {
    llamadas,
    esSimulado: () => false,
    contratoDe: () => "400002",
    async crearEnvio(payload) { llamadas.push(payload); return { trackingNumber: "360000111", externalId: "1" }; },
  };
}

async function despacharCon(orden) {
  const andr = andreaniFalso();
  const db = clienteFalso([
    { match: esUpdateHacia(ESTADOS.ENVIANDO), rows: [orden] },
    { match: (x) => /SELECT \* FROM public\.lynxpack_orders WHERE id/.test(x), rows: [orden] },
    { match: (x) => /lynxpack_order_parcels/.test(x), rows: [BULTO] },
    { match: esUpdateHacia(ESTADOS.ENVIADA), rows: [{ ...orden, status: "enviada", tracking_number: "360000111" }] },
  ]);
  const r = await conEmpresa(() => despacho.despacharOrden(db, { orderId: orden.id, actorUserId: 1 }, { andreani: andr }));
  assert.equal(r.ok, true);
  return andr.llamadas[0].remitente;
}

test("despacho de una orden de tienda: va el documento de la tienda, nunca el CUIT de la empresa", async () => {
  const conDoc = await despacharCon(ordenRow({ sender: { ...TIENDA, document: { type: "CUIT", number: "30712345679" } } }));
  assert.equal(conDoc.documentoNumero, "30712345679");
  const sinDoc = await despacharCon(ordenRow());
  assert.equal("documentoNumero" in sinDoc, false);
});

test("despacho propio (sin tienda): lleva el CUIT de la empresa", async () => {
  const propio = await despacharCon(ordenRow({ store_id: null, sender: { ...TIENDA, name: "Lynx Logística" } }));
  assert.equal(propio.documentoNumero, "30712345678");
});

test("puedeUsarTienda: una tienda que Lynx desactivó no es remitente, ni para su SELLER ni para el ADMIN", async () => {
  // La tienda es del vendedor (seller_has_stores) pero está desactivada.
  const db = (activa) => ({
    async query(text) {
      if (/FROM public\.store_data WHERE id = \$1 AND active IS DISTINCT FROM false/.test(text)) {
        return { rows: activa ? [{ "?column?": 1 }] : [] };
      }
      if (/FROM public\.seller_has_stores/.test(text)) return { rows: [{ "?column?": 1 }] };
      return { rows: [] };
    },
  });

  assert.equal(await remitentes.puedeUsarTienda(db(false), { id: 7, rol: "SELLER" }, 773), false);
  assert.equal(await remitentes.puedeUsarTienda(db(false), { id: 1, rol: "ADMIN" }, 773), false);
  assert.equal(await remitentes.puedeUsarTienda(db(true), { id: 7, rol: "SELLER" }, 773), true);
  assert.equal(await remitentes.puedeUsarTienda(db(true), { id: 1, rol: "ADMIN" }, 773), true);
});
