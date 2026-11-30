// Domicilio del chofer: lo carga él desde la app (o un admin desde su ficha).
// Se ve como capa en el mapa de choferes en vivo y se puede elegir como
// inicio o fin de un recorrido. Es un dato personal: solo lo leen admins con
// user_access o db_access (ver home.js).

const { HttpError } = require("../../utils/http");

class HomeError extends HttpError {}

const { inArgentina } = require("../utils/argentina");

// El buscador del domicilio usa la búsqueda estructurada de LocationIQ: la
// calle y la localidad van en campos separados. Si no llega `localidad` y la
// dirección viene «Calle y número, localidad», se separa en la última coma,
// solo si las dos partes tienen letras («San Martín, 1250» viaja entero).
// Misma regla que addressQuery.ts de la app del chofer: si ya separó ella,
// `localidad` llega aparte y esto no hace nada.
const HAS_LETTER = /[a-zñáéíóúü]/i;
function splitAddressQuery(direccion, localidad) {
  const loc = typeof localidad === "string" ? localidad.trim() : "";
  const t = String(direccion ?? "").trim().replace(/\s+/g, " ");
  if (loc) return { direccion: t, localidad: loc };
  const clean = t.replace(/[\s,]+$/, "");
  const i = clean.lastIndexOf(",");
  if (i < 0) return { direccion: t, localidad: "" };
  const street = clean.slice(0, i).replace(/[\s,]+$/, "").trim();
  const city = clean.slice(i + 1).trim();
  if (!HAS_LETTER.test(street) || !HAS_LETTER.test(city)) return { direccion: t, localidad: "" };
  return { direccion: street, localidad: city };
}

const num = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v));

// { address, latitude, longitude } → lo que se guarda; address null = borrar.
function parseHome(body) {
  if (body?.address === null) return { address: null, latitude: null, longitude: null };
  const address = typeof body?.address === "string" ? body.address.trim().slice(0, 255) : "";
  if (address.length < 3) throw new HomeError("Escribí la dirección del domicilio");
  const latitude = num(body?.latitude);
  const longitude = num(body?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new HomeError("Falta ubicar el domicilio en el mapa (buscá la dirección o marcá el punto)");
  }
  if (!inArgentina(latitude, longitude)) throw new HomeError("La ubicación del domicilio está fuera de Argentina");
  return { address, latitude, longitude };
}

const SELECT = `SELECT dd.id::int AS driver_id, dd.home_address AS address,
                       dd.home_latitude AS latitude, dd.home_longitude AS longitude,
                       dd.home_updated_at AS updated_at, dd.home_updated_by AS updated_by`;

async function getHome(db, driverId) {
  const { rows } = await db.query(`${SELECT} FROM public.driver_data dd WHERE dd.id = $1`, [driverId]);
  if (!rows.length) throw new HomeError("El chofer no existe", 404);
  return rows[0].address ? rows[0] : { ...rows[0], address: null, latitude: null, longitude: null };
}

async function setHome(db, driverId, body, actor) {
  const h = parseHome(body);
  const { rows } = await db.query(
    `UPDATE public.driver_data
        SET home_address = $1, home_latitude = $2, home_longitude = $3,
            home_updated_at = NOW(), home_updated_by = $4
      WHERE id = $5
      RETURNING id::int AS driver_id, home_address AS address, home_latitude AS latitude,
                home_longitude AS longitude, home_updated_at AS updated_at, home_updated_by AS updated_by`,
    [h.address, h.latitude, h.longitude, actor == null ? null : String(actor), driverId]
  );
  if (!rows.length) throw new HomeError("El chofer no existe", 404);
  return rows[0];
}

// Los domicilios cargados de los choferes activos (capa del mapa).
async function listHomes(db) {
  const { rows } = await db.query(
    `${SELECT}, u.username, u.first_name, u.last_name, dd.vehiculo
       FROM public.driver_data dd
       JOIN public.users u ON u.id = dd.user_id
      WHERE dd.home_latitude IS NOT NULL AND dd.active IS DISTINCT FROM false
      ORDER BY u.first_name, u.last_name, u.username`
  );
  return rows;
}

module.exports = { HomeError, parseHome, splitAddressQuery, getHome, setHome, listHomes };
