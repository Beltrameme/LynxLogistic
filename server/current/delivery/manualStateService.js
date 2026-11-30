// Etapa B: cambiar a mano el estado de los envíos NATIVOS (External API o
// panel), de a uno o en tanda, desde Admin → Envíos → Estado de envíos.
//
// Es para lo que la operación no resuelve sola: envíos sin gemelo de
// LightData, con dos candidatos, o una corrección puntual (la tienda canceló
// por teléfono). No es un segundo sistema de estados: cada paso pasa por
// opsService.transition() con source 'admin', así queda su evento, se encola
// el webhook y el seguimiento público lo muestra igual que cualquier cambio.
//
// Solo cuatro destinos: Colectado, En camino, Entregado y Cancelado. A
// Entregado se llega en cadena (ENTERED → COLLECTED → OUT_FOR_DELIVERY →
// DELIVERED), cada paso con el mismo motivo. Se registran ESTADOS, no
// colectas, recorridos, estanterías ni cobros: nunca se crean filas de
// recorrido, colecta ni Baúl.
//
// Se bloquea (con el motivo a la vista) lo que se opera por otro lado:
//   - no nativos (Mercado Libre, LightData);
//   - Turbo;
//   - con recorrido (route_stop_deliveries) o en estantería;
//   - recibidos en el depósito, asignados o sin entregar con el chofer;
//   - vinculados a su gemelo de LightData (los mueve la conciliación,
//     integrations/lightdata/nativeTwin.js);
//   - ya entregados o cancelados (irreversibles);
//   - Entregado con cobro contra entrega: el efectivo se registra cuando
//     entrega el chofer (Baúl), no acá.
//
// Liquidaciones, Elite, Totales y Reportes leen legacy.*: un cambio manual
// sobre un nativo no los toca.

const ops = require("./opsService");
const { NATIVE_DELIVERY_SQL } = require("./nativeDelivery");
const { publicStatusOf } = require("./publicStatus");
const nativeTwin = require("../../integrations/lightdata/nativeTwin");

const { OPS } = ops;
const TARGETS = Object.freeze([OPS.COLLECTED, OPS.OUT_FOR_DELIVERY, OPS.DELIVERED, OPS.CANCELLED]);
const CHAIN = [OPS.ENTERED, OPS.COLLECTED, OPS.OUT_FOR_DELIVERY, OPS.DELIVERED];
const MAX_BATCH = 200;
const MAX_LIST = 500;
const REASON_MIN = 3;
const REASON_MAX = 500;


// Estados que solo se alcanzan con el escáner o un recorrido.
const OPERATED_ELSEWHERE = {
  ARRIVED_WAREHOUSE: "Está recibido en el depósito: se opera con el escáner",
  SHELVED: "Está en una estantería: se opera con el escáner",
  ASSIGNED_TO_ROUTE: "Está asignado a un recorrido",
  NOT_DELIVERED: "Está sin entregar en manos de un chofer",
};

class ManualStateError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = "ManualStateError";
    this.statusCode = statusCode;
  }
}

/* ---------- reglas puras ---------- */

// Camino mínimo desde `from` hasta `to`, o null si no se puede (atrás, mismo
// estado, terminal o fuera de la cadena).
function pathTo(from, to) {
  if (!TARGETS.includes(to)) return null;
  if (ops.TERMINAL.has(from)) return null;
  if (to === OPS.CANCELLED) return [OPS.CANCELLED];
  const i = CHAIN.indexOf(from);
  const j = CHAIN.indexOf(to);
  if (i < 0 || j <= i) return null;
  return CHAIN.slice(i + 1, j + 1);
}

// Motivo por el que el envío NO se puede tocar a mano, sea cual sea el
// destino. null = gestionable.
function blockReason(row) {
  if (!row) return "El envío no existe";
  if (!row.native) return "No es un envío nativo de Lynx (viene de Mercado Libre o LightData)";
  if (row.is_turbo) return "Es Turbo: se opera desde Turbo";
  if (row.ops_status === OPS.DELIVERED) return "Ya está entregado";
  if (row.ops_status === OPS.CANCELLED) return "Ya está cancelado";
  if (row.has_route) return "Tuvo recorrido con chofer";
  if (row.shelf_id != null) return "Está en una estantería";
  if (OPERATED_ELSEWHERE[row.ops_status]) return OPERATED_ELSEWHERE[row.ops_status];
  if (row.linked) {
    const id = row.lightdata_id ? ` ${row.lightdata_id}` : "";
    const dice = row.lightdata_estado ? ` (dice «${row.lightdata_estado}»)` : "";
    return `Vinculado a LightData${id}${dice}: lo mueve la conciliación`;
  }
  return null;
}

// Motivo por el que no puede ir a `to` (incluye blockReason). null = se puede.
function targetBlockReason(row, to) {
  const base = blockReason(row);
  if (base) return base;
  if (!TARGETS.includes(to)) return "Estado de destino no permitido";
  if (to === OPS.DELIVERED && Number(row.cobranza) > 0) {
    return "Tiene cobro contra entrega: se entrega con el chofer para registrar el efectivo";
  }
  if (!pathTo(row.ops_status, to)) return "Ya está en ese estado o más adelante";
  return null;
}

function allowedTargets(row) {
  return TARGETS.filter((to) => targetBlockReason(row, to) === null);
}

function normalizeIds(ids) {
  if (!Array.isArray(ids)) throw new ManualStateError("Falta la lista de envíos");
  const out = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!out.length) throw new ManualStateError("Falta la lista de envíos");
  if (out.length > MAX_BATCH) throw new ManualStateError(`Se pueden cambiar hasta ${MAX_BATCH} envíos por vez`);
  return out;
}

function normalizeTarget(to) {
  const t = String(to ?? "").trim().toUpperCase();
  if (!TARGETS.includes(t)) throw new ManualStateError(`Estado inválido. Valores aceptados: ${TARGETS.join(", ")}`);
  return t;
}

function normalizeReason(reason) {
  const r = String(reason ?? "").trim().replace(/\s+/g, " ");
  if (r.length < REASON_MIN) throw new ManualStateError("El motivo es obligatorio");
  if (r.length > REASON_MAX) throw new ManualStateError(`El motivo no puede pasar de ${REASON_MAX} caracteres`);
  return r;
}

/* ---------- base ---------- */

// La conciliación es opcional: sin su tabla (migración no corrida) nada
// está vinculado.
async function linkedSql(db) {
  const { rows } = await db.query(`SELECT to_regclass('public.native_lightdata_links') IS NOT NULL AS ok`);
  return rows[0].ok;
}

// hasLinks: existe la tabla de la conciliación. Solo cuenta el vínculo
// activo (uno desvinculado a mano ya no lo mueve LightData).
function rowSelect(hasLinks) {
  const linkJoin = hasLinks
    ? `LEFT JOIN public.native_lightdata_links lk ON lk.delivery_id = d.id AND lk.unlinked_at IS NULL`
    : `LEFT JOIN (SELECT NULL::bigint AS delivery_id, NULL::bigint AS lightdata_id, NULL::text AS last_estado) lk ON FALSE`;
  return `SELECT d.id::int AS id, d.lynx_code, d.external_reference, d.store_id::int AS store_id,
                 d.nombre_fantasia, d.nombre_destinatario, d.direccion, d.localidad,
                 d.codigo_postal, d.postal_code_norm, d.method,
                 ds.ops_status, ds.ops_status_at, ds.shelf_id, ds.fecha_wynflex, ds.status, ds.label_printed_at,
                 ${NATIVE_DELIVERY_SQL} AS native,
                 COALESCE(d.is_turbo, FALSE) AS is_turbo,
                 EXISTS (SELECT 1 FROM public.route_stop_deliveries x WHERE x.delivery_id = d.id) AS has_route,
                 COALESCE(df.importe_cobranza, 0)::float AS cobranza,
                 (lk.delivery_id IS NOT NULL) AS linked,
                 lk.lightdata_id::text AS lightdata_id, lk.last_estado AS lightdata_estado
            FROM public.deliveries d
            JOIN public.delivery_status ds ON ds.delivery_id = d.id
            LEFT JOIN public.delivery_financials df ON df.delivery_id = d.id
            ${linkJoin}`;
}

function present(row) {
  const blocked = blockReason(row);
  return {
    id: row.id,
    lynx_code: row.lynx_code,
    external_reference: row.external_reference,
    store_id: row.store_id,
    nombre_fantasia: row.nombre_fantasia,
    nombre_destinatario: row.nombre_destinatario,
    direccion: row.direccion,
    localidad: row.localidad,
    postal_code: row.postal_code_norm ?? row.codigo_postal,
    origin: row.method === "external" ? "api" : "panel",
    fecha_wynflex: row.fecha_wynflex,
    ops_status: row.ops_status,
    ops_status_at: row.ops_status_at,
    public_status: publicStatusOf(row.ops_status, row.label_printed_at, false),
    status: row.status,
    cobranza: Number(row.cobranza) || 0,
    linked: !!row.linked,
    lightdata_id: row.lightdata_id ?? null,
    lightdata_estado: row.lightdata_estado ?? null,
    blocked,
    allowed_targets: blocked ? [] : allowedTargets(row),
  };
}

// Listado de nativos con filtros. Los bloqueados vienen con su motivo.
async function list(db, q = {}) {
  const linked = await linkedSql(db);
  const where = [NATIVE_DELIVERY_SQL];
  const params = [];
  const add = (v) => { params.push(v); return `$${params.length}`; };

  if (q.date_from) where.push(`ds.fecha_wynflex >= ${add(q.date_from)}::date`);
  if (q.date_to) where.push(`ds.fecha_wynflex < ${add(q.date_to)}::date + interval '1 day'`);
  if (q.store_id) where.push(`d.store_id = ${add(Number(q.store_id))}`);
  if (q.ops_status) where.push(`ds.ops_status = ${add(String(q.ops_status).toUpperCase())}`);
  if (q.origin === "api") where.push(`d.method = 'external'`);
  if (q.origin === "panel") where.push(`d.method = 'manual'`);
  const text = String(q.q ?? "").trim();
  if (text) {
    const like = add(`%${text}%`);
    const exact = /^\d+$/.test(text) ? ` OR d.id = ${add(Number(text))}` : "";
    where.push(`(d.lynx_code ILIKE ${like} OR d.external_reference ILIKE ${like} OR d.nombre_destinatario ILIKE ${like}${exact})`);
  }

  const { rows } = await db.query(
    `${rowSelect(linked)}
      WHERE ${where.join(" AND ")}
      ORDER BY ds.fecha_wynflex DESC NULLS LAST, d.id DESC
      LIMIT ${MAX_LIST + 1}`,
    params
  );
  let items = rows.map(present);
  if (q.manageable === "true") items = items.filter((r) => !r.blocked);
  if (q.manageable === "false") items = items.filter((r) => r.blocked);
  return { deliveries: items.slice(0, MAX_LIST), truncated: rows.length > MAX_LIST };
}

async function loadRows(db, ids, { lock = false } = {}) {
  const linked = await linkedSql(db);
  const { rows } = await db.query(
    `${rowSelect(linked)} WHERE d.id = ANY($1::bigint[])${lock ? " FOR UPDATE OF ds" : ""}`,
    [ids]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

// Qué pasaría, sin escribir nada.
async function preview(db, { ids, to }) {
  const list_ = normalizeIds(ids);
  const target = normalizeTarget(to);
  const rows = await loadRows(db, list_);
  const items = list_.map((id) => {
    const row = rows.get(id);
    const blocked = targetBlockReason(row, target);
    return {
      id,
      lynx_code: row?.lynx_code ?? null,
      from: row?.ops_status ?? null,
      steps: blocked ? [] : pathTo(row.ops_status, target),
      blocked,
    };
  });
  return { to: target, items, applicable: items.filter((i) => !i.blocked).length };
}

// Un envío, en su propia transacción: relee con lock, revalida y aplica la
// cadena. Si algo falla, ese envío queda como estaba y la tanda sigue.
async function applyOne(pool, id, target, reason, actor) {
  return ops.withTx(pool, async (client) => {
    const row = (await loadRows(client, [id], { lock: true })).get(id);
    const blocked = targetBlockReason(row, target);
    if (blocked) return { id, result: "skipped", reason: blocked, steps: [] };

    const steps = pathTo(row.ops_status, target);
    const notes = `Cambio manual: ${reason}`;
    for (const step of steps) {
      await ops.transition(client, id, step, { source: "admin", actor, notes });
    }
    // delivery_status.status no se toca: la API lo expone como `status` y
    // el estado real es ops_status (public_status).
    await client.query(
      `UPDATE public.delivery_status
          SET updated_by = $2, updated_at = NOW(),
              completed_at = CASE WHEN $3 THEN COALESCE(completed_at, NOW()) ELSE completed_at END
        WHERE delivery_id = $1`,
      [id, actor, target === OPS.DELIVERED]
    );
    return { id, result: "applied", from: row.ops_status, steps };
  });
}

async function apply(pool, { ids, to, reason }, user) {
  const list_ = normalizeIds(ids);
  const target = normalizeTarget(to);
  const why = normalizeReason(reason);
  const actor = user?.username ?? (user?.id != null ? `user:${user.id}` : "admin");
  const results = [];
  for (const id of list_) {
    try {
      results.push(await applyOne(pool, id, target, why, actor));
    } catch (err) {
      results.push({ id, result: "error", reason: String(err.message).slice(0, 300), steps: [] });
    }
  }
  const count = (k) => results.filter((r) => r.result === k).length;
  return { to: target, results, applied: count("applied"), skipped: count("skipped"), errors: count("error") };
}

// Desvincular a mano un nativo de su gemelo de LightData (vínculo equivocado,
// o el gemelo se trabó). Queda registrado con usuario y motivo; desde ahí el
// envío se mueve desde esta pantalla.
async function unlinkTwin(db, { id, reason }, user) {
  const deliveryId = Number(id);
  if (!Number.isInteger(deliveryId) || deliveryId <= 0) throw new ManualStateError("Falta el envío");
  const why = normalizeReason(reason);
  if (!(await linkedSql(db))) throw new ManualStateError("El envío no está vinculado a LightData", 404);
  const by = user?.username ?? (user?.id != null ? `user:${user.id}` : "admin");
  const ok = await nativeTwin.unlink(db, deliveryId, { by, reason: why });
  if (!ok) throw new ManualStateError("El envío no está vinculado a LightData", 404);
  return { id: deliveryId, unlinked: true };
}

// Los envíos nativos no se cambian por PUT /:id/status (no deja evento ni
// webhook): van por acá.
async function isNative(db, deliveryId) {
  const { rows } = await db.query(`SELECT ${NATIVE_DELIVERY_SQL} AS native FROM public.deliveries d WHERE d.id = $1`, [deliveryId]);
  return !!rows[0]?.native;
}

module.exports = {
  TARGETS, MAX_BATCH, ManualStateError,
  pathTo, blockReason, targetBlockReason, allowedTargets,
  normalizeIds, normalizeTarget, normalizeReason,
  list, preview, apply, unlinkTwin, isNative,
};
