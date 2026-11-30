// Choferes asignados a cada tienda para el Turbo (store_turbo_drivers). Un
// turbo de la tienda se les ofrece primero a ellos, de a uno y en este
// orden, antes que a los más cercanos (ver offerNextRing).

const { TurboError } = require("./turboConfigService");

const DRIVER_COLUMNS = `d.id::int AS driver_id, u.username, u.first_name, u.last_name, u.phone, d.vehiculo,
            d.turbo_enabled, (d.active IS DISTINCT FROM false AND u.active IS DISTINCT FROM false) AS active`;

async function listForStore(db, storeId) {
  const { rows } = await db.query(
    `SELECT std.priority, ${DRIVER_COLUMNS}
       FROM public.store_turbo_drivers std
       JOIN public.driver_data d ON d.id = std.driver_id
       JOIN public.users u ON u.id = d.user_id
      WHERE std.store_id = $1
      ORDER BY std.priority, d.id`,
    [storeId]
  );
  return rows;
}

// Todas las tiendas que tienen al menos un chofer asignado, con sus choferes.
async function listAll(db) {
  const { rows } = await db.query(
    `SELECT std.store_id::int AS store_id, s.nombre_fantasia AS store_name, std.priority, ${DRIVER_COLUMNS}
       FROM public.store_turbo_drivers std
       JOIN public.store_data s ON s.id = std.store_id
       JOIN public.driver_data d ON d.id = std.driver_id
       JOIN public.users u ON u.id = d.user_id
      ORDER BY s.nombre_fantasia, std.store_id, std.priority`
  );
  const byStore = new Map();
  for (const { store_id, store_name, ...driver } of rows) {
    if (!byStore.has(store_id)) byStore.set(store_id, { store_id, store_name, drivers: [] });
    byStore.get(store_id).drivers.push(driver);
  }
  return [...byStore.values()];
}

// Reemplaza la lista completa de la tienda; el orden del arreglo es la
// prioridad. Lista vacía = la tienda queda sin choferes asignados. Espera un
// client con transacción abierta.
async function replaceForStore(db, storeId, driverIds, { actor = null } = {}) {
  if (!Array.isArray(driverIds)) throw new TurboError("driver_ids debe ser una lista", 400, "BAD_VALUE");
  const ids = driverIds.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new TurboError("driver_ids tiene un id inválido", 400, "BAD_VALUE");
  if (new Set(ids).size !== ids.length) throw new TurboError("un chofer está repetido en la lista", 400, "BAD_VALUE");

  const store = await db.query(`SELECT id FROM public.store_data WHERE id = $1`, [storeId]);
  if (!store.rows.length) throw new TurboError(`tienda ${storeId} inexistente`, 404, "NOT_FOUND");
  if (ids.length) {
    const found = await db.query(`SELECT id::int AS id FROM public.driver_data WHERE id = ANY($1::bigint[])`, [ids]);
    const missing = ids.filter((id) => !found.rows.some((r) => r.id === id));
    if (missing.length) throw new TurboError(`chofer inexistente: ${missing.join(", ")}`, 404, "NOT_FOUND");
  }

  await db.query(`DELETE FROM public.store_turbo_drivers WHERE store_id = $1`, [storeId]);
  for (let i = 0; i < ids.length; i++) {
    await db.query(
      `INSERT INTO public.store_turbo_drivers (store_id, driver_id, priority, created_by) VALUES ($1, $2, $3, $4)`,
      [storeId, ids[i], i + 1, actor == null ? null : String(actor)]
    );
  }
  return listForStore(db, storeId);
}

module.exports = { listForStore, listAll, replaceForStore };
