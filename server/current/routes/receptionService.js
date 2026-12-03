// Colectas en vivo · Control 3: recepción física en depósito.
//
// La recepción en sí NO vive acá: es receiveService.receive (POST
// /v2/warehouse/receive), el mismo escaneo de siempre (ARRIVED_WAREHOUSE →
// SHELVED, reescaneo sin duplicar). Este módulo solo dice A QUÉ COLECTA
// pertenece lo recibido, y corre dentro de la misma transacción del escaneo.
//
// Atribución: solo con evidencia explícita, nunca por coincidencia de
// cantidades, orden de llegada ni porque sea «la única colecta del día»:
//   ESCANEO_COLECTA  el picker escaneó el paquete con la colecta abierta (QR
//                    del recorrido o elegida de la lista). El paquete tiene
//                    que ser del Store de una parada de esa colecta (Store =
//                    unidad logística: cualquier Account de esa tienda).
//   ESCANEO_TIENDA   el chofer lo escaneó al retirarlo en la parada
//                    (route_stop_deliveries de una parada PICKUP).
//   MANUAL           coordinación lo asigna, con motivo, y solo si hay
//                    evidencia de ingreso a depósito (evento ARRIVED_WAREHOUSE).
// Un paquete vigente en UNA sola colecta (índice único parcial): un segundo
// escaneo no cuenta dos veces, y nunca se mueve solo a otra colecta.
//
// Estados de la parada: PENDIENTE (en curso, incluye recepción parcial) →
// CORRECTA / DIFERENCIA, solo con un cierre explícito. El conteo se calcula
// siempre desde las atribuciones vigentes; el cierre congela lo observado.

const crypto = require("crypto");
const { RouteError, receptionPhase, conciliadoDe } = require("./routeService");

// Ventana de recepción de una colecta: paquetes de la tienda cuyo PRIMER
// ingreso a depósito (ARRIVED_WAREHOUSE) cae entre el día operativo y el día
// siguiente (hora argentina: delivery_ops_events.at es TIMESTAMP local). Un
// paquete que ya había ingresado antes (una devolución que vuelve) no es de
// esta colecta. Solo se usa para MOSTRAR y para proponer; nunca atribuye solo.
const SIN_ATRIBUIR_PAGE_DEFAULT = 200;
const SIN_ATRIBUIR_PAGE_MAX = 500;
const FIRST_ARRIVALS_SQL = `
  SELECT e.delivery_id, min(e.at) AS arrived_at
    FROM public.delivery_ops_events e
    JOIN public.deliveries d ON d.id = e.delivery_id
   WHERE e.to_status = 'ARRIVED_WAREHOUSE'
     AND e.at >= $2::date AND e.at < $2::date + 2
     AND d.store_id = ANY($1::bigint[])
     AND NOT EXISTS (SELECT 1 FROM public.delivery_ops_events p
                      WHERE p.delivery_id = e.delivery_id AND p.to_status = 'ARRIVED_WAREHOUSE' AND p.at < $2::date)
   GROUP BY e.delivery_id`;

const EVIDENCE = Object.freeze({ COLECTA: "ESCANEO_COLECTA", TIENDA: "ESCANEO_TIENDA", MANUAL: "MANUAL" });
const REJECT = Object.freeze({
  OTRA_TIENDA: "OTRA_TIENDA",
  AMBIGUO: "AMBIGUO",
  YA_ATRIBUIDO: "YA_ATRIBUIDO",
  RECEPCION_CERRADA: "RECEPCION_CERRADA",
  COLECTA_CANCELADA: "COLECTA_CANCELADA",
});
const REJECT_TEXT = {
  OTRA_TIENDA: "no es de ninguna tienda de esta colecta",
  AMBIGUO: "la colecta tiene más de una parada de esa tienda: hay que atribuirlo a mano",
  YA_ATRIBUIDO: "ya está contado en otra colecta",
  RECEPCION_CERRADA: "la recepción de esa parada ya está cerrada",
  COLECTA_CANCELADA: "la colecta está cancelada",
};

function assertActor(actor) {
  if (!actor) throw new RouteError("actor requerido", 400);
}
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

async function loadStop(db, routeStopId, { lock = true } = {}) {
  const { rows } = await db.query(
    `SELECT p.route_stop_id::int AS route_stop_id, rs.route_id::int AS route_id, p.store_id::int AS store_id,
            p.warehouse_id::int AS warehouse_id, sd.nombre_fantasia AS store_name,
            p.declared_count, p.reconciliation_status, p.reconciliation_amount,
            p.reception_status, p.reception_count, p.reception_closed_at, p.reception_closed_by,
            r.status AS route_status, r.scheduled_date::text AS fecha, r.started_at::text AS route_started_at
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
       LEFT JOIN public.store_data sd ON sd.id = p.store_id
      WHERE p.route_stop_id = $1
      ${lock ? "FOR UPDATE OF p" : ""}`,
    [routeStopId]
  );
  if (!rows.length) throw new RouteError("la parada no es una colecta de tienda", 404);
  const stop = rows[0];
  if (stop.store_id === null || stop.warehouse_id !== null) throw new RouteError("la recepción por colecta es para paradas de tienda", 400);
  return stop;
}

async function receivedCount(db, routeStopId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM public.route_stop_pickup_reception_items WHERE route_stop_id = $1 AND voided_at IS NULL`,
    [routeStopId]
  );
  return rows[0].n;
}

async function liveItem(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT i.id::int AS id, i.route_stop_id::int AS route_stop_id, rs.route_id::int AS route_id
       FROM public.route_stop_pickup_reception_items i JOIN public.route_stops rs ON rs.id = i.route_stop_id
      WHERE i.delivery_id = $1 AND i.voided_at IS NULL`,
    [deliveryId]
  );
  return rows[0] ?? null;
}

async function history(db, { routeId, routeStopId = null, decision, deliveryId = null, observed = {}, observacion = null, actor }) {
  await db.query(
    `INSERT INTO public.route_stop_pickup_reception_history
       (route_id, route_stop_id, decision, delivery_id, declared_count_observado, conciliado_observado, recibido_observado, observacion, actor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [routeId, routeStopId, decision, deliveryId, observed.declarado ?? null, observed.conciliado ?? null, observed.recibido ?? null, observacion, actor]
  );
}

// Inserta la atribución. El índice único parcial resuelve la carrera entre
// dos escaneos simultáneos del mismo paquete: el segundo no inserta nada.
async function insertItem(db, { routeStopId, deliveryId, evidence, warehouseId = null, actor, note = null }) {
  const { rows } = await db.query(
    `INSERT INTO public.route_stop_pickup_reception_items (route_stop_id, delivery_id, evidence, warehouse_id, actor, note)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (delivery_id) WHERE voided_at IS NULL DO NOTHING
     RETURNING id`,
    [routeStopId, deliveryId, evidence, warehouseId, actor, note]
  );
  return rows.length > 0;
}

async function stopSnapshot(db, stop) {
  return {
    route_stop_id: stop.route_stop_id, route_id: stop.route_id, store_id: stop.store_id, store_name: stop.store_name,
    declarado: stop.declared_count, recibido: await receivedCount(db, stop.route_stop_id), reception_status: stop.reception_status,
  };
}

// Escaneo del picker con una colecta abierta (routeId = el recorrido de
// colecta). Nunca lanza por una regla de atribución: el paquete ya quedó
// recibido por receive(); si no se puede atribuir, se informa y queda en el
// historial (RECHAZO_ESCANEO).
async function attributeScan(db, { routeId, deliveryId, actor, warehouseId = null }) {
  assertActor(actor);
  const route = await db.query(`SELECT id::int AS id, type, status FROM public.routes WHERE id = $1`, [routeId]);
  if (!route.rows.length || route.rows[0].type !== "PICKUP") throw new RouteError("la colecta elegida no existe", 404);

  const reject = async (reason, routeStopId = null, extra = {}) => {
    await history(db, { routeId, routeStopId, decision: "RECHAZO_ESCANEO", deliveryId, observacion: reason, actor });
    return { status: "RECHAZADO", reason, text: REJECT_TEXT[reason], route_id: routeId, route_stop_id: routeStopId, ...extra };
  };
  if (route.rows[0].status === "CANCELLED") return reject(REJECT.COLECTA_CANCELADA);

  const d = await db.query(`SELECT store_id::int AS store_id FROM public.deliveries WHERE id = $1`, [deliveryId]);
  const storeId = d.rows[0]?.store_id ?? null;
  const stops = storeId === null ? [] : (await db.query(
    `SELECT p.route_stop_id::int AS id FROM public.route_stop_pickups p JOIN public.route_stops rs ON rs.id = p.route_stop_id
      WHERE rs.route_id = $1 AND p.store_id = $2 AND p.warehouse_id IS NULL`,
    [routeId, storeId]
  )).rows;
  if (!stops.length) return reject(REJECT.OTRA_TIENDA);
  if (stops.length > 1) return reject(REJECT.AMBIGUO);

  const stop = await loadStop(db, stops[0].id);
  const existing = await liveItem(db, deliveryId);
  if (existing && existing.route_stop_id === stop.route_stop_id) {
    return { status: "YA_CONTADO", ...(await stopSnapshot(db, stop)) };
  }
  if (existing) return reject(REJECT.YA_ATRIBUIDO, stop.route_stop_id, { attributed_route_id: existing.route_id, attributed_route_stop_id: existing.route_stop_id });
  if (stop.reception_status !== "PENDIENTE") return reject(REJECT.RECEPCION_CERRADA, stop.route_stop_id);

  const inserted = await insertItem(db, { routeStopId: stop.route_stop_id, deliveryId, evidence: EVIDENCE.COLECTA, warehouseId, actor });
  if (!inserted) {
    // Otro escaneo simultáneo lo atribuyó primero: se informa lo que quedó.
    const now = await liveItem(db, deliveryId);
    if (now && now.route_stop_id === stop.route_stop_id) return { status: "YA_CONTADO", ...(await stopSnapshot(db, stop)) };
    return reject(REJECT.YA_ATRIBUIDO, stop.route_stop_id, { attributed_route_id: now?.route_id ?? null, attributed_route_stop_id: now?.route_stop_id ?? null });
  }
  return { status: "ATRIBUIDO", evidence: EVIDENCE.COLECTA, ...(await stopSnapshot(db, stop)) };
}

// Escaneo del picker SIN colecta abierta: solo atribuye si el chofer escaneó
// ese paquete al retirarlo en una parada de colecta (evidencia ESCANEO_TIENDA).
// Si no hay esa evidencia, no hace nada (queda «sin atribuir» para su tienda).
async function attributeFromStoreScan(db, { deliveryId, actor, warehouseId = null }) {
  assertActor(actor);
  if (await liveItem(db, deliveryId)) return null;
  const { rows } = await db.query(
    `SELECT rsd.route_stop_id::int AS route_stop_id
       FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id AND rs.type = 'PICKUP'
       JOIN public.routes r ON r.id = rs.route_id AND r.status <> 'CANCELLED'
       JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id AND p.warehouse_id IS NULL
      WHERE rsd.delivery_id = $1 AND rsd.outcome = 'COLLECTED'
      ORDER BY rsd.id DESC LIMIT 1`,
    [deliveryId]
  );
  if (!rows.length) return null;
  const stop = await loadStop(db, rows[0].route_stop_id);
  if (stop.reception_status !== "PENDIENTE") {
    await history(db, { routeId: stop.route_id, routeStopId: stop.route_stop_id, decision: "RECHAZO_ESCANEO", deliveryId, observacion: REJECT.RECEPCION_CERRADA, actor });
    return { status: "RECHAZADO", reason: REJECT.RECEPCION_CERRADA, text: REJECT_TEXT.RECEPCION_CERRADA, route_id: stop.route_id, route_stop_id: stop.route_stop_id };
  }
  const inserted = await insertItem(db, { routeStopId: stop.route_stop_id, deliveryId, evidence: EVIDENCE.TIENDA, warehouseId, actor });
  if (!inserted) return null;
  return { status: "ATRIBUIDO", evidence: EVIDENCE.TIENDA, ...(await stopSnapshot(db, stop)) };
}

// ¿El paquete tiene evidencia de ingreso físico a depósito?
async function hasArrivalEvidence(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT 1 FROM public.delivery_ops_events WHERE delivery_id = $1 AND to_status = 'ARRIVED_WAREHOUSE' LIMIT 1`,
    [deliveryId]
  );
  return rows.length > 0;
}

// Coordinación asigna paquetes sin atribuir a esta parada. Motivo obligatorio;
// cada paquete tiene que ser de la tienda de la parada, tener ingreso a
// depósito registrado y no estar contado en otra colecta.
async function attributeManual(db, routeStopId, { deliveryIds, motivo, actor }) {
  assertActor(actor);
  const why = text(motivo);
  if (!why) throw new RouteError("motivo requerido para atribuir a mano", 400);
  if (!Array.isArray(deliveryIds) || !deliveryIds.length) throw new RouteError("delivery_ids requerido", 400);
  const stop = await loadStop(db, routeStopId);
  if (stop.reception_status !== "PENDIENTE") throw new RouteError("la recepción de esta parada está cerrada: reabrila primero", 409, { code: "RECEPTION_CLOSED" });
  return applyManual(db, stop, deliveryIds, { observacion: why, note: why, actor });
}

// Mismas validaciones para la atribución puntual y la en bloque, paquete por
// paquete: tienda de la parada, ingreso a depósito registrado, no contado en
// otra colecta. Un registro de historial por paquete atribuido.
async function applyManual(db, stop, deliveryIds, { observacion, note, actor }) {
  const routeStopId = stop.route_stop_id;
  const atribuidos = [];
  const rechazados = [];
  for (const deliveryId of [...new Set(deliveryIds)]) {
    const d = await db.query(`SELECT store_id::int AS store_id FROM public.deliveries WHERE id = $1`, [deliveryId]);
    if (!d.rows.length) { rechazados.push({ delivery_id: deliveryId, motivo: "el envío no existe" }); continue; }
    if (d.rows[0].store_id !== stop.store_id) { rechazados.push({ delivery_id: deliveryId, motivo: "no es de la tienda de esta parada" }); continue; }
    if (!(await hasArrivalEvidence(db, deliveryId))) { rechazados.push({ delivery_id: deliveryId, motivo: "no tiene ingreso a depósito registrado" }); continue; }
    const existing = await liveItem(db, deliveryId);
    if (existing) {
      rechazados.push({ delivery_id: deliveryId, motivo: existing.route_stop_id === routeStopId ? "ya está contado en esta parada" : `ya está contado en la colecta #${existing.route_id}` });
      continue;
    }
    if (!(await insertItem(db, { routeStopId, deliveryId, evidence: EVIDENCE.MANUAL, actor, note }))) {
      rechazados.push({ delivery_id: deliveryId, motivo: "lo atribuyó otro usuario al mismo tiempo" });
      continue;
    }
    await history(db, { routeId: stop.route_id, routeStopId, decision: "ATRIBUIDO_MANUAL", deliveryId, observacion, actor });
    atribuidos.push(deliveryId);
  }
  return { atribuidos, rechazados, recibido: await receivedCount(db, routeStopId) };
}

// ---------------------------------------------------------------------------
// Atribución manual EN BLOQUE (coordinación). Para recepciones hechas sin
// elegir la colecta: «todos los sin atribuir de esta tienda pertenecen a esta
// colecta». No es automática ni se apoya en la coincidencia de cantidades: el
// servidor arma la lista con evidencia temporal y de tienda, coordinación la
// revisa en una vista previa y la confirma con motivo. Reglas:
//   · Bloqueada si la tienda tiene OTRA colecta no cancelada el mismo día
//     (no hay forma de saber de cuál es cada paquete: se atribuye uno por uno).
//   · Solo paquetes de la tienda, sin atribuir, cuyo PRIMER ingreso a depósito
//     fue después de que esta colecta salió (routes.started_at) y antes de que
//     saliera la siguiente colecta de la tienda (si ya salió), dentro de la
//     ventana del día operativo y el siguiente.
//   · Colectado (collected_at, fecha efectiva de colecta) no después del día
//     de la colecta. Solo con fecha de colecta conocida: el alta en Lynx
//     (fecha_wynflex) no se usa como sustituto (un envío que LightData trae o
//     que entra al escanear al día siguiente sigue siendo de su colecta).
//   · La confirmación manda el total y la huella (hash de los ids) que vio en
//     la vista previa; si la lista cambió (otro escaneo, otra atribución), 409.
// ---------------------------------------------------------------------------
async function bulkContext(db, stop) {
  const others = (await db.query(
    `SELECT r.id::int AS route_id, rs.id::int AS route_stop_id, r.scheduled_date::text AS fecha, r.status, r.started_at::text AS started_at,
            p.reception_status
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE p.store_id = $1 AND p.warehouse_id IS NULL AND p.route_stop_id <> $3
        AND r.type = 'PICKUP' AND r.status <> 'CANCELLED'
        AND r.scheduled_date BETWEEN $2::date - 1 AND $2::date + 1
      ORDER BY r.scheduled_date, r.started_at NULLS LAST, r.id`,
    [stop.store_id, stop.fecha, stop.route_stop_id]
  )).rows;
  const mismoDia = others.filter((o) => o.fecha === stop.fecha);
  // Siguiente colecta de la tienda que YA salió: lo que ingresó después de
  // su salida puede ser de ella, así que queda afuera del bloque.
  const siguiente = others
    .filter((o) => o.fecha > stop.fecha && o.started_at)
    .sort((a, b) => (a.started_at < b.started_at ? -1 : 1))[0] ?? null;
  return { others, mismoDia, siguiente };
}

async function bulkCandidates(db, stop) {
  const ctx = await bulkContext(db, stop);
  const { rows } = await db.query(
    `WITH llegada AS (${FIRST_ARRIVALS_SQL})
     SELECT l.delivery_id::int AS delivery_id, l.arrived_at, ds.collected_at,
            CASE
              WHEN $3::timestamp IS NOT NULL AND l.arrived_at < $3::timestamp THEN 'ANTES_DE_LA_SALIDA'
              WHEN $4::timestamp IS NOT NULL AND l.arrived_at >= $4::timestamp THEN 'DESPUES_DE_LA_SIGUIENTE'
              WHEN ds.collected_at IS NOT NULL AND ds.collected_at >= $2::date + 1 THEN 'COLECTA_POSTERIOR'
            END AS excluido
       FROM llegada l
       LEFT JOIN public.delivery_status ds ON ds.delivery_id = l.delivery_id
      WHERE NOT EXISTS (SELECT 1 FROM public.route_stop_pickup_reception_items i WHERE i.delivery_id = l.delivery_id AND i.voided_at IS NULL)
      ORDER BY l.arrived_at, l.delivery_id`,
    [[stop.store_id], stop.fecha, stop.route_started_at, ctx.siguiente?.started_at ?? null]
  );
  const ids = rows.filter((r) => !r.excluido).map((r) => r.delivery_id);
  const excluidos = {};
  for (const r of rows) if (r.excluido) excluidos[r.excluido] = (excluidos[r.excluido] ?? 0) + 1;
  return { ...ctx, ids, excluidos, sinAtribuirTotal: rows.length };
}

const fingerprint = (ids) => crypto.createHash("sha256").update([...ids].sort((a, b) => a - b).join(",")).digest("hex").slice(0, 16);
const BULK_EXCLUSION_TEXT = {
  ANTES_DE_LA_SALIDA: "ingresaron a depósito antes de que saliera esta colecta",
  DESPUES_DE_LA_SIGUIENTE: "ingresaron después de que saliera la siguiente colecta de la tienda",
  COLECTA_POSTERIOR: "se colectaron después del día de esta colecta",
};

function bulkSummary(stop, c, recibido) {
  const conciliado = conciliadoDe(stop);
  const resultante = recibido + c.ids.length;
  const bloqueo = stop.reception_status !== "PENDIENTE" ? { code: "RECEPTION_CLOSED", text: "la recepción de esta parada está cerrada: reabrila primero" }
    : stop.route_status === "CANCELLED" ? { code: "COLECTA_CANCELADA", text: "la colecta está cancelada" }
    : c.mismoDia.length ? { code: "VARIAS_COLECTAS_MISMO_DIA", text: `la tienda tiene ${c.mismoDia.length + 1} colectas este día: no se puede saber de cuál es cada paquete, hay que atribuirlos uno por uno` }
    : !c.ids.length ? { code: "SIN_CANDIDATOS", text: "no hay paquetes sin atribuir que cumplan las condiciones" }
    : null;
  return {
    route_stop_id: stop.route_stop_id, route_id: stop.route_id, store_id: stop.store_id, store_name: stop.store_name, fecha: stop.fecha,
    route_started_at: stop.route_started_at,
    candidatos: c.ids.length, huella: fingerprint(c.ids), delivery_ids: c.ids,
    sin_atribuir_total: c.sinAtribuirTotal,
    excluidos: Object.entries(c.excluidos).map(([code, n]) => ({ code, n, text: BULK_EXCLUSION_TEXT[code] })),
    otras_colectas_tienda: c.others.map((o) => ({ route_id: o.route_id, route_stop_id: o.route_stop_id, fecha: o.fecha, status: o.status, started_at: o.started_at, reception_status: o.reception_status })),
    declarado: stop.declared_count, conciliado, recibido_actual: recibido, recibido_resultante: resultante,
    diferencias_resultantes: compare({ declarado: stop.declared_count, conciliado, recibido: resultante }),
    bloqueo, permitido: bloqueo === null,
  };
}

// Vista previa (solo lectura, sin locks).
async function previewBulkAttribution(db, routeStopId) {
  const stop = await loadStop(db, routeStopId, { lock: false });
  return bulkSummary(stop, await bulkCandidates(db, stop), await receivedCount(db, routeStopId));
}

// Confirmación: recalcula todo dentro de la transacción con la parada
// bloqueada; si el total o la huella no son los de la vista previa, 409.
async function attributeAllUnattributed(db, routeStopId, { esperado, huella, motivo, actor }) {
  assertActor(actor);
  const why = text(motivo);
  if (!why) throw new RouteError("motivo requerido para atribuir a mano", 400);
  if (!Number.isInteger(esperado) || esperado < 1) throw new RouteError("esperado requerido: la cantidad que se vio en la vista previa", 400);
  if (typeof huella !== "string" || !huella) throw new RouteError("huella requerida: la de la vista previa", 400);
  const stop = await loadStop(db, routeStopId);
  const summary = bulkSummary(stop, await bulkCandidates(db, stop), await receivedCount(db, routeStopId));
  if (summary.bloqueo) throw new RouteError(summary.bloqueo.text, 409, { code: summary.bloqueo.code, preview: summary });
  if (summary.candidatos !== esperado || summary.huella !== huella) {
    throw new RouteError(
      `la lista de paquetes sin atribuir cambió (ahora son ${summary.candidatos}, se confirmaron ${esperado}): revisá la vista previa de nuevo`,
      409, { code: "SIN_ATRIBUIR_CHANGED", preview: summary }
    );
  }
  const res = await applyManual(db, stop, summary.delivery_ids, { observacion: `En bloque (${esperado}): ${why}`, note: why, actor });
  return { ...res, en_bloque: true, esperado };
}

// Quita un paquete de esta parada (error de atribución). No toca el estado
// físico del paquete, solo su atribución. Motivo obligatorio.
async function unattribute(db, routeStopId, { deliveryId, motivo, actor }) {
  assertActor(actor);
  const why = text(motivo);
  if (!why) throw new RouteError("motivo requerido para quitar un paquete de la colecta", 400);
  const stop = await loadStop(db, routeStopId);
  if (stop.reception_status !== "PENDIENTE") throw new RouteError("la recepción de esta parada está cerrada: reabrila primero", 409, { code: "RECEPTION_CLOSED" });
  const { rows } = await db.query(
    `UPDATE public.route_stop_pickup_reception_items SET voided_at = NOW(), voided_by = $3, void_reason = $4
      WHERE route_stop_id = $1 AND delivery_id = $2 AND voided_at IS NULL RETURNING id`,
    [routeStopId, deliveryId, actor, why]
  );
  if (!rows.length) throw new RouteError("ese paquete no está contado en esta parada", 409);
  await history(db, { routeId: stop.route_id, routeStopId, decision: "DESATRIBUIDO", deliveryId, observacion: why, actor });
  return { recibido: await receivedCount(db, routeStopId) };
}

// ÚNICA regla de cierre: CORRECTA solo si lo recibido es exactamente lo
// declarado y, con la conciliación aprobada, también lo conciliado. Current
// no interviene (es compartido por tienda y fecha). El detalle la usa para
// decir de antemano si finalizar va a pedir observación.
function closeOutcome({ recibido, declarado, conciliado }) {
  return declarado !== null && declarado !== undefined && recibido === declarado && (conciliado === null || conciliado === undefined || conciliado === recibido)
    ? "CORRECTA" : "DIFERENCIA";
}

function compare({ declarado, conciliado, recibido }) {
  return {
    vs_declarado: declarado === null ? null : recibido - declarado,
    vs_conciliado: conciliado === null ? null : recibido - conciliado,
  };
}

// Confirmación explícita de finalización (botón «Recepción finalizada» del
// picker o de coordinación). Nunca se cierra sola por llegar a la cantidad.
// CORRECTA solo si lo recibido es exactamente lo declarado y, si la
// conciliación está aprobada, también lo conciliado: en ese caso la
// confirmación alcanza, sin observación. Cualquier otra cosa (faltante,
// sobrante, sin declaración, distinto de lo conciliado) es DIFERENCIA y exige
// observación. `recibidoEsperado` (opcional) es lo que veía quien confirma: si
// mientras tanto entró o salió un paquete, 409 y se vuelve a mirar. Lo
// observado queda congelado en la parada y el historial.
async function closeReception(db, routeStopId, { actor, observacion = null, recibidoEsperado = null }) {
  assertActor(actor);
  const stop = await loadStop(db, routeStopId);
  if (stop.reception_status !== "PENDIENTE") throw new RouteError("la recepción ya está cerrada", 409, { code: "RECEPTION_CLOSED" });
  if (stop.route_status === "CANCELLED") throw new RouteError("la colecta está cancelada", 409);
  const recibido = await receivedCount(db, routeStopId);
  if (recibidoEsperado !== null && recibidoEsperado !== undefined && recibidoEsperado !== recibido) {
    throw new RouteError(`lo recibido cambió mientras tanto (ahora ${recibido}, se veían ${recibidoEsperado}): revisalo antes de confirmar`, 409, { code: "RECEPTION_CHANGED", recibido });
  }
  const declarado = stop.declared_count;
  const conciliado = conciliadoDe(stop);
  const status = closeOutcome({ recibido, declarado, conciliado });
  const why = text(observacion);
  if (status === "DIFERENCIA" && !why) {
    throw new RouteError(
      declarado === null ? "no hay cantidad declarada: cerrar con diferencia requiere una observación"
        : recibido !== declarado ? `se recibieron ${recibido} de ${declarado} declarados: cerrar con diferencia requiere una observación`
        : `se recibieron ${recibido}, pero lo conciliado es ${conciliado}: cerrar con diferencia requiere una observación`,
      400, { code: "OBSERVACION_REQUIRED" }
    );
  }
  await db.query(
    `UPDATE public.route_stop_pickups SET reception_status = $2, reception_count = $3, reception_closed_at = NOW(), reception_closed_by = $4
      WHERE route_stop_id = $1`,
    [routeStopId, status, recibido, actor]
  );
  await history(db, { routeId: stop.route_id, routeStopId, decision: "CERRADA", observed: { declarado, conciliado, recibido }, observacion: why, actor });
  return {
    route_stop_id: routeStopId, reception_status: status, recibido, declarado, conciliado,
    diferencias: compare({ declarado, conciliado, recibido }),
    fase: receptionPhase({ reception_status: status, recibido, declarado, conciliado }),
  };
}

async function reopenReception(db, routeStopId, { actor, motivo }) {
  assertActor(actor);
  const why = text(motivo);
  if (!why) throw new RouteError("motivo requerido para reabrir la recepción", 400);
  const stop = await loadStop(db, routeStopId);
  if (stop.reception_status === "PENDIENTE") throw new RouteError("la recepción no está cerrada", 409);
  await db.query(
    `UPDATE public.route_stop_pickups SET reception_status = 'PENDIENTE', reception_count = NULL, reception_closed_at = NULL, reception_closed_by = NULL
      WHERE route_stop_id = $1`,
    [routeStopId]
  );
  await history(db, {
    routeId: stop.route_id, routeStopId, decision: "REABIERTA",
    observed: { declarado: stop.declared_count, recibido: await receivedCount(db, routeStopId) }, observacion: why, actor,
  });
  return { route_stop_id: routeStopId, reception_status: "PENDIENTE" };
}

// Contadores de la ventana de recepción de una tienda (sin tope): cuántos
// paquetes de la tienda ingresaron por primera vez a depósito en la ventana,
// cuántos están atribuidos a esta parada, a otras colectas o a ninguna.
async function windowCounters(db, stop) {
  const { rows } = await db.query(
    `WITH llegada AS (${FIRST_ARRIVALS_SQL})
     SELECT count(*)::int AS recibidos_tienda,
            count(i.id) FILTER (WHERE i.route_stop_id = $3)::int AS atribuidos_esta,
            count(i.id) FILTER (WHERE i.route_stop_id <> $3)::int AS atribuidos_otras,
            count(*) FILTER (WHERE i.id IS NULL)::int AS sin_atribuir
       FROM llegada l
       LEFT JOIN public.route_stop_pickup_reception_items i ON i.delivery_id = l.delivery_id AND i.voided_at IS NULL`,
    [[stop.store_id], stop.fecha, stop.route_stop_id]
  );
  const colectas = await db.query(
    `SELECT count(*)::int AS n
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE p.store_id = $1 AND p.warehouse_id IS NULL AND r.type = 'PICKUP' AND r.status <> 'CANCELLED' AND r.scheduled_date = $2::date`,
    [stop.store_id, stop.fecha]
  );
  return { ...rows[0], colectas_tienda_fecha: colectas.rows[0].n };
}

function pageArgs({ limit, offset } = {}) {
  const l = Number.isInteger(limit) && limit > 0 ? Math.min(limit, SIN_ATRIBUIR_PAGE_MAX) : SIN_ATRIBUIR_PAGE_DEFAULT;
  const o = Number.isInteger(offset) && offset > 0 ? offset : 0;
  return { limit: l, offset: o };
}

// Detalle de solo lectura: contadores reales (sin tope), paquetes atribuidos,
// una página de los paquetes de la misma tienda que ingresaron a depósito en
// la ventana sin estar atribuidos a ninguna colecta, e historial.
async function getReception(db, routeStopId, page = {}) {
  const { limit, offset } = pageArgs(page);
  const stop = await loadStop(db, routeStopId, { lock: false });
  const items = (await db.query(
    `SELECT i.delivery_id::int AS delivery_id, i.evidence, i.actor, i.received_at, i.note,
            d.tracking::text AS tracking, d.lynx_code, d.nombre_fantasia, d.account_id::int AS account_id
       FROM public.route_stop_pickup_reception_items i JOIN public.deliveries d ON d.id = i.delivery_id
      WHERE i.route_stop_id = $1 AND i.voided_at IS NULL
      ORDER BY i.received_at, i.id`,
    [routeStopId]
  )).rows;
  const sinAtribuir = (await db.query(
    `WITH llegada AS (${FIRST_ARRIVALS_SQL})
     SELECT d.id::int AS delivery_id, d.tracking::text AS tracking, d.lynx_code, d.nombre_fantasia, l.arrived_at
       FROM llegada l JOIN public.deliveries d ON d.id = l.delivery_id
      WHERE NOT EXISTS (SELECT 1 FROM public.route_stop_pickup_reception_items i WHERE i.delivery_id = d.id AND i.voided_at IS NULL)
      ORDER BY l.arrived_at, d.id
      LIMIT $3 OFFSET $4`,
    [[stop.store_id], stop.fecha, limit, offset]
  )).rows;
  const hist = (await db.query(
    `SELECT decision, delivery_id::int AS delivery_id, declared_count_observado, conciliado_observado, recibido_observado, observacion, actor, created_at,
            count(*) OVER ()::int AS total
       FROM public.route_stop_pickup_reception_history WHERE route_stop_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`,
    [routeStopId]
  )).rows;
  const historyTotal = hist[0]?.total ?? 0;
  for (const h of hist) delete h.total;
  const counters = await windowCounters(db, stop);
  const recibido = items.length;
  const conciliado = conciliadoDe(stop);
  return {
    route_stop_id: routeStopId, route_id: stop.route_id, store_id: stop.store_id, store_name: stop.store_name, fecha: stop.fecha,
    reception_status: stop.reception_status, reception_count: stop.reception_count,
    reception_closed_at: stop.reception_closed_at, reception_closed_by: stop.reception_closed_by,
    declarado: stop.declared_count, conciliado, recibido,
    diferencias: compare({ declarado: stop.declared_count, conciliado, recibido }),
    fase: receptionPhase({ reception_status: stop.reception_status, recibido, declarado: stop.declared_count, conciliado }),
    // Si se finalizara ahora: ¿pide observación? (misma regla que el cierre).
    requiere_observacion: closeOutcome({ recibido, declarado: stop.declared_count, conciliado }) === "DIFERENCIA",
    // Cinco números separados: nunca un «0 de 248» suelto.
    contadores: {
      recibidos_tienda_ventana: counters.recibidos_tienda,
      atribuidos_esta_colecta: recibido,
      atribuidos_otras_colectas: counters.atribuidos_otras,
      sin_atribuir_total: counters.sin_atribuir,
      declarados: stop.declared_count,
      conciliados: conciliado,
      colectas_tienda_fecha: counters.colectas_tienda_fecha,
      ventana: { desde: stop.fecha, dias: 2 },
    },
    items,
    sin_atribuir: sinAtribuir,
    sin_atribuir_total: counters.sin_atribuir,
    sin_atribuir_page: { limit, offset, returned: sinAtribuir.length, total: counters.sin_atribuir, has_more: offset + sinAtribuir.length < counters.sin_atribuir },
    history: hist, history_total: historyTotal,
  };
}

// Colectas de una fecha para que el picker elija cuál está recibiendo.
async function colectasParaRecepcion(db, fecha) {
  const { rows } = await db.query(
    `SELECT r.id::int AS route_id, r.status, r.qr_token::text AS qr_token, r.notes, t.name AS template_name, r.warehouse_id::int AS warehouse_id,
            r.template_departure_id::int AS template_departure_id,
            p.route_stop_id::int AS route_stop_id, p.store_id::int AS store_id, sd.nombre_fantasia AS store_name,
            p.declared_count, p.reception_status, p.reconciliation_status, p.reconciliation_amount,
            (SELECT count(*)::int FROM public.route_stop_pickup_reception_items i WHERE i.route_stop_id = p.route_stop_id AND i.voided_at IS NULL) AS recibido
       FROM public.routes r
       JOIN public.route_stops rs ON rs.route_id = r.id
       JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id AND p.warehouse_id IS NULL
       LEFT JOIN public.store_data sd ON sd.id = p.store_id
       LEFT JOIN public.route_templates t ON t.id = r.template_id
      WHERE r.type = 'PICKUP' AND r.scheduled_date = $1::date AND r.status <> 'CANCELLED'
      ORDER BY r.departure_time NULLS LAST, r.id, rs.sequence`,
    [fecha]
  );
  const byRoute = new Map();
  for (const x of rows) {
    if (!byRoute.has(x.route_id)) {
      byRoute.set(x.route_id, { route_id: x.route_id, status: x.status, qr_token: x.qr_token, name: x.template_name ?? (x.notes || `Eventual #${x.route_id}`), warehouse_id: x.warehouse_id ?? null, template_departure_id: x.template_departure_id ?? null, stops: [] });
    }
    const conciliado = conciliadoDe(x);
    byRoute.get(x.route_id).stops.push({
      route_stop_id: x.route_stop_id, store_id: x.store_id, store_name: x.store_name,
      declarado: x.declared_count, conciliado, recibido: x.recibido, reception_status: x.reception_status,
      fase: receptionPhase({ reception_status: x.reception_status, recibido: x.recibido, declarado: x.declared_count, conciliado }),
    });
  }
  return [...byRoute.values()];
}

// «Recepcionar» sin colecta (decisión del 3-dic-2026): si el paquete todavía
// no llegó a ningún depósito (ni a un dropoff), es de una tienda con una
// colecta de HOY cuya recepción sigue abierta y nada lo va a sumar solo (no
// está atribuido y el chofer no lo escaneó al retirarlo), el escáner frena y
// ofrece esa colecta. Las paradas que el chofer marcó «sin carga» (SKIPPED)
// no cuentan. Devuelve las colectas a ofrecer (una por colecta), o [] si no
// hay que frenar. No escribe nada.
// warehouseId: el depósito del picker (solo colectas que van ahí o sin destino).
// fecha: AAAA-MM-DD; por defecto, hoy en Buenos Aires.
const ANTES_DE_PLANTA = ["ENTERED", "COLLECTED"];

async function colectasPendientesParaEscaneo(db, { deliveryId, warehouseId = null, fecha = null }) {
  const st = await db.query(
    `SELECT ds.ops_status FROM public.deliveries d LEFT JOIN public.delivery_status ds ON ds.delivery_id = d.id WHERE d.id = $1`,
    [deliveryId]
  );
  if (!st.rows.length) return [];
  const ops = st.rows[0].ops_status ?? null;
  if (ops !== null && !ANTES_DE_PLANTA.includes(ops)) return [];
  if (await liveItem(db, deliveryId)) return [];
  // Ya entró a algún depósito o dropoff (después pudo volver a COLLECTED).
  if (await hasArrivalEvidence(db, deliveryId)) return [];
  const escaneado = await db.query(
    `SELECT 1 FROM public.route_stop_deliveries rsd
       JOIN public.route_stops rs ON rs.id = rsd.route_stop_id AND rs.type = 'PICKUP'
       JOIN public.routes r ON r.id = rs.route_id AND r.status <> 'CANCELLED'
       JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id AND p.warehouse_id IS NULL
      WHERE rsd.delivery_id = $1 AND rsd.outcome = 'COLLECTED' LIMIT 1`,
    [deliveryId]
  );
  if (escaneado.rows.length) return [];
  const { rows } = await db.query(
    `SELECT r.id::int AS route_id, MIN(p.route_stop_id)::int AS route_stop_id,
            COALESCE(MIN(t.name), NULLIF(MIN(r.notes), ''), 'Eventual #' || r.id) AS name, MIN(sd.nombre_fantasia) AS store_name
       FROM public.deliveries d
       JOIN public.route_stop_pickups p ON p.store_id = d.store_id AND p.warehouse_id IS NULL AND p.reception_status = 'PENDIENTE'
       JOIN public.route_stops rs ON rs.id = p.route_stop_id AND rs.status <> 'SKIPPED'
       JOIN public.routes r ON r.id = rs.route_id AND r.type = 'PICKUP' AND r.status <> 'CANCELLED'
       LEFT JOIN public.route_templates t ON t.id = r.template_id
       LEFT JOIN public.store_data sd ON sd.id = p.store_id
      WHERE d.id = $1
        AND r.scheduled_date = COALESCE($3::date, (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)
        AND ($2::int IS NULL OR r.warehouse_id IS NULL OR r.warehouse_id = $2::int)
      GROUP BY r.id
      ORDER BY MIN(r.departure_time) NULLS LAST, r.id`,
    [deliveryId, warehouseId, fecha]
  );
  return rows;
}

// Recepción física por tienda en la ventana de una fecha (una sola consulta):
// recibidos = primer ingreso a depósito en la ventana, atribuidos o no;
// sin_atribuir = de esos, los que no están en ninguna colecta.
async function receptionByStore(db, storeIds, fecha) {
  if (!storeIds.length) return new Map();
  const { rows } = await db.query(
    `WITH llegada AS (${FIRST_ARRIVALS_SQL})
     SELECT d.store_id::int AS store_id, count(*)::int AS recibidos,
            count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM public.route_stop_pickup_reception_items i
                                                WHERE i.delivery_id = l.delivery_id AND i.voided_at IS NULL))::int AS sin_atribuir
       FROM llegada l JOIN public.deliveries d ON d.id = l.delivery_id
      GROUP BY d.store_id`,
    [storeIds, fecha]
  );
  return new Map(rows.map((r) => [r.store_id, { recibidos: r.recibidos, sin_atribuir: r.sin_atribuir }]));
}

module.exports = {
  EVIDENCE, REJECT, SIN_ATRIBUIR_PAGE_MAX,
  attributeScan, attributeFromStoreScan, attributeManual, unattribute,
  previewBulkAttribution, attributeAllUnattributed,
  closeReception, reopenReception, getReception, colectasParaRecepcion, receptionByStore, closeOutcome,
  colectasPendientesParaEscaneo,
};
