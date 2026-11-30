// Códigos postales argentinos, en los dos formatos que conviven en Correo.
//
// La cotización viaja con el CP de cuatro dígitos ("1846") porque es lo que
// pide MiCorreo, pero el listado de sucursales de Paq.ar devuelve el CPA
// completo ("B1846ZAA": provincia + 4 dígitos + manzana). Comparar los dos
// strings de frente da siempre distinto, así que la comparación se hace por
// el núcleo numérico, que es lo que identifica al destino postal.

// Los cuatro dígitos de un CP, venga como venga. "" si no hay ninguno.
function cpNumerico(valor) {
  const encontrado = String(valor ?? "").match(/\d{4}/);

  return encontrado ? encontrado[0] : "";
}

// true si los dos valores nombran el mismo destino postal. Un valor sin
// dígitos nunca coincide con nada: no se asume igualdad por defecto.
function mismoCp(unValor, otroValor) {
  const uno = cpNumerico(unValor);

  return Boolean(uno) && uno === cpNumerico(otroValor);
}

module.exports = { cpNumerico, mismoCp };
