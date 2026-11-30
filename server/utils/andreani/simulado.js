// Andreani simulado: mismo contrato que operaciones.js, sin salir a internet.
//
// Existe porque el código de cliente y los contratos de Andreani todavía no
// llegaron (26-sep): con esto el flujo completo —cotizar, elegir sucursal,
// crear la orden, cobrar, despachar y bajar el rótulo— se recorre hoy. Los
// precios son inventados pero estables (dependen del peso y del CP), para que
// una prueba dé siempre lo mismo.
//
// Para ensayar un despacho que falla, el nombre del destinatario tiene que
// contener "[FALLO]", igual que en el simulador de Paq.ar.

const t = require("./translate");
const { generarRotuloPdf } = require("../correo/paqar/rotuloSimulado");

const MARCA_DE_FALLO = "[FALLO]";
const ARRANQUE = Date.now().toString(36).toUpperCase();
const envios = new Map(); // número de envío → { payload, creado }
let secuencia = 0;

// Peso facturable al estilo de Andreani: el mayor entre el real y el aforado
// (350 kg por m³).
function kilosFacturables({ weight, height, width, length }) {
  const aforado = (height * width * length * 350) / 1_000_000;
  return Math.max(weight / 1000, aforado);
}

function precioSimulado(valor, modalidad) {
  const kg = kilosFacturables(valor.dimensions);
  const cp = Number(String(valor.postalCodeDestination).match(/\d{4}/)?.[0] ?? 1000);
  const lejos = cp >= 2000 ? 1.35 : 1; // fuera de AMBA, más caro
  const base = modalidad === "D" ? 5200 : 4100;
  const porKg = modalidad === "D" ? 950 : 800;
  const sinIva = Math.round((base + porKg * kg) * lejos);
  return { sinIva, conIva: Math.round(sinIva * 1.21) };
}

async function cotizar(valor) {
  const modalidades = valor.deliveredType && valor.deliveredType !== "ALL" ? [valor.deliveredType] : ["D", "S"];
  return {
    rates: modalidades.map((m) => {
      const p = precioSimulado(valor, m);
      return t.tarifaARate(
        {
          pesoAforado: Math.round(kilosFacturables(valor.dimensions) * 1000), // gramos, como la API real
          tarifaSinIva: { total: p.sinIva },
          tarifaConIva: { total: p.conIva },
        },
        m
      );
    }),
  };
}

// Dos sucursales inventadas por código postal.
async function sucursales({ postalCode } = {}) {
  const cp = String(postalCode ?? "").match(/\d{4}/)?.[0];
  if (!cp) return [];
  return [
    { agencyId: `SIM${cp}A`, name: `Andreani ${cp} Centro (simulada)`, city: "Localidad simulada", state: null, address: "Av. Siempreviva 742", zipCode: cp, schedule: "Lun a Vie 9 a 18" },
    { agencyId: `SIM${cp}B`, name: `Andreani ${cp} Norte (simulada)`, city: "Localidad simulada", state: null, address: "Calle Falsa 123", zipCode: cp, schedule: "Lun a Sáb 9 a 13" },
  ];
}

async function buscarSucursal(agencyId, { postalCode } = {}) {
  const cp = String(agencyId ?? "").match(/^SIM(\d{4})[AB]$/)?.[1];
  const lista = await sucursales({ postalCode: cp ?? postalCode });
  return lista.find((s) => s.agencyId === String(agencyId)) ?? null;
}

async function crearEnvio(payload) {
  const nombre = String(payload?.destinatario?.[0]?.nombreCompleto ?? "");
  if (nombre.includes(MARCA_DE_FALLO)) {
    // Con el código, como el cliente real: un rechazo, no un corte.
    throw Object.assign(
      new Error("Andreani POST /v2/ordenes-de-envio respondió 400: fallo simulado por pedido del destinatario"),
      { status: 400 }
    );
  }
  secuencia += 1;
  const trackingNumber = `SIMAND${ARRANQUE}${String(secuencia).padStart(4, "0")}`;
  envios.set(trackingNumber, { payload, creado: new Date() });
  return { trackingNumber, externalId: String(secuencia), raw: { simulado: true, bultos: [{ numeroDeEnvio: trackingNumber }] } };
}

// El rótulo reusa el generador de Paq.ar con la marca de Andreani: se le pasa
// la orden en la forma que ese generador entiende.
function vistaParaRotulo(payload) {
  const dest = payload?.destinatario?.[0] ?? {};
  const rem = payload?.remitente ?? {};
  const origen = payload?.origen?.postal ?? {};
  const destino = payload?.destino?.postal ?? {};
  const bulto = payload?.bultos?.[0] ?? {};
  const aSucursal = Boolean(payload?.destino?.sucursal);
  const dir = (p) => ({ streetName: p.calle, streetNumber: p.numero, zipCode: p.codigoPostal, cityName: p.localidad, state: String(p.region ?? "").replace("AR-", "") });
  return {
    order: {
      deliveryType: aSucursal ? "agency" : "homeDelivery",
      agencyId: payload?.destino?.sucursal?.id,
      serviceType: aSucursal ? "S" : "D",
      shipmentClientId: bulto.referencias?.[0]?.contenido,
      shippingData: { name: dest.nombreCompleto, email: dest.email, phoneNumber: dest.telefonos?.[0]?.numero, address: dir(destino) },
      senderData: { name: rem.nombreCompleto, phoneNumber: rem.telefonos?.[0]?.numero, address: dir(origen) },
      parcels: [{ productWeight: Math.round((bulto.kilos ?? 0) * 1000), declaredValue: bulto.valorDeclaradoConImpuestos, dimensions: { height: bulto.altoCm, width: bulto.anchoCm, depth: bulto.largoCm } }],
    },
  };
}

async function etiquetas(items) {
  return (items ?? []).map(({ trackingNumber }) => {
    const envio = envios.get(trackingNumber);
    if (!envio) return { ok: false, trackingNumber, detalle: "número de envío inexistente (simulado: se pierde al reiniciar el backend)" };
    return {
      ok: true,
      trackingNumber,
      fileName: `andreani-${trackingNumber}.pdf`,
      fileBase64: generarRotuloPdf({
        trackingNumber,
        payload: vistaParaRotulo(envio.payload),
        creada: envio.creado,
        marca: { titulo: "ANDREANI", subtitulo: "", servicios: { D: "Andreani", S: "Andreani" }, pie: "real de Andreani cuando se carguen el cliente y los contratos. Sin valor postal." },
      }),
    };
  });
}

// Padrón simulado de localidades por CP (auditoría 31-oct, P6c): algunos CP
// reales conocidos; CABA (1000-1499) es una sola, y cualquier otro CP tiene
// una localidad de prueba. Lo que no está acá no existe para el simulador,
// igual que para Andreani.
const PADRON_SIMULADO = Object.freeze({
  1824: ["Lanús Este", "Lanús Oeste"],
  1828: ["Banfield"],
  1846: ["Adrogué", "José Mármol"],
  2000: ["Rosario"],
  5000: ["Córdoba"],
});

async function localidades({ postalCode } = {}) {
  const cp = Number(String(postalCode ?? "").match(/\d{4}/)?.[0] ?? NaN);
  if (!Number.isInteger(cp)) return [];
  if (cp >= 1000 && cp <= 1499) return ["Ciudad Autónoma de Buenos Aires"];
  return PADRON_SIMULADO[cp] ?? [`Localidad de prueba ${cp}`];
}

// El único evento que tiene un envío simulado: el alta.
async function seguimiento(trackingNumber) {
  const envio = envios.get(trackingNumber);
  if (!envio) return [];
  return [
    {
      date: new Date(envio.creado ?? Date.now()).toISOString(),
      status: "Pendiente de ingreso (simulado)",
      place: null,
      detail: null,
    },
  ];
}

module.exports = { cotizar, sucursales, buscarSucursal, crearEnvio, etiquetas, localidades, seguimiento, _envios: envios };
