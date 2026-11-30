// Delivery Options + Cotización (Fase 2 de "LYNX — Master Plan: External
// API 2.0"). No duplica el motor de tarifas (resolvePrice sigue siendo el
// único resolver de precio) ni el Promise Engine (computePromise sigue
// siendo el único cálculo de promesa) -- este archivo solo los COMPONE
// junto con el Service Catalog, y persiste el resultado exacto que se le
// mostró al integrador para que confirmarlo en el alta nunca dependa de
// recalcular nada.
const crypto = require("crypto");
const { normalizePostalCode } = require("./geoService");
const { toPoint } = require("../zones/polygon");
const { resolvePrice } = require("../tariff");
const { computePromise, toPublicPromiseJson, isTurboWindowStillOpen, tryAutoCommitment, tryAutoCommitmentForAccount } = require("./promiseService");
const { listServiceEligibilityForStore } = require("./serviceCatalog");
const { haversineKm, hasCoords } = require("../turbo/turboRules");
const turboConfigService = require("../turbo/turboConfigService");

const DEFAULT_QUOTE_TTL_MINUTES = 15;
function quoteTtlMinutes() {
  const raw = Number(process.env.EXTERNAL_API_QUOTE_TTL_MINUTES);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_QUOTE_TTL_MINUTES;
}

class QuoteError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "QuoteError";
    this.statusCode = statusCode;
  }
}

// Punto de extensión: hoy delega 100% a resolvePrice() para cualquier
// servicio (STANDARD es el único dispatch_ready). Un servicio futuro con
// pricing propio (p.ej. TURBO vía tariffs.price_turbo, hoy sin uso) puede
// bifurcar acá sin tocar buildOptions/consumeQuote.
async function priceFor(db, { serviceCode, tariffId, postalCode, lat, lng }) {
  return resolvePrice(db, tariffId, postalCode, { lat, lng });
}

// Fase 4 (SAME_DAY/NEXT_DAY): el precio sigue siendo el de tariffs por tier
// (mismo resolvePrice/postalCodePrice de siempre -- STANDARD, GBA3 sigue
// costando más que CABA también acá), multiplicado por lo que esta Store
// configuró para ESTE servicio en store_services.price_multiplier. NULL =
// esta Store no tiene tarifa configurada para este servicio -- nunca se
// inventa un multiplicador de 1 por default.
//
// Etapa A1 (cierre de Fase 4, 10-nov): a diferencia de STANDARD -- donde
// eligible_tiers NULL siempre significó "sin restricción", porque ese
// campo ni existe en su camino -- para SAME_DAY/NEXT_DAY un NULL/vacío
// significa "esta Store todavía no configuró qué zonas cubre con este
// servicio" y por lo tanto NO ELEGIBLE, nunca "cualquier tier con tarifa
// cargada". Sin este chequeo, habilitar el servicio (poniendo un
// price_multiplier) sin cargar tiers lo dejaría disponible para TODA la
// cobertura de la tarifa de la Store (incluido GBA3) sin que nadie lo haya
// decidido -- el riesgo real que motivó esta corrección. STANDARD no se
// toca: priceFor() de esa rama nunca recibe ni lee eligibleTiers.
async function priceForCommitment(db, { tariffId, postalCode, lat, lng, priceMultiplier, eligibleTiers }) {
  if (priceMultiplier == null) return { covered: false, reason: "no_tariff" };
  if (!Array.isArray(eligibleTiers) || eligibleTiers.length === 0) {
    return { covered: false, reason: "no_eligible_tiers" };
  }
  const byTier = await priceFor(db, { tariffId, postalCode, lat, lng });
  if (!byTier.covered) return { covered: false, reason: "no_coverage" };
  if (!eligibleTiers.includes(byTier.tier)) {
    return { covered: false, reason: "tier_not_eligible" };
  }
  return {
    covered: true, postal_code: byTier.postal_code, tier: byTier.tier,
    price: Math.round(byTier.price * Number(priceMultiplier) * 100) / 100,
    currency: byTier.currency,
  };
}

// Fase 3 (Turbo por External API): a diferencia de STANDARD, TURBO no
// cotiza por código postal/polígono -- es un precio plano
// (tariffs.price_turbo, existe desde antes de este proyecto, nunca usado
// hasta ahora) y la "cobertura" es el radio de 8km en línea recta desde la
// Store (turbo_config.radius_km), exactamente la misma regla que usa
// dispatchTurbo. Reutiliza haversineKm/hasCoords de turboRules.js tal cual
// -- nunca una segunda función de distancia.
// Fase 8: `storeRadiusKm` es el radio PROPIO que esta Store configuró (o
// null si usa el techo global tal cual). Nunca se usa solo -- siempre
// acotado por el techo global (turbo_config.radius_km), el MISMO valor
// que turboDispatchService.js chequea en el despacho real (ver migración,
// sección "Fase 8" para la razón completa: una Store nunca puede quedar
// habilitada por External API a un radio que el despacho real después
// rechazaría por OUT_OF_RADIUS).
function effectiveTurboRadiusKm(cfg, storeRadiusKm) {
  const globalRadius = Number(cfg.radius_km);
  if (storeRadiusKm == null) return globalRadius;
  return Math.min(Number(storeRadiusKm), globalRadius);
}

// Fase 8.1: motivos distintos y explícitos -- antes "sin tarifa Turbo" y
// "sin coordenadas" devolvían la misma forma ({covered:false}, sin dato
// alguno) y el caller no podía distinguirlos, así que un destino sin
// geolocalizar terminaba mostrando "esta tienda no tiene tarifa Turbo
// configurada", un diagnóstico falso. `reason` siempre viene seteado en
// cualquier rama de "no cubierto" para que evaluateOption()/external.js
// arme el mensaje correcto sin inventar ningún texto nuevo por su cuenta.
async function priceForTurbo(db, { tariffId, storeLat, storeLng, lat, lng, storeRadiusKm = null }) {
  const tariff = await db.query(`SELECT price_turbo FROM public.tariffs WHERE id = $1`, [tariffId]);
  const priceTurbo = tariff.rows[0]?.price_turbo ?? null;
  if (priceTurbo == null) return { covered: false, reason: "no_turbo_tariff" };

  const store = { latitude: storeLat, longitude: storeLng };
  const destination = { latitude: lat, longitude: lng };
  if (!hasCoords(store)) return { covered: false, reason: "no_store_coords" };
  if (!hasCoords(destination)) return { covered: false, reason: "no_destination_coords" };

  const cfg = await turboConfigService.getConfig(db);
  const radiusKm = effectiveTurboRadiusKm(cfg, storeRadiusKm);
  const distanceKm = haversineKm(store, destination);
  if (distanceKm > radiusKm) return { covered: false, reason: "out_of_radius", radius_km: radiusKm };

  return { covered: true, price: Number(priceTurbo), currency: "ARS", tier: null, distance_km: Math.round(distanceKm * 100) / 100, radius_km: radiusKm };
}

// Fase 8.1: un solo punto que traduce el `reason` de priceForTurbo a un
// mensaje para el integrador -- reutilizado por evaluateOption() y por el
// alta en vivo de external.js, nunca repetido a mano en los dos lugares.
function turboReasonText(priced) {
  switch (priced.reason) {
    case "no_turbo_tariff": return "Esta tienda no tiene tarifa Turbo configurada";
    case "no_store_coords": return "La tienda no tiene coordenadas de origen configuradas para Turbo";
    case "no_destination_coords": return "Faltan coordenadas (latitude/longitude) del destino para cotizar Turbo";
    case "out_of_radius": return `Fuera del radio de cobertura Turbo (${priced.radius_km}km en línea recta desde la tienda)`;
    default: return "Turbo no disponible para este pedido";
  }
}

// Limpieza perezosa y NO bloqueante: nunca se llama desde consumeQuote (el
// camino de alta) -- solo desde buildOptions, como fire-and-forget (sin
// `await`), para que ni siquiera la respuesta de delivery-options espere.
// Filtra por el índice de expires_at, nunca un escaneo completo.
const CLEANUP_PROBABILITY = 1 / 50;
function maybeCleanupExpiredQuotes(pool) {
  if (Math.random() >= CLEANUP_PROBABILITY) return;
  pool
    .query(`DELETE FROM public.delivery_quotes WHERE expires_at < NOW() - INTERVAL '1 day'`)
    .catch((err) => console.error("⚠️ Error en barrido de delivery_quotes:", err.message));
}

// accountId (nullable): External API 2.0, modelo Account -- se persiste
// junto a la cotización para que consumeQuote() sepa, al confirmar, si
// tiene que revalidar contra account_cutoffs (tryAutoCommitmentForAccount)
// o contra el camino legacy de Store (tryAutoCommitment). null = camino
// Store Token de siempre, sin ningún cambio de comportamiento.
async function persistQuote(db, { storeId, accountId = null, serviceId, postalCodeNorm, lat, lng, priced, computed }) {
  const id = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + quoteTtlMinutes() * 60 * 1000);
  const ruleSnapshot = computed.available ? computed.rule_snapshot : { available: false, reason: computed.reason };
  await db.query(
    `INSERT INTO public.delivery_quotes
       (id, store_id, account_id, service_id, postal_code_norm, delivery_latitude, delivery_longitude,
        price, currency, tier, promised_date, promised_window_from, promised_window_to, deadline_at,
        rule_snapshot, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      id, storeId, accountId, serviceId, postalCodeNorm, lat, lng,
      priced.price, priced.currency, priced.tier,
      computed.available ? computed.promised_date : null,
      computed.available ? computed.promised_window_from : null,
      computed.available ? computed.promised_window_to : null,
      computed.available ? computed.deadline_at : null,
      JSON.stringify(ruleSnapshot), expiresAt,
    ]
  );
  return { id, expiresAt };
}

// Arma una opción por servicio, en el orden de elegibilidad acordado -- la
// primera condición que falla define `reason`, nunca se calculan las
// siguientes (evita, por ejemplo, calcular una promesa para un servicio
// que ni siquiera tiene tarifa asignada).
async function evaluateOption(db, { storeId, accountId = null, service, tariffId, storeLat, storeLng, postalCodeNorm, lat, lng }) {
  if (!service.dispatch_ready) {
    return { service_code: service.code, eligible: false, reason: "Este servicio todavía no está disponible" };
  }
  if (!service.enabled_for_store) {
    return { service_code: service.code, eligible: false, reason: "Este servicio no está habilitado para esta tienda" };
  }
  if (!tariffId) {
    return { service_code: service.code, eligible: false, reason: "Esta tienda no tiene tarifa asignada" };
  }

  const isCommitmentService = service.code === "SAME_DAY" || service.code === "NEXT_DAY";
  const priced = service.code === "TURBO"
    ? await priceForTurbo(db, { tariffId, storeLat, storeLng, lat, lng, storeRadiusKm: service.turbo_radius_km })
    : isCommitmentService
    ? await priceForCommitment(db, { tariffId, postalCode: postalCodeNorm, lat, lng, priceMultiplier: service.price_multiplier, eligibleTiers: service.eligible_tiers })
    : await priceFor(db, { serviceCode: service.code, tariffId, postalCode: postalCodeNorm, lat, lng });
  if (!priced.covered) {
    const reason = service.code === "TURBO"
      ? turboReasonText(priced)
      : isCommitmentService && priced.reason === "no_tariff"
      ? `Esta tienda no tiene tarifa configurada para ${service.code}`
      : isCommitmentService && priced.reason === "no_eligible_tiers"
      ? `Esta tienda no configuró zonas de cobertura para ${service.code}`
      : isCommitmentService && priced.reason === "tier_not_eligible"
      ? `Esta tienda no ofrece ${service.code} para esa zona`
      : "Sin cobertura para ese código postal";
    return { service_code: service.code, eligible: false, reason };
  }

  const computed = await computePromise(db, { serviceCode: service.code, storeId, accountId, purchaseAt: new Date(), serviceId: service.id });
  if (!computed.available && service.requires_promise) {
    return { service_code: service.code, eligible: false, reason: computed.reason };
  }

  const quote = await persistQuote(db, { storeId, accountId, serviceId: service.id, postalCodeNorm, lat, lng, priced, computed });
  return {
    service_code: service.code,
    eligible: true,
    price: priced.price,
    currency: priced.currency,
    tier: priced.tier,
    promise: toPublicPromiseJson(service.code, computed),
    quote_id: quote.id,
    quote_expires_at: quote.expiresAt.toISOString(),
  };
}

// `db` acepta tanto `pool` como un `client` -- no abre transacción propia
// (cada opción se persiste de forma independiente, no hay nada que deba
// ser atómico ENTRE opciones).
async function buildOptions(db, { storeId, accountId = null, postalCode, lat, lng, serviceCodes } = {}) {
  // Fire-and-forget: nunca bloquea esta respuesta ni corre dentro de una
  // transacción de alta (buildOptions no abre ninguna -- ver consumeQuote
  // para la única pieza que sí vive dentro de la transacción del alta).
  maybeCleanupExpiredQuotes(db);

  const postalCodeNorm = normalizePostalCode(postalCode);
  if (!postalCodeNorm) {
    throw new QuoteError("El código postal es inválido", 400);
  }
  const point = toPoint(lat, lng);
  const resolvedLat = point ? point[0] : null;
  const resolvedLng = point ? point[1] : null;

  const storeRow = await db.query(`SELECT tarifa_id, latitude, longitude FROM public.store_data WHERE id = $1`, [storeId]);
  const tariffId = storeRow.rows[0]?.tarifa_id ?? null;
  const storeLat = storeRow.rows[0]?.latitude ?? null;
  const storeLng = storeRow.rows[0]?.longitude ?? null;

  const allServices = await listServiceEligibilityForStore(db, storeId);
  // Sin service_codes: solo lo dispatch_ready (un servicio futuro no se
  // anuncia por default). Con service_codes explícito: se contesta por
  // cualquiera que pida, dispatch_ready o no, para poder decir
  // "todavía no está disponible" en vez de omitirlo en silencio.
  const candidates = Array.isArray(serviceCodes) && serviceCodes.length
    ? allServices.filter((s) => serviceCodes.includes(s.code))
    : allServices.filter((s) => s.dispatch_ready);

  const options = [];
  for (const service of candidates) {
    options.push(await evaluateOption(db, { storeId, accountId, service, tariffId, storeLat, storeLng, postalCodeNorm, lat: resolvedLat, lng: resolvedLng }));
  }
  return { postal_code: postalCodeNorm, options };
}

// Se llama DENTRO de la transacción del alta. El WHERE completo (incluidas
// las columnas de destino) es la única pieza que garantiza la corrección
// bajo concurrencia -- dos UPDATE contra la misma fila se serializan, así
// que dos intentos simultáneos de usar el mismo quote_id nunca pueden
// devolver ambos RETURNING no vacío.
async function consumeQuote(client, quoteId, { storeId, accountId = null, serviceId, postalCodeNorm, lat, lng, serviceCode = null }) {
  const { rows } = await client.query(
    `UPDATE public.delivery_quotes SET consumed_at = NOW()
      WHERE id = $1 AND store_id = $2 AND consumed_at IS NULL AND expires_at > NOW()
        AND service_id = $3 AND postal_code_norm = $4
        AND delivery_latitude IS NOT DISTINCT FROM $5
        AND delivery_longitude IS NOT DISTINCT FROM $6
        AND account_id IS NOT DISTINCT FROM $7
      RETURNING id, account_id, price, currency, tier, promised_date::text AS promised_date,
                promised_window_from, promised_window_to, deadline_at, rule_snapshot`,
    [quoteId, storeId, serviceId, postalCodeNorm, lat, lng, accountId]
  );
  if (rows.length) {
    // Fase 8: el comprador pudo haber tardado en confirmar -- el precio y
    // la promesa YA cotizados se respetan tal cual (nunca se recalculan,
    // mismo criterio de siempre), pero si lo que hizo posible esa promesa
    // ya venció, confirmar ahora sería prometer algo que ya no corresponde
    // -- nunca se modifica la promesa en silencio, se rechaza y se pide
    // una nueva cotización. El UPDATE de arriba queda dentro de la misma
    // transacción del alta -- lanzar acá hace ROLLBACK de TODO (incluido
    // este consumed_at), así que la cotización sigue sin consumirse.
    if (serviceCode === "TURBO") {
      if (!(await isTurboWindowStillOpen(client))) {
        throw new QuoteError("La ventana TURBO de esta cotización ya venció -- pedí una nueva cotización", 409);
      }
    } else if (rows[0].rule_snapshot?.outcome) {
      // Fase 8.1 / External API 2.0 (modelo Account): la promesa automática
      // de Entrega Rápida (SAME_DAY/NEXT_DAY) también puede vencer --
      // típicamente, el cutoff de hoy pasó entre cotizar y confirmar. Se
      // recalcula "ahora" con la MISMA función que la generó (account_id en
      // la cotización -> tryAutoCommitmentForAccount; sin account_id ->
      // tryAutoCommitment legacy, nunca una segunda regla) y se exige que
      // el resultado sea EXACTAMENTE el que se mostró (mismo outcome Y
      // misma fecha prometida).
      const fresh = rows[0].account_id != null
        ? await tryAutoCommitmentForAccount(client, { accountId: rows[0].account_id, purchaseAt: new Date() })
        : await tryAutoCommitment(client, { storeId, purchaseAt: new Date(), serviceId });
      const vigente = fresh && fresh.outcome === rows[0].rule_snapshot.outcome && fresh.promised_date === rows[0].promised_date;
      if (!vigente) {
        throw new QuoteError("La promesa de esta cotización ya no corresponde (cambió el horario de corte) -- pedí una nueva cotización", 409);
      }
    }
    return rows[0];
  }

  // No se tocó la fila -- se busca por qué, SOLO para el mensaje de error
  // (diagnóstico, nunca como gate: el UPDATE de arriba ya es la verdad).
  const diag = await client.query(
    `SELECT consumed_at, expires_at, service_id, postal_code_norm, delivery_latitude, delivery_longitude
       FROM public.delivery_quotes WHERE id = $1 AND store_id = $2`,
    [quoteId, storeId]
  );
  if (!diag.rows.length) throw new QuoteError("Cotización no encontrada", 404);
  const row = diag.rows[0];
  if (row.consumed_at) throw new QuoteError("Esta cotización ya fue utilizada", 409);
  if (new Date(row.expires_at) <= new Date()) throw new QuoteError("Esta cotización venció, pedí una nueva", 410);
  throw new QuoteError("La cotización no corresponde a este pedido", 422);
}

module.exports = { QuoteError, priceFor, priceForTurbo, priceForCommitment, effectiveTurboRadiusKm, turboReasonText, buildOptions, consumeQuote, maybeCleanupExpiredQuotes };
