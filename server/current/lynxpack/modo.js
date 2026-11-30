// Cobro y despacho, en el mismo modo.
//
// Cada adaptador decide su modo por su cuenta: Mercado Pago es simulado sin
// MP_ACCESS_TOKEN; Correo y Andreani despachan de verdad solo con
// credenciales y *_DESPACHO_REAL=true. Sueltos, dos combinaciones salen
// caras:
//   · cobro simulado (o de sandbox) con despacho real: cualquiera se aprueba
//     el pago solo y obtiene un alta real que paga Lynx;
//   · cobro de producción con despacho simulado (o mal configurado): se le
//     cobra al cliente y se le entrega un rótulo SIM… o un alta que falla.
//
// La regla de este archivo: plata de verdad, alta de verdad; plata de
// prueba, alta de prueba. Se controla al cobrar (puedeCobrar), al simular
// un pago (puedeSimularPago) y al despachar (despacho.js): esto último
// mira el pago de la orden (el payment_id del simulador y el live_mode que
// contó Mercado Pago), así aguanta aunque el .env cambie entre el pago y el
// despacho.
//
// MP_SANDBOX=true dice que el token de Mercado Pago es de prueba (lynxtest):
// no se puede deducir del token, porque las cuentas de prueba nuevas también
// usan APP_USR-. Sin esa variable, un token se trata como de producción.

const mercadopagoReal = require("../../utils/mercadopago");
const correoReal = require("../../utils/correo");
const andreaniReal = require("../../utils/andreani");

const NOMBRES = { correo: "Correo", andreani: "Andreani" };

function dependencias(deps = {}) {
  return {
    mp: deps.mercadopago ?? mercadopagoReal,
    correo: deps.correo ?? correoReal,
    andreani: deps.andreani ?? andreaniReal,
    env: deps.env ?? process.env,
  };
}

// "simulado" (sin token), "sandbox" (token de prueba) o "produccion".
function modoDeCobro(deps) {
  const { mp, env } = dependencias(deps);

  if (mp.esSimulado()) return "simulado";

  return env.MP_SANDBOX === "true" ? "sandbox" : "produccion";
}

function despachoReal(carrier, deps) {
  const d = dependencias(deps);
  const api = carrier === "andreani" ? d.andreani : d.correo;

  return !api.despachoSimulado();
}

// Lo que le falta a la configuración para que el alta real no falle
// DESPUÉS de cobrar. Paq.ar recibe la categoría en cada bulto (sin ella el
// traductor manda ""); el sellerId es opcional (sin él Correo usa el
// acuerdo). Andreani necesita el contrato de la modalidad; el documento
// del remitente es opcional (Andreani, 21-oct), y desde que el remitente es
// la tienda es el de su ficha, no el CUIT de la empresa.
function faltantesDeDespacho(carrier, deliveredType, deps) {
  const { andreani, env } = dependencias(deps);
  const faltan = [];

  if (carrier === "andreani") {
    const modalidades = deliveredType ? [deliveredType] : ["D", "S"];

    if (!modalidades.some((m) => andreani.contratoDe(m))) {
      faltan.push(deliveredType === "S" ? "ANDREANI_CONTRACT_SUCURSAL" : "ANDREANI_CONTRACT_DOMICILIO");
    }
  } else if (!env.PAQAR_PRODUCT_CATEGORY) {
    faltan.push("PAQAR_PRODUCT_CATEGORY");
  }

  return faltan;
}

// ¿Se puede abrir el cobro de una orden de este transportista? `motivo` es
// para los registros (nombra variables de entorno); `mensaje`, para la
// pantalla.
function puedeCobrar(carrier, deliveredType, deps) {
  const nombre = NOMBRES[carrier] ?? carrier;
  const cobro = modoDeCobro(deps);
  const real = despachoReal(carrier, deps);
  const no = (motivo) => ({
    ok: false,
    motivo,
    mensaje: `El cobro de envíos por ${nombre} no está habilitado en este ambiente. Avisale a quien administra el sistema.`,
  });

  if (cobro === "produccion") {
    if (!real) {
      return no(`Mercado Pago cobra de verdad y el despacho de ${nombre} es simulado: se cobraría un envío que no sale`);
    }

    const faltan = faltantesDeDespacho(carrier, deliveredType, deps);

    if (faltan.length) {
      return no(`Falta configurar ${faltan.join(", ")}: el alta en ${nombre} fallaría después de cobrar`);
    }

    return { ok: true };
  }

  if (real) {
    return no(
      `El cobro es ${cobro === "sandbox" ? "de prueba (MP_SANDBOX)" : "simulado"} y el despacho de ${nombre} es real: ` +
        `Lynx pagaría un alta cobrada con plata de prueba`
    );
  }

  return { ok: true };
}

// /simular-pago: solo con Mercado Pago simulado y el despacho simulado (el
// del transportista de la orden, o el de los dos si no se dice cuál).
// La simulación de pagos se enciende a propósito, solo donde se prueba
// (lynxtest): LYNXPACK_SIMULAR_PAGO=true. Sin la variable no existe, aunque al
// servidor le falte la credencial de Mercado Pago (decisión del 19-nov-2026).
function simulacionHabilitada(deps) {
  return dependencias(deps).env.LYNXPACK_SIMULAR_PAGO === "true";
}

function puedeSimularPago(carrier, deps) {
  if (!simulacionHabilitada(deps)) return false;
  if (modoDeCobro(deps) !== "simulado") return false;

  const carriers = carrier ? [carrier] : Object.keys(NOMBRES);

  return carriers.every((c) => !despachoReal(c, deps));
}

// Un pago fabricado por el simulador de Mercado Pago.
function pagoSimulado(paymentId) {
  return String(paymentId ?? "").startsWith("SIMPAY-");
}

class ModoIncompatibleError extends Error {
  constructor(motivo, mensaje) {
    super(motivo);
    this.name = "ModoIncompatibleError";
    this.mensaje = mensaje ?? motivo;
  }
}

// Aviso al arrancar: una combinación que no cobra o no despacha tiene que
// verse en los registros, no descubrirse por un reclamo.
function avisarAlCargar(deps) {
  try {
    for (const carrier of Object.keys(NOMBRES)) {
      const control = puedeCobrar(carrier, null, deps);

      if (!control.ok) {
        console.warn(`⚠ LynxPack: no se van a poder cobrar envíos por ${NOMBRES[carrier]}. ${control.motivo}.`);
      }
    }
  } catch (error) {
    console.warn("⚠ LynxPack: no se pudo revisar el modo de cobro y despacho:", error.message);
  }
}

avisarAlCargar();

module.exports = {
  modoDeCobro,
  despachoReal,
  faltantesDeDespacho,
  puedeCobrar,
  puedeSimularPago,
  simulacionHabilitada,
  pagoSimulado,
  ModoIncompatibleError,
};
