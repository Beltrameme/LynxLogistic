// ABM de la entidad Warehouse (Sistema → Warehouses, ver informe "LYNX —
// Multi-Warehouse, Dropoffs, Pickers y Estanterías", PR 2). Distinto de
// warehouse.js: ese módulo opera DENTRO de un depósito (estanterías,
// recepción); este CRUDea la lista de depósitos en sí.
//
//   GET    /                lista con cantidad de estanterías
//   POST   /                crear { name, type, address?, postal_code? }
//   PUT    /:id              editar / activar-desactivar
//   DELETE /:id              eliminar definitivo (solo sin actividad/dependencias)
//   GET    /:id/pickers     Pickers (admin_data.profile='PICKER') asignados

const express = require("express");
const { pool } = require("../../config/database");
const { requireAdminPermit } = require("../../auth/roles");
const { can, canOr, hasAny } = require("../../auth/permissions");

const router = express.Router();
// Lectura: Sistema (db_access) Y la asignación de Picker en Usuarios
// (user_access) necesitan listar los Warehouses -- igual patrón OR que
// requireAdminPermit ya soporta para otras rutas de doble capacidad.
// Recorridos necesita la lista de depósitos (origen y destino de un reparto).
const readPermit = can("depositos.gestionar", "recorridos.ver", "usuarios.administradores", "usuarios.accesos");
// Escritura (crear/editar/activar/desactivar): exclusivo de Sistema.
const writePermit = can("depositos.gestionar");

const VALID_TYPES = ["CROSSDOCK", "DROPOFF"];
// Depósito principal (Larrazabal): la fila id=1 es la ÚNICA sembrada por
// `server/migration` en una base vacía (INSERT ... WHERE NOT EXISTS, antes
// de que exista Multi-Warehouse) -- en cualquier ambiente que corrió esa
// migración desde cero, id=1 es siempre ese Warehouse. Protección explícita
// además de los bloqueos normales (que de todos modos lo frenarían: tiene
// años de actividad real), para que nunca dependa solo de que el chequeo
// de dependencias encuentre algo.
const LARRAZABAL_ID = 1;

class WarehouseError extends Error {
  constructor(message, statusCode = 400, details = {}) {
    super(message);
    this.name = "WarehouseError";
    this.statusCode = statusCode;
    Object.assign(this, details);
  }
}

function fail(res, err) {
  if (!(err instanceof WarehouseError)) console.error("❌ /v2/warehouses", err);
  const body = { ok: false, error: err instanceof WarehouseError ? err.message : "Error administrando Warehouses" };
  if (err.blockers) body.blockers = err.blockers;
  return res.status(err instanceof WarehouseError ? err.statusCode : 500).json(body);
}

const id = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

router.get("/", readPermit, async (_req, res) => {
  try {
    // Solo el id de la tarifa asignada, nunca el nombre ni el importe acá:
    // este listado lo puede leer cualquier db_access/user_access, pero el
    // importe es finance_access (ver dropoffTariff.js) -- el modal de
    // edición cruza este id contra el catálogo, que sí pide finance_access,
    // así que el importe nunca se filtra por este endpoint.
    const { rows } = await pool.query(
      `SELECT w.id::int AS id, w.name, w.type, w.address, w.postal_code, w.latitude, w.longitude, w.active, w.created_at,
              w.dropoff_tariff_id::int AS dropoff_tariff_id,
              (SELECT count(*)::int FROM public.warehouse_shelves s WHERE s.warehouse_id = w.id) AS shelves_count
         FROM public.warehouses w
        ORDER BY w.active DESC, w.name`
    );
    res.json({ ok: true, warehouses: rows });
  } catch (err) { fail(res, err); }
});

router.post("/", writePermit, async (req, res) => {
  try {
    const b = req.body ?? {};
    const name = String(b.name ?? "").trim();
    const type = String(b.type ?? "").trim().toUpperCase();
    if (!name) throw new WarehouseError("Falta el nombre");
    if (!VALID_TYPES.includes(type)) throw new WarehouseError(`type debe ser uno de: ${VALID_TYPES.join(", ")}`);

    const { rows } = await pool.query(
      `INSERT INTO public.warehouses (name, type, address, postal_code, active)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id::int AS id, name, type, address, postal_code, active, created_at`,
      [name, type, b.address?.trim() || null, b.postal_code?.trim() || null]
    );
    res.status(201).json({ ok: true, warehouse: { ...rows[0], shelves_count: 0 } });
  } catch (err) { fail(res, err); }
});

// Qué bloquea desactivar un Warehouse: paquetes todavía en sus estanterías
// (no entregados/cancelados), rutas abiertas que lo usan, o Pickers activos
// asignados -- desactivar no debe dejar operación colgada silenciosamente.
async function activeBlockers(warehouseId) {
  const blockers = [];

  const packages = await pool.query(
    `SELECT count(*)::int AS n
       FROM public.delivery_status ds
       JOIN public.warehouse_shelves s ON s.id = ds.shelf_id
      WHERE s.warehouse_id = $1 AND ds.ops_status NOT IN ('DELIVERED','CANCELLED')`,
    [warehouseId]
  );
  if (packages.rows[0].n > 0) blockers.push(`${packages.rows[0].n} paquete(s) todavía en sus estanterías`);

  const routes = await pool.query(
    `SELECT count(*)::int AS n FROM public.routes WHERE warehouse_id = $1 AND status NOT IN ('COMPLETED','CANCELLED')`,
    [warehouseId]
  );
  if (routes.rows[0].n > 0) blockers.push(`${routes.rows[0].n} recorrido(s) abierto(s) que lo usan`);

  const pickers = await pool.query(
    `SELECT count(*)::int AS n FROM public.admin_data WHERE warehouse_id = $1 AND active`,
    [warehouseId]
  );
  if (pickers.rows[0].n > 0) blockers.push(`${pickers.rows[0].n} Picker(s) activo(s) asignado(s)`);

  return blockers;
}

// Qué impide ELIMINAR un Warehouse (definitivo, no desactivar): cualquier
// fila real en cualquier tabla que tenga FK hacia warehouses.id -- revisado
// contra el esquema real antes de escribir esto (8 FKs, todas NO ACTION,
// ninguna con ON DELETE CASCADE, confirmado en information_schema). A
// diferencia de activeBlockers() (que solo mira lo ABIERTO/ACTIVO, porque
// desactivar es reversible), acá cuenta CUALQUIER fila, incluida la
// cerrada/histórica -- eliminar es permanente, y un solo evento de
// recepción viejo ya es información que no se puede perder.
//
// Deliberadamente NO se borra nada en cascada: si hay estanterías, se piden
// borrar primero una por una desde la pantalla que ya existe (shelfService.
// deleteShelf, que a su vez ya bloquea si esa estantería tiene paquetes
// actuales) -- esta función solo cuenta, nunca escribe.
async function deleteBlockers(warehouseId) {
  const blockers = [];

  const shelves = await pool.query(
    `SELECT count(*)::int AS n FROM public.warehouse_shelves WHERE warehouse_id = $1`,
    [warehouseId]
  );
  if (shelves.rows[0].n > 0) blockers.push(`${shelves.rows[0].n} estantería(s) todavía cargada(s) -- hay que borrarlas primero`);

  const events = await pool.query(
    `SELECT count(*)::int AS n FROM public.delivery_ops_events WHERE warehouse_id = $1`,
    [warehouseId]
  );
  if (events.rows[0].n > 0) blockers.push(`${events.rows[0].n} evento(s) de recepción histórica`);

  // La tarifa asignada NO bloquea (ver informe "LYNX — Multi-Warehouse,
  // Dropoffs, Pickers y Estanterías", ajuste post-PR6: "Catálogo de
  // tarifas"): desde que la asignación es warehouses.dropoff_tariff_id ->
  // dropoff_reception_tariffs.id (el Warehouse referencia a la tarifa, no
  // al revés), borrar el Warehouse nunca viola esa FK ni deja la tarifa
  // huérfana -- la fila del catálogo sigue existiendo intacta, solo pierde
  // un Warehouse que la usaba. dropoff_reception_tariffs.warehouse_id es
  // una columna vieja (de antes de esta migración) que ya no se escribe,
  // no refleja ninguna asignación real -- chequearla acá daría un
  // bloqueo falso.

  const stopPickups = await pool.query(
    `SELECT count(*)::int AS n FROM public.route_stop_pickups WHERE warehouse_id = $1`,
    [warehouseId]
  );
  if (stopPickups.rows[0].n > 0) blockers.push(`${stopPickups.rows[0].n} parada(s) de colecta que lo usaron como origen`);

  const routes = await pool.query(
    `SELECT count(*)::int AS n FROM public.routes WHERE warehouse_id = $1`,
    [warehouseId]
  );
  if (routes.rows[0].n > 0) blockers.push(`${routes.rows[0].n} recorrido(s) que lo usaron como destino`);

  const templates = await pool.query(
    `SELECT count(*)::int AS n FROM public.route_templates WHERE warehouse_id = $1`,
    [warehouseId]
  );
  if (templates.rows[0].n > 0) blockers.push(`${templates.rows[0].n} plantilla(s) de recorrido recurrente`);

  const pickers = await pool.query(
    `SELECT count(*)::int AS n FROM public.admin_data WHERE warehouse_id = $1`,
    [warehouseId]
  );
  if (pickers.rows[0].n > 0) blockers.push(`${pickers.rows[0].n} Picker(s) asignado(s) (actual o históricamente)`);

  return blockers;
}

router.delete("/:id", writePermit, async (req, res) => {
  try {
    const warehouseId = id(req.params.id);
    if (!warehouseId) throw new WarehouseError("id inválido");
    if (warehouseId === LARRAZABAL_ID) {
      throw new WarehouseError("El Warehouse principal (Depósito principal) no se puede eliminar", 403);
    }
    const current = await pool.query(`SELECT name FROM public.warehouses WHERE id = $1`, [warehouseId]);
    if (!current.rows.length) throw new WarehouseError("El Warehouse no existe", 404);

    const blockers = await deleteBlockers(warehouseId);
    if (blockers.length) {
      throw new WarehouseError(
        "No se puede eliminar: tiene actividad o dependencias que hay que conservar. Usá Desactivar en su lugar.",
        409,
        { blockers }
      );
    }

    // Entre el chequeo de arriba y este DELETE hay una ventana real (dos
    // queries separadas, no una transacción): algo pudo insertarse en el
    // medio (una recepción, una ruta...). La garantía de fondo no es la
    // ventana en sí -- es que las 8 FK son NO ACTION, así que Postgres
    // rechaza el DELETE completo (23503, foreign_key_violation) si pasa
    // exactamente eso: no se pierde ni se borra nada en cascada, la fila
    // de warehouses tampoco. Sin este catch, esa carrera devolvía un 500
    // genérico en vez del mismo 409 con blockers que ya se usa arriba --
    // acá se homogeniza, recalculando la lista porque la de arriba ya
    // quedó desactualizada.
    try {
      await pool.query(`DELETE FROM public.warehouses WHERE id = $1`, [warehouseId]);
    } catch (err) {
      if (err.code === "23503") {
        const freshBlockers = await deleteBlockers(warehouseId);
        throw new WarehouseError(
          "No se puede eliminar: tiene actividad o dependencias que hay que conservar. Usá Desactivar en su lugar.",
          409,
          { blockers: freshBlockers.length ? freshBlockers : ["una dependencia nueva apareció justo ahora -- probá de nuevo"] }
        );
      }
      throw err;
    }
    res.json({ ok: true, deleted: current.rows[0].name });
  } catch (err) { fail(res, err); }
});

router.put("/:id", writePermit, async (req, res) => {
  try {
    const warehouseId = id(req.params.id);
    if (!warehouseId) throw new WarehouseError("id inválido");
    const b = req.body ?? {};
    const current = await pool.query(`SELECT active, type, dropoff_tariff_id FROM public.warehouses WHERE id = $1`, [warehouseId]);
    if (!current.rows.length) throw new WarehouseError("El Warehouse no existe", 404);

    const deactivating = b.active === false && current.rows[0].active === true;
    if (deactivating) {
      const blockers = await activeBlockers(warehouseId);
      if (blockers.length) throw new WarehouseError("No se puede desactivar: hay operación en curso", 409, { blockers });
    }

    const sets = [];
    const values = [warehouseId];
    const push = (col, val) => { values.push(val); sets.push(`${col} = $${values.length}`); };

    if (b.name !== undefined) push("name", String(b.name).trim());
    if (b.type !== undefined) {
      const type = String(b.type).trim().toUpperCase();
      if (!VALID_TYPES.includes(type)) throw new WarehouseError(`type debe ser uno de: ${VALID_TYPES.join(", ")}`);
      push("type", type);
    }
    if (b.address !== undefined) push("address", b.address?.trim() || null);
    if (b.postal_code !== undefined) push("postal_code", b.postal_code?.trim() || null);
    // Coordenadas (ver informe "LYNX — Multi-Warehouse, Dropoffs, Pickers y
    // Estanterías", PR 6): guardado DIRECTO, sin la cola de propuesta/revisión
    // que usa setStoreLocation() para Store+Seller -- acá no hay un segundo
    // actor (Seller) cuya propuesta un Admin deba confirmar, solo Admin.
    if (b.latitude !== undefined || b.longitude !== undefined) {
      const lat = b.latitude === null ? null : Number(b.latitude);
      const lng = b.longitude === null ? null : Number(b.longitude);
      if ((lat === null) !== (lng === null)) throw new WarehouseError("latitude y longitude van juntas: las dos o ninguna");
      if (lat !== null && (Number.isNaN(lat) || lat < -90 || lat > 90)) throw new WarehouseError("latitude fuera de rango");
      if (lng !== null && (Number.isNaN(lng) || lng < -180 || lng > 180)) throw new WarehouseError("longitude fuera de rango");
      push("latitude", lat);
      push("longitude", lng);
    }
    if (b.active !== undefined) push("active", b.active === true);

    // Asignación de tarifa Dropoff (ver informe "LYNX — Multi-Warehouse,
    // Dropoffs, Pickers y Estanterías", ajuste post-PR6: "Catálogo de
    // tarifas"): db_access sigue alcanzando para TODO lo demás de este
    // endpoint, pero este campo puntual es un importe a pagar -- mismo
    // criterio de finance_access que ya rige todo /v2/dropoff-tariff.
    // Chequeo condicional (no a nivel de ruta) para no exigirle
    // finance_access a un PUT que no toca la tarifa.
    if (b.dropoff_tariff_id !== undefined) {
      if (!(await hasAny(req.user, "liquidaciones.ajustar"))) {
        throw new WarehouseError("Permiso 'liquidaciones.ajustar' requerido para asignar una tarifa de recepción", 403);
      }
      const effectiveType = b.type !== undefined ? String(b.type).trim().toUpperCase() : current.rows[0].type;
      if (b.dropoff_tariff_id === null) {
        push("dropoff_tariff_id", null);
      } else {
        const tariffId = Number(b.dropoff_tariff_id);
        if (!Number.isInteger(tariffId) || tariffId <= 0) throw new WarehouseError("dropoff_tariff_id inválido");
        if (effectiveType !== "DROPOFF") throw new WarehouseError("Solo un Warehouse de tipo DROPOFF puede tener una tarifa asignada");
        const tariffRow = await pool.query(`SELECT 1 FROM public.dropoff_reception_tariffs WHERE id = $1`, [tariffId]);
        if (!tariffRow.rows.length) throw new WarehouseError("La tarifa indicada no existe", 404);
        push("dropoff_tariff_id", tariffId);
      }
    }

    if (sets.length) {
      await pool.query(`UPDATE public.warehouses SET ${sets.join(", ")} WHERE id = $1`, values);
    }

    const { rows } = await pool.query(
      `SELECT w.id::int AS id, w.name, w.type, w.address, w.postal_code, w.latitude, w.longitude, w.active, w.created_at,
              w.dropoff_tariff_id::int AS dropoff_tariff_id,
              (SELECT count(*)::int FROM public.warehouse_shelves s WHERE s.warehouse_id = w.id) AS shelves_count
         FROM public.warehouses w WHERE w.id = $1`,
      [warehouseId]
    );
    res.json({ ok: true, warehouse: rows[0] });
  } catch (err) { fail(res, err); }
});

router.get("/:id/pickers", writePermit, async (req, res) => {
  try {
    const warehouseId = id(req.params.id);
    if (!warehouseId) throw new WarehouseError("id inválido");
    const { rows } = await pool.query(
      `SELECT u.id::int AS user_id, u.username, u.first_name, u.last_name, u.active
         FROM public.admin_data ad
         JOIN public.users u ON u.id = ad.user_id
        WHERE ad.warehouse_id = $1 AND ad.profile = 'PICKER'
        ORDER BY u.username`,
      [warehouseId]
    );
    res.json({ ok: true, pickers: rows });
  } catch (err) { fail(res, err); }
});

module.exports = router;
