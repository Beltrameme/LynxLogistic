// La fachada de Correo Argentino. El resto del sistema importa ESTO y nada
// más: que cotizar lo atienda MiCorreo y despachar lo atienda Paq.ar es un
// detalle de acá adentro. Si mañana cambia el reparto de proveedores, se
// cambia en este archivo y nadie más se entera.

const micorreo = require("./micorreo");
const paqar = require("./paqar");
const sucursalesCache = require("./sucursales");
const { historialAEventos } = require("./translate");

// Los eventos de un envío en la forma común de LynxPack ({ date, status,
// place, detail }), a partir de Paq.ar /tracking. Correo no tiene webhooks:
// el estado se consulta (27-oct).
async function seguimiento(trackingNumber) {
  const [pedido] = await paqar.historial([trackingNumber]);
  return historialAEventos(pedido);
}

module.exports = {
  // Cotización (MiCorreo)
  cotizar: micorreo.quote,

  // Despacho (Paq.ar)
  crearEnvio: paqar.crearEnvio,
  cancelarEnvio: paqar.cancelarEnvio,
  etiquetas: paqar.etiquetas,
  historial: paqar.historial,
  seguimiento,
  sucursales: paqar.sucursales,
  // Una sucursal por id, con caché: la usa el alta de la orden para
  // verificar que esté en el código postal que se cotizó.
  buscarSucursal: sucursalesCache.buscarPorId,

  // true mientras falten las credenciales de Paq.ar: el despacho corre
  // contra el simulador y no sale a internet.
  despachoSimulado: paqar.despachoSimulado,
};
