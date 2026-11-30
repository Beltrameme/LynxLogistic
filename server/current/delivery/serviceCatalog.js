// Service Catalog (Fase 1.1 de "LYNX — Master Plan: External API 2.0").
// Catálogo GLOBAL de servicios logísticos (delivery_services) + qué
// servicios tiene habilitados cada Store (store_services). No existía
// ningún concepto de esto antes de esta fase -- is_turbo era un booleano
// plano y tipo_envio texto libre, ninguno de los dos una entidad real.
//
// `dispatch_ready` separa "existe en el catálogo" de "se puede pedir hoy":
// un canal (hoy, la External API) solo puede listar/aceptar un servicio si
// está dispatch_ready=TRUE, sin importar si alguna Store tiene una fila
// habilitada por error en store_services -- el filtro se aplica en LAS DOS
// puntas (listServicesForStore Y isServiceEnabledForStore) a propósito.
async function listServicesForStore(db, storeId) {
  const { rows } = await db.query(
    `SELECT ds.code, ds.name, ds.requires_promise
       FROM public.store_services ss
       JOIN public.delivery_services ds ON ds.id = ss.service_id
      WHERE ss.store_id = $1 AND ss.enabled = TRUE AND ds.dispatch_ready = TRUE
      ORDER BY ds.id`,
    [storeId]
  );
  return rows;
}

// Devuelve la fila de delivery_services si el código existe, está
// dispatch_ready, Y la Store lo tiene habilitado -- null en cualquier otro
// caso (código inexistente, no listo todavía, o no habilitado para esta
// Store). Un solo punto de verdad para la validación del alta.
async function resolveEnabledService(db, storeId, serviceCode) {
  const { rows } = await db.query(
    `SELECT ds.id, ds.code, ds.requires_promise, ss.eligible_tiers, ss.price_multiplier, ss.turbo_radius_km
       FROM public.store_services ss
       JOIN public.delivery_services ds ON ds.id = ss.service_id
      WHERE ss.store_id = $1 AND ds.code = $2 AND ss.enabled = TRUE AND ds.dispatch_ready = TRUE`,
    [storeId, serviceCode]
  );
  return rows[0] ?? null;
}

// Fase 2 (Delivery Options): a diferencia de listServicesForStore (que ya
// filtra por habilitado), esto devuelve TODOS los servicios dispatch_ready
// del catálogo -- habilitados o no para esta Store -- junto con si esta
// Store en particular lo tiene habilitado. Así delivery-options puede
// distinguir explícitamente "no habilitado para tu Store" de "sin
// cobertura"/"sin promesa calculable", en vez de devolver un mismo null
// ambiguo para los tres casos (que es justo lo que SÍ necesita
// resolveEnabledService para la validación binaria del alta).
// Devuelve TODO el catálogo (dispatch_ready o no) -- es responsabilidad del
// caller (quoteService.buildOptions) decidir si listar por default solo lo
// dispatch_ready, o incluir un servicio futuro cuando el integrador lo pide
// explícitamente por service_codes (para poder contestarle "todavía no
// está disponible" en vez de omitirlo en silencio).
// Fase 4: eligible_tiers/price_multiplier son por (Store, servicio) -- se
// traen acá para que quoteService.evaluateOption no necesite una segunda
// consulta a store_services. NULL en cualquiera de las dos para un servicio
// que no las usa (STANDARD/TURBO) es exactamente lo esperado -- esos
// branches de evaluateOption nunca las leen.
async function listServiceEligibilityForStore(db, storeId) {
  const { rows } = await db.query(
    `SELECT ds.id, ds.code, ds.dispatch_ready, ds.requires_promise, COALESCE(ss.enabled, FALSE) AS enabled_for_store,
            ss.eligible_tiers, ss.price_multiplier, ss.turbo_radius_km
       FROM public.delivery_services ds
       LEFT JOIN public.store_services ss ON ss.service_id = ds.id AND ss.store_id = $1
      ORDER BY ds.id`,
    [storeId]
  );
  return rows;
}

module.exports = { listServicesForStore, resolveEnabledService, listServiceEligibilityForStore };
