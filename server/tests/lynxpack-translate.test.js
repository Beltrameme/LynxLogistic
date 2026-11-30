// Pruebas de la traducción LynxPack → Paq.ar (utils/correo/translate.js).
//
// Acá un error no falla con un 500: despacha mal. Por eso cada regla del
// manual de Paq.ar que la traducción promete cumplir tiene su prueba: el
// vocabulario de entrega, el `length` que pasa a `depth`, el peso que viaja
// como string, la dirección que solo va cuando la entrega es a domicilio.

const test = require("node:test");
const assert = require("node:assert/strict");

const translate = require("../utils/correo/translate");

/* =========================
   Provincias
   ========================= */

test("el código de una letra pasa tal cual, normalizado a mayúscula", () => {
  assert.equal(translate.codigoDeProvincia("B"), "B");
  assert.equal(translate.codigoDeProvincia("x"), "X");
});

test("el nombre de la provincia se traduce, con o sin tildes", () => {
  assert.equal(translate.codigoDeProvincia("Córdoba"), "X");
  assert.equal(translate.codigoDeProvincia("cordoba"), "X");
  assert.equal(translate.codigoDeProvincia("Buenos Aires"), "B");
  assert.equal(translate.codigoDeProvincia("CABA"), "C");
  assert.equal(translate.codigoDeProvincia("Tierra del Fuego"), "V");
  assert.equal(translate.codigoDeProvincia("  santa fe  "), "S");
});

test("una provincia intraducible corta con error, no adivina", () => {
  assert.throws(() => translate.codigoDeProvincia("Uruguay"), /No se pudo traducir/);
  // 'I' y 'O' no existen en la tabla de Correo.
  assert.throws(() => translate.codigoDeProvincia("I"), /no es un código/);
  assert.throws(() => translate.codigoDeProvincia(""), /No se pudo traducir/);
});

/* =========================
   Tipo de entrega y fecha
   ========================= */

test("D es homeDelivery y S es agency; cualquier otra cosa corta", () => {
  assert.equal(translate.deliveryTypeAPaqar("D"), "homeDelivery");
  assert.equal(translate.deliveryTypeAPaqar("S"), "agency");
  assert.throws(() => translate.deliveryTypeAPaqar("L"), /desconocido/);
  assert.throws(() => translate.deliveryTypeAPaqar(undefined), /desconocido/);
});

test("saleDate sale en el único formato que acepta el manual, en hora argentina", () => {
  // 15:00 UTC = 12:00 en Argentina (UTC-3).
  assert.equal(
    translate.fechaAPaqar(new Date("2026-08-24T15:00:00Z")),
    "2026-08-24T12:00:00-03:00"
  );

  // El cambio de día también se corre: 01:30 UTC es 22:30 del día anterior.
  assert.equal(
    translate.fechaAPaqar("2026-08-25T01:30:00Z"),
    "2026-08-24T22:30:00-03:00"
  );

  assert.throws(() => translate.fechaAPaqar("no es una fecha"), /Fecha inválida/);
});

/* =========================
   El alta completa
   ========================= */

function ordenBase(extra = {}) {
  return {
    id: 42,
    delivered_type: "D",
    product_type: "CP",
    declared_value: "15000.00",
    agency_id: null,
    created_at: "2026-08-24T15:00:00Z",
    sender: {
      name: "Depósito Central",
      phone: "1144445555",
      email: "deposito@ejemplo.com",
      address: {
        street: "Av. Siempreviva",
        number: "742",
        floor: "1",
        apartment: "B",
        city: "Springfield",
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

function bultoBase() {
  return { weight_g: 1200, height_cm: 10, width_cm: 20, length_cm: 30 };
}

test("el alta a domicilio traduce vocabulario, unidades y tipos", () => {
  const payload = translate.ordenAPaqar(ordenBase(), [bultoBase()], {
    productCategory: "indumentaria",
  });

  const orden = payload.order;

  assert.equal(orden.deliveryType, "homeDelivery");
  assert.equal(orden.serviceType, "CP");
  assert.equal(orden.agencyId, "");
  assert.equal(orden.saleDate, "2026-08-24T12:00:00-03:00");
  assert.equal(orden.shipmentClientId, "42");

  // El bulto: `length` pasa a `depth` y todo viaja como string.
  const [bulto] = orden.parcels;

  assert.deepEqual(bulto.dimensions, { height: "10", width: "20", depth: "30" });
  assert.equal(bulto.productWeight, "1200");
  assert.equal(bulto.declaredValue, "15000");
  assert.equal(bulto.productCategory, "indumentaria");

  // El destinatario a domicilio viaja con dirección traducida.
  assert.equal(orden.shippingData.name, "Ana Cliente");
  assert.deepEqual(orden.shippingData.address, {
    streetName: "Calle Falsa",
    streetNumber: "123",
    cityName: "Rosario",
    floor: "",
    department: "",
    state: "S",
    zipCode: "2000",
  });

  // El remitente lleva name y businessName con el mismo valor (el esquema y
  // las reglas del manual difieren; van los dos).
  assert.equal(orden.senderData.name, "Depósito Central");
  assert.equal(orden.senderData.businessName, "Depósito Central");
  assert.equal(orden.senderData.address.state, "B");

  // El trackingNumber no se manda: lo genera Correo.
  assert.equal("trackingNumber" in payload, false);
});

test("a sucursal viaja la sucursal y el destinatario va sin dirección", () => {
  const orden = ordenBase({
    delivered_type: "S",
    agency_id: "SCQ",
    recipient: { name: "Ana Cliente", phone: "11", email: "ana@ejemplo.com" },
  });

  const payload = translate.ordenAPaqar(orden, [bultoBase()], {});

  assert.equal(payload.order.deliveryType, "agency");
  assert.equal(payload.order.agencyId, "SCQ");
  assert.equal("address" in payload.order.shippingData, false);
});

test("a sucursal sin sucursal asignada corta antes de llamar a Correo", () => {
  const orden = ordenBase({ delivered_type: "S", agency_id: "  " });

  assert.throws(
    () => translate.ordenAPaqar(orden, [bultoBase()], {}),
    /no tiene sucursal/
  );
});

test("una orden sin bultos no se puede despachar", () => {
  assert.throws(() => translate.ordenAPaqar(ordenBase(), [], {}), /no tiene bultos/);
});

test("de haber varios bultos solo viaja el primero (el middleware descarta el resto)", () => {
  const payload = translate.ordenAPaqar(
    ordenBase(),
    [bultoBase(), { weight_g: 999, height_cm: 1, width_cm: 1, length_cm: 1 }],
    {}
  );

  assert.equal(payload.order.parcels.length, 1);
  assert.equal(payload.order.parcels[0].productWeight, "1200");
});

test("el sellerId solo aparece si se lo pasa", () => {
  const sin = translate.ordenAPaqar(ordenBase(), [bultoBase()], {});
  const con = translate.ordenAPaqar(ordenBase(), [bultoBase()], { sellerId: "77" });

  assert.equal("sellerId" in sin, false);
  assert.equal(con.sellerId, "77");
});

/* =========================
   Códigos postales
   =========================

   La cotización viaja con el CP de cuatro dígitos ("1846", que es lo que pide
   MiCorreo) y el listado de sucursales devuelve el CPA completo ("B1846ZAA").
   Comparar los dos strings de frente da SIEMPRE distinto: el control de "la
   sucursal tiene que estar en el CP cotizado" habría rechazado todas las
   órdenes a sucursal. Por eso la comparación es por el núcleo numérico. */

const { cpNumerico, mismoCp } = require("../utils/correo/cp");

test("el CPA y el CP de cuatro dígitos nombran el mismo destino", () => {
  assert.equal(cpNumerico("B1846ZAA"), "1846");
  assert.equal(cpNumerico("1846"), "1846");
  assert.equal(cpNumerico("  C1000ZAA "), "1000");

  assert.ok(mismoCp("B1846ZAA", "1846"));
  assert.ok(mismoCp("1846", "B1846ZAA"));
  assert.ok(mismoCp("S2146ZAA", "2146"));
});

test("dos códigos postales distintos no se confunden", () => {
  assert.ok(!mismoCp("B1900ZAA", "1846"));
  assert.ok(!mismoCp("V9410ZAA", "1846"));
});

test("sin dígitos no hay coincidencia: nada se asume igual por defecto", () => {
  assert.equal(cpNumerico(""), "");
  assert.equal(cpNumerico(null), "");
  assert.equal(cpNumerico("sin numero"), "");

  assert.ok(!mismoCp("", ""));
  assert.ok(!mismoCp(null, undefined));
  assert.ok(!mismoCp("sucursal centro", "1846"));
});

test("los errores de datos de la orden se pueden mostrar; el resto no", () => {
  // Los que describen un dato que la persona puede corregir van marcados:
  // el saneador de errores los deja pasar tal cual al navegador.
  const capturar = (fn) => {
    try {
      fn();
    } catch (error) {
      return error;
    }

    throw new Error("se esperaba un error y no hubo ninguno");
  };

  const provincia = capturar(() => translate.codigoDeProvincia("Bs As"));

  assert.equal(provincia.publico, true);
  assert.match(provincia.message, /No se pudo traducir la provincia/);

  assert.equal(capturar(() => translate.deliveryTypeAPaqar("X")).publico, true);
  assert.equal(capturar(() => translate.ordenAPaqar({ id: 1, delivered_type: "D" }, [])).publico, true);
});

/* =========================
   Qué se le cuenta al navegador
   =========================

   Los mensajes de los adaptadores llevan adentro los nombres de las variables
   de entorno, la ruta de la API externa y el cuerpo crudo de la respuesta.
   Antes viajaban tal cual al navegador (y se guardaban en el historial de
   cotizaciones, que también se muestra). La regla es al revés: no se muestra
   nada salvo lo marcado como público. */

const { mensajePublico, errorPublico } = require("../utils/errores");

test("el mensaje de un error marcado público se muestra tal cual", () => {
  assert.equal(
    mensajePublico(errorPublico("Falta el destinatario")),
    "Falta el destinatario"
  );
});

test("los nombres de las variables de entorno no salen del servidor", () => {
  const crudo = new Error(
    "Faltan variables de entorno de MiCorreo: MICORREO_USER, MICORREO_PASSWORD, MICORREO_CUSTOMER_ID"
  );

  const publico = mensajePublico(crudo);

  assert.doesNotMatch(publico, /MICORREO_/);
  assert.match(publico, /no está configurado/);
});

test("la ruta y el cuerpo de la respuesta de Correo no salen; el código sí", () => {
  const crudo = new Error(
    'MiCorreo /rates respondió 401: {"message":"token invalido","trace":"/opt/app/x.js"}'
  );

  const publico = mensajePublico(crudo);

  assert.doesNotMatch(publico, /rates|trace|opt\/app/);
  assert.match(publico, /MiCorreo/);
  assert.match(publico, /401/);
});

test("un error de red se traduce a algo accionable", () => {
  const publico = mensajePublico(new Error("No se pudo conectar con Paq.ar (ECONNRESET)"));

  assert.doesNotMatch(publico, /ECONNRESET/);
  assert.match(publico, /Paq\.ar/);
});

test("lo que no se reconoce cae en el mensaje genérico", () => {
  const publico = mensajePublico(new Error("ENOENT: no such file or directory, open '/srv/secreto.pem'"));

  assert.doesNotMatch(publico, /secreto|srv|ENOENT/);
  assert.match(publico, /registros del servidor/);
});
