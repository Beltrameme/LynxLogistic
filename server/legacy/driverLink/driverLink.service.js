// Vínculo Driver Lynx <-> LightData: lógica de resolución.
//
// legacy.envios.cadete es un USERNAME de LightData (no necesariamente un
// nombre real, ej. "juanperez"). driver_data.lightdata_username guarda ese
// mismo username para poder resolver, de forma determinística:
//
//   JWT user -> driver_data.user_id -> driver_data.lightdata_username
//     -> legacy.envios WHERE cadete = lightdata_username
//
// Matching EXCLUSIVAMENTE explícito: TRIM + case-insensitive. Nunca fuzzy,
// nunca por similitud de nombre, zona o tracking. Un Driver sin
// lightdata_username configurado queda UNLINKED — nunca se infiere.
const repository = require("./driverLink.repository");

const STATUS = {
  NO_DRIVER: "NO_DRIVER", // el user_id/driver_id no tiene perfil driver_data
  UNLINKED: "UNLINKED", // el Driver existe pero lightdata_username es NULL/vacío
  OK: "OK",
};

function normalizeUsername(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

async function legacyEnviosForUser(db, userId) {
  const driver = await repository.fetchDriverDataByUserId(db, userId);
  return resolveEnviosForDriver(db, driver);
}

async function legacyEnviosForDriverId(db, driverId) {
  const driver = await repository.fetchDriverDataById(db, driverId);
  return resolveEnviosForDriver(db, driver);
}

async function resolveEnviosForDriver(db, driver) {
  if (!driver) return { status: STATUS.NO_DRIVER };
  const username = normalizeUsername(driver.lightdata_username);
  if (!username) return { status: STATUS.UNLINKED, driverId: driver.id };
  const envios = await repository.fetchLegacyEnviosByCadete(db, username);
  return { status: STATUS.OK, driverId: driver.id, lightdataUsername: driver.lightdata_username, envios };
}

module.exports = {
  STATUS,
  normalizeUsername,
  legacyEnviosForUser,
  legacyEnviosForDriverId,
};
