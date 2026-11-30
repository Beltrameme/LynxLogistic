// Fachada de MiCorreo. Es lo único que debería importar el resto del sistema:
// si mañana cambia el transporte, la autenticación o el mapeo, se cambia acá
// adentro y nadie más se entera.
//
// En la etapa de despacho se suma, al lado de esta carpeta, el adaptador de
// Paq.ar (alta de orden, rótulos, tracking y sucursales).

const { getToken, invalidateToken } = require("./client");
const { quote } = require("./rates");

module.exports = {
  getToken,
  invalidateToken,
  quote,
};
