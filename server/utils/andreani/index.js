// Superficie del adaptador de Andreani. Elige en cada llamada entre la API
// real y el simulador: el que consume no se entera de la diferencia.
//
// Consultar y despachar se deciden por separado:
//   · Cotizar y sucursales van contra la API real apenas están el usuario, el
//     cliente y algún contrato en el .env (son de solo lectura).
//   · Crear el envío y bajar su etiqueta van contra la API real SOLO si además
//     ANDREANI_DESPACHO_REAL=true. Sin eso se despacha en el simulador, aunque
//     haya credenciales: un alta real genera un envío que Andreani cobra, y
//     no tiene que poder pasar por accidente desde un ambiente de prueba.

const client = require("./client");
const real = require("./operaciones");
const simulado = require("./simulado");
const translate = require("./translate");

function consultaImpl() {
  return client.esSimulado() ? simulado : real;
}

function despachoSimulado() {
  return client.esSimulado() || process.env.ANDREANI_DESPACHO_REAL !== "true";
}

function despachoImpl() {
  return despachoSimulado() ? simulado : real;
}

// ¿Se puede consultar el padrón de localidades? Sí: en simulado hay uno de
// prueba y el real es /v1/localidades (verificado el 4-nov). Se puede apagar
// por ambiente con ANDREANI_PADRON=off.
function padronDisponible() {
  return process.env.ANDREANI_PADRON !== "off";
}

module.exports = {
  CARRIER: translate.CARRIER,
  esSimulado: client.esSimulado,
  despachoSimulado,
  modalidades: client.modalidades,
  // El contrato de cada modalidad: lo necesita la traducción del alta.
  contratoDe: (deliveredType) => (client.esSimulado() ? "SIMULADO" : client.config().contratos[deliveredType] || null),
  cotizar: (...args) => consultaImpl().cotizar(...args),
  sucursales: (...args) => consultaImpl().sucursales(...args),
  buscarSucursal: (...args) => consultaImpl().buscarSucursal(...args),
  padronDisponible,
  localidades: (...args) => consultaImpl().localidades(...args),
  crearEnvio: (...args) => despachoImpl().crearEnvio(...args),
  etiquetas: (...args) => despachoImpl().etiquetas(...args),
  // El seguimiento va con el despacho: un envío simulado solo existe en el
  // simulador, y uno real solo en Andreani.
  seguimiento: (...args) => despachoImpl().seguimiento(...args),
};
