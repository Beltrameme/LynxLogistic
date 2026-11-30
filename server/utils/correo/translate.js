// Traducción entre el vocabulario de LynxPack/MiCorreo y el de Paq.ar.
//
// Las dos APIs de Correo nombran distinto las mismas cosas: "D"/"S" contra
// "homeDelivery"/"agency", `length` contra `depth`, peso entero contra
// `productWeight` string. Este archivo es el único lugar donde esa traducción
// existe: un error acá no falla con un 500, despacha mal — por eso es una capa
// aparte, de funciones puras, con pruebas propias.
//
// La referencia es el manual apiPaqAr-v2 (abril 2023). Dos aclaraciones que
// salen del manual y no del briefing:
// - `parcels` acepta un arreglo pero el middleware SOLO TOMA EL PRIMERO y
//   descarta el resto. Mandamos uno.
// - El esquema del alta muestra `businessName` en senderData, pero la sección
//   de reglas dice "Nombre → name, obligatorio". Se mandan los dos campos con
//   el mismo valor hasta poder verificarlo contra el ambiente de prueba.

const { errorPublico } = require("../errores");

// Códigos de provincia de Correo (ISO 3166-2:AR), tabla del manual pág. 12.
const PROVINCIAS = Object.freeze({
  "salta": "A",
  "buenos aires": "B",
  "provincia de buenos aires": "B",
  "ciudad autonoma de buenos aires": "C",
  "capital federal": "C",
  "caba": "C",
  "san luis": "D",
  "entre rios": "E",
  "la rioja": "F",
  "santiago del estero": "G",
  "chaco": "H",
  "san juan": "J",
  "catamarca": "K",
  "la pampa": "L",
  "mendoza": "M",
  "misiones": "N",
  "formosa": "P",
  "neuquen": "Q",
  "rio negro": "R",
  "santa fe": "S",
  "tucuman": "T",
  "chubut": "U",
  "tierra del fuego": "V",
  "corrientes": "W",
  "cordoba": "X",
  "jujuy": "Y",
  "santa cruz": "Z",
});

const CODIGOS_VALIDOS = new Set(Object.values(PROVINCIAS));

// Tipo de entrega: nuestro modelo guarda el vocabulario de MiCorreo.
// Paq.ar además acepta "locker", que hoy el modelo no contempla.
const DELIVERY_TYPES = Object.freeze({
  D: "homeDelivery",
  S: "agency",
});

function normalizar(texto) {
  return String(texto)
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

// Acepta el código de una letra o el nombre de la provincia (con o sin
// tildes). Tira error en vez de adivinar: una provincia mal traducida es un
// paquete que viaja a otro lado.
function codigoDeProvincia(valor) {
  const crudo = String(valor ?? "").trim();

  if (/^[a-z]$/i.test(crudo)) {
    const codigo = crudo.toUpperCase();

    if (CODIGOS_VALIDOS.has(codigo)) return codigo;

    throw errorPublico(`'${crudo}' no es un código de provincia de Correo`);
  }

  const codigo = PROVINCIAS[normalizar(crudo)];

  if (!codigo) {
    throw errorPublico(
      `No se pudo traducir la provincia '${crudo}' al código de Correo. ` +
        `Usar el código de una letra o el nombre completo (ej: "Buenos Aires", "Córdoba").`
    );
  }

  return codigo;
}

function deliveryTypeAPaqar(deliveredType) {
  const traducido = DELIVERY_TYPES[deliveredType];

  if (!traducido) {
    throw errorPublico(
      `Tipo de entrega '${deliveredType}' desconocido: se esperaba D o S`
    );
  }

  return traducido;
}

// "YYYY-MM-DDTHH:mm:ss-03:00", el único formato que acepta `saleDate`.
// Se expresa siempre en hora argentina (UTC-3), que es lo que el sufijo
// declara — formatear la hora local del servidor con un "-03:00" pegado
// mentiría si el servidor no está en esa zona.
function fechaAPaqar(fecha) {
  const date = fecha instanceof Date ? fecha : new Date(fecha);

  if (Number.isNaN(date.getTime())) {
    throw errorPublico(`Fecha inválida para saleDate: ${fecha}`);
  }

  const enArgentina = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  const dosDigitos = (n) => String(n).padStart(2, "0");

  return (
    `${enArgentina.getUTCFullYear()}-` +
    `${dosDigitos(enArgentina.getUTCMonth() + 1)}-` +
    `${dosDigitos(enArgentina.getUTCDate())}T` +
    `${dosDigitos(enArgentina.getUTCHours())}:` +
    `${dosDigitos(enArgentina.getUTCMinutes())}:` +
    `${dosDigitos(enArgentina.getUTCSeconds())}-03:00`
  );
}

function direccionAPaqar(direccion) {
  return {
    streetName: String(direccion.street ?? "").trim(),
    streetNumber: String(direccion.number ?? "").trim(),
    cityName: String(direccion.city ?? "").trim(),
    floor: String(direccion.floor ?? "").trim(),
    department: String(direccion.apartment ?? "").trim(),
    state: codigoDeProvincia(direccion.province),
    zipCode: String(direccion.postalCode ?? "").trim(),
  };
}

// Nuestro modelo guarda un teléfono único; Paq.ar separa área y número y
// distingue fijo de celular. Va entero en `phoneNumber`: el manual marca
// todos los campos de teléfono como no obligatorios y no valida el formato.
function personaAPaqar(persona, { conDireccion }) {
  const traducida = {
    name: String(persona.name ?? "").trim(),
    phoneNumber: String(persona.phone ?? "").trim(),
    email: String(persona.email ?? "").trim(),
  };

  if (conDireccion) {
    traducida.address = direccionAPaqar(persona.address ?? {});
  }

  return traducida;
}

// Un bulto nuestro (filas de `lynxpack_order_parcels`, en gramos y cm) al
// formato de Paq.ar: todo string, `length` pasa a llamarse `depth`.
function bultoAPaqar(bulto, { declaredValue, productCategory }) {
  return {
    dimensions: {
      height: String(bulto.height_cm),
      width: String(bulto.width_cm),
      depth: String(bulto.length_cm),
    },
    productWeight: String(bulto.weight_g),
    productCategory: String(productCategory ?? ""),
    declaredValue: String(declaredValue),
  };
}

// El alta completa de Paq.ar a partir de una orden de LynxPack.
//
// `trackingNumber` NO se manda: el manual lo marca opcional y, si falta,
// Correo genera uno y lo devuelve en la respuesta. Mandar uno propio exige
// un formato pactado por acuerdo que no tenemos (pregunta pendiente a
// Correo). `shipmentClientId` lleva nuestro id de orden: el manual lo
// declara "no funcional" en esta versión, pero si algún día funciona, cada
// orden de Correo queda atada a la nuestra.
function ordenAPaqar(orden, parcels, opciones = {}) {
  if (!Array.isArray(parcels) || parcels.length === 0) {
    throw errorPublico(`La orden ${orden.id} no tiene bultos: no se puede despachar`);
  }

  const deliveryType = deliveryTypeAPaqar(orden.delivered_type);
  const aDomicilio = deliveryType === "homeDelivery";

  if (!aDomicilio && !String(orden.agency_id ?? "").trim()) {
    throw errorPublico(
      `La orden ${orden.id} es a sucursal pero no tiene sucursal asignada`
    );
  }

  const remitente = personaAPaqar(orden.sender, { conDireccion: true });

  const payload = {
    order: {
      senderData: {
        // Ver la nota del encabezado: esquema y reglas del manual difieren
        // en el nombre de este campo. Van los dos.
        name: remitente.name,
        businessName: remitente.name,
        phoneNumber: remitente.phoneNumber,
        email: remitente.email,
        address: remitente.address,
      },
      // A sucursal alcanza con los datos personales del destinatario; la
      // dirección solo viaja cuando la entrega es a domicilio.
      shippingData: personaAPaqar(orden.recipient, { conDireccion: aDomicilio }),
      // El middleware de Correo solo toma el primer bulto del arreglo
      // (manual, pág. 15). Hoy toda orden tiene exactamente uno.
      parcels: parcels.slice(0, 1).map((bulto) =>
        bultoAPaqar(bulto, {
          declaredValue: Number(orden.declared_value),
          productCategory: opciones.productCategory,
        })
      ),
      deliveryType,
      agencyId: aDomicilio ? "" : String(orden.agency_id).trim(),
      saleDate: fechaAPaqar(orden.created_at ?? new Date()),
      serviceType: orden.product_type,
      shipmentClientId: String(orden.id),
    },
  };

  if (opciones.sellerId) {
    payload.sellerId = String(opciones.sellerId);
  }

  return payload;
}

// Un pedido de Paq.ar /tracking (ver paqar/operaciones.historial) → eventos
// en la forma común de LynxPack: { date, status, place, detail }.
function historialAEventos(pedido) {
  const eventos = Array.isArray(pedido?.events) ? pedido.events : [];
  return eventos.map((e) => ({
    date: e?.date ?? null,
    status: String(e?.status ?? e?.statusId ?? "Sin estado"),
    place: e?.facility ?? null,
    detail: e?.sign ? `Firma: ${e.sign}` : null,
  }));
}

module.exports = {
  historialAEventos,
  PROVINCIAS,
  codigoDeProvincia,
  deliveryTypeAPaqar,
  fechaAPaqar,
  direccionAPaqar,
  personaAPaqar,
  bultoAPaqar,
  ordenAPaqar,
};
