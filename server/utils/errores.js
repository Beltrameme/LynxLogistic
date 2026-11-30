// Qué se le puede contar al navegador cuando algo falla.
//
// Los adaptadores construyen mensajes pensados para el que lee los registros:
// llevan el nombre de las variables de entorno que faltan, la ruta de la API
// externa y el cuerpo crudo con el que contestó Correo. Nada de eso tiene por
// qué salir del servidor: le dice a cualquiera cómo está armado el sistema y
// no ayuda a quien está cargando un envío.
//
// La regla es al revés de lo habitual: un mensaje NO se muestra salvo que
// alguien lo haya marcado como público. Un error que describe un dato de la
// orden (la provincia no se entiende, falta la sucursal) se marca con
// `publico` en el lugar donde se crea; todo lo demás se traduce acá a una
// frase que se pueda leer, y el detalle entero va al registro del proceso.

const GENERICO = "No se pudo completar la operación. El detalle quedó en los registros del servidor.";

// Crea un error cuyo texto SÍ se le puede mostrar a quien usa la pantalla.
// Se usa para los problemas de datos: los que la persona puede corregir.
function errorPublico(mensaje) {
  const error = new Error(mensaje);

  error.publico = true;

  return error;
}

function mensajePublico(error) {
  if (error?.publico) return String(error.message);

  const texto = String(error?.message ?? "");

  // "Faltan variables de entorno de MiCorreo: MICORREO_USER, ..."
  if (/Faltan variables de entorno/i.test(texto)) {
    return "El servicio de Correo no está configurado en el servidor. Avisale a quien administra el sistema.";
  }

  // "No se pudo conectar con MiCorreo (ECONNRESET)"
  const sinConexion = texto.match(/No se pudo conectar con (MiCorreo|Paq\.ar|Mercado Pago|Andreani)/i);

  if (sinConexion) {
    return `No se pudo conectar con ${sinConexion[1]}. Probá de nuevo en unos minutos.`;
  }

  // "MiCorreo /rates respondió 401: {...}" — se conserva quién y el código,
  // nunca la ruta ni el cuerpo.
  const respondio = texto.match(/(MiCorreo|Paq\.ar|Mercado Pago|Andreani) \S+ respondió (\d{3})/i);

  if (respondio) {
    return `${respondio[1]} rechazó el pedido (HTTP ${respondio[2]}). El detalle quedó en los registros del servidor.`;
  }

  return GENERICO;
}

// Deja el detalle completo donde tiene que estar —los registros del proceso—
// y devuelve lo único que puede viajar al navegador.
function registrarYSanear(contexto, error) {
  console.error(`❌ ${contexto}:`, error?.stack ?? error?.message ?? error);

  return mensajePublico(error);
}

module.exports = { GENERICO, errorPublico, mensajePublico, registrarYSanear };
