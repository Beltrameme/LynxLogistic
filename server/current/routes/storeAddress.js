// «calle, localidad» de una tienda (27-nov-2026, informe de Lautaro punto 11).
// La localidad es una columna aparte (store_data.localidad); lo que ve el
// chofer y el coordinador es la dirección con la localidad al final. Si la
// dirección ya la trae escrita (las tiendas cargadas antes de la columna),
// no se repite.
function direccionConLocalidad(direccion, localidad) {
  const calle = typeof direccion === "string" ? direccion.trim() : "";
  const loc = typeof localidad === "string" ? localidad.trim() : "";
  if (!loc) return calle || null;
  if (!calle) return loc;
  if (calle.toLocaleLowerCase("es").includes(loc.toLocaleLowerCase("es"))) return calle;
  return `${calle}, ${loc}`;
}

module.exports = { direccionConLocalidad };
