// Promise Engine (Fase 1.3 de "LYNX — Master Plan: External API 2.0").
// Calcula la promesa comprometida al CREAR un Delivery -- hoy, solo para
// el servicio STANDARD (el único dispatch_ready). No existía ningún
// concepto de promesa genérica: el único dato real de promesa en todo el
// sistema es el de Mercado Libre (delivery_ml_data), consumido solo por
// Turbo -- este motor es el primero reutilizable por cualquier canal.
//
// `computePromise` es puro cálculo (no escribe nada): así lo puede llamar
// también, sin ningún efecto secundario, el futuro endpoint de cotización
// de Fase 2 (GET/POST /delivery-options) antes de que exista un Delivery.
// `persistPromise` es el único punto de escritura, llamado una sola vez
// dentro de la misma transacción del alta -- la fila que deja es
// inmutable, nada la vuelve a tocar después ("nunca recalcular
// silenciosamente una promesa histórica cuando cambian las reglas").
//
// Reutiliza store_cutoffs vía routeService.getCutoffs (lectura, nunca se
// escribe desde acá) y el calendario de Fase 1.2. Reutiliza las utilidades
// de timezone de turboRules.js, misma fuente que calendarService.js.
const { getCutoffs } = require("../routes/routeService");
const { toMinutes, localParts, localToDate, localDateString, matchWindow, deadlineFor, DEFAULT_TZ } = require("../turbo/turboRules");
const { isOperatingDay, addLocalDays, toDateString } = require("./calendarService");
const turboConfigService = require("../turbo/turboConfigService");

const MAX_LOOKAHEAD_DAYS = 21;

// Fase 3: a diferencia de STANDARD, TURBO sí tiene una ventana de ENTREGA
// real -- se usa para decidir si toPublicPromiseJson() llena `pickup` o
// `delivery_commitment`. Nunca se persiste: se deriva del service_code en
// el momento de armar el JSON público, así que agregar un servicio nuevo
// es una entrada más en este mapa, nunca una migración.
// Fase 4: SAME_DAY/NEXT_DAY también son `delivery` -- comprometen una
// ENTREGA (delivery_commitment_windows), nunca un retiro.
const PROMISE_KIND_BY_SERVICE = { STANDARD: "pickup", TURBO: "delivery", SAME_DAY: "delivery", NEXT_DAY: "delivery" };
function promiseKindFor(serviceCode) {
  return PROMISE_KIND_BY_SERVICE[serviceCode] ?? "pickup";
}

// { available: false, reason } | { available: true, promised_date, promised_window_from: null,
//   promised_window_to: null, deadline_at: null, rule_snapshot }
//
// Para STANDARD la promesa es honesta con lo que el sistema realmente sabe
// hoy: un DÍA de retiro estimado, no una ventana ni un deadline exactos --
// no existe ninguna configuración de SLA de entrega para envíos no-Turbo,
// inventar precisión que no hay violaría "no prometer algo que Lynx no
// pueda cumplir según la configuración conocida".
// Fase 8: intenta SAME_DAY primero (solo puede ganar si la compra fue
// antes del corte de HOY -- computeCommitmentPromise ya exige
// acceptance.offset===0 para eso, sin cambios); si no hay ventana
// configurada para hoy, intenta NEXT_DAY (el día siguiente al de
// aceptación, que puede ser hoy o un día futuro si la Store no colecta
// todos los días -- mismo cálculo de siempre). null si la Store nunca
// configuró ninguna ventana de entrega comprometida para este servicio --
// el caller cae al retiro estimado de toda la vida.
async function tryAutoCommitment(db, { storeId, purchaseAt, serviceId }) {
  const sameDay = await computeCommitmentPromise(db, { serviceCode: "SAME_DAY", storeId, purchaseAt, serviceId });
  if (sameDay.available) {
    return { ...sameDay, kind: "delivery", outcome: "SAME_DAY", rule_snapshot: { ...sameDay.rule_snapshot, outcome: "SAME_DAY" } };
  }
  const nextDay = await computeCommitmentPromise(db, { serviceCode: "NEXT_DAY", storeId, purchaseAt, serviceId });
  if (nextDay.available) {
    return { ...nextDay, kind: "delivery", outcome: "NEXT_DAY", rule_snapshot: { ...nextDay.rule_snapshot, outcome: "NEXT_DAY" } };
  }
  return null;
}

async function computePromise(db, { serviceCode, storeId, accountId = null, purchaseAt, serviceId }) {
  if (serviceCode === "TURBO") {
    return computeTurboPromise(db, { purchaseAt });
  }
  if (serviceCode === "SAME_DAY" || serviceCode === "NEXT_DAY") {
    return computeCommitmentPromise(db, { serviceCode, storeId, purchaseAt, serviceId });
  }
  if (serviceCode !== "STANDARD") {
    return { available: false, reason: `El motor de promesas todavía no calcula el servicio ${serviceCode}` };
  }

  // External API 2.0 -- modelo Account (aprobado por el usuario,
  // 2026-11-17): si la identidad autenticada es una Account (nunca un
  // Store Token legacy), el cutoff SIEMPRE sale de account_cutoffs --
  // jamás se mezcla con store_cutoffs ni con delivery_commitment_windows
  // (ningún "no hay ventana configurada" cae acá al camino de Store; el
  // usuario pidió explícitamente no mezclar las dos fuentes de cutoff).
  // Mismo mapeo offset->outcome que ya usa findAcceptanceDay, sin
  // ventanas de compromiso adicionales.
  if (accountId != null) {
    const autoAccount = await tryAutoCommitmentForAccount(db, { accountId, purchaseAt });
    if (autoAccount) return autoAccount;
    return { available: false, reason: "Esta Account no tiene horario de corte configurado" };
  }

  // Fase 8 (unificación comercial, 2026-11-16): STANDARD es el único
  // servicio seleccionable de "Entrega rápida" -- SAME_DAY/NEXT_DAY ya no
  // son algo que el integrador elija, son el RESULTADO automático de esta
  // misma promesa. Se prueba primero si hay una ventana de entrega
  // comprometida configurada para el service_id de STANDARD (reutilizando
  // tal cual, sin copiar, la misma función que antes solo usaban SAME_DAY/
  // NEXT_DAY como servicios separados) -- si una Store nunca configuró
  // `delivery_commitment_windows` para STANDARD, esto devuelve null y se
  // cae exactamente al comportamiento histórico de abajo (promesa de
  // retiro), sin romper ningún consumidor existente.
  const auto = await tryAutoCommitment(db, { storeId, purchaseAt, serviceId });
  if (auto) return auto;

  const cutoffRows = await getCutoffs(db, storeId);
  const cutoffByWeekday = new Map();
  for (const row of cutoffRows) {
    if (!row.active) continue;
    if (Number(row.window_seq) !== 1) continue; // Fase 1: solo la pasada principal del día
    if (!cutoffByWeekday.has(row.weekday)) cutoffByWeekday.set(row.weekday, row.cutoff_time);
  }
  if (cutoffByWeekday.size === 0) {
    return { available: false, reason: "Esta Store no tiene horario de corte configurado" };
  }

  const purchase = purchaseAt instanceof Date ? purchaseAt : new Date(purchaseAt);
  const start = localParts(purchase, DEFAULT_TZ);
  const purchaseMinutes = start.hour * 60 + start.minute;

  for (let offset = 0; offset <= MAX_LOOKAHEAD_DAYS; offset++) {
    const candidate = addLocalDays(start, offset);
    const cutoffTime = cutoffByWeekday.get(candidate.weekday);
    if (cutoffTime === undefined) continue; // la Store no colecta este día de semana

    if (offset === 0) {
      const cutoffMinutes = toMinutes(cutoffTime);
      if (cutoffMinutes === null || purchaseMinutes >= cutoffMinutes) continue; // ya pasó el corte de hoy
    }

    const dateString = toDateString(candidate);
    if (!(await isOperatingDay(db, dateString))) continue; // feriado

    return {
      available: true,
      promised_date: dateString,
      promised_window_from: null,
      promised_window_to: null,
      deadline_at: null,
      rule_snapshot: { service_code: serviceCode, weekday: candidate.weekday, cutoff_time: cutoffTime, days_ahead: offset },
    };
  }

  return { available: false, reason: `No se encontró un día operativo con corte configurado en los próximos ${MAX_LOOKAHEAD_DAYS} días` };
}

// Fase 3: promesa de ENTREGA real para TURBO -- reutiliza la misma
// función pura que ya usa dispatchTurbo para resolver la ventana
// (turboRules.matchWindow/deadlineFor contra turbo_delivery_windows,
// nunca una copia).
//
// OJO -- esto NO usa turbo_config.promise_hours como fallback de
// disponibilidad, a propósito: se verificó leyendo dispatchTurbo()
// (turboDispatchService.js) que esa columna solo se usa para calcular el
// deadline en el camino FORZADO por un coordinador (force:true) -- el
// despacho automático real (`if (!window && !force && !day) return
// skipped("OUT_OF_WINDOW")`) corta ANTES de llegar a esa cuenta y nunca
// crea ningún despacho. Si este motor prometiera "disponible" vía
// promise_hours sin ventana activa, le diría a un integrador que un Turbo
// va a despacharse cuando en realidad dispatchTurbo lo iba a ignorar en
// silencio -- exactamente lo que "no prometer algo que Lynx no pueda
// cumplir" prohíbe. Por eso: sin ventana activa = no disponible, punto.
//
// Tampoco busca una ventana FUTURA (a diferencia de STANDARD, que sí
// recorre varios días): la única forma que tiene hoy el motor real de
// programar un Turbo para más adelante es la promesa de Mercado Libre
// (mlPromiseOf/scheduledDay) -- un Delivery sin esa promesa (todo lo que
// crea la External API) no tiene ningún camino de "programado" que este
// motor pueda prometer de forma honesta. Limitación real, documentada,
// no un workaround.
// Fase 8 (vencimiento de cotizaciones TURBO): si una Store confirma un
// alta con un quote_id de TURBO después de que la franja de compra ya
// cerró (el comprador tardó en confirmar), consumeQuote necesita saber si
// la franja SIGUE abierta AHORA -- reutiliza exactamente la misma función
// pura (matchWindow) que ya decide disponibilidad en computeTurboPromise,
// nunca una segunda regla de vencimiento.
async function isTurboWindowStillOpen(db, when = new Date()) {
  const windows = await turboConfigService.listWindows(db, { onlyActive: true });
  return matchWindow(windows, when, DEFAULT_TZ) != null;
}

async function computeTurboPromise(db, { purchaseAt }) {
  const purchase = purchaseAt instanceof Date ? purchaseAt : new Date(purchaseAt);
  const windows = await turboConfigService.listWindows(db, { onlyActive: true });
  const window = matchWindow(windows, purchase, DEFAULT_TZ);

  if (!window) {
    return { available: false, reason: "No hay ninguna ventana Turbo activa para este momento" };
  }

  const deadline = deadlineFor(window, purchase, DEFAULT_TZ);
  return {
    available: true,
    promised_date: localDateString(deadline, DEFAULT_TZ),
    promised_window_from: window.starts_at,
    promised_window_to: window.ends_at,
    deadline_at: deadline,
    rule_snapshot: { service_code: "TURBO", weekday: window.weekday, starts_at: window.starts_at, ends_at: window.ends_at, deliver_by: window.deliver_by },
  };
}

// Fase 4 (SAME_DAY/NEXT_DAY): reutiliza store_cutoffs con el MISMO
// significado que ya tiene para STANDARD (corte de aceptación/retiro) --
// nunca una segunda interpretación. "Día de aceptación" = el mismo cálculo
// que ya hace el bloque STANDARD de arriba (primer día, desde hoy, con
// corte activo para ese weekday y, si es hoy, con la compra antes del
// corte) -- duplicado a propósito acá, en vez de refactorizar el bloque de
// STANDARD ya probado en producción, para no tocar su camino.
async function findAcceptanceDay(db, storeId, purchaseAt) {
  const cutoffRows = await getCutoffs(db, storeId);
  const cutoffByWeekday = new Map();
  for (const row of cutoffRows) {
    if (!row.active) continue;
    if (Number(row.window_seq) !== 1) continue; // mismo alcance que STANDARD hoy
    if (!cutoffByWeekday.has(row.weekday)) cutoffByWeekday.set(row.weekday, row.cutoff_time);
  }
  if (cutoffByWeekday.size === 0) return null;

  const purchase = purchaseAt instanceof Date ? purchaseAt : new Date(purchaseAt);
  const start = localParts(purchase, DEFAULT_TZ);
  const purchaseMinutes = start.hour * 60 + start.minute;

  for (let offset = 0; offset <= MAX_LOOKAHEAD_DAYS; offset++) {
    const candidate = addLocalDays(start, offset);
    const cutoffTime = cutoffByWeekday.get(candidate.weekday);
    if (cutoffTime === undefined) continue;
    if (offset === 0) {
      const cutoffMinutes = toMinutes(cutoffTime);
      if (cutoffMinutes === null || purchaseMinutes >= cutoffMinutes) continue;
    }
    const dateString = toDateString(candidate);
    if (!(await isOperatingDay(db, dateString))) continue;
    return { dateString, weekday: candidate.weekday, offset };
  }
  return null;
}

// External API 2.0 -- modelo Account. Duplicado a propósito de
// findAcceptanceDay (mismo criterio que ya usa este archivo para no tocar
// un camino probado en producción): único cambio real, account_cutoffs en
// vez de store_cutoffs. Devuelve el mismo shape { dateString, weekday,
// offset } -- offset===0 es "hoy, antes del corte" (SAME_DAY); offset>0 es
// el primer día, desde hoy, con cutoff activo para ese weekday Y operativo
// (NEXT_DAY). null si la Account nunca configuró ningún cutoff.
async function findAccountAcceptanceDay(db, accountId, purchaseAt) {
  const { rows: cutoffRows } = await db.query(
    `SELECT weekday, window_seq, cutoff_time, active FROM public.account_cutoffs WHERE account_id = $1`,
    [accountId]
  );
  const cutoffByWeekday = new Map();
  for (const row of cutoffRows) {
    if (!row.active) continue;
    if (Number(row.window_seq) !== 1) continue;
    if (!cutoffByWeekday.has(row.weekday)) cutoffByWeekday.set(row.weekday, row.cutoff_time);
  }
  if (cutoffByWeekday.size === 0) return null;

  const purchase = purchaseAt instanceof Date ? purchaseAt : new Date(purchaseAt);
  const start = localParts(purchase, DEFAULT_TZ);
  const purchaseMinutes = start.hour * 60 + start.minute;

  for (let offset = 0; offset <= MAX_LOOKAHEAD_DAYS; offset++) {
    const candidate = addLocalDays(start, offset);
    const cutoffTime = cutoffByWeekday.get(candidate.weekday);
    if (cutoffTime === undefined) continue;
    if (offset === 0) {
      const cutoffMinutes = toMinutes(cutoffTime);
      if (cutoffMinutes === null || purchaseMinutes >= cutoffMinutes) continue;
    }
    const dateString = toDateString(candidate);
    if (!(await isOperatingDay(db, dateString))) continue;
    return { dateString, weekday: candidate.weekday, offset };
  }
  return null;
}

// STANDARD = ENTREGA RÁPIDA (regla de negocio definitiva, aprobada por el
// usuario 2026-11-17): antes del cutoff de la Account -> SAME_DAY;
// después -> NEXT_DAY (próximo día operativo con cutoff configurado). Sin
// ninguna ventana de compromiso adicional -- el offset de
// findAccountAcceptanceDay ya ES el resultado, nunca una segunda fuente.
async function tryAutoCommitmentForAccount(db, { accountId, purchaseAt }) {
  const acceptance = await findAccountAcceptanceDay(db, accountId, purchaseAt);
  if (!acceptance) return null;
  const outcome = acceptance.offset === 0 ? "SAME_DAY" : "NEXT_DAY";
  return {
    available: true,
    kind: "delivery",
    outcome,
    promised_date: acceptance.dateString,
    promised_window_from: null,
    promised_window_to: null,
    deadline_at: null,
    rule_snapshot: { service_code: "STANDARD", outcome, weekday: acceptance.weekday, days_ahead: acceptance.offset, scope: "account" },
  };
}

// Fila activa de delivery_commitment_windows para (store, servicio, día de
// la fecha PROMETIDA de entrega) -- nunca el día de compra. Sin fila = sin
// compromiso calculable ese día (no se inventa un horario).
async function commitmentWindowFor(db, storeId, serviceId, weekday) {
  const { rows } = await db.query(
    `SELECT window_from, deliver_by FROM public.delivery_commitment_windows
      WHERE store_id = $1 AND service_id = $2 AND weekday = $3 AND active`,
    [storeId, serviceId, weekday]
  );
  return rows[0] ?? null;
}

// Fase 4: promesa de ENTREGA para SAME_DAY/NEXT_DAY. Reutiliza store_cutoffs
// (vía findAcceptanceDay, mismo significado de siempre: corte de aceptación)
// para decidir el "día de aceptación" del pedido -- SAME_DAY exige que ese
// día sea HOY (offset 0); si el corte de hoy ya pasó (o hoy no es día de
// colecta), SAME_DAY no está disponible y acá NUNCA se ofrece otra fecha en
// su lugar (eso lo decide, sin inventar nada, que delivery-options evalúe
// NEXT_DAY como una opción aparte, independiente). NEXT_DAY entrega el
// próximo día OPERATIVO después del día de aceptación (nextOperatingDay,
// calendario global) -- nunca "+24hs" fijas, exactamente la distinción que
// pidió el usuario.
//
// serviceId se necesita para resolver delivery_commitment_windows (por
// Store Y por servicio) -- lo trae el caller (ya resolvió el servicio del
// catálogo antes de llegar hasta acá).
async function computeCommitmentPromise(db, { serviceCode, storeId, purchaseAt, serviceId }) {
  if (!serviceId) {
    return { available: false, reason: `Servicio ${serviceCode} sin resolver -- no se puede buscar su ventana de entrega` };
  }
  const purchase = purchaseAt instanceof Date ? purchaseAt : new Date(purchaseAt);
  const acceptance = await findAcceptanceDay(db, storeId, purchase);
  if (!acceptance) {
    return { available: false, reason: "Esta Store no tiene horario de corte configurado" };
  }

  let deliveryDateParts, window;
  if (serviceCode === "SAME_DAY") {
    if (acceptance.offset !== 0) {
      return { available: false, reason: "Fuera de horario de corte para SAME_DAY -- el pedido se aceptaría otro día" };
    }
    deliveryDateParts = { dateString: acceptance.dateString, weekday: acceptance.weekday };
    window = await commitmentWindowFor(db, storeId, serviceId, deliveryDateParts.weekday);
  } else {
    // NEXT_DAY: el primer día, DESPUÉS del día de aceptación, que sea
    // operativo (calendario global) Y tenga ventana de entrega activa para
    // esta Store+servicio -- no el primer día operativo sin más, porque un
    // día operativo sin ventana configurada no es un día en el que Lynx
    // pueda comprometer una entrega. Acotado a MAX_LOOKAHEAD_DAYS, igual que
    // STANDARD.
    const [y, m, d] = acceptance.dateString.split("-").map(Number);
    const acceptanceLocal = { year: y, month: m, day: d };
    for (let offset = 1; offset <= MAX_LOOKAHEAD_DAYS; offset++) {
      const candidate = addLocalDays(acceptanceLocal, offset);
      const dateString = toDateString(candidate);
      if (!(await isOperatingDay(db, dateString))) continue;
      const candidateWindow = await commitmentWindowFor(db, storeId, serviceId, candidate.weekday);
      if (!candidateWindow) continue;
      deliveryDateParts = { dateString, weekday: candidate.weekday };
      window = candidateWindow;
      break;
    }
    if (!deliveryDateParts) {
      return { available: false, reason: `No se encontró un día con ventana de entrega configurada para NEXT_DAY en los próximos ${MAX_LOOKAHEAD_DAYS} días` };
    }
  }

  if (!window) {
    return { available: false, reason: `Esta Store no tiene ventana de entrega configurada para ${serviceCode} ese día` };
  }

  const [year, month, day] = deliveryDateParts.dateString.split("-").map(Number);
  const deliverByMinutes = toMinutes(window.deliver_by);
  const deadline = localToDate({ year, month, day, hour: Math.floor(deliverByMinutes / 60), minute: deliverByMinutes % 60 }, DEFAULT_TZ);

  return {
    available: true,
    promised_date: deliveryDateParts.dateString,
    promised_window_from: window.window_from ?? null,
    promised_window_to: null,
    deadline_at: deadline,
    rule_snapshot: {
      service_code: serviceCode, weekday: deliveryDateParts.weekday,
      acceptance_date: acceptance.dateString, deliver_by: window.deliver_by,
    },
  };
}

// Escribe SIEMPRE una fila (disponible o no) para que quede auditado que
// el motor fue invocado y por qué no pudo prometer, si fue el caso -- sin
// inventar una fecha en ningún escenario. ON CONFLICT DO NOTHING: delivery_
// id es PK, esto se llama una sola vez al crear, nunca a recalcular.
async function persistPromise(client, deliveryId, serviceId, computed) {
  const ruleSnapshot = computed.available ? computed.rule_snapshot : { available: false, reason: computed.reason };
  await client.query(
    `INSERT INTO public.delivery_promises
       (delivery_id, service_id, promised_date, promised_window_from, promised_window_to, deadline_at, source, rule_snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, 'lynx', $7)
     ON CONFLICT (delivery_id) DO NOTHING`,
    [
      deliveryId,
      serviceId,
      computed.available ? computed.promised_date : null,
      computed.available ? computed.promised_window_from : null,
      computed.available ? computed.promised_window_to : null,
      computed.available ? computed.deadline_at : null,
      JSON.stringify(ruleSnapshot),
    ]
  );
}

// Lee la promesa ya persistida de un Delivery (reintento idempotente: debe
// ver la MISMA promesa que la primera respuesta, nunca recalcularla de
// nuevo -- "nunca recalcular silenciosamente una promesa histórica").
// Devuelve null si el Delivery no tiene fila (p.ej. Deliveries de antes de
// esta fase) -- el caller decide qué mostrar en ese caso.
async function getPersistedPromise(db, deliveryId) {
  // promised_date::text: el driver de pg parsea un DATE como un Date de JS
  // en medianoche LOCAL -- al serializarlo (JSON.stringify en la respuesta
  // HTTP) sale un timestamp completo dependiente de la TZ del proceso, no
  // la fecha plana "YYYY-MM-DD" que calculó computePromise(). Se pide el
  // texto crudo directamente, sin pasar por el parser de tipos de pg.
  const { rows } = await db.query(
    `SELECT dp.promised_date::text AS promised_date, dp.promised_window_from, dp.promised_window_to,
            dp.deadline_at, dp.rule_snapshot, ds.code AS service_code
       FROM public.delivery_promises dp
       JOIN public.delivery_services ds ON ds.id = dp.service_id
      WHERE dp.delivery_id = $1`,
    [deliveryId]
  );
  if (!rows.length) return null;
  const row = rows[0];
  if (row.promised_date) {
    return {
      available: true,
      service_code: row.service_code,
      promised_date: row.promised_date,
      promised_window_from: row.promised_window_from,
      promised_window_to: row.promised_window_to,
      deadline_at: row.deadline_at,
      outcome: row.rule_snapshot?.outcome ?? null,
    };
  }
  return { available: false, service_code: row.service_code, reason: row.rule_snapshot?.reason ?? null };
}

// Fase 7.3 (certificación de contrato, normalización de GET /deliveries):
// misma lectura que getPersistedPromise(), pero para N Deliveries en una
// sola query -- evita repetir el round-trip por cada fila de un listado
// (ver auditoría de performance, sección 11).
async function getPersistedPromisesBulk(db, deliveryIds) {
  const map = new Map();
  if (!deliveryIds?.length) return map;
  const { rows } = await db.query(
    `SELECT dp.delivery_id, dp.promised_date::text AS promised_date, dp.promised_window_from,
            dp.promised_window_to, dp.deadline_at, dp.rule_snapshot, ds.code AS service_code
       FROM public.delivery_promises dp
       JOIN public.delivery_services ds ON ds.id = dp.service_id
      WHERE dp.delivery_id = ANY($1::bigint[])`,
    [deliveryIds]
  );
  for (const row of rows) {
    map.set(
      row.delivery_id,
      row.promised_date
        ? {
            available: true, service_code: row.service_code, promised_date: row.promised_date,
            promised_window_from: row.promised_window_from, promised_window_to: row.promised_window_to,
            deadline_at: row.deadline_at, outcome: row.rule_snapshot?.outcome ?? null,
          }
        : { available: false, service_code: row.service_code, reason: row.rule_snapshot?.reason ?? null }
    );
  }
  return map;
}

// Fase 2, ajuste del usuario: distinguir explícitamente "fecha estimada de
// RETIRO" de "fecha comprometida de ENTREGA" en el contrato público --
// `promised_date` (Fase 1) es, para STANDARD, exclusivamente una fecha de
// retiro, y presentarla sin aclarar eso se puede leer como una promesa de
// entrega que Lynx no puede garantizar. No se renombra ni se quita ningún
// campo de Fase 1 (ya en producción, con sus propios tests) -- se agregan
// `pickup`/`delivery_commitment` explícitos al mismo objeto. Punto único
// de armado, reutilizado por POST /deliveries y por delivery-options
// (Fase 2) para que los dos devuelvan exactamente el mismo shape.
//
// `result` acepta tanto lo que devuelve computePromise() como lo que
// devuelve getPersistedPromise() -- ambos ya tienen available/promised_*/
// deadline_at/reason con los mismos nombres.
function toPublicPromiseJson(serviceCode, result) {
  if (!result.available) {
    return { available: false, service_code: serviceCode, reason: result.reason, outcome: null, pickup: null, delivery_commitment: null };
  }
  // Fase 3: TURBO es el primer servicio con una ventana de ENTREGA real --
  // promiseKindFor() decide, por service_code, si este resultado llena
  // `pickup` (STANDARD, cualquier servicio futuro no listado) o
  // `delivery_commitment` (TURBO). Mismos 4 campos promised_*/deadline_at
  // de siempre debajo, sin cambios -- esto solo agrega claridad arriba.
  // Fase 8: `result.kind` (si viene seteado por tryAutoCommitment) manda
  // por sobre promiseKindFor -- una promesa de STANDARD puede resolver
  // como "delivery" (SAME_DAY/NEXT_DAY automático) o como "pickup" (sin
  // ventana configurada, el comportamiento histórico), según lo que
  // devolvió computePromise para ESTE Delivery puntual, nunca según el
  // service_code solo.
  const kind = result.kind ?? promiseKindFor(serviceCode);
  return {
    available: true,
    service_code: serviceCode,
    // Fase 8: solo tiene valor para la promesa automática de Entrega
    // Rápida (SAME_DAY|NEXT_DAY) -- null para TURBO y para el retiro
    // histórico de STANDARD, que nunca fueron "un resultado" entre dos
    // opciones.
    outcome: result.outcome ?? null,
    pickup: kind === "pickup" ? { estimated_date: result.promised_date } : null,
    delivery_commitment: kind === "delivery"
      ? { date: result.promised_date, window_from: result.promised_window_from, window_to: result.promised_window_to, deadline_at: result.deadline_at }
      : null,
    promised_date: result.promised_date,
    promised_window_from: result.promised_window_from,
    promised_window_to: result.promised_window_to,
    deadline_at: result.deadline_at,
  };
}

module.exports = { computePromise, persistPromise, getPersistedPromise, getPersistedPromisesBulk, toPublicPromiseJson, isTurboWindowStillOpen, tryAutoCommitment, tryAutoCommitmentForAccount };
