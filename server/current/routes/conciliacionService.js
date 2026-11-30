// Conciliación administrativa de Colectas contra Current -- Etapa 1
// (solo individual; la masiva y AUTO_RECEPTION quedan para etapas
// futuras, ver informe "LYNX — Colectas: cierre funcional").
//
// current_disponible = current_total_dia - saldo_previo_aprobado, SIEMPRE
// recalculado dentro de la misma transacción que decide -- nunca se
// confía en un valor mandado desde afuera.
//
// El día de un envío para conciliar es su FECHA EFECTIVA DE COLECTA
// (delivery_status.collected_at, hora de Argentina), no su alta en Lynx
// (fecha_wynflex): un envío de OAuth creado el 15 y colectado el 16 concilia
// el 16; uno que todavía no se colectó (collected_at NULL) no suma. La
// registra collectionService.recordCollection, sea cual sea el canal
// (LightData, escaneo del chofer de Lynx). Una colecta informada tarde
// (LightData puede traer un envío días después) puede cambiar el total de
// un día ya conciliado: eso nunca modifica una conciliación ya decidida (los
// valores observados quedan congelados en el historial); solo afecta
// cálculos nuevos hechos después.
//
// Todas las funciones reciben un `db` con transacción abierta (el router
// la abre), salvo getReconciliation (lectura suelta, sin lock de fila).

const { RouteError } = require("./routeService");

function assertActor(actor) {
  if (!actor) throw new RouteError("actor requerido", 400);
}

// Un candado por tienda+fecha, exclusivo de este módulo (namespace propio
// en el hash) -- serializa cualquier decisión (aprobar/diferencia/anular)
// sobre esa combinación, incluso antes de que exista ninguna fila de
// conciliación. Mismo mecanismo que ya usa el resto del repo
// (lightdata/repository.js:55), sin infraestructura nueva.
async function lockStoreFecha(db, storeId, fecha) {
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`lynx-colecta-conciliacion:${storeId}:${fecha}`]);
}

// Carga la parada de retiro con lock de fila (salvo lock:false, para
// lecturas sueltas) y la fecha operativa del recorrido (routes.scheduled_date).
// Una parada de depósito (warehouse_id) no tiene cliente contra el cual
// conciliar -- se excluye explícitamente, nunca en silencio.
async function loadPickupForReconciliation(db, routeStopId, { lock = true } = {}) {
  const { rows } = await db.query(
    `SELECT p.route_stop_id::int AS route_stop_id, p.store_id::int AS store_id, p.warehouse_id::int AS warehouse_id,
            p.declared_count, p.reconciliation_status, p.reconciliation_amount, p.reconciled_at, p.reconciled_by,
            r.scheduled_date::text AS fecha
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE p.route_stop_id = $1
      ${lock ? "FOR UPDATE OF p" : ""}`,
    [routeStopId]
  );
  if (!rows.length) throw new RouteError("la parada no tiene detalle de retiro (no es una colecta de Store/Dropoff)", 400);
  const row = rows[0];
  if (row.store_id === null) throw new RouteError("una parada de depósito no tiene cliente contra el cual conciliar", 400);
  return row;
}

// Envíos de Current para una tienda y fecha operativa (día calendario de
// Buenos Aires, igual que dayService.resumenDelDia). ops_status es
// NOT NULL DEFAULT 'ENTERED' en el esquema actual, pero el filtro se
// escribe a prueba de NULL de todas formas: un NULL nunca debe excluir
// un envío válido por accidente si el esquema cambiara.
//
// ÚNICA definición de «Current de la tienda en la fecha»: la usan aprobar(),
// la conciliación masiva y En vivo (por lote, una consulta para todas las
// tiendas). Rango sobre el TIMESTAMP, que ya está en hora de Argentina
// (equivale a collected_at::date = fecha y usa el índice de collected_at).
// collected_at NULL (sin colecta, o colecta sin fecha conocida) queda fuera.
async function currentTotalsByStore(db, storeIds, fecha) {
  if (!storeIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT d.store_id::int AS store_id, count(*)::int AS n
       FROM public.delivery_status ds
       JOIN public.deliveries d ON d.id = ds.delivery_id
      WHERE d.store_id = ANY($1::bigint[])
        AND ds.collected_at >= $2::date AND ds.collected_at < $2::date + 1
        AND (ds.ops_status IS NULL OR ds.ops_status <> 'CANCELLED')
      GROUP BY d.store_id`,
    [storeIds, fecha]
  );
  return new Map(rows.map((r) => [r.store_id, r.n]));
}
async function currentTotal(db, storeId, fecha) {
  return (await currentTotalsByStore(db, [storeId], fecha)).get(storeId) ?? 0;
}

// ÚNICA definición del saldo consumido: suma de lo APROBADO de la tienda en la
// fecha (opcionalmente sin una parada). Solo 'APROBADA' consume saldo, por
// construcción: 'DIFERENCIA' y 'ANULADA' siempre dejan reconciliation_amount
// en NULL, así que quedan afuera de este SUM sin necesidad de un filtro aparte.
async function aprobadoByStore(db, storeIds, fecha, excludeRouteStopId = -1) {
  if (!storeIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT p.store_id::int AS store_id, COALESCE(SUM(p.reconciliation_amount), 0)::int AS n
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE p.store_id = ANY($1::bigint[]) AND r.scheduled_date = $2::date
        AND p.reconciliation_status = 'APROBADA'
        AND p.route_stop_id <> $3
      GROUP BY p.store_id`,
    [storeIds, fecha, excludeRouteStopId]
  );
  return new Map(rows.map((r) => [r.store_id, r.n]));
}
async function saldoPrevioAprobado(db, storeId, fecha, excludeRouteStopId) {
  return (await aprobadoByStore(db, [storeId], fecha, excludeRouteStopId)).get(storeId) ?? 0;
}

// Una anulación hecha por la corrección guiada comparte transacción (y por
// lo tanto NOW()) con la declaración corregida. Así se reconoce «reemplazada
// por ajuste» sin columna nueva, sin interpretar texto y sin tocar el
// historial persistido. `h` = alias de route_stop_pickup_reconciliation_history.
const causaSql = (h) => `CASE WHEN ${h}.decision = 'ANULADA' AND EXISTS (
    SELECT 1 FROM public.route_stop_pickup_declarations dc
     WHERE dc.route_stop_id = ${h}.route_stop_id AND dc.declared_at = ${h}.created_at AND dc.previous_count IS NOT NULL
  ) THEN 'AJUSTE_DECLARACION' END`;

// Comprobación atómica de lo que vio quien decide: se evalúa con la fila de
// la parada ya bloqueada (FOR UPDATE), así nadie puede cambiar la declaración
// entre la comprobación y la decisión.
function assertExpectedDeclared(stop, expectedDeclared) {
  if (expectedDeclared !== undefined && expectedDeclared !== null && stop.declared_count !== expectedDeclared) {
    throw new RouteError(
      `la cantidad declarada cambió mientras tanto (ahora es ${stop.declared_count ?? "sin informar"}, se veía ${expectedDeclared}): revisala antes de decidir`,
      409, { code: "DECLARATION_CHANGED", current: stop.declared_count }
    );
  }
}

async function insertHistory(db, routeStopId, decision, {
  declaredCount = null, currentTotalObs = null, saldoPrevioObs = null, currentDisponibleObs = null,
  cantidadAprobada = null, observacion = null, actor,
}) {
  await db.query(
    `INSERT INTO public.route_stop_pickup_reconciliation_history
       (route_stop_id, decision, declared_count_observado, current_total_observado, saldo_previo_observado, current_disponible_observado, cantidad_aprobada, observacion, actor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [routeStopId, decision, declaredCount, currentTotalObs, saldoPrevioObs, currentDisponibleObs, cantidadAprobada, observacion, actor]
  );
}

// Aprueba la conciliación de una parada. La cantidad aprobada es SIEMPRE
// la declarada -- Etapa 1 no admite un monto distinto a mano: si el saldo
// disponible no alcanza para lo declarado, corresponde marcar diferencia,
// nunca aprobar un número arbitrario. Transición válida desde PENDIENTE
// o ANULADA (una corrección pasa primero por anular; nunca se sobrescribe
// una aprobación vigente directamente).
// expectedDeclared (opcional): la cantidad declarada que veía el coordinador.
// Si cambió, 409 DECLARATION_CHANGED y no se aprueba nada. Aprobar menos que
// el disponible es válido: el resto queda para otras colectas de la tienda.
async function aprobar(db, routeStopId, { actor, expectedDeclared } = {}) {
  assertActor(actor);
  const stop = await loadPickupForReconciliation(db, routeStopId);
  assertExpectedDeclared(stop, expectedDeclared);
  await lockStoreFecha(db, stop.store_id, stop.fecha);

  const declared = stop.declared_count;
  if (!(Number.isInteger(declared) && declared > 0)) {
    throw new RouteError("la parada no tiene una cantidad declarada positiva para conciliar", 400);
  }

  const currentTot = await currentTotal(db, stop.store_id, stop.fecha);
  const saldoPrevio = await saldoPrevioAprobado(db, stop.store_id, stop.fecha, routeStopId);
  const disponible = currentTot - saldoPrevio;

  if (declared > disponible) {
    throw new RouteError(
      `la cantidad declarada (${declared}) supera el saldo disponible (${disponible}) de Current para esta tienda y fecha`,
      409,
      { current_total: currentTot, saldo_previo: saldoPrevio, disponible, declared }
    );
  }

  const upd = await db.query(
    `UPDATE public.route_stop_pickups
        SET reconciliation_status = 'APROBADA', reconciliation_amount = $2, reconciled_at = NOW(), reconciled_by = $3
      WHERE route_stop_id = $1 AND reconciliation_status IN ('PENDIENTE', 'ANULADA')
      RETURNING route_stop_id`,
    [routeStopId, declared, actor]
  );
  if (!upd.rows.length) throw new RouteError("la conciliación ya fue revisada por otro usuario", 409);

  await insertHistory(db, routeStopId, "APROBADA", {
    declaredCount: declared, currentTotalObs: currentTot, saldoPrevioObs: saldoPrevio, currentDisponibleObs: disponible,
    cantidadAprobada: declared, actor,
  });

  return { route_stop_id: routeStopId, reconciliation_status: "APROBADA", reconciliation_amount: declared };
}

// Marca diferencia: nunca consume saldo (reconciliation_amount queda
// NULL), observación obligatoria. Deja los valores observados en el
// historial para poder reconstruir qué vio el coordinador en ese momento.
async function marcarDiferencia(db, routeStopId, { actor, observacion, expectedDeclared } = {}) {
  assertActor(actor);
  if (!observacion || !observacion.trim()) throw new RouteError("observación requerida para marcar diferencia", 400);
  const stop = await loadPickupForReconciliation(db, routeStopId);
  assertExpectedDeclared(stop, expectedDeclared);
  await lockStoreFecha(db, stop.store_id, stop.fecha);

  const currentTot = await currentTotal(db, stop.store_id, stop.fecha);
  const saldoPrevio = await saldoPrevioAprobado(db, stop.store_id, stop.fecha, routeStopId);
  const disponible = currentTot - saldoPrevio;

  const upd = await db.query(
    `UPDATE public.route_stop_pickups
        SET reconciliation_status = 'DIFERENCIA', reconciliation_amount = NULL, reconciled_at = NOW(), reconciled_by = $2
      WHERE route_stop_id = $1 AND reconciliation_status IN ('PENDIENTE', 'ANULADA')
      RETURNING route_stop_id`,
    [routeStopId, actor]
  );
  if (!upd.rows.length) throw new RouteError("la conciliación ya fue revisada por otro usuario", 409);

  await insertHistory(db, routeStopId, "DIFERENCIA", {
    declaredCount: stop.declared_count, currentTotalObs: currentTot, saldoPrevioObs: saldoPrevio, currentDisponibleObs: disponible,
    observacion, actor,
  });

  return { route_stop_id: routeStopId, reconciliation_status: "DIFERENCIA" };
}

// Anula una conciliación vigente (APROBADA o DIFERENCIA): libera el saldo
// que hubiera consumido (si era APROBADA) para que otra parada pueda
// volver a usarlo, y deja esta parada en condiciones de ser aprobada de
// nuevo (nunca se reescribe la decisión anterior -- queda en el historial).
async function anular(db, routeStopId, { actor, motivo } = {}) {
  assertActor(actor);
  if (!motivo || !motivo.trim()) throw new RouteError("motivo requerido para anular", 400);
  const stop = await loadPickupForReconciliation(db, routeStopId);
  await lockStoreFecha(db, stop.store_id, stop.fecha);

  const upd = await db.query(
    `UPDATE public.route_stop_pickups
        SET reconciliation_status = 'ANULADA', reconciliation_amount = NULL, reconciled_at = NOW(), reconciled_by = $2
      WHERE route_stop_id = $1 AND reconciliation_status IN ('APROBADA', 'DIFERENCIA')
      RETURNING route_stop_id`,
    [routeStopId, actor]
  );
  if (!upd.rows.length) throw new RouteError("no hay una conciliación vigente para anular", 409);

  await insertHistory(db, routeStopId, "ANULADA", {
    declaredCount: stop.declared_count, observacion: motivo, actor,
  });

  return { route_stop_id: routeStopId, reconciliation_status: "ANULADA" };
}

// Lectura suelta (sin lock de fila): estado vigente + saldo recalculado al
// momento + historial completo. El saldo mostrado acá es informativo --
// aprobar/marcarDiferencia lo vuelven a calcular dentro de su propia
// transacción, nunca confían en este valor.
async function getReconciliation(db, routeStopId) {
  const stop = await loadPickupForReconciliation(db, routeStopId, { lock: false });
  const currentTot = await currentTotal(db, stop.store_id, stop.fecha);
  const saldoPrevio = await saldoPrevioAprobado(db, stop.store_id, stop.fecha, routeStopId);
  const disponible = currentTot - saldoPrevio;
  const history = await db.query(
    `SELECT h.decision, h.declared_count_observado, h.current_total_observado, h.saldo_previo_observado, h.current_disponible_observado,
            h.cantidad_aprobada, h.observacion, h.actor, h.created_at, ${causaSql("h")} AS causa
       FROM public.route_stop_pickup_reconciliation_history h
      WHERE h.route_stop_id = $1 ORDER BY h.created_at DESC, h.id DESC`,
    [routeStopId]
  );
  const declared = stop.declared_count;
  return {
    route_stop_id: routeStopId,
    store_id: stop.store_id,
    fecha: stop.fecha,
    declared_count: stop.declared_count,
    reconciliation_status: stop.reconciliation_status,
    reconciliation_amount: stop.reconciliation_amount,
    reconciled_at: stop.reconciled_at,
    reconciled_by: stop.reconciled_by,
    current_total: currentTot,
    saldo_previo: saldoPrevio,
    current_disponible: disponible,
    // Si se aprueba lo declarado, cuánto de Current queda para otras colectas
    // de la tienda (no es un error: Current es compartido por tienda y fecha).
    // null si no hay declaración positiva; negativo = no alcanza.
    queda_para_otras: Number.isInteger(declared) && declared > 0 ? disponible - declared : null,
    history: history.rows,
  };
}

// =====================================================================
// Etapa 2: conciliación masiva. Reutiliza aprobar() tal cual -- ninguna
// regla de elegibilidad se duplica acá, solo se decide A QUIÉN se la
// aplica y CUÁNDO excluirla sin intentarlo.
// =====================================================================

// Candidatos "por jornada": toda parada PICKUP de una fecha operativa
// (con cliente o depósito -- la clasificación filtra depósito después,
// para poder informarlo como excluido en vez de nunca mencionarlo).
async function stopsPorJornada(db, fecha) {
  const { rows } = await db.query(
    `SELECT p.route_stop_id::int AS route_stop_id
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE r.scheduled_date = $1::date AND r.type = 'PICKUP'
      ORDER BY p.route_stop_id`,
    [fecha]
  );
  return rows.map((r) => r.route_stop_id);
}

// Candidatos "por recorrido": toda parada PICKUP de un recorrido puntual.
async function stopsPorRecorrido(db, routeId) {
  const { rows } = await db.query(
    `SELECT p.route_stop_id::int AS route_stop_id
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
      WHERE rs.route_id = $1
      ORDER BY p.route_stop_id`,
    [routeId]
  );
  return rows.map((r) => r.route_stop_id);
}

async function loadManyForClasificacion(db, routeStopIds) {
  if (!routeStopIds.length) return [];
  const { rows } = await db.query(
    `SELECT p.route_stop_id::int AS route_stop_id, p.store_id::int AS store_id, p.warehouse_id::int AS warehouse_id,
            p.declared_count, p.reconciliation_status,
            r.scheduled_date::text AS fecha
       FROM public.route_stop_pickups p
       JOIN public.route_stops rs ON rs.id = p.route_stop_id
       JOIN public.routes r ON r.id = rs.route_id
      WHERE p.route_stop_id = ANY($1::bigint[])`,
    [routeStopIds]
  );
  return rows;
}

// Clasifica cada candidato y agrupa por tienda+fecha para detectar saldo
// ambiguo: si DOS O MÁS candidatos de la misma tienda+fecha declaran en
// conjunto más de lo disponible, no hay evidencia para decidir a cuál le
// corresponde el faltante -- se excluye el GRUPO entero (nunca se elige
// arbitrariamente por orden cronológico ni por id). Si el conjunto
// declarado cabe entero en el disponible, no hay ambigüedad real (a
// todos les alcanza, en cualquier orden), así que quedan elegibles.
async function clasificarCandidatos(db, routeStopIds) {
  const rows = await loadManyForClasificacion(db, routeStopIds);
  const result = {
    elegibles: [], yaAprobadas: [], diferenciasPendientes: [], sinDeclaracion: [],
    depositosExcluidos: [], ambiguosExcluidos: [], grupos: [],
  };

  const conCliente = [];
  for (const r of rows) {
    if (r.store_id === null) { result.depositosExcluidos.push(r.route_stop_id); continue; }
    conCliente.push(r);
  }

  const candidatos = [];
  for (const r of conCliente) {
    if (r.reconciliation_status === "APROBADA") { result.yaAprobadas.push(r.route_stop_id); continue; }
    if (r.reconciliation_status === "DIFERENCIA") { result.diferenciasPendientes.push(r.route_stop_id); continue; }
    if (!(Number.isInteger(r.declared_count) && r.declared_count > 0)) { result.sinDeclaracion.push(r.route_stop_id); continue; }
    candidatos.push(r); // PENDIENTE o ANULADA, con declaración positiva
  }

  const grupos = new Map(); // "storeId:fecha" -> filas
  for (const r of candidatos) {
    const key = `${r.store_id}:${r.fecha}`;
    if (!grupos.has(key)) grupos.set(key, []);
    grupos.get(key).push(r);
  }

  // Current y lo ya aprobado de TODAS las tiendas del lote, con las mismas
  // funciones que usa aprobar(): dos consultas por fecha (no dos por tienda).
  const porFecha = new Map(); // fecha -> Set(storeId)
  for (const miembros of grupos.values()) {
    const { store_id: s, fecha: f } = miembros[0];
    if (!porFecha.has(f)) porFecha.set(f, new Set());
    porFecha.get(f).add(s);
  }
  const hechos = new Map(); // fecha -> { current: Map, aprobado: Map }
  for (const [f, stores] of porFecha) {
    const ids = [...stores];
    // Saldo ya aprobado de esas tiendas+fecha, sin excluir paradas: los
    // miembros del grupo todavía no están aprobados en este punto.
    const [current, aprobado] = await Promise.all([currentTotalsByStore(db, ids, f), aprobadoByStore(db, ids, f)]);
    hechos.set(f, { current, aprobado });
  }

  for (const miembros of grupos.values()) {
    const storeId = miembros[0].store_id;
    const fecha = miembros[0].fecha;
    const declaradoGrupo = miembros.reduce((acc, r) => acc + r.declared_count, 0);
    const currentTot = hechos.get(fecha).current.get(storeId) ?? 0;
    const saldoPrevio = hechos.get(fecha).aprobado.get(storeId) ?? 0;
    const disponibleGrupo = currentTot - saldoPrevio;
    const ambiguo = miembros.length > 1 && declaradoGrupo > disponibleGrupo;
    result.grupos.push({
      store_id: storeId, fecha, route_stop_ids: miembros.map((m) => m.route_stop_id),
      declarado_total: declaradoGrupo, current_total: currentTot, saldo_previo: saldoPrevio,
      disponible: disponibleGrupo, ambiguo,
    });
    if (ambiguo) {
      for (const m of miembros) {
        result.ambiguosExcluidos.push({
          route_stop_id: m.route_stop_id, store_id: storeId, fecha,
          motivo: `grupo ambiguo: ${miembros.length} colectas de esta tienda y fecha declaran ${declaradoGrupo} en conjunto, pero el disponible es ${disponibleGrupo} -- sin evidencia para atribuir el faltante a una colecta en particular`,
        });
      }
    } else {
      for (const m of miembros) result.elegibles.push(m.route_stop_id);
    }
  }

  return result;
}

// Vista previa de solo lectura -- nunca toma el advisory lock, nunca
// reserva saldo. Lo que informa puede quedar desactualizado para el
// momento de confirmar (otra aprobación concurrente, una declaración que
// cambió) -- confirmarMasivo() vuelve a clasificar desde cero, nunca
// confía en este resultado.
async function previewMasivo(db, routeStopIds) {
  const clasificacion = await clasificarCandidatos(db, routeStopIds);
  return { route_stop_ids: routeStopIds, ...clasificacion };
}

// Confirma el lote. Reutiliza aprobar() sin modificarlo: se procesa UNA
// TRANSACCIÓN POR GRUPO tienda+fecha (nunca una por parada) -- para un
// grupo de un solo miembro esto es exactamente lo mismo que antes, pero
// para un grupo de 2+ miembros cuya elegibilidad conjunta dependía de que
// la suma declarada cupiera en el disponible, procesarlos en la MISMA
// transacción es lo que evita que el grupo quede aprobado a medias: el
// advisory lock de esa tienda+fecha (lockStoreFecha, adentro de la propia
// aprobar()) se toma en la primera parada del grupo y queda retenido
// -- pg_advisory_xact_lock es reentrante dentro de la misma transacción
// -- hasta el COMMIT o ROLLBACK final, así que ningún otro proceso puede
// tocar esa tienda+fecha mientras el grupo se resuelve. Cada aprobar()
// sucesivo del mismo grupo ve (dentro de la misma transacción) el saldo
// ya consumido por los miembros anteriores del propio grupo, así que la
// elegibilidad conjunta queda revalidada de manera incremental y exacta,
// sin duplicar la suma como una regla aparte. Si cualquier miembro falla,
// se hace ROLLBACK del grupo completo -- ninguno de sus miembros queda
// aprobado, aunque algún otro miembro anterior del mismo grupo ya hubiera
// pasado su propio chequeo en esta misma transacción. Entre grupos
// distintos (tienda+fecha distinta) el resultado sigue siendo parcial por
// construcción: un grupo nunca bloquea ni revierte a otro.
async function confirmarMasivo(pool, routeStopIds, { actor } = {}) {
  assertActor(actor);
  const clasificacion = await clasificarCandidatos(pool, routeStopIds);
  const omitidos = [];
  for (const id of clasificacion.yaAprobadas) omitidos.push({ route_stop_id: id, motivo: "ya estaba aprobada" });
  for (const id of clasificacion.diferenciasPendientes) omitidos.push({ route_stop_id: id, motivo: "tiene una diferencia pendiente de resolución: requiere intervención individual" });
  for (const id of clasificacion.sinDeclaracion) omitidos.push({ route_stop_id: id, motivo: "sin una cantidad declarada positiva" });
  for (const id of clasificacion.depositosExcluidos) omitidos.push({ route_stop_id: id, motivo: "parada de depósito: no tiene cliente contra el cual conciliar" });
  for (const a of clasificacion.ambiguosExcluidos) omitidos.push(a);

  const aprobados = [];
  const grupos = clasificacion.grupos.filter((g) => !g.ambiguo && g.route_stop_ids.length > 0);
  for (const grupo of grupos) {
    const client = await pool.connect();
    const resultadosGrupo = [];
    try {
      await client.query("BEGIN");
      for (const routeStopId of grupo.route_stop_ids) {
        resultadosGrupo.push(await aprobar(client, routeStopId, { actor }));
      }
      await client.query("COMMIT");
      // Solo se incorpora a `aprobados` DESPUÉS del COMMIT -- antes de eso
      // no hay garantía de que el grupo haya quedado persistido.
      aprobados.push(...resultadosGrupo);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      // Recalculado al momento de confirmar, nunca al momento del
      // preview -- si algo cambió entre medio (otra aprobación
      // concurrente, una anulación, saldo que ya no alcanza), queda
      // informado acá con el motivo real, nunca como un éxito silencioso.
      // Todo el grupo se informa omitido parejo: ninguno de sus miembros
      // quedó aprobado, aunque alguno hubiera pasado su propio chequeo
      // antes de que otro miembro del mismo grupo fallara.
      for (const routeStopId of grupo.route_stop_ids) {
        omitidos.push({ route_stop_id: routeStopId, motivo: `el grupo (misma tienda y fecha) no se pudo confirmar en conjunto: ${err.message}` });
      }
    } finally {
      client.release();
    }
  }

  return { aprobados, omitidos };
}

module.exports = {
  aprobar, marcarDiferencia, anular, getReconciliation, currentTotal, saldoPrevioAprobado,
  currentTotalsByStore, aprobadoByStore, causaSql,
  stopsPorJornada, stopsPorRecorrido, clasificarCandidatos, previewMasivo, confirmarMasivo,
};
