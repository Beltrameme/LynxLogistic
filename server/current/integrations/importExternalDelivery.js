// Caso de uso: traer a Current un envío que existe en un proveedor externo,
// sin duplicarlo nunca.
//
//   1. lock por la referencia principal (dos escaneos, o escaneo + job, del
//      mismo envío al mismo tiempo se ordenan acá);
//   2. si ya hay un Delivery con alguna de sus referencias, o con su tracking
//      de Mercado Libre en deliveries.tracking, se le agregan las referencias
//      que falten y NO se toca nada más (ni cuenta, ni estado, ni datos);
//   3. si no hay, se crea con el escritor de Delivery y se le guardan las
//      referencias.
//
// Corre dentro de la transacción del caller. No sabe nada de LightData: el
// adaptador del proveedor arma `build()` con los datos ya normalizados.

const refsRepo = require("./externalRefs");
const writer = require("../delivery/deliveryWriter");

class ImportConflictError extends Error {
  constructor(message, conflicts) {
    super(message);
    this.name = "ImportConflictError";
    this.conflicts = conflicts;
  }
}

// refs[0] es la referencia principal (la que se usa para el lock).
// mlTracking: número de Mercado Libre, si lo tiene, para reconocer un envío
//   que entró por OAuth (vive en deliveries.tracking, no en la tabla de refs).
// build(): devuelve los argumentos de writer.createDelivery. Solo se llama si
//   hay que crear.
// Al crear devuelve también `truncated`: los campos que el escritor recortó
// porque no entraban en su columna (el caller los anota).
async function importExternalDelivery(db, { refs, mlTracking = null, build }) {
  const valid = (refs ?? []).filter((r) => r && r.provider && r.externalId !== undefined && r.externalId !== null && String(r.externalId).trim() !== "");
  if (!valid.length) throw new Error("importExternalDelivery: hace falta al menos una referencia");
  const main = valid[0];
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`ext:${main.provider}:${String(main.externalId).trim()}`]);
  // El número de ML se bloquea también: el mismo envío puede llegar por el
  // did (etiqueta de LightData) o por el QR de Mercado Libre.
  if (mlTracking) await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`ext:mercadolibre:${mlTracking}`]);

  let deliveryId = await refsRepo.findDeliveryByRefs(db, valid);
  if (!deliveryId && mlTracking && /^\d+$/.test(String(mlTracking))) {
    const { rows } = await db.query(`SELECT id::int AS id FROM public.deliveries WHERE tracking = $1::bigint`, [String(mlTracking)]);
    deliveryId = rows[0]?.id ?? null;
  }

  if (deliveryId) {
    const { added, conflicts } = await refsRepo.attachRefs(db, deliveryId, valid);
    if (conflicts.length) throw new ImportConflictError("Una referencia externa ya pertenece a otro envío", conflicts);
    return { deliveryId, created: false, linkedRefs: added };
  }

  const created = await writer.createDelivery(db, await build());
  const { conflicts } = await refsRepo.attachRefs(db, created.id, valid);
  if (conflicts.length) throw new ImportConflictError("Una referencia externa ya pertenece a otro envío", conflicts);
  return { deliveryId: created.id, created: true, geo_status: created.geo_status, truncated: created.truncated ?? [] };
}

module.exports = { importExternalDelivery, ImportConflictError };
