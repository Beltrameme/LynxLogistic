// Los transportistas de LynxPack, detrás de una sola puerta: Correo Argentino
// (MiCorreo + Paq.ar) y Andreani. Cotizar consulta a todos en paralelo y junta
// las tarifas; cada tarifa lleva `carrier` para saber después a quién
// despachar. Que uno falle no tapa al otro: se informa aparte.

const correo = require("./correo");
const andreani = require("./andreani");

const CARRIERS = Object.freeze(["correo", "andreani"]);

function esCarrier(valor) {
  return CARRIERS.includes(valor);
}

// Andreani cotiza con un valor declarado mínimo (LYNXPACK_ANDREANI_VD_MIN,
// $ 35.000) hasta que confirme si factura ese mínimo aunque su API cotice
// menos: si lo factura, el seguro ya está en el precio que se cobra. La API
// no aplica mínimo (medido el 21-oct). Correo no usa el valor para cotizar.
const ANDREANI_VD_MIN_DEFAULT = 35_000;

function valorDeclaradoParaAndreani(declarado) {
  const crudo = process.env.LYNXPACK_ANDREANI_VD_MIN;
  const minimo = crudo === undefined || crudo === "" ? NaN : Number(crudo);
  const piso = Number.isFinite(minimo) && minimo >= 0 ? minimo : ANDREANI_VD_MIN_DEFAULT;

  return Math.max(Number(declarado) || 0, piso);
}

// Devuelve { rates, errores: { correo?: Error, andreani?: Error }, customerId, validTo }.
async function cotizar(valor, deps = {}) {
  const c = deps.correo ?? correo;
  const a = deps.andreani ?? andreani;
  const paraAndreani = { ...valor, declaredValue: valorDeclaradoParaAndreani(valor.declaredValue) };
  const [rc, ra] = await Promise.allSettled([c.cotizar(valor), a.cotizar(paraAndreani)]);
  const rates = [];
  const errores = {};
  let customerId = null;
  let validTo = null;

  if (rc.status === "fulfilled") {
    customerId = rc.value.customerId ?? null;
    validTo = rc.value.validTo ?? null;
    rates.push(...(rc.value.rates ?? []).map((r) => ({ carrier: "correo", ...r })));
  } else {
    errores.correo = rc.reason;
  }

  if (ra.status === "fulfilled") {
    rates.push(...(ra.value.rates ?? []).map((r) => ({ ...r, carrier: "andreani" })));
  } else {
    errores.andreani = ra.reason;
  }

  // Sin Correo no hay validTo: la cotización vale desde ahora.
  if (!validTo && ra.status === "fulfilled") validTo = new Date().toISOString();

  return { rates, errores, customerId, validTo };
}

// Una tarifa guardada sin `carrier` es anterior a Andreani: era de Correo.
function carrierDe(rate) {
  return rate?.carrier ?? "correo";
}

module.exports = { CARRIERS, esCarrier, cotizar, carrierDe, correo, andreani };
