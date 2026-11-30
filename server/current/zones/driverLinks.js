// Choferes habituales de una zona (zone_drivers) y de una estantería
// (warehouse_shelf_drivers). Solo sirven para SUGERIR el chofer de un reparto
// (routes/driverSuggestion.js): nunca asignan nada solos. Cuál de los dos
// vínculos se usa lo decide la configuración (driver_link).
//
// Recibe un `db` con .query(); lo que escribe espera transacción abierta.

class DriverLinkError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "DriverLinkError";
    this.statusCode = statusCode;
  }
}

const DRIVER_FIELDS = `d.id::int AS driver_id, u.username, u.first_name, u.last_name`;

function cleanDriverIds(input) {
  if (!Array.isArray(input)) throw new DriverLinkError("driver_ids debe ser una lista");
  const ids = input.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new DriverLinkError("driver_ids tiene un id inválido");
  if (new Set(ids).size !== ids.length) throw new DriverLinkError("un chofer está repetido en la lista");
  return ids;
}

// Solo choferes activos: uno dado de baja no se puede sugerir.
async function assertDriversActive(db, ids) {
  if (!ids.length) return;
  const { rows } = await db.query(
    `SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id
      WHERE d.id = ANY($1::int[]) AND d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false`,
    [ids]
  );
  const missing = ids.filter((i) => !rows.some((r) => r.id === i));
  if (missing.length) throw new DriverLinkError(`chofer inexistente o inactivo: ${missing.join(", ")}`, 404);
}

async function zoneDrivers(db, zoneId) {
  const { rows } = await db.query(
    `SELECT ${DRIVER_FIELDS} FROM public.zone_drivers l
       JOIN public.driver_data d ON d.id = l.driver_id JOIN public.users u ON u.id = d.user_id
      WHERE l.zone_id = $1 ORDER BY u.first_name, u.last_name, u.username`,
    [zoneId]
  );
  return rows;
}

async function setZoneDrivers(db, zoneId, driverIds, { actor = null } = {}) {
  const ids = cleanDriverIds(driverIds);
  await assertDriversActive(db, ids);
  await db.query(`DELETE FROM public.zone_drivers WHERE zone_id = $1`, [zoneId]);
  for (const id of ids) {
    await db.query(`INSERT INTO public.zone_drivers (zone_id, driver_id, created_by) VALUES ($1, $2, $3)`, [zoneId, id, actor == null ? null : String(actor)]);
  }
  return zoneDrivers(db, zoneId);
}

async function shelfDrivers(db, shelfId) {
  const { rows } = await db.query(
    `SELECT ${DRIVER_FIELDS} FROM public.warehouse_shelf_drivers l
       JOIN public.driver_data d ON d.id = l.driver_id JOIN public.users u ON u.id = d.user_id
      WHERE l.shelf_id = $1 ORDER BY u.first_name, u.last_name, u.username`,
    [shelfId]
  );
  return rows;
}

async function setShelfDrivers(db, shelfId, driverIds, { actor = null } = {}) {
  const ids = cleanDriverIds(driverIds);
  const { rows } = await db.query(`SELECT id FROM public.warehouse_shelves WHERE id = $1 FOR UPDATE`, [shelfId]);
  if (!rows.length) throw new DriverLinkError(`estantería ${shelfId} inexistente`, 404);
  await assertDriversActive(db, ids);
  await db.query(`DELETE FROM public.warehouse_shelf_drivers WHERE shelf_id = $1`, [shelfId]);
  for (const id of ids) {
    await db.query(`INSERT INTO public.warehouse_shelf_drivers (shelf_id, driver_id, created_by) VALUES ($1, $2, $3)`, [shelfId, id, actor == null ? null : String(actor)]);
  }
  return shelfDrivers(db, shelfId);
}

module.exports = { DriverLinkError, cleanDriverIds, zoneDrivers, setZoneDrivers, shelfDrivers, setShelfDrivers };
