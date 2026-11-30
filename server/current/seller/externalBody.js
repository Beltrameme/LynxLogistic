// Cuerpo de la API externa: 100 KB como máximo (auditoría 28-nov-2026, B14).
// Se monta en index.js ANTES del parser global de 50mb: el primero que parsea
// marca el cuerpo como leído y el global ya no lo toca. El tope de
// external.js solo miraba content-length, que con transferencia chunked no
// viene.
const express = require("express");

const MAX_EXTERNAL_BODY = "100kb";

function externalBodyParser({ limit = MAX_EXTERNAL_BODY } = {}) {
  const json = express.json({ limit });
  const form = express.urlencoded({ extended: true, limit });
  const fail = (res, err) => {
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ ok: false, error: "El cuerpo de la solicitud es demasiado grande" });
    }
    return res.status(400).json({ ok: false, error: "El cuerpo de la solicitud no es JSON válido" });
  };
  return (req, res, next) => {
    json(req, res, (err) => {
      if (err) return fail(res, err);
      form(req, res, (err2) => (err2 ? fail(res, err2) : next()));
    });
  };
}

module.exports = { externalBodyParser, MAX_EXTERNAL_BODY };
