// Superficie del adaptador de Paq.ar. Elige en cada llamada entre el
// transporte real y el simulado: el que consume no se entera de la
// diferencia, que es exactamente la idea.
//
// Consultar y despachar se deciden por separado (mismo criterio que Andreani):
//   · Las sucursales van contra Paq.ar apenas hay credenciales
//     (PAQAR_API_KEY + PAQAR_AGREEMENT): son de solo lectura.
//   · Crear, cancelar, bajar el rótulo y seguir un envío van contra Paq.ar
//     SOLO si además CORREO_DESPACHO_REAL=true. Sin eso se despacha en el
//     simulador aunque haya credenciales, para que un ambiente de prueba no
//     pueda crear envíos reales por accidente. El rótulo y el seguimiento
//     siguen al alta: un envío simulado solo existe en el simulador.

const client = require("./client");
const real = require("./operaciones");
const simulado = require("./simulado");

function consultaImpl() {
  return client.esSimulado() ? simulado : real;
}

function despachoSimulado() {
  return client.esSimulado() || process.env.CORREO_DESPACHO_REAL !== "true";
}

function despachoImpl() {
  return despachoSimulado() ? simulado : real;
}

module.exports = {
  esSimulado: client.esSimulado,
  despachoSimulado,
  validarCredenciales: client.validarCredenciales,
  crearEnvio: (...args) => despachoImpl().crearEnvio(...args),
  cancelarEnvio: (...args) => despachoImpl().cancelarEnvio(...args),
  etiquetas: (...args) => despachoImpl().etiquetas(...args),
  historial: (...args) => despachoImpl().historial(...args),
  sucursales: (...args) => consultaImpl().sucursales(...args),
};
