// Baúl del chofer (Current). Dos saldos separados, nunca mezclados:
//
//  · plata: cobranzas de envíos que el chofer ENTREGÓ en un recorrido de Lynx
//    y todavía no rindió (efectivo) o nadie verificó (transferencia);
//  · paquetes: lo que tiene en su poder sin entregar (NOT_DELIVERED) y lo que
//    trae de vuelta de una entrega (cambio, recupero, «va y vuelve»).
//
// Lo saca un picker, cada cosa por separado (baul_movements: quién, cuándo,
// qué). Un error se anula con motivo, nunca se borra. La diferencia de
// efectivo queda registrada sin generar deuda, y nada de esto toca las
// liquidaciones de Legacy ni descuenta nada solo (Nico, 16/17/18 y 21-oct).
//
// Recibe un `db` con .query() (pool o client en transacción).

const ops = require("../delivery/opsService");
const recv = require("../warehouse/receiveService");
const { attemptedSql } = require("../delivery/attempt");
const { HttpError, parseDay } = require("../../utils/http");
const { AR_TZ } = require("../utils/argentina");

class BaulError extends HttpError {
  constructor(message, statusCode = 409, details = {}) {
    super(message, statusCode, details);
  }
}

const PAYMENT_METHODS = ["CASH", "TRANSFER"];
// No entregado: REENTREGA vuelve a salir; DEVOLUCION y CANCELACION vuelven a la tienda.
const CLOSURES_NOT_DELIVERED = ["REENTREGA", "DEVOLUCION", "CANCELACION"];
// Entregado y trae algo de vuelta (los mismos tipos que la logística inversa).
const CLOSURES_DELIVERED = ["CAMBIO", "RECUPERO", "VA_Y_VUELVE", "OTRO"];
const CLOSURES_DELIVERED_SQL = CLOSURES_DELIVERED.map((c) => `'${c}'`).join(",");
const TO_STORE = new Set(["DEVOLUCION", "CANCELACION"]);

const blank = (v) => v === undefined || v === null || v === "";
const money = (v) => Math.round(Number(v) * 100) / 100;
// Los importes son NUMERIC(12,2) y llegan como float (::float, así los lee el
// panel). Cada uno se lleva a centavos enteros antes de sumar: la suma es
// exacta sin importar cuántas filas haya, y el total vuelve a pesos al final.
const sumMoney = (list, field = "expected_amount") =>
  list.reduce((acc, r) => acc + Math.round(Number(r[field] || 0) * 100), 0) / 100;
// Tope de un importe (cobrado o recibido). La columna es NUMERIC(12,2): sin
// tope, un número de más rompía el insert con un 500 (y en recordOutcome se
// perdía el resultado de la entrega). Cien millones sobra para una cobranza.
const MAX_AMOUNT = 100000000;
const tooBig = (n) => n > MAX_AMOUNT;
// Un importe llega como número JSON, nunca como texto (el panel y la app
// mandan números).
const isAmount = (v) => typeof v === "number" && Number.isFinite(v);

// Depósito de lo que se rinde: routes.warehouse_id o, en los recorridos que
// no lo tienen (armados por escaneo, desde una estantería que no es de un
// CROSSDOCK, los viejos), el depósito de donde salió el paquete
// (route_stop_deliveries.load_warehouse_id: un recorrido por escaneo puede
// retirar de varios depósitos) y, si tampoco, el depósito por defecto --
// mismo criterio que shelfService.defaultWarehouseId(): el primero activo.
// Las consultas que lo usan tienen el recorrido como `r` y la fila de
// route_stop_deliveries como `rsd` (en parcelsPending, la del «no entregado»).
const ROUTE_WAREHOUSE =
  `COALESCE(r.warehouse_id, rsd.load_warehouse_id, (SELECT w0.id FROM public.warehouses w0 WHERE w0.active ORDER BY w0.id LIMIT 1))`;

// La cobranza de un envío es la ÚLTIMA fila de delivery_financials. La usan
// el Baúl y la parada que ve el chofer (routeService.getStop); la cubre
// idx_delivery_financials_delivery. `deliveryId` = expresión SQL del envío.
const lastFinancials = (deliveryId) =>
  `LEFT JOIN LATERAL (SELECT f.importe_cobranza FROM public.delivery_financials f
                           WHERE f.delivery_id = ${deliveryId} ORDER BY f.id DESC LIMIT 1) df ON TRUE`;

/* =========================
   Declaración del chofer al cerrar una entrega
   ========================= */

// Valida lo que el chofer declara junto con el resultado de una entrega.
// Todo es opcional (la app todavía no lo manda): sin nada, devuelve null.
function normalizeDeclaration(outcome, input) {
  const src = input ?? {};
  const out = { payment_method: null, collected_amount: null, closure: null, return_item: null };
  if (!blank(src.payment_method)) {
    const m = String(src.payment_method).toUpperCase();
    if (!PAYMENT_METHODS.includes(m)) throw new BaulError(`medio de pago inválido: ${src.payment_method} (CASH o TRANSFER)`, 400);
    if (outcome !== "DELIVERED") throw new BaulError("el medio de pago se declara solo en un envío entregado", 400);
    out.payment_method = m;
  }
  if (!blank(src.collected_amount)) {
    // Solo un número: un texto como "1.500" (mil quinientos con punto de
    // miles) Number() lo leía 1,5.
    const n = src.collected_amount;
    if (!isAmount(n) || n < 0) throw new BaulError("collected_amount debe ser un número mayor o igual a 0", 400);
    if (tooBig(n)) throw new BaulError(`collected_amount fuera de rango (máximo ${MAX_AMOUNT})`, 400);
    if (outcome !== "DELIVERED") throw new BaulError("el importe cobrado se declara solo en un envío entregado", 400);
    out.collected_amount = money(n);
  }
  if (!blank(src.closure)) {
    const c = String(src.closure).toUpperCase();
    const allowed = outcome === "DELIVERED" ? CLOSURES_DELIVERED : CLOSURES_NOT_DELIVERED;
    if (!allowed.includes(c)) throw new BaulError(`cierre ${src.closure} inválido para un envío ${outcome === "DELIVERED" ? "entregado" : "no entregado"} (${allowed.join(", ")})`, 400);
    out.closure = c;
  }
  if (!blank(src.return_item)) out.return_item = String(src.return_item).trim().slice(0, 500) || null;
  if (CLOSURES_DELIVERED.includes(out.closure) && !out.return_item) {
    throw new BaulError("hay que decir qué trae de vuelta", 400);
  }
  if (out.return_item && !CLOSURES_DELIVERED.includes(out.closure)) {
    throw new BaulError(`«qué trae de vuelta» va con un cierre ${CLOSURES_DELIVERED.join(", ")}`, 400);
  }
  return Object.values(out).some((v) => v !== null) ? out : null;
}

// Guarda la declaración en la fila de la parada. Un cierre que vuelve a la
// tienda marca el destino del envío para que no salga de nuevo a reparto.
async function saveDeclaration(db, stopId, deliveryId, decl) {
  await db.query(
    `UPDATE public.route_stop_deliveries
        SET payment_method = $3, collected_amount = $4, closure = $5, return_item = $6
      WHERE route_stop_id = $1 AND delivery_id = $2`,
    [stopId, deliveryId, decl.payment_method, decl.collected_amount, decl.closure, decl.return_item]
  );
  if (TO_STORE.has(decl.closure)) {
    await db.query(`UPDATE public.delivery_status SET return_destination = 'TIENDA' WHERE delivery_id = $1`, [deliveryId]);
  }
}

/* =========================
   Configuración
   ========================= */

// start_at es TIMESTAMP sin zona, como todas las horas que compara (las
// pone NOW() en la zona de la sesión de Postgres). El día que elige el admin
// empieza a las 0 h de Buenos Aires, pasado a esa misma zona; con la sesión
// en hora argentina es el mismo valor de siempre. `start_at_day` es ese día
// como AAAA-MM-DD, para que el panel no tenga que leerlo como Date.
const dayStart = (param) => `((${param})::date::timestamp AT TIME ZONE '${AR_TZ}')::timestamp`;
const START_AT_DAY = `to_char(start_at::timestamptz AT TIME ZONE '${AR_TZ}', 'YYYY-MM-DD') AS start_at_day`;

async function getConfig(db) {
  const { rows } = await db.query(`SELECT start_at, ${START_AT_DAY}, updated_by, updated_at FROM public.baul_config WHERE id = 1`);
  return rows[0] ?? { start_at: null, start_at_day: null, updated_by: null, updated_at: null };
}

// AAAA-MM-DD y una fecha que exista: 2026-02-30 pasaba el formato y rompía
// con un 500 en el ::date de la base (parseDay: ida y vuelta por Date en UTC).
const validDay = (startAt) => {
  if (!parseDay(startAt)) throw new BaulError("start_at debe ser una fecha AAAA-MM-DD", 400);
};

// Lo que sigue sin rendir y quedaría afuera del Baúl si la fecha de inicio
// pasa a `startAt` (solo cuenta al mover la fecha hacia adelante). El panel
// lo muestra antes de confirmar: correr la fecha esconde cosas pendientes.
// Las mismas consultas del Baúl, acotadas en la base a lo anterior a la
// fecha nueva (`before`): no trae todo lo pendiente para contar en JS.
async function startAtPreview(db, startAt) {
  validDay(startAt);
  const current = await startOf(db);
  const { rows } = await db.query(`SELECT ${dayStart("$1")} AS next`, [startAt]);
  const next = rows[0].next;
  if (!(next > current)) return { cash: 0, cash_amount: 0, parcels: 0, items: 0 };
  const range = { startAt: current, before: next };
  const [cash, parcels, items] = await Promise.all([cashPending(db, range), parcelsPending(db, range), itemsPending(db, range)]);
  return { cash: cash.length, cash_amount: sumMoney(cash), parcels: parcels.length, items: items.length };
}

async function setStartAt(db, startAt, { actor = null } = {}) {
  validDay(startAt);
  const leftOut = await startAtPreview(db, startAt);
  const { rows } = await db.query(
    `INSERT INTO public.baul_config (id, start_at, updated_by, updated_at) VALUES (1, ${dayStart("$1")}, $2, NOW())
     ON CONFLICT (id) DO UPDATE SET start_at = EXCLUDED.start_at, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING start_at, ${START_AT_DAY}, updated_by, updated_at`,
    [startAt, actor]
  );
  return { ...rows[0], left_out: leftOut };
}

const startOf = async (db) => (await getConfig(db)).start_at ?? new Date(0);
const startInfo = async (db) => {
  const c = await getConfig(db);
  return { startAt: c.start_at ?? new Date(0), startAtDay: c.start_at_day ?? null };
};

/* =========================
   Lo que tiene cada chofer
   ========================= */

// Quién cerró la entrega cuando no fue el chofer (opsService.reconcileFromProvider).
const PROVIDER_CLOSERS = ["mercadolibre", "lightdata"];
const PROVIDER_CLOSERS_SQL = PROVIDER_CLOSERS.map((c) => `'${c}'`).join(",");

// Cobranzas de envíos entregados en un recorrido suyo que no se rindieron.
// Lo esperado es siempre la cobranza del envío; lo que declaró el chofer va
// aparte (declared_amount) para que la diferencia se vea, y una declaración
// en 0 no saca la cobranza del Baúl. Una sola fila por envío: si quedó más de
// una parada DELIVERED (p. ej. una de un recorrido cancelado), cuenta la más
// reciente. `warehouseId` limita a los recorridos de ese depósito; `before`,
// a lo entregado antes de esa hora (startAtPreview).
// `provider_closed`: la entrega la cerró Mercado Libre o LightData, no el
// chofer; si además no declaró nada, lo puede declarar después (recordOutcome).
async function cashPending(db, { driverId = null, rsdIds = null, deliveryId = null, startAt, before = null, lock = false, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT rsd.id::int AS rsd_id, rsd.delivery_id::int AS delivery_id, r.driver_id::int AS driver_id, r.id::int AS route_id,
            rsd.route_stop_id::int AS route_stop_id, ${ROUTE_WAREHOUSE}::int AS warehouse_id,
            rsd.outcome_at, rsd.outcome_by, COALESCE(rsd.outcome_by IN (${PROVIDER_CLOSERS_SQL}), false) AS provider_closed,
            d.tracking, d.lynx_code, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver,
            df.importe_cobranza::float AS importe_cobranza,
            COALESCE(df.importe_cobranza, 0)::float AS expected_amount,
            rsd.collected_amount::float AS declared_amount,
            (rsd.collected_amount - COALESCE(df.importe_cobranza, 0))::float AS declared_difference,
            rsd.payment_method AS declared_method
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
       ${lastFinancials("rsd.delivery_id")}
      WHERE rsd.outcome = 'DELIVERED' AND r.driver_id IS NOT NULL
        AND (COALESCE(df.importe_cobranza, 0) > 0 OR COALESCE(rsd.collected_amount, 0) > 0)
        AND NOT EXISTS (SELECT 1 FROM public.route_stop_deliveries n
                         WHERE n.delivery_id = rsd.delivery_id AND n.outcome = 'DELIVERED' AND n.id <> rsd.id
                           AND (COALESCE(n.outcome_at, 'epoch'), n.id) > (COALESCE(rsd.outcome_at, 'epoch'), rsd.id))
        AND rsd.outcome_at >= $1
        AND ($2::bigint IS NULL OR r.driver_id = $2)
        AND ($3::bigint[] IS NULL OR rsd.id = ANY($3::bigint[]))
        AND ($4::int IS NULL OR ${ROUTE_WAREHOUSE} = $4::int)
        AND ($5::timestamp IS NULL OR rsd.outcome_at < $5)
        AND ($6::bigint IS NULL OR rsd.delivery_id = $6)
        AND NOT EXISTS (SELECT 1 FROM public.baul_movements m
                         WHERE m.delivery_id = rsd.delivery_id AND m.kind IN ('CASH','TRANSFER') AND m.voided_at IS NULL)
      ORDER BY rsd.outcome_at, rsd.id
      ${lock ? "FOR UPDATE OF rsd" : ""}`,
    [startAt, driverId, rsdIds, warehouseId, before, deliveryId]
  );
  return rows;
}

// Paquetes que el chofer tiene sin entregar: envíos NOT_DELIVERED cuyo último
// «no entregado» fue en un recorrido suyo (también un recorrido cancelado con
// la carga arriba). Dejan el Baúl cuando un picker los recibe o cuando salen
// de nuevo en otro recorrido. Cuenta el último «no entregado» CON recorrido:
// uno posterior sin recorrido no hace desaparecer el paquete. El depósito es
// el del recorrido de ese evento (ROUTE_WAREHOUSE con la parada del evento).
// Más los cancelados que siguen con el chofer (cancelledInCustody). Cada
// paquete trae `kind` (NOT_DELIVERED | CANCELLED) y `attempted`: si hubo un
// intento de entrega fallido o solo quedó con el chofer (delivery/attempt.js).
async function parcelsPending(db, opts = {}) {
  const notDelivered = await notDeliveredPending(db, opts);
  const cancelled = await cancelledInCustody(db, opts);
  return [...notDelivered, ...cancelled].sort((a, b) => new Date(a.since) - new Date(b.since) || a.delivery_id - b.delivery_id);
}

async function notDeliveredPending(db, { driverId = null, deliveryId = null, startAt, before = null, lock = false, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT ds.delivery_id::int AS delivery_id, d.tracking, d.lynx_code, d.nombre_fantasia AS store,
            d.nombre_destinatario AS receiver, d.direccion, ev.route_id::int AS route_id, r.driver_id::int AS driver_id,
            ${ROUTE_WAREHOUSE}::int AS warehouse_id, ev.at AS since, ds.return_destination, rsd.id::int AS rsd_id, rsd.outcome,
            rsd.closure AS declared_closure, rsd.notes AS driver_notes,
            'NOT_DELIVERED' AS kind, ${attemptedSql("ds.delivery_id", "ds.status_ml")} AS attempted
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
       JOIN LATERAL (SELECT e.route_id, e.route_stop_id, e.at FROM public.delivery_ops_events e
                      WHERE e.delivery_id = ds.delivery_id AND e.to_status = 'NOT_DELIVERED' AND e.route_id IS NOT NULL
                      ORDER BY e.id DESC LIMIT 1) ev ON TRUE
       JOIN public.routes r ON r.id = ev.route_id
       LEFT JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = ev.route_stop_id AND rsd.delivery_id = ds.delivery_id
      WHERE ds.ops_status = 'NOT_DELIVERED' AND r.driver_id IS NOT NULL AND ev.at >= $1
        AND ($2::bigint IS NULL OR r.driver_id = $2)
        AND ($3::bigint IS NULL OR ds.delivery_id = $3)
        AND ($4::int IS NULL OR ${ROUTE_WAREHOUSE} = $4::int)
        AND ($5::timestamp IS NULL OR ev.at < $5)
      ORDER BY ev.at, ds.delivery_id
      ${lock ? "FOR UPDATE OF ds" : ""}`,
    [startAt, driverId, deliveryId, warehouseId, before]
  );
  return rows;
}

// Cancelados que siguen físicamente con el chofer (D4): CANCELLED cuya última
// evidencia de tenencia es de un chofer y es ANTERIOR a la cancelación, sin
// recepción en un depósito ni movimiento PARCEL después. Evidencia de tenencia:
// un «no entregado» en un recorrido suyo, o una fila de reparto RETIRADA
// (loaded_at) y sin resultado en un recorrido suyo que no es Turbo. Asignado
// sin retirar no es tenencia: no entra. El depósito es el de esa evidencia.
async function cancelledInCustody(db, { driverId = null, deliveryId = null, startAt, before = null, lock = false, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT ds.delivery_id::int AS delivery_id, d.tracking, d.lynx_code, d.nombre_fantasia AS store,
            d.nombre_destinatario AS receiver, d.direccion, ev.route_id::int AS route_id, r.driver_id::int AS driver_id,
            ${ROUTE_WAREHOUSE}::int AS warehouse_id, ev.at AS since, ds.return_destination, rsd.id::int AS rsd_id, rsd.outcome,
            rsd.closure AS declared_closure, rsd.notes AS driver_notes,
            'CANCELLED' AS kind, ${attemptedSql("ds.delivery_id", "ds.status_ml")} AS attempted, canc.at AS cancelled_at
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
       JOIN LATERAL (
         SELECT t.route_id, t.route_stop_id, t.at FROM (
           SELECT e.route_id, e.route_stop_id, e.at FROM public.delivery_ops_events e
            WHERE e.delivery_id = ds.delivery_id AND e.to_status = 'NOT_DELIVERED' AND e.route_id IS NOT NULL
           UNION ALL
           SELECT xs.route_id, x.route_stop_id, x.loaded_at FROM public.route_stop_deliveries x
             JOIN public.route_stops xs ON xs.id = x.route_stop_id
             JOIN public.routes xr ON xr.id = xs.route_id
            WHERE x.delivery_id = ds.delivery_id AND xs.type = 'DELIVERY' AND xr.type <> 'TURBO'
              AND x.loaded_at IS NOT NULL AND x.outcome IS NULL
         ) t ORDER BY t.at DESC LIMIT 1) ev ON TRUE
       JOIN public.routes r ON r.id = ev.route_id
       JOIN LATERAL (SELECT e.at FROM public.delivery_ops_events e
                      WHERE e.delivery_id = ds.delivery_id AND e.to_status = 'CANCELLED'
                      ORDER BY e.id DESC LIMIT 1) canc ON TRUE
       LEFT JOIN public.route_stop_deliveries rsd ON rsd.route_stop_id = ev.route_stop_id AND rsd.delivery_id = ds.delivery_id
      WHERE ds.ops_status = 'CANCELLED' AND r.driver_id IS NOT NULL AND canc.at > ev.at AND ev.at >= $1
        AND NOT EXISTS (SELECT 1 FROM public.delivery_ops_events w
                         WHERE w.delivery_id = ds.delivery_id AND w.to_status IN ('ARRIVED_WAREHOUSE','SHELVED') AND w.at > ev.at)
        AND NOT EXISTS (SELECT 1 FROM public.baul_movements m
                         WHERE m.delivery_id = ds.delivery_id AND m.kind = 'PARCEL' AND m.voided_at IS NULL AND m.created_at > ev.at)
        AND ($2::bigint IS NULL OR r.driver_id = $2)
        AND ($3::bigint IS NULL OR ds.delivery_id = $3)
        AND ($4::int IS NULL OR ${ROUTE_WAREHOUSE} = $4::int)
        AND ($5::timestamp IS NULL OR ev.at < $5)
      ORDER BY ev.at, ds.delivery_id
      ${lock ? "FOR UPDATE OF ds" : ""}`,
    [startAt, driverId, deliveryId, warehouseId, before]
  );
  return rows;
}

// Lo que trae de vuelta de una entrega (cambio, recupero, «va y vuelve») y
// todavía no se recibió.
async function itemsPending(db, { driverId = null, deliveryId = null, startAt, before = null, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT rsd.id::int AS rsd_id, rsd.delivery_id::int AS delivery_id, r.driver_id::int AS driver_id, r.id::int AS route_id,
            ${ROUTE_WAREHOUSE}::int AS warehouse_id,
            rsd.outcome_at, rsd.closure, rsd.return_item, d.tracking, d.lynx_code,
            d.nombre_fantasia AS store, d.nombre_destinatario AS receiver
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
      WHERE rsd.outcome = 'DELIVERED' AND rsd.closure IN (${CLOSURES_DELIVERED_SQL})
        AND r.driver_id IS NOT NULL AND rsd.outcome_at >= $1
        AND ($2::bigint IS NULL OR r.driver_id = $2)
        AND ($3::int IS NULL OR ${ROUTE_WAREHOUSE} = $3::int)
        AND ($4::timestamp IS NULL OR rsd.outcome_at < $4)
        AND ($5::bigint IS NULL OR rsd.delivery_id = $5)
        AND NOT EXISTS (SELECT 1 FROM public.baul_movements m
                         WHERE m.route_stop_delivery_id = rsd.id AND m.kind = 'ITEM' AND m.voided_at IS NULL)
      ORDER BY rsd.outcome_at, rsd.id`,
    [startAt, driverId, warehouseId, before, deliveryId]
  );
  return rows;
}

// Logística inversa pedida por coordinación, entregada y sin que el chofer
// declare haberla retirado ni el picker la haya recibido. No suma al Baúl (no
// hay custodia declarada): es para verificar con el chofer. Sale de la lista
// cuando el picker recibe el ITEM o coordinación quita la solicitud.
// `outcome_by` distingue «no lo declaró» de «la entrega la cerró ML o LightData».
async function reverseToVerify(db, { driverId = null, deliveryId = null, startAt, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT rsd.id::int AS rsd_id, d.id::int AS delivery_id, r.driver_id::int AS driver_id, r.id::int AS route_id,
            ${ROUTE_WAREHOUSE}::int AS warehouse_id, rsd.outcome_at, rsd.outcome_by, rsd.closure,
            d.reverse_kind, d.reverse_note, d.reverse_by, d.reverse_at, d.tracking, d.lynx_code,
            d.nombre_fantasia AS store, d.nombre_destinatario AS receiver
       FROM public.deliveries d
       JOIN LATERAL (SELECT x.* FROM public.route_stop_deliveries x
                      WHERE x.delivery_id = d.id AND x.outcome = 'DELIVERED'
                      ORDER BY x.outcome_at DESC NULLS LAST, x.id DESC LIMIT 1) rsd ON TRUE
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE d.reverse_kind IS NOT NULL AND r.driver_id IS NOT NULL
        AND (rsd.closure IS NULL OR rsd.closure NOT IN (${CLOSURES_DELIVERED_SQL}))
        AND rsd.outcome_at >= $1
        AND ($2::bigint IS NULL OR r.driver_id = $2)
        AND ($3::int IS NULL OR ${ROUTE_WAREHOUSE} = $3::int)
        AND ($4::bigint IS NULL OR d.id = $4)
        AND NOT EXISTS (SELECT 1 FROM public.baul_movements m
                         WHERE m.delivery_id = d.id AND m.kind = 'ITEM' AND m.voided_at IS NULL)
      ORDER BY rsd.outcome_at, rsd.id`,
    [startAt, driverId, warehouseId, deliveryId]
  );
  return rows;
}

async function driverInfo(db, driverId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS id, u.username, u.first_name, u.last_name
       FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.id = $1`,
    [driverId]
  );
  return rows[0] ?? null;
}

// Pendiente de rendir. Los tres importes nunca se mezclan: esperado (la
// cobranza del envío), declarado (lo que dijo el chofer) y recibido (solo
// existe en un movimiento ya rendido: ver settledTotals). cash_amount y
// transfer_amount son lo ESPERADO, como siempre (la APK instalada los lee).
// «Sin declarar» = sin importe declarado (declarar $0 sí es declarar).
function totals(cash, parcels, items) {
  const sum = (list) => sumMoney(list);
  const declared = (list) => sumMoney(list.filter((r) => r.declared_amount != null), "declared_amount");
  const undeclared = (list) => list.filter((r) => r.declared_amount == null).length;
  const transfers = cash.filter((r) => r.declared_method === "TRANSFER");
  const rest = cash.filter((r) => r.declared_method !== "TRANSFER");
  return {
    cash_count: rest.length, cash_amount: sum(rest),
    transfer_count: transfers.length, transfer_amount: sum(transfers),
    expected_amount: sum(cash), declared_amount: declared(cash), undeclared_count: undeclared(cash),
    difference_count: cash.filter((r) => r.declared_amount != null && Math.abs(r.declared_difference) >= 0.005).length,
    cash_expected_amount: sum(rest), cash_declared_amount: declared(rest), cash_undeclared_count: undeclared(rest),
    transfer_expected_amount: sum(transfers), transfer_declared_amount: declared(transfers),
    parcels: parcels.length, items: items.length,
  };
}

// Lo ya rendido entre los movimientos listados (sin los anulados).
function settledTotals(moves) {
  const money = moves.filter((m) => (m.kind === "CASH" || m.kind === "TRANSFER") && !m.voided_at);
  return {
    count: money.length,
    expected_amount: sumMoney(money, "expected_amount"),
    received_amount: sumMoney(money, "received_amount"),
    difference: sumMoney(money, "difference"),
    with_difference: money.filter((m) => Math.abs(m.difference) >= 0.005).length,
  };
}

// Un renglón por chofer que tiene algo en el Baúl (de los recorridos de
// `warehouseId`, o de todos si es null).
async function summary(db, { warehouseId = null } = {}) {
  const { startAt, startAtDay } = await startInfo(db);
  const [cash, parcels, items, verify] = await Promise.all([
    cashPending(db, { startAt, warehouseId }), parcelsPending(db, { startAt, warehouseId }), itemsPending(db, { startAt, warehouseId }),
    reverseToVerify(db, { startAt, warehouseId }),
  ]);
  const ids = [...new Set([...cash, ...parcels, ...items, ...verify].map((r) => r.driver_id))];
  if (!ids.length) return { start_at: startAt, start_at_day: startAtDay, drivers: [] };
  const { rows: names } = await db.query(
    `SELECT d.id::int AS id, u.username, u.first_name, u.last_name
       FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.id = ANY($1::bigint[])`,
    [ids]
  );
  const of = (list, id) => list.filter((r) => r.driver_id === id);
  const drivers = names.map((n) => ({ ...n, ...totals(of(cash, n.id), of(parcels, n.id), of(items, n.id)), to_verify: of(verify, n.id).length }))
    .sort((a, b) => (b.cash_amount + b.transfer_amount) - (a.cash_amount + a.transfer_amount) || b.parcels - a.parcels);
  return { start_at: startAt, start_at_day: startAtDay, drivers };
}

async function movements(db, driverId, { days = 60, limit = 200, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT m.id::int AS id, m.kind, m.delivery_id::int AS delivery_id, m.route_stop_delivery_id::int AS rsd_id,
            m.expected_amount::float AS expected_amount, m.received_amount::float AS received_amount,
            (m.received_amount - m.expected_amount)::float AS difference,
            x.collected_amount::float AS declared_amount, x.payment_method AS declared_method,
            m.closure, m.notes, m.warehouse_id::int AS warehouse_id, w.name AS warehouse_name,
            m.created_by, m.created_at, m.voided_at, m.voided_by, m.void_reason, d.tracking, d.lynx_code
       FROM public.baul_movements m
       JOIN public.deliveries d ON d.id = m.delivery_id
       LEFT JOIN public.warehouses w ON w.id = m.warehouse_id
       LEFT JOIN public.route_stop_deliveries x ON x.id = m.route_stop_delivery_id AND m.kind IN ('CASH','TRANSFER')
      WHERE m.driver_id = $1 AND m.created_at >= NOW() - make_interval(days => $2)
        AND ($4::int IS NULL OR m.warehouse_id = $4::int)
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $3`,
    [driverId, days, limit, warehouseId]
  );
  return rows;
}

// Entregas recientes del chofer, para registrar algo que trajo de vuelta y
// que no declaró al cerrar (la app todavía no lo pregunta).
async function recentDeliveries(db, driverId, { days = 7, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT rsd.id::int AS rsd_id, rsd.delivery_id::int AS delivery_id, rsd.outcome_at, d.tracking, d.lynx_code,
            d.nombre_fantasia AS store, d.nombre_destinatario AS receiver
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
      WHERE r.driver_id = $1 AND rsd.outcome = 'DELIVERED' AND rsd.outcome_at >= NOW() - make_interval(days => $2)
        AND ($3::int IS NULL OR ${ROUTE_WAREHOUSE} = $3::int)
        AND NOT EXISTS (SELECT 1 FROM public.baul_movements m
                         WHERE m.route_stop_delivery_id = rsd.id AND m.kind = 'ITEM' AND m.voided_at IS NULL)
      ORDER BY rsd.outcome_at DESC LIMIT 100`,
    [driverId, days, warehouseId]
  );
  return rows;
}

async function driverDetail(db, driverId, { warehouseId = null } = {}) {
  const driver = await driverInfo(db, driverId);
  if (!driver) throw new BaulError("chofer inexistente", 404);
  const { startAt, startAtDay } = await startInfo(db);
  const [cash, parcels, items, toVerify, moves, recent] = await Promise.all([
    cashPending(db, { driverId, startAt, warehouseId }), parcelsPending(db, { driverId, startAt, warehouseId }),
    itemsPending(db, { driverId, startAt, warehouseId }), reverseToVerify(db, { driverId, startAt, warehouseId }),
    movements(db, driverId, { warehouseId }), recentDeliveries(db, driverId, { warehouseId }),
  ]);
  return {
    start_at: startAt, start_at_day: startAtDay, driver, totals: totals(cash, parcels, items), settled: settledTotals(moves),
    cash, parcels, items, to_verify: toVerify, movements: moves, recent_deliveries: recent,
  };
}

const pesosText = (n) => `$${Number(n).toLocaleString("es-AR", { maximumFractionDigits: 2 })}`;
const fullName = (d) => (d ? [d.first_name, d.last_name].filter(Boolean).join(" ") || d.username : null);

// Qué tiene pendiente un envío en el Baúl, al escanear su etiqueta original:
// cobranza, paquete, algo que trae de vuelta o un retorno a verificar, de
// cualquier chofer. Devuelve solo lo de los recorridos de `warehouseId` (el
// depósito de quien consulta; null = todos). De otro depósito dice que existe
// y nada más: ni chofer ni importes. Solo lectura.
async function lookup(db, deliveryId, { warehouseId = null } = {}) {
  const { rows: [delivery] } = await db.query(
    `SELECT d.id::int AS id, d.tracking, d.lynx_code, d.nombre_fantasia AS store, d.nombre_destinatario AS receiver, ds.ops_status
       FROM public.deliveries d LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`,
    [deliveryId]
  );
  if (!delivery) throw new BaulError(`El envío ${deliveryId} no está en Lynx`, 404);
  const startAt = await startOf(db);
  const [cash, parcels, items, toVerify] = await Promise.all([
    cashPending(db, { deliveryId, startAt }), parcelsPending(db, { deliveryId, startAt }),
    itemsPending(db, { deliveryId, startAt }), reverseToVerify(db, { deliveryId, startAt }),
  ]);
  const inScope = (list) => list.filter((r) => warehouseId == null || r.warehouse_id === warehouseId);
  const found = { cash: inScope(cash), parcels: inScope(parcels), items: inScope(items), to_verify: inScope(toVerify) };
  const total = cash.length + parcels.length + items.length + toVerify.length;
  const shown = found.cash.length + found.parcels.length + found.items.length + found.to_verify.length;
  const ids = [...new Set([...found.cash, ...found.parcels, ...found.items, ...found.to_verify].map((r) => r.driver_id))];
  const drivers = ids.length ? (await db.query(
    `SELECT d.id::int AS id, u.username, u.first_name, u.last_name
       FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.id = ANY($1::bigint[]) ORDER BY d.id`,
    [ids]
  )).rows : [];

  const parts = [
    ...found.cash.map((c) => `cobranza de ${pesosText(c.expected_amount)} sin rendir${c.declared_amount == null ? " (el chofer no declaró importe)" : ` (declaró ${pesosText(c.declared_amount)})`}`),
    ...found.parcels.map((p) => (p.kind === "CANCELLED" ? "paquete cancelado que tiene el chofer" : "paquete sin entregar que tiene el chofer")),
    ...found.items.map((i) => `${(CLOSURE_TEXT[i.closure] ?? "algo").toLowerCase()} para recibir: ${i.return_item}`),
    ...found.to_verify.map(() => "retorno pedido por coordinación, a verificar con el chofer"),
  ];
  let message;
  if (shown) message = `Pendiente en el Baúl de ${drivers.map(fullName).join(" y ")}: ${parts.join(" · ")}.`;
  else if (total) message = "Este envío tiene algo pendiente en el Baúl de otro depósito: lo rinde el picker de ese depósito.";
  else message = "Este envío no tiene nada pendiente en el Baúl.";
  return { delivery, drivers, ...found, other_warehouse: total > shown, message };
}
const CLOSURE_TEXT = { CAMBIO: "Cambio", RECUPERO: "Recupero", VA_Y_VUELVE: "Va y vuelve", OTRO: "Algo" };

// Envíos que volvieron para devolverse a la tienda y siguen en un depósito.
// El depósito es el del picker que lo recibió en el Baúl o, si entró por
// Planta, el de su estantería o el de su última recepción.
async function toReturn(db, { warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT x.*, w.name AS warehouse_name FROM (
       SELECT ds.delivery_id::int AS delivery_id, d.tracking, d.lynx_code, d.nombre_fantasia AS store,
              d.nombre_destinatario AS receiver, ds.ops_status, ds.ops_status_at, m.closure, m.created_by AS received_by,
              COALESCE(m.warehouse_id, sh.warehouse_id, arr.warehouse_id)::int AS warehouse_id
         FROM public.delivery_status ds
         JOIN public.deliveries d ON d.id = ds.delivery_id
         LEFT JOIN LATERAL (SELECT bm.closure, bm.created_by, bm.warehouse_id FROM public.baul_movements bm
                             WHERE bm.delivery_id = ds.delivery_id AND bm.kind = 'PARCEL' AND bm.voided_at IS NULL
                             ORDER BY bm.id DESC LIMIT 1) m ON TRUE
         LEFT JOIN public.warehouse_shelves sh ON sh.id = ds.shelf_id
         LEFT JOIN LATERAL (SELECT e.warehouse_id FROM public.delivery_ops_events e
                             WHERE e.delivery_id = ds.delivery_id AND e.to_status = 'ARRIVED_WAREHOUSE'
                             ORDER BY e.at DESC, e.id DESC LIMIT 1) arr ON TRUE
        -- CANCELLED: un cancelado recibido del Baúl para devolver (sigue cancelado).
        WHERE ds.return_destination = 'TIENDA' AND ds.ops_status IN ('ARRIVED_WAREHOUSE','SHELVED','CANCELLED')
     ) x
     LEFT JOIN public.warehouses w ON w.id = x.warehouse_id
     WHERE ($1::int IS NULL OR x.warehouse_id = $1::int)
     ORDER BY x.store, x.ops_status_at`,
    [warehouseId]
  );
  return rows;
}

// Corrección (db_access): quita la marca «devolver a la tienda» de un envío
// que quedó trabado con ella (no sale a reparto y no hay otra salida). Queda
// como movimiento UNMARK en el Baúl, con quién, cuándo y por qué; no se anula.
async function clearReturnDestination(db, deliveryId, { actor, reason } = {}) {
  const why = (reason ?? "").toString().trim();
  if (!why) throw new BaulError("hay que decir por qué se quita la marca", 400);
  const { rows } = await db.query(
    `SELECT ops_status, return_destination FROM public.delivery_status WHERE delivery_id = $1 FOR UPDATE`, [deliveryId]
  );
  const st = rows[0];
  if (!st) throw new BaulError(`El envío ${deliveryId} no está en Lynx`, 404);
  if (st.return_destination !== "TIENDA") throw new BaulError("ese envío no está marcado para devolver a la tienda", 409);
  // El chofer del que vino: el del paquete recibido en el Baúl o, si no pasó
  // por el Baúl, el del recorrido de su último «no entregado».
  const drv = await db.query(
    `SELECT COALESCE(
       (SELECT bm.driver_id FROM public.baul_movements bm
         WHERE bm.delivery_id = $1 AND bm.kind = 'PARCEL' AND bm.voided_at IS NULL ORDER BY bm.id DESC LIMIT 1),
       (SELECT r.driver_id FROM public.delivery_ops_events e JOIN public.routes r ON r.id = e.route_id
         WHERE e.delivery_id = $1 AND e.to_status = 'NOT_DELIVERED' ORDER BY e.id DESC LIMIT 1)
     )::int AS driver_id`,
    [deliveryId]
  );
  await db.query(`UPDATE public.delivery_status SET return_destination = NULL WHERE delivery_id = $1`, [deliveryId]);
  const ins = await db.query(
    `INSERT INTO public.baul_movements (driver_id, kind, delivery_id, notes, created_by)
     VALUES ($1,'UNMARK',$2,$3,$4) RETURNING id::int AS id, created_at`,
    [drv.rows[0]?.driver_id ?? null, deliveryId, `se quitó «devolver a la tienda» (estaba ${st.ops_status}): ${why.slice(0, 450)}`, actor]
  );
  return { movement: { id: ins.rows[0].id, kind: "UNMARK", delivery_id: deliveryId, created_at: ins.rows[0].created_at }, delivery_id: deliveryId, return_destination: null };
}

/* =========================
   Rendición (picker)
   ========================= */

// Rinde cobranzas del chofer, una fila por envío. Lo recibido es siempre
// explícito, en efectivo y en transferencia: nunca se copia el esperado ni lo
// declarado. Efectivo: lo que se contó (>= 0). Transferencia: lo acreditado
// que el picker vio en el comprobante (> 0); si todavía no se acreditó no se
// rinde y sigue en el Baúl. Una diferencia con lo esperado queda registrada,
// sin deuda (Nico, 21-oct), y exige decir por qué (notes del ítem o general).
// `warehouseId` es el depósito del picker: solo rinde cobranzas de recorridos
// de su depósito.
async function settleMoney(db, driverId, items, { actor, warehouseId = null, notes = null } = {}) {
  if (!Array.isArray(items) || !items.length) throw new BaulError("no hay cobranzas para rendir", 400);
  const ids = items.map((it) => Number(it?.rsd_id));
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) throw new BaulError("rsd_id inválido", 400);
  if (new Set(ids).size !== ids.length) throw new BaulError("una cobranza está repetida", 400);
  const pending = await cashPending(db, { driverId, rsdIds: ids, startAt: await startOf(db), lock: true, warehouseId });
  const byId = new Map(pending.map((r) => [r.rsd_id, r]));
  const missing = ids.filter((n) => !byId.has(n));
  if (missing.length) throw new BaulError(`ya rendida, no es de este chofer o es de otro depósito: ${missing.join(", ")}`, 409, { missing });
  const general = blank(notes) ? null : String(notes).trim().slice(0, 500) || null;

  const plan = items.map((it) => {
    const row = byId.get(Number(it.rsd_id));
    const method = String(it.method ?? row.declared_method ?? "CASH").toUpperCase();
    if (!PAYMENT_METHODS.includes(method)) throw new BaulError(`medio de pago inválido: ${it.method}`, 400);
    const n = it.received_amount;
    if (!isAmount(n) || n < 0) throw new BaulError(`importe recibido inválido en el envío ${row.delivery_id}: tiene que ser un número mayor o igual a 0`, 400);
    if (tooBig(n)) throw new BaulError(`importe recibido fuera de rango en el envío ${row.delivery_id} (máximo ${MAX_AMOUNT})`, 400);
    if (method === "TRANSFER" && n === 0) {
      throw new BaulError(`la transferencia del envío ${row.delivery_id} no tiene importe acreditado: si todavía no entró, dejala pendiente`, 400);
    }
    const received = money(n);
    const own = blank(it.notes) ? null : String(it.notes).trim().slice(0, 500) || null;
    if (Math.abs(received - row.expected_amount) >= 0.005 && !own && !general) {
      throw new BaulError(`en el envío ${row.delivery_id} lo recibido (${pesosText(received)}) no coincide con lo esperado (${pesosText(row.expected_amount)}): escribí el motivo de la diferencia`, 400, { code: "DIFFERENCE_NEEDS_NOTE", delivery_id: row.delivery_id });
    }
    // Lo que el picker cambió respecto de lo que declaró el chofer queda escrito.
    const changedMethod = row.declared_method && row.declared_method !== method
      ? `el chofer declaró ${row.declared_method === "TRANSFER" ? "transferencia" : "efectivo"}` : null;
    const note = [changedMethod, own, general].filter(Boolean).join(" · ").slice(0, 1000) || null;
    return { row, method, received, note };
  });

  const out = [];
  for (const { row, method, received, note } of plan) {
    let rows;
    try {
      ({ rows } = await db.query(
        `INSERT INTO public.baul_movements
           (driver_id, kind, delivery_id, route_stop_delivery_id, expected_amount, received_amount, notes, warehouse_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id::int AS id, kind, delivery_id::int AS delivery_id, expected_amount::float AS expected_amount,
                   received_amount::float AS received_amount, (received_amount - expected_amount)::float AS difference`,
        [driverId, method, row.delivery_id, row.rsd_id, row.expected_amount, received, note, warehouseId, actor]
      ));
    } catch (err) {
      // Dos pickers rindiendo a la vez: el lock no ve el movimiento que el
      // otro acaba de confirmar, pero el índice único sí.
      if (err.code === "23505") throw new BaulError(`la cobranza del envío ${row.delivery_id} ya se rindió (la acaba de registrar otro picker)`, 409);
      throw err;
    }
    out.push(rows[0]);
  }
  const cash = out.filter((m) => m.kind === "CASH");
  const transfers = out.filter((m) => m.kind === "TRANSFER");
  return {
    movements: out,
    // `difference` es solo la del efectivo (como siempre); `total_difference`, la de todo.
    totals: {
      cash_expected: sumMoney(cash, "expected_amount"),
      cash_received: sumMoney(cash, "received_amount"),
      difference: sumMoney(cash, "difference"),
      transfers: transfers.length,
      transfer_expected: sumMoney(transfers, "expected_amount"),
      transfer_received: sumMoney(transfers, "received_amount"),
      total_difference: sumMoney(out, "difference"),
    },
  };
}

// Recibe un paquete que el chofer no entregó. REENTREGA lo reestantea como
// cualquier recepción; DEVOLUCION o CANCELACION lo deja en el depósito sin
// estantería de reparto y marcado para devolver a la tienda.
// `warehouseId` es el depósito del picker: el paquete tiene que venir de un
// recorrido de ese depósito. `ml` se pasa tal cual a la recepción de Planta
// (la reconsulta a Mercado Libre se hace antes de abrir la transacción).
// Un cancelado (kind CANCELLED) va por receiveCancelled: sigue CANCELLED.
async function receiveParcel(db, driverId, deliveryId, { destination = null, shelfId = null, actor, warehouseId, notes = null, ml = {} } = {}) {
  const startAt = await startOf(db);
  const [row] = await parcelsPending(db, { deliveryId, startAt, lock: true });
  if (!row) {
    // Se escaneó un envío entregado que tiene algo pendiente de ESTE chofer
    // en este depósito (cobranza, cambio, retorno): no es un paquete, se
    // rinde en su sección. No registra nada. De otro chofer o de otro
    // depósito no se dice nada más que lo de siempre.
    const pend = await lookup(db, deliveryId, { warehouseId });
    const mine = (list) => list.filter((r) => r.driver_id === driverId).map((r) => r.rsd_id);
    const cash = mine(pend.cash), items = mine(pend.items), toVerify = mine(pend.to_verify);
    if (cash.length || items.length || toVerify.length) {
      const what = [
        cash.length ? "una cobranza para rendir en «Plata»" : null,
        items.length ? "algo que trae de vuelta, en «Trae de vuelta»" : null,
        toVerify.length ? "un retorno a verificar, en «Trae de vuelta»" : null,
      ].filter(Boolean).join(" y ");
      throw new BaulError(`Ese envío está entregado: no es un paquete para recibir. Tiene ${what}.`, 409, {
        code: "DELIVERED_NOT_PARCEL", cash, items, to_verify: toVerify,
      });
    }
    const st = await db.query(`SELECT ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    const state = st.rows[0]?.ops_status;
    throw new BaulError(state ? `El envío ${deliveryId} no está en el Baúl de ningún chofer (estado ${state}). Si llegó por otro lado, recibilo desde Planta.` : `El envío ${deliveryId} no está en Lynx`, state ? 409 : 404);
  }
  if (row.driver_id !== driverId) {
    const other = await driverInfo(db, row.driver_id);
    throw new BaulError(`Ese paquete está en el Baúl de ${other ? [other.first_name, other.last_name].filter(Boolean).join(" ") || other.username : `el chofer ${row.driver_id}`}, no en el de este chofer`, 409);
  }
  if (warehouseId != null && row.warehouse_id !== warehouseId) {
    throw new BaulError(`Ese paquete es de un recorrido de otro depósito: lo recibe el picker de ese depósito`, 409);
  }
  if (row.kind === "CANCELLED") return receiveCancelled(db, driverId, row, { destination, shelfId, actor, warehouseId, notes });
  const chosen = String(destination ?? row.declared_closure ?? "REENTREGA").toUpperCase();
  if (!CLOSURES_NOT_DELIVERED.includes(chosen)) throw new BaulError(`destino inválido: ${destination} (${CLOSURES_NOT_DELIVERED.join(", ")})`, 400);

  let receipt = null;
  if (TO_STORE.has(chosen)) {
    await ops.transition(db, deliveryId, ops.OPS.ARRIVED_WAREHOUSE, {
      source: "scanner", actor, warehouseId, notes: `baúl: vuelve para devolver a la tienda (${chosen.toLowerCase()})`,
    });
    await db.query(`UPDATE public.delivery_status SET return_destination = 'TIENDA', shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`, [deliveryId]);
  } else {
    await db.query(`UPDATE public.delivery_status SET return_destination = NULL WHERE delivery_id = $1`, [deliveryId]);
    receipt = await recv.receive(db, { deliveryId, actor, warehouseId, ml });
  }
  const changed = row.declared_closure && row.declared_closure !== chosen;
  const note = [changed ? `el chofer declaró ${row.declared_closure}` : null, notes].filter(Boolean).join(" · ") || null;
  const { rows } = await db.query(
    `INSERT INTO public.baul_movements (driver_id, kind, delivery_id, route_stop_delivery_id, closure, notes, warehouse_id, created_by)
     VALUES ($1,'PARCEL',$2,$3,$4,$5,$6,$7) RETURNING id::int AS id, created_at`,
    [driverId, deliveryId, row.rsd_id, chosen, note, warehouseId, actor]
  );
  return {
    movement: { id: rows[0].id, kind: "PARCEL", delivery_id: deliveryId, closure: chosen, created_at: rows[0].created_at },
    delivery: { id: deliveryId, tracking: row.tracking, lynx_code: row.lynx_code, store: row.store, receiver: row.receiver },
    destination: TO_STORE.has(chosen) ? "TIENDA" : "REPARTO",
    shelf: receipt?.shelf ?? null,
    alerts: receipt?.alerts ?? [],
  };
}

// Recibe un cancelado que el chofer tenía (D4/D7). Sigue CANCELLED: no hay
// transición (es terminal) ni vuelve a reparto. TIENDA (por defecto) lo marca
// para devolver a la tienda; ESTANTERIA lo guarda en una estantería del
// depósito del picker. La auditoría es el movimiento PARCEL (quién, cuándo,
// dónde, destino): no se escribe un evento de estado, que contaría como una
// cancelación nueva en el resumen del día.
const CANCELLED_DESTINATIONS = { TIENDA: "CANCELACION", CANCELACION: "CANCELACION", DEVOLUCION: "CANCELACION", ESTANTERIA: "ESTANTERIA" };
async function receiveCancelled(db, driverId, row, { destination = null, shelfId = null, actor, warehouseId = null, notes = null } = {}) {
  const asked = String(destination ?? "TIENDA").toUpperCase();
  if (asked === "REENTREGA") {
    throw new BaulError("Un envío cancelado no vuelve a reparto: devolvelo a la tienda o guardalo en una estantería", 409, { code: "CANCELLED_NOT_REDELIVERABLE" });
  }
  const closure = CANCELLED_DESTINATIONS[asked];
  if (!closure) throw new BaulError(`destino inválido para un cancelado: ${destination} (TIENDA, ESTANTERIA)`, 400);
  let shelf = null;
  if (closure === "ESTANTERIA") {
    const sid = Number(shelfId);
    if (!Number.isInteger(sid) || sid <= 0) throw new BaulError("falta la estantería (shelf_id)", 400);
    shelf = (await db.query(
      `SELECT id::int AS id, code, active, warehouse_id::int AS warehouse_id FROM public.warehouse_shelves WHERE id = $1`, [sid]
    )).rows[0];
    if (!shelf || !shelf.active) throw new BaulError("esa estantería no existe o está inactiva", 404);
    if (warehouseId != null && shelf.warehouse_id !== warehouseId) throw new BaulError("esa estantería es de otro depósito", 409);
    await db.query(
      `UPDATE public.delivery_status SET shelf_id = $2, shelved_at = NOW(), return_destination = NULL WHERE delivery_id = $1`,
      [row.delivery_id, shelf.id]
    );
  } else {
    await db.query(
      `UPDATE public.delivery_status SET return_destination = 'TIENDA', shelf_id = NULL, shelved_at = NULL WHERE delivery_id = $1`,
      [row.delivery_id]
    );
  }
  const note = [shelf ? `cancelado guardado en ${shelf.code}` : "cancelado: vuelve a la tienda", notes].filter(Boolean).join(" · ");
  const { rows } = await db.query(
    `INSERT INTO public.baul_movements (driver_id, kind, delivery_id, route_stop_delivery_id, closure, notes, warehouse_id, created_by)
     VALUES ($1,'PARCEL',$2,$3,$4,$5,$6,$7) RETURNING id::int AS id, created_at`,
    [driverId, row.delivery_id, row.rsd_id, closure, note, warehouseId, actor]
  );
  return {
    movement: { id: rows[0].id, kind: "PARCEL", delivery_id: row.delivery_id, closure, created_at: rows[0].created_at },
    delivery: { id: row.delivery_id, tracking: row.tracking, lynx_code: row.lynx_code, store: row.store, receiver: row.receiver },
    destination: shelf ? "ESTANTERIA" : "TIENDA",
    ops_status: "CANCELLED",
    shelf: shelf ? { id: shelf.id, code: shelf.code } : null,
    alerts: [],
  };
}

// Recibe lo que el chofer trajo de vuelta de una entrega. Si no lo declaró
// al cerrar, el picker dice qué es.
async function receiveItem(db, driverId, rsdId, { kind = null, description = null, actor, warehouseId = null } = {}) {
  const { rows } = await db.query(
    `SELECT rsd.id::int AS rsd_id, rsd.delivery_id::int AS delivery_id, rsd.outcome, rsd.closure, rsd.return_item,
            r.driver_id::int AS driver_id, ${ROUTE_WAREHOUSE}::int AS warehouse_id, d.reverse_kind, d.reverse_note
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
       JOIN public.deliveries d ON d.id = rsd.delivery_id
      WHERE rsd.id = $1 FOR UPDATE OF rsd`,
    [rsdId]
  );
  const row = rows[0];
  if (!row || row.driver_id !== driverId) throw new BaulError("esa entrega no es de este chofer", 404);
  if (warehouseId != null && row.warehouse_id !== warehouseId) throw new BaulError("esa entrega es de un recorrido de otro depósito", 409);
  if (row.outcome !== "DELIVERED") throw new BaulError("solo se recibe algo traído de vuelta de un envío entregado", 409);
  // Sin declaración del chofer (un retorno «a verificar»), vale lo que pidió coordinación.
  const declared = CLOSURES_DELIVERED.includes(row.closure) ? row.closure : null;
  const closure = String(kind ?? declared ?? row.reverse_kind ?? "").toUpperCase();
  if (!CLOSURES_DELIVERED.includes(closure)) throw new BaulError(`tipo inválido: ${kind ?? "vacío"} (${CLOSURES_DELIVERED.join(", ")})`, 400);
  const what = (description ?? row.return_item ?? row.reverse_note ?? "").toString().trim().slice(0, 500);
  if (!what) throw new BaulError("hay que decir qué trajo", 400);
  const dup = await db.query(
    `SELECT 1 FROM public.baul_movements WHERE (route_stop_delivery_id = $1 OR ($3::boolean AND delivery_id = $2)) AND kind = 'ITEM' AND voided_at IS NULL`, [rsdId, row.delivery_id, !declared]
  );
  if (dup.rows.length) throw new BaulError("eso ya se recibió", 409);
  const ins = await db.query(
    `INSERT INTO public.baul_movements (driver_id, kind, delivery_id, route_stop_delivery_id, closure, notes, warehouse_id, created_by)
     VALUES ($1,'ITEM',$2,$3,$4,$5,$6,$7) RETURNING id::int AS id, created_at`,
    [driverId, row.delivery_id, rsdId, closure, what, warehouseId, actor]
  );
  return { movement: { id: ins.rows[0].id, kind: "ITEM", delivery_id: row.delivery_id, closure, notes: what, created_at: ins.rows[0].created_at } };
}

// Anula un movimiento cargado por error, con motivo. Un paquete recibido no
// se anula: ya está físicamente en el depósito (se mueve desde Planta).
async function voidMovement(db, movementId, { actor, reason } = {}) {
  const why = (reason ?? "").toString().trim();
  if (!why) throw new BaulError("hay que decir por qué se anula", 400);
  const { rows } = await db.query(`SELECT id, kind, voided_at FROM public.baul_movements WHERE id = $1 FOR UPDATE`, [movementId]);
  const m = rows[0];
  if (!m) throw new BaulError("movimiento inexistente", 404);
  if (m.voided_at) throw new BaulError("ya estaba anulado", 409);
  if (m.kind === "PARCEL") throw new BaulError("un paquete recibido no se anula: ya está en el depósito (movelo desde Planta)", 409);
  if (m.kind === "UNMARK") throw new BaulError("quitar la marca de la tienda no se anula: es una corrección registrada", 409);
  await db.query(
    `UPDATE public.baul_movements SET voided_at = NOW(), voided_by = $2, void_reason = $3 WHERE id = $1`,
    [movementId, actor, why.slice(0, 500)]
  );
  return { id: Number(movementId), voided: true };
}

module.exports = {
  BaulError, PAYMENT_METHODS, CLOSURES_NOT_DELIVERED, CLOSURES_DELIVERED, MAX_AMOUNT, PROVIDER_CLOSERS, lastFinancials,
  normalizeDeclaration, saveDeclaration,
  getConfig, setStartAt, startAtPreview,
  cashPending, parcelsPending, itemsPending, reverseToVerify, summary, driverDetail, lookup, toReturn, clearReturnDestination,
  settleMoney, receiveParcel, receiveItem, voidMovement,
};
