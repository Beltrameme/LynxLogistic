// La localidad contra el padrón del transportista (auditoría 31-oct, P6c).
//
// Andreani respondió el 21-oct que la localidad del alta tiene que existir en
// su padrón para ese CP. Se cargaba como texto libre y viajaba tal cual: el
// rechazo llegaba al despachar, con la orden ya cobrada. Ahora se verifica
// al crear la orden (destinatario a domicilio y remitente: el alta manda
// origen.postal) y se guarda el nombre como lo escribe el padrón.
//
// Caché por CP, unas horas: el padrón casi no cambia y sin caché cada alta
// saldría a internet. Si no se puede consultar, el error sube y el alta no
// se crea (fallo cerrado, como con la sucursal). Si el padrón no está
// disponible (Andreani real sin el endpoint configurado), no se valida.

const andreaniReal = require("../../utils/andreani");

const TTL_MS = 6 * 60 * 60_000;

const cache = new Map(); // "carrier:cp" → { lista, hasta }

function normalizar(texto) {
  return String(texto ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function cpNumerico(postalCode) {
  return String(postalCode ?? "").match(/\d{4}/)?.[0] ?? "";
}

// Las localidades de un CP, o null si ese transportista no tiene padrón que
// consultar.
async function localidadesDe(carrier, postalCode, deps = {}) {
  if (carrier !== "andreani") return null;

  const andreani = deps.andreani ?? andreaniReal;

  if (!andreani.padronDisponible()) return null;

  const cp = cpNumerico(postalCode);
  const clave = `${carrier}:${cp}`;
  const guardado = cache.get(clave);

  if (guardado && Date.now() < guardado.hasta) return guardado.lista;

  const lista = await andreani.localidades({ postalCode: cp });

  cache.set(clave, { lista, hasta: Date.now() + TTL_MS });

  return lista;
}

// { ok: true, localidad } con el nombre del padrón (o el escrito, si no hay
// padrón), o { ok: false, localidades } con las que sí son de ese CP.
async function verificarLocalidad(carrier, postalCode, ciudad, deps = {}) {
  const lista = await localidadesDe(carrier, postalCode, deps);

  if (lista === null) return { ok: true, localidad: ciudad };

  const buscada = normalizar(ciudad);
  const encontrada = lista.find((nombre) => normalizar(nombre) === buscada);

  return encontrada ? { ok: true, localidad: encontrada } : { ok: false, localidades: lista };
}

function _limpiarCache() {
  cache.clear();
}

module.exports = { localidadesDe, verificarLocalidad, normalizar, _limpiarCache };
