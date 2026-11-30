// Catálogo reutilizable de tarifas de recepción Dropoff (ver informe "LYNX
// — Multi-Warehouse, Dropoffs, Pickers y Estanterías", ajuste post-PR6:
// "Catálogo de tarifas"). Reemplaza el modelo de PR 5 (una fila "general" +
// una fila "excepción" por Warehouse) por tarifas NOMBRADAS, reutilizables
// por cualquier cantidad de Warehouses -- la asignación vive en
// warehouses.dropoff_tariff_id, nunca acá. Modelo económico DELIBERADAMENTE
// separado de current/tariff.js (tariffs/tariff_zones/tariff_postal_codes):
// nunca las toca, nunca comparte FK, nunca afecta resolvePrice() ni el
// pricing comercial de un envío.
//
// dropoff_reception_tariffs: ahora es un catálogo plano {id, name, amount}.
// warehouse_id sigue existiendo en filas viejas (breadcrumb histórico de
// antes de esta migración, nunca se vuelve a escribir).

class DropoffTariffError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "DropoffTariffError";
    this.statusCode = statusCode;
  }
}

async function requireDropoffWarehouse(db, warehouseId) {
  const { rows } = await db.query(`SELECT id::int AS id, type, active FROM public.warehouses WHERE id = $1`, [warehouseId]);
  if (!rows.length) throw new DropoffTariffError("warehouse_id inexistente", 404);
  if (rows[0].type !== "DROPOFF") throw new DropoffTariffError("Solo un Warehouse de tipo DROPOFF puede tener tarifa de recepción", 400);
  return rows[0];
}

// Catálogo completo, con cuántos Warehouses tiene asignados cada tarifa
// ahora mismo -- la UI lo usa para avisar antes de borrar (ver
// deleteCatalogEntry) y para mostrar "en uso" sin una segunda consulta.
async function listCatalog(db) {
  const { rows } = await db.query(
    `SELECT t.id::int AS id, t.name, t.amount, t.updated_by, t.updated_at,
            (SELECT count(*)::int FROM public.warehouses w WHERE w.dropoff_tariff_id = t.id) AS warehouses_count
       FROM public.dropoff_reception_tariffs t
      ORDER BY t.name`
  );
  return rows;
}

function normalizeName(raw) {
  const name = String(raw ?? "").trim();
  return name || null;
}

async function createCatalogEntry(db, { name, amount }, { actor = null } = {}) {
  const cleanName = normalizeName(name);
  if (!cleanName) throw new DropoffTariffError("Falta el nombre de la tarifa");
  try {
    const { rows } = await db.query(
      `INSERT INTO public.dropoff_reception_tariffs (name, amount, updated_by) VALUES ($1, $2, $3) RETURNING id::int AS id`,
      [cleanName, amount, actor]
    );
    return rows[0].id;
  } catch (err) {
    if (err.code === "23505") throw new DropoffTariffError(`Ya existe una tarifa llamada «${cleanName}»`, 409);
    throw err;
  }
}

async function updateCatalogEntry(db, id, { name, amount }, { actor = null } = {}) {
  const cleanName = normalizeName(name);
  if (!cleanName) throw new DropoffTariffError("Falta el nombre de la tarifa");
  try {
    const { rows } = await db.query(
      `UPDATE public.dropoff_reception_tariffs SET name = $2, amount = $3, updated_by = $4, updated_at = NOW() WHERE id = $1 RETURNING id`,
      [id, cleanName, amount, actor]
    );
    if (!rows.length) throw new DropoffTariffError("La tarifa no existe", 404);
  } catch (err) {
    if (err.code === "23505") throw new DropoffTariffError(`Ya existe una tarifa llamada «${cleanName}»`, 409);
    throw err;
  }
}

// No se borra en cascada ni se desasigna en silencio: si algún Warehouse
// todavía la tiene asignada, hay que elegirle otra tarifa (o ninguna)
// primero desde su propio modal -- mismo criterio que ya se usa para
// Warehouses (deleteBlockers en warehouses.js).
async function deleteCatalogEntry(db, id) {
  const { rows } = await db.query(
    `SELECT w.name FROM public.warehouses w WHERE w.dropoff_tariff_id = $1 ORDER BY w.name`,
    [id]
  );
  if (rows.length) {
    throw new DropoffTariffError(
      `No se puede eliminar: ${rows.length} Warehouse(s) todavía la tienen asignada (${rows.map((r) => r.name).join(", ")}). Asignales otra tarifa primero.`,
      409
    );
  }
  const del = await db.query(`DELETE FROM public.dropoff_reception_tariffs WHERE id = $1 RETURNING id`, [id]);
  if (!del.rows.length) throw new DropoffTariffError("La tarifa no existe", 404);
}

// Resuelve qué tarifa aplica a una recepción en ESTE Warehouse, en UNA sola
// consulta atómica -- ver informe PR 5, ajuste 3 (concurrencia), vigente
// igual bajo el modelo de catálogo: bajo READ COMMITTED (default de
// Postgres) un único statement ve una sola foto consistente. Ninguna fila
// se bloquea (FOR UPDATE) porque no se modifica nada acá, solo se lee el
// valor vigente en este instante para copiarlo al evento.
//
// Devuelve { applicable, amount }:
//   - applicable=false: el Warehouse no es DROPOFF (CROSSDOCK nunca genera
//     tarifa, sin importar lo que tenga asignado).
//   - applicable=true, amount=null: es DROPOFF pero no tiene ninguna
//     tarifa asignada -- la recepción sigue, el evento queda SIN
//     valorizar. Nunca se completa con 0 implícito.
//   - applicable=true, amount=<N>: la tarifa asignada en este instante.
async function resolveReceptionFee(db, warehouseId) {
  if (warehouseId == null) return { applicable: false, amount: null };
  const { rows } = await db.query(
    `SELECT w.type, t.amount
       FROM public.warehouses w
       LEFT JOIN public.dropoff_reception_tariffs t ON t.id = w.dropoff_tariff_id
      WHERE w.id = $1`,
    [warehouseId]
  );
  if (!rows.length || rows[0].type !== "DROPOFF") return { applicable: false, amount: null };
  return { applicable: true, amount: rows[0].amount ?? null };
}

module.exports = {
  DropoffTariffError, requireDropoffWarehouse,
  listCatalog, createCatalogEntry, updateCatalogEntry, deleteCatalogEntry,
  resolveReceptionFee,
};
