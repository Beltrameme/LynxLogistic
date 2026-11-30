// Paq.ar simulado: mismo contrato que operaciones.js, respuestas con la
// forma documentada en el manual, sin salir a internet.
//
// Existe porque las credenciales de Paq.ar las otorga el área Comercial de
// Correo y todavía no llegaron (pedido B1): con esto el flujo completo
// —despachar, rótulo, tracking, cancelar, fallar y reintentar— se puede
// recorrer de punta a punta hoy. Cuando lleguen las credenciales, conectar
// de verdad es completar PAQAR_API_KEY y PAQAR_AGREEMENT en el .env.
//
// Las órdenes viven en memoria del proceso: reiniciar el backend las borra.
// Alcanza para desarrollo; no pretende ser una base.
//
// Para ensayar un despacho que falla (el camino a `envio_fallido`), el
// nombre del destinatario tiene que contener "[FALLO]": el simulador
// rechaza el alta como lo haría un 400 real.

const { generarRotuloPdf } = require("./rotuloSimulado");

const ordenes = new Map(); // trackingNumber → {payload, cancelada, creada}
let secuencia = 0;

// Marca del arranque: los TN quedan únicos entre reinicios del proceso (la
// base guarda el tracking de órdenes viejas; el contador no sobrevive).
const ARRANQUE = Date.now().toString(36).toUpperCase();

const MARCA_DE_FALLO = "[FALLO]";

// El PDF del rótulo se genera por orden, con sus datos reales: ver rotuloSimulado.js.

function fechaISO(date = new Date()) {
  return date.toISOString();
}

async function crearEnvio(payload) {
  const nombre = String(payload?.order?.shippingData?.name ?? "");

  if (nombre.includes(MARCA_DE_FALLO)) {
    // Con el código, como el cliente real: un rechazo, no un corte.
    throw Object.assign(
      new Error("Paq.ar /orders respondió 400: Bad request (fallo simulado por pedido del destinatario)"),
      { status: 400 }
    );
  }

  secuencia += 1;

  const trackingNumber = `SIM${ARRANQUE}${String(secuencia).padStart(4, "0")}`;

  ordenes.set(trackingNumber, {
    payload,
    cancelada: false,
    creada: new Date(),
  });

  return {
    trackingNumber,
    externalId: String(secuencia),
    raw: { ...payload, trackingNumber, simulado: true },
  };
}

async function cancelarEnvio(trackingNumber) {
  const orden = ordenes.get(trackingNumber);

  if (!orden) {
    throw new Error(
      `Paq.ar /orders/${trackingNumber}/cancel respondió 400: trackingNumber inexistente (simulado)`
    );
  }

  orden.cancelada = true;

  return {
    codigo: 200,
    mensaje: `Tracking Number: ${trackingNumber} – Description: Pedido Cancelado - No fue impuesto`,
    raw: { simulado: true },
  };
}

// Resultado POR ELEMENTO, igual que el real: un TN inexistente no rompe el
// lote, se informa en su propia fila. Es el caso que el roadmap pide cubrir.
async function etiquetas(items) {
  return items.map((item) => {
    const orden = ordenes.get(item.trackingNumber);
    const existe = Boolean(orden);

    return {
      trackingNumber: item.trackingNumber ?? null,
      ok: existe,
      fileBase64: existe
        ? generarRotuloPdf({
            trackingNumber: item.trackingNumber,
            payload: orden.payload,
            creada: orden.creada,
          })
        : null,
      fileName: existe ? `simulado_${item.trackingNumber}.pdf` : null,
      detalle: existe ? "OK" : "ERROR: TN inexistente",
    };
  });
}

async function historial(trackingNumbers) {
  return trackingNumbers.map((tn) => {
    const orden = ordenes.get(tn);

    if (!orden) {
      return { trackingNumber: tn, quantity: 0, events: [], raw: { simulado: true } };
    }

    const events = [
      {
        facilityId: "GCL",
        facility: "CTP-BUE GRANDES CLIENTES",
        statusId: "PRE",
        status: "PREIMPOSICION",
        date: fechaISO(orden.creada),
        sign: "",
      },
    ];

    if (orden.cancelada) {
      events.push({
        facilityId: "CORREO ARGENTINO",
        facility: "CORREO ARGENTINO",
        statusId: "CAN",
        status: "EN PROCESO DE CANCELACION",
        date: fechaISO(),
        sign: "",
      });
    }

    return { trackingNumber: tn, quantity: events.length, events, raw: { simulado: true } };
  });
}

// Tres sucursales de mentira (la primera es el ejemplo literal del manual),
// con provincias distintas para poder probar el filtro `stateId`.
const SUCURSALES = [
  {
    location: {
      geolocation: { latitude: "-32.370737", longitude: "-61.360767" },
      country_name: "Argentina",
      state_name: "SANTA FE",
      city_name: "SAN GENARO",
      street_name: "JUAN LAZARTE",
      street_number: "1498",
      zip_code: "S2146ZAA",
    },
    schedule: "LUN A VIE 08.00 A 14.30",
    agency_id: "SCQ",
    agency_name: "SAN GENARO",
    package_reception: true,
    pickup_availability: true,
    state_id: "S",
  },
  {
    location: {
      geolocation: { latitude: "-34.603722", longitude: "-58.381592" },
      country_name: "Argentina",
      state_name: "CIUDAD AUTONOMA DE BUENOS AIRES",
      city_name: "CABA",
      street_name: "SARMIENTO",
      street_number: "151",
      zip_code: "C1000ZAA",
    },
    schedule: "LUN A VIE 09.00 A 18.00",
    agency_id: "CCT",
    agency_name: "CORREO CENTRAL",
    package_reception: true,
    pickup_availability: true,
    state_id: "C",
  },
  {
    location: {
      geolocation: { latitude: "-34.921450", longitude: "-57.954530" },
      country_name: "Argentina",
      state_name: "PROVINCIA DE BUENOS AIRES",
      city_name: "LA PLATA",
      street_name: "CALLE 4",
      street_number: "820",
      zip_code: "B1900ZAA",
    },
    schedule: "LUN A VIE 08.00 A 16.00",
    agency_id: "LPA",
    agency_name: "LA PLATA",
    package_reception: true,
    pickup_availability: false,
    state_id: "B",
  },
];

async function sucursales({ stateId, pickupAvailability, packageReception } = {}) {
  return SUCURSALES.filter((sucursal) => {
    if (stateId && sucursal.state_id !== stateId) return false;
    if (pickupAvailability !== undefined && sucursal.pickup_availability !== pickupAvailability)
      return false;
    if (packageReception !== undefined && sucursal.package_reception !== packageReception)
      return false;

    return true;
  });
}

// Solo para pruebas: deja el simulador como recién importado.
function _reiniciar() {
  ordenes.clear();
  secuencia = 0;
}

module.exports = {
  crearEnvio,
  cancelarEnvio,
  etiquetas,
  historial,
  sucursales,
  MARCA_DE_FALLO,
  _reiniciar,
};
