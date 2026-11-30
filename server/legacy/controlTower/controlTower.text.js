"use strict";
// Texto comparable para localidades y nombres: sin acentos, en mayúsculas y
// con un solo espacio entre palabras ("San Martín" -> "SAN MARTIN").
function normalizeText(value) {
  return String(value ?? "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

module.exports = { normalizeText };
