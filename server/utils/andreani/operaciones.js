// Andreani de verdad: mismo contrato que simulado.js, contra la API.

const client = require("./client");
const t = require("./translate");

// Una tarifa por modalidad contratada (domicilio y/o sucursal), en paralelo.
async function cotizar(valor) {
  const { cliente, contratos } = client.config();
  const pedidas = valor.deliveredType && valor.deliveredType !== "ALL" ? [valor.deliveredType] : ["D", "S"];
  const modalidades = pedidas.filter((m) => client.modalidades().includes(m));
  const rates = await Promise.all(
    modalidades.map(async (m) => {
      const data = await client.request(`/v1/tarifas?${t.consultaDeTarifa(valor, { cliente, contrato: contratos[m] })}`);
      return t.tarifaARate(data, m);
    })
  );
  return { rates };
}

function listaDeSucursales(data) {
  if (Array.isArray(data)) return data;
  return data?.sucursales ?? data?.content ?? [];
}

async function sucursales({ postalCode } = {}) {
  const params = new URLSearchParams({ canal: "B2C" });
  if (postalCode) params.set("codigoPostal", String(postalCode));
  const data = await client.request(`/v2/sucursales?${params.toString()}`);
  return listaDeSucursales(data).map(t.sucursalAAgency);
}

async function buscarSucursal(agencyId, { postalCode } = {}) {
  const lista = await sucursales({ postalCode });
  return lista.find((s) => s.agencyId === String(agencyId)) ?? null;
}

async function crearEnvio(payload) {
  const data = await client.request("/v2/ordenes-de-envio", { method: "POST", body: payload });
  return { ...t.respuestaDeAlta(data), raw: data };
}

// Resultado POR ELEMENTO, igual que Paq.ar: un número que falla no rompe el lote.
async function etiquetas(items) {
  return Promise.all(
    (items ?? []).map(async ({ trackingNumber }) => {
      try {
        const pdf = await client.request(`/v2/ordenes-de-envio/${encodeURIComponent(trackingNumber)}/etiquetas`, { binario: true });
        return { ok: true, trackingNumber, fileName: `andreani-${trackingNumber}.pdf`, fileBase64: pdf.toString("base64") };
      } catch (error) {
        return { ok: false, trackingNumber, detalle: error.message };
      }
    })
  );
}

// El padrón de localidades de un CP (P6c). Verificado contra producción el
// 4-nov: GET /v1/localidades?codigosPostales=1414 (público). El parámetro es
// `codigosPostales`: con `codigoPostal` Andreani lo ignora y devuelve el país
// entero (~30.000 filas). Cada fila: { localidad, partido, provincia,
// codigosPostales: [...] }. Por las dudas se filtra también acá por el CP.
// ANDREANI_LOCALIDADES_PATH permite cambiar la ruta sin tocar código.
async function localidades({ postalCode } = {}) {
  const ruta = process.env.ANDREANI_LOCALIDADES_PATH || "/v1/localidades";
  const cp = String(postalCode ?? "");
  const params = new URLSearchParams({ codigosPostales: cp });
  const data = await client.request(`${ruta}?${params.toString()}`);
  return t.localidadesDelPadron(data, cp);
}

// Los eventos de un envío, en la forma común (ver translate.trazasAEventos).
async function seguimiento(trackingNumber) {
  const data = await client.request(`/v2/envios/${encodeURIComponent(trackingNumber)}/trazas`);
  return t.trazasAEventos(data);
}

module.exports = { cotizar, sucursales, buscarSucursal, crearEnvio, etiquetas, localidades, seguimiento };
