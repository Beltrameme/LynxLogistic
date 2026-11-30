// Volumen, aforo y peso facturable de un bulto.
//
// Es la fuente de verdad del sistema: el cliente no puede definir algo de lo
// que depende un precio. El frontend replica estas fórmulas solo para mostrar
// una vista previa mientras se carga el formulario; lo que se guarda y lo que
// se cobra sale de acá.
//
// El aforo es el peso volumétrico: el volumen en metros cúbicos por la
// densidad de referencia. Se factura el mayor entre el peso real y el aforo.

const AFORO_KG_POR_M3 = 250;

function redondear2(valor) {
  return Number(valor.toFixed(2));
}

// Centímetros cúbicos.
function volumeCm3({ height, width, length }) {
  return redondear2(Number(height) * Number(width) * Number(length));
}

// Kilos de aforo, a partir de medidas en centímetros.
function aforoKg({ height, width, length }) {
  const alto = Number(height) / 100;
  const ancho = Number(width) / 100;
  const largo = Number(length) / 100;

  return redondear2(alto * ancho * largo * AFORO_KG_POR_M3);
}

// El peso que se factura: el mayor entre el real y el de aforo.
// `weightG` viene en gramos, que es como lo pide MiCorreo.
function billableKg(weightG, aforo) {
  const pesoRealKg = redondear2(Number(weightG) / 1000);

  return Math.max(pesoRealKg, Number(aforo));
}

// Todo junto, que es como lo usan las rutas.
function medidasDeBulto({ weight, height, width, length }) {
  const aforo = aforoKg({ height, width, length });

  return {
    volumeCm3: volumeCm3({ height, width, length }),
    aforoKg: aforo,
    billableKg: billableKg(weight, aforo),
  };
}

module.exports = { AFORO_KG_POR_M3, volumeCm3, aforoKg, billableKg, medidasDeBulto };
