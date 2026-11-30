// Búsqueda de una sucursal por id, con caché.
//
// El alta de una orden a sucursal tiene que verificar contra Correo que la
// sucursal elegida esté en el código postal que se cotizó (si no, se cobra el
// precio de un destino y se despacha a otro). Paq.ar no expone "traeme la
// sucursal X": solo el listado completo, así que se lo pide entero y se lo
// guarda unos minutos. Sin caché, cada alta de orden saldría a internet.
//
// El listado del selector de la pantalla (current/lynxpack/agencies.js) sigue
// yendo en vivo con los filtros de la API: acá solo se resuelve el id.

const paqar = require("./paqar");

const TTL_MS = 10 * 60_000;

let cache = null;
let cacheHasta = 0;
let enVuelo = null;

// Una sola llamada en vuelo aunque entren varias altas a la vez: las demás
// esperan la misma promesa en lugar de disparar su propia consulta.
async function listaCompleta() {
  if (cache && Date.now() < cacheHasta) return cache;

  if (!enVuelo) {
    enVuelo = paqar
      .sucursales({})
      .then((lista) => {
        cache = Array.isArray(lista) ? lista : [];
        cacheHasta = Date.now() + TTL_MS;

        return cache;
      })
      .finally(() => {
        enVuelo = null;
      });
  }

  return enVuelo;
}

// La sucursal, o null si Correo no la conoce. Si Correo no responde, el error
// sube: quien llama decide, y en el alta de una orden se corta (mejor no
// crear la orden que cobrar el precio de otro destino).
async function buscarPorId(agencyId) {
  const buscado = String(agencyId ?? "").trim();

  if (!buscado) return null;

  const lista = await listaCompleta();

  return lista.find((sucursal) => String(sucursal.agency_id) === buscado) ?? null;
}

function _limpiarCache() {
  cache = null;
  cacheHasta = 0;
  enVuelo = null;
}

module.exports = { buscarPorId, listaCompleta, _limpiarCache, TTL_MS };
