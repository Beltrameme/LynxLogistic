// Traducción entre el vocabulario de LynxPack y el de la API de Andreani.
//
// Funciones puras, con pruebas propias: un error acá no falla con un 500,
// despacha mal. La forma de los pedidos y respuestas sale del SDK
// alejoasotelo/andreani-sdk-rest (el portal developers.andreani.com es una
// SPA y no se pudo leer). Lo verificado contra apisqa hasta hoy: el login y
// que /v1/tarifas exige contrato + cliente + cpDestino. El resto se confirma
// cuando lleguen el código de cliente y los contratos; si algún nombre de
// campo difiere, se corrige ACÁ y en ningún otro lado.

const { codigoDeProvincia } = require("../correo/translate");
const { errorPublico } = require("../errores");

const CARRIER = "andreani";
// product_type de la orden es VARCHAR(4): el mismo código para las dos
// modalidades, que se distinguen por deliveredType (y por contrato).
const PRODUCT_TYPE = "ANDR";

const SERVICIO = Object.freeze({ D: "Andreani a domicilio", S: "Andreani a sucursal" });

function toNumber(valor) {
  if (valor === null || valor === undefined || valor === "") return null;
  const n = Number(valor);
  return Number.isFinite(n) ? n : null;
}

/* ---------- cotización ---------- */

// Query de /v1/tarifas para UN contrato (Andreani devuelve una tarifa por
// contrato: domicilio y sucursal son dos llamadas).
function consultaDeTarifa({ postalCodeDestination, dimensions, declaredValue }, { cliente, contrato }) {
  const params = new URLSearchParams();
  params.set("cpDestino", String(postalCodeDestination));
  params.set("contrato", String(contrato));
  params.set("cliente", String(cliente));
  params.set("bultos[0][kilos]", String(dimensions.weight / 1000));
  params.set("bultos[0][volumen]", String(dimensions.height * dimensions.width * dimensions.length));
  if (declaredValue) params.set("bultos[0][valorDeclarado]", String(declaredValue));
  return params.toString();
}

// Respuesta de /v1/tarifas → la misma forma de tarifa que devuelve MiCorreo,
// más el transportista. El precio es el total CON IVA, comparable con Correo.
// Andreani no informa plazo en la tarifa. `pesoAforado` viene en GRAMOS
// (verificado contra producción el 26-sep: 5 kg → "5000.00"; 60.000 cm³ →
// "21000.00", o sea 350 kg/m³).
function tarifaARate(data, deliveredType) {
  const conIva = data?.tarifaConIva ?? {};
  const sinIva = data?.tarifaSinIva ?? {};
  const price = toNumber(conIva.total);
  if (price === null) {
    throw new Error("Respuesta inesperada de Andreani: la tarifa no trae tarifaConIva.total");
  }
  return {
    carrier: CARRIER,
    deliveredType,
    productType: PRODUCT_TYPE,
    service: SERVICIO[deliveredType],
    price,
    priceWithoutTax: toNumber(sinIva.total),
    // El seguro (2% + IVA del valor declarado). Que tarifaConIva.total ya
    // lo incluya está por confirmar con una cotización real.
    insurance: toNumber(conIva.seguroDistribucion),
    billableKg: toNumber(data?.pesoAforado) === null ? null : toNumber(data.pesoAforado) / 1000,
    sla: "-",
    deliveryTimeMin: null,
    deliveryTimeMax: null,
  };
}

/* ---------- sucursales ---------- */

// Una sucursal de /v2/sucursales → la forma de Agency que ya usa la pantalla
// (y que devuelve el adaptador de Correo), así el selector no distingue.
function sucursalAAgency(s) {
  const dir = s?.direccion ?? {};
  return {
    agencyId: String(s?.id ?? s?.numero ?? s?.codigo ?? ""),
    name: s?.descripcion ?? s?.nombre ?? `Sucursal ${s?.id ?? ""}`,
    city: dir.localidad ?? null,
    state: dir.provincia ?? dir.region ?? null,
    address: [dir.calle, dir.numero].filter(Boolean).join(" "),
    zipCode: dir.codigoPostal != null ? String(dir.codigoPostal) : null,
    schedule: typeof s?.horarioDeAtencion === "string" ? s.horarioDeAtencion : null,
  };
}

/* ---------- seguimiento ---------- */

// Respuesta de GET /v2/envios/{n}/trazas → eventos en la forma común de
// LynxPack: { date, status, place, detail }. La forma sale del SDK y de
// «ciclos de vida» (evento/motivo/submotivo); no se verificó con un envío
// real, así que se lee tolerante (eventos | trazas | lista suelta, campos
// con o sin mayúscula).
function trazasAEventos(data) {
  const lista = Array.isArray(data) ? data : data?.eventos ?? data?.trazas ?? data?.content ?? [];
  const campo = (e, ...nombres) => {
    for (const n of nombres) {
      const v = e?.[n] ?? e?.[n.charAt(0).toUpperCase() + n.slice(1)];
      if (v !== undefined && v !== null && v !== "") return v;
    }
    return null;
  };
  return lista.map((e) => {
    const sucursal = campo(e, "sucursal");
    const motivo = [campo(e, "motivo"), campo(e, "submotivo")].filter(Boolean).join(" · ");
    return {
      date: campo(e, "fecha", "fechaEvento", "date"),
      status: String(campo(e, "estado", "evento", "descripcion", "status") ?? "Sin estado"),
      place: typeof sucursal === "object" && sucursal ? sucursal.nombre ?? sucursal.descripcion ?? null : sucursal,
      detail: motivo || null,
    };
  });
}

/* ---------- padrón de localidades ---------- */

// Respuesta de /v1/localidades → los nombres de las localidades de ese CP,
// sin repetidos. Tolera una lista de textos o un objeto con la lista adentro.
function localidadesDelPadron(data, cp) {
  const lista = Array.isArray(data) ? data : data?.localidades ?? data?.content ?? [];
  const delCp = (l) =>
    typeof l === "string" || !cp || !Array.isArray(l?.codigosPostales) || l.codigosPostales.map(String).includes(String(cp));
  const nombres = lista
    .filter(delCp)
    .map((l) => (typeof l === "string" ? l : l?.localidad ?? l?.nombre ?? l?.descripcion))
    .filter(Boolean)
    .map((n) => String(n).trim());
  return [...new Set(nombres)];
}

/* ---------- alta de la orden ---------- */

function region(provincia) {
  return `AR-${codigoDeProvincia(provincia)}`;
}

function telefonos(numero) {
  return numero ? [{ tipo: 1, numero: String(numero) }] : [];
}

function direccionPostal(direccion) {
  const d = direccion ?? {};
  const componentes = [];
  if (d.floor) componentes.push({ meta: "piso", contenido: String(d.floor) });
  if (d.apartment) componentes.push({ meta: "departamento", contenido: String(d.apartment) });
  return {
    codigoPostal: String(d.postalCode ?? ""),
    calle: d.street ?? "",
    numero: String(d.number ?? ""),
    localidad: d.city ?? "",
    region: region(d.province),
    pais: "Argentina",
    ...(componentes.length ? { componentesDeDireccion: componentes } : {}),
  };
}

// Orden de LynxPack (fila + bultos) → cuerpo de POST /v2/ordenes-de-envio.
// `contrato` viene de la configuración. El remitente es el de la orden (la
// tienda, o la empresa en un despacho propio); su documento es opcional
// (Andreani, 21-oct) y sin él no se mandan los campos.
function ordenAAndreani(orden, parcels, { contrato, remitenteDocumento } = {}) {
  if (!contrato) throw errorPublico("Falta el contrato de Andreani para esta modalidad de entrega");
  const aDomicilio = orden.delivered_type === "D";
  const sender = orden.sender ?? {};
  const recipient = orden.recipient ?? {};
  // El documento del destinatario es opcional (Andreani, 21-oct): sin él no
  // se mandan los campos.
  const doc = recipient.document ?? {};
  const bulto = parcels?.[0];
  if (!bulto) throw errorPublico("La orden no tiene bulto");
  const declarado = Number(orden.declared_value);

  return {
    contrato: String(contrato),
    origen: { postal: direccionPostal(sender.address) },
    destino: aDomicilio
      ? { postal: direccionPostal(recipient.address) }
      : { sucursal: { id: String(orden.agency_id) } },
    remitente: {
      nombreCompleto: sender.name ?? "",
      email: sender.email ?? "",
      ...(remitenteDocumento?.number
        ? { documentoTipo: remitenteDocumento.type || "CUIT", documentoNumero: String(remitenteDocumento.number) }
        : {}),
      telefonos: telefonos(sender.phone),
    },
    destinatario: [
      {
        nombreCompleto: recipient.name ?? "",
        email: recipient.email ?? "",
        ...(doc.number ? { documentoTipo: doc.type || "DNI", documentoNumero: String(doc.number) } : {}),
        telefonos: telefonos(recipient.phone),
      },
    ],
    productoAEntregar: `Envío LynxPack #${orden.id}`,
    bultos: [
      {
        kilos: Number(bulto.weight_g) / 1000,
        largoCm: Number(bulto.length_cm),
        altoCm: Number(bulto.height_cm),
        anchoCm: Number(bulto.width_cm),
        volumenCm: Number(bulto.length_cm) * Number(bulto.height_cm) * Number(bulto.width_cm),
        valorDeclaradoSinImpuestos: declarado,
        valorDeclaradoConImpuestos: declarado,
        referencias: [{ meta: "idCliente", contenido: String(orden.id) }],
      },
    ],
  };
}

// Respuesta del alta → lo que guarda la orden. El número de envío va por
// bulto; mandamos uno solo.
function respuestaDeAlta(data) {
  const numero = data?.bultos?.[0]?.numeroDeEnvio;
  if (!numero) throw new Error("Respuesta inesperada de Andreani: el alta no trae bultos[0].numeroDeEnvio");
  return {
    trackingNumber: String(numero),
    externalId: data?.agrupadorDeBultos ? String(data.agrupadorDeBultos) : data?.numeroDeOrden ? String(data.numeroDeOrden) : null,
  };
}

// Documento de una persona: DNI (7-8 dígitos) o CUIT/CUIL (11). Devuelve el
// documento normalizado o null.
function normalizarDocumento(doc) {
  if (!doc || typeof doc !== "object") return null;
  const type = String(doc.type ?? "DNI").toUpperCase();
  const number = String(doc.number ?? "").replace(/[.\-\s]/g, "");
  if (!["DNI", "CUIT", "CUIL"].includes(type)) return null;
  if (type === "DNI" ? !/^\d{7,8}$/.test(number) : !/^\d{11}$/.test(number)) return null;
  return { type, number };
}

module.exports = {
  CARRIER, PRODUCT_TYPE, SERVICIO,
  consultaDeTarifa, tarifaARate, sucursalAAgency, localidadesDelPadron, trazasAEventos, ordenAAndreani, respuestaDeAlta, normalizarDocumento,
};
