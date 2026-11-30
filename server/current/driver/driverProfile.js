// Ficha del chofer (driver_data): quién puede leerla y qué campos puede tocar
// cada uno. Antes PUT /v2/drivers/:id reemplazaba los 8 campos con lo que
// llegara y lo podía llamar cualquier DRIVER con cualquier :id:
//   - el alta de la app mandaba tarifa/alias/CBU/comisión en null y dejaba al
//     chofer sin cobrar (C2);
//   - un chofer podía poner su CBU en la ficha de otro (S4).
// Ahora:
//   - un DRIVER solo toca SU ficha (resuelta por user_id del JWT) y solo los
//     datos personales; los de cobro ni se leen, y un valor vacío no borra nada;
//   - un ADMIN actualiza solo los campos que manda; cambiar un dato de cobro
//     pide user_access o finance_access (mismo criterio que PUT /:id/tariff).
//     El panel manda la ficha completa: si el dato de cobro no cambió, no se
//     exige el permiso.

const { ROLES } = require("../../auth/roles");

// clave del body -> columna
const PERSONAL_FIELDS = { vehiculo: "vehiculo", patente: "patente", DNI: "dni", CUIL: "cuil" };
const PAYMENT_FIELDS = { tarifaId: "tarifa_id", alias: "alias", CBU: "cbu", comision: "comision" };
const NUMERIC_COLUMNS = new Set(["tarifa_id", "dni", "cuil", "comision"]);
// Cambiar datos de cobro: quien administra choferes o quien ajusta liquidaciones
// (antes, las casillas user_access o finance_access).
const PAYMENT_PERMITS = ["usuarios.choferes_cobro", "liquidaciones.ajustar"];
// Texto que escribe el chofer y que el panel muestra (mapas, fichas): sin < ni >
// (no es HTML) ni caracteres de control, y con un largo razonable. En prod, al
// 30-oct, el vehículo más largo tiene 20 caracteres y la patente 9.
const TEXT_LIMITS = { vehiculo: 60, patente: 12 };

class DriverProfileError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Forma comparable de un valor: null para vacío, número para las columnas
// numéricas, texto recortado para el resto.
function normalize(column, value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === "") return null;
  if (NUMERIC_COLUMNS.has(column)) {
    const n = Number(text);
    if (!Number.isFinite(n)) throw new DriverProfileError(`${column} debe ser un número`, 400);
    return n;
  }
  const limit = TEXT_LIMITS[column];
  if (limit) {
    if (text.length > limit) throw new DriverProfileError(`${column}: hasta ${limit} caracteres`, 400);
    if (/[<>\u0000-\u001f\u007f]/.test(text)) throw new DriverProfileError(`${column}: tiene caracteres no permitidos`, 400);
  }
  return text;
}

// Toma del body solo las claves permitidas. skipEmpty: un vacío no borra (para
// el chofer: el alta de los APK viejos manda null en lo que no tiene).
function pickFields(body, allowed, { skipEmpty = false } = {}) {
  const out = {};
  for (const [key, column] of Object.entries(allowed)) {
    if (!body || !Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = normalize(column, body[key]);
    if (skipEmpty && value === null) continue;
    out[column] = value;
  }
  return out;
}

async function ownDriverId(db, userId) {
  const { rows } = await db.query(
    `SELECT id::int AS id FROM public.driver_data WHERE user_id = $1 LIMIT 1`,
    [userId]
  );
  return rows[0]?.id ?? null;
}

// Para GET/PUT de la ficha y de /extra: el ADMIN pasa; el DRIVER solo si el
// :id es el suyo. Devuelve el id numérico de la ficha.
async function assertCanAccessDriver(db, user, rawDriverId) {
  const driverId = Number(rawDriverId);
  if (!Number.isInteger(driverId) || driverId <= 0) throw new DriverProfileError("id de chofer inválido", 400);
  if (user?.rol === ROLES.ADMIN) return driverId;
  if (user?.rol === ROLES.DRIVER && (await ownDriverId(db, user.id)) === driverId) return driverId;
  throw new DriverProfileError("Acceso denegado", 403);
}

async function updateDriverData(db, driverId, fields) {
  const columns = Object.keys(fields);
  if (!columns.length) return 0;
  const sets = columns.map((c, i) => `${c} = $${i + 2}`);
  const { rowCount } = await db.query(
    `UPDATE public.driver_data SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`,
    [driverId, ...columns.map((c) => fields[c])]
  );
  return rowCount;
}

// El chofer actualiza sus datos personales (alta de la app).
async function updateOwnProfile(db, userId, body) {
  const driverId = await ownDriverId(db, userId);
  if (!driverId) throw new DriverProfileError("Perfil de chofer no encontrado", 404);
  await updateDriverData(db, driverId, pickFields(body, PERSONAL_FIELDS, { skipEmpty: true }));
  return driverId;
}

// PUT /:id. hasPaymentPermit: () => Promise<boolean>, se consulta solo si un
// ADMIN intenta cambiar un dato de cobro.
async function updateDriverProfile(db, user, rawDriverId, body, { hasPaymentPermit }) {
  const driverId = await assertCanAccessDriver(db, user, rawDriverId);

  if (user.rol !== ROLES.ADMIN) {
    await updateDriverData(db, driverId, pickFields(body, PERSONAL_FIELDS, { skipEmpty: true }));
    return driverId;
  }

  const fields = { ...pickFields(body, PERSONAL_FIELDS), ...pickFields(body, PAYMENT_FIELDS) };
  const paymentColumns = Object.values(PAYMENT_FIELDS).filter((c) => c in fields);
  if (paymentColumns.length) {
    const { rows } = await db.query(
      `SELECT ${paymentColumns.join(", ")} FROM public.driver_data WHERE id = $1 FOR UPDATE`,
      [driverId]
    );
    if (!rows.length) throw new DriverProfileError("Chofer inexistente", 404);
    const changed = paymentColumns.filter((c) => normalize(c, rows[0][c]) !== fields[c]);
    if (changed.length && !(await hasPaymentPermit())) {
      throw new DriverProfileError(`Cambiar ${changed.join(", ")} requiere el permiso de datos de cobro del chofer`, 403);
    }
  }
  await updateDriverData(db, driverId, fields);
  return driverId;
}

module.exports = {
  DriverProfileError, PERSONAL_FIELDS, PAYMENT_FIELDS, PAYMENT_PERMITS,
  normalize, pickFields, ownDriverId, assertCanAccessDriver,
  updateDriverData, updateOwnProfile, updateDriverProfile,
};
