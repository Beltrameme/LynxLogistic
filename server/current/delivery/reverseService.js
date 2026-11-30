// Logística inversa de un envío (B2). Tres etapas, cada una con su fuente:
//   solicitado  deliveries.reverse_kind / reverse_note (lo marca coordinación)
//   declarado   route_stop_deliveries.closure + return_item (el chofer, al entregar)
//   recibido    baul_movements ITEM (el picker, en el Baúl)
// La solicitud no es custodia: el Baúl cuenta solo lo declarado. Lo solicitado
// y entregado sin declarar queda «a verificar» (baulService.reverseToVerify).
// Cada cambio de la solicitud se registra en delivery_reverse_log.

const { HttpError } = require("../../utils/http");

const REVERSE_KINDS = ["CAMBIO", "RECUPERO", "VA_Y_VUELVE", "OTRO"];
const NOTE_MAX = 500;

const blank = (v) => v === undefined || v === null || String(v).trim() === "";

function normalize({ kind, note } = {}) {
  const k = blank(kind) ? null : String(kind).trim().toUpperCase();
  if (k !== null && !REVERSE_KINDS.includes(k)) {
    throw new HttpError(`tipo de logística inversa inválido: ${kind} (${REVERSE_KINDS.join(", ")}, o vacío para quitarla)`, 400);
  }
  const n = blank(note) ? null : String(note).trim();
  if (n !== null && n.length > NOTE_MAX) throw new HttpError(`la observación puede tener hasta ${NOTE_MAX} caracteres`, 400);
  if (k === null && n !== null) throw new HttpError("una observación va con un tipo de logística inversa", 400);
  return { kind: k, note: n };
}

// Lo que el chofer declaró (última entrega) y lo que recibió el picker.
async function stages(db, deliveryId) {
  const [declared, received] = await Promise.all([
    db.query(
      `SELECT rsd.id::int AS rsd_id, rsd.closure, rsd.return_item, rsd.outcome_at, r.driver_id::int AS driver_id, r.id::int AS route_id
         FROM public.route_stop_deliveries rsd
         JOIN public.route_stops rs ON rs.id = rsd.route_stop_id
         JOIN public.routes r ON r.id = rs.route_id
        WHERE rsd.delivery_id = $1 AND rsd.outcome = 'DELIVERED'
        ORDER BY rsd.outcome_at DESC NULLS LAST, rsd.id DESC LIMIT 1`,
      [deliveryId]
    ),
    db.query(
      `SELECT id::int AS movement_id, closure, notes, created_by, created_at
         FROM public.baul_movements
        WHERE delivery_id = $1 AND kind = 'ITEM' AND voided_at IS NULL
        ORDER BY id DESC LIMIT 1`,
      [deliveryId]
    ),
  ]);
  const d = declared.rows[0] ?? null;
  return {
    delivered: d,
    declared: d && REVERSE_KINDS.includes(d.closure) ? d : null,
    received: received.rows[0] ?? null,
  };
}

async function detail(db, deliveryId) {
  const { rows } = await db.query(
    `SELECT id::int AS delivery_id, reverse_kind, reverse_note, reverse_by, reverse_at FROM public.deliveries WHERE id = $1`,
    [deliveryId]
  );
  if (!rows.length) throw new HttpError("envío inexistente", 404);
  const [st, log] = await Promise.all([
    stages(db, deliveryId),
    db.query(
      `SELECT id::int AS id, prev_kind, prev_note, kind, note, actor, at
         FROM public.delivery_reverse_log WHERE delivery_id = $1 ORDER BY id`,
      [deliveryId]
    ),
  ]);
  const r = rows[0];
  return {
    reverse: { kind: r.reverse_kind, note: r.reverse_note, by: r.reverse_by, at: r.reverse_at },
    declared: st.declared, received: st.received,
    to_verify: !!r.reverse_kind && !!st.delivered && !st.declared && !st.received,
    log: log.rows,
  };
}

// Marca, cambia o quita (kind vacío) la solicitud. La fila del envío queda
// bloqueada: dos coordinadores a la vez se ordenan y el segundo ve lo del
// primero. Sin cambios no escribe nada (reintento idempotente). Recibido el
// objeto, la solicitud queda cerrada: no se cambia ni se reabre.
async function setReverse(db, deliveryId, input, { actor }) {
  const next = normalize(input);
  const { rows } = await db.query(
    `SELECT reverse_kind, reverse_note FROM public.deliveries WHERE id = $1 FOR UPDATE`, [deliveryId]
  );
  if (!rows.length) throw new HttpError("envío inexistente", 404);
  const prev = rows[0];
  if (prev.reverse_kind === next.kind && (prev.reverse_note ?? null) === next.note) {
    return { changed: false, ...(await detail(db, deliveryId)) };
  }
  const st = await stages(db, deliveryId);
  if (st.received) {
    throw new HttpError("lo que había que traer de vuelta ya se recibió en el Baúl: la solicitud no se cambia", 409, { code: "REVERSE_ALREADY_RECEIVED" });
  }
  await db.query(
    `INSERT INTO public.delivery_reverse_log (delivery_id, prev_kind, prev_note, kind, note, actor)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [deliveryId, prev.reverse_kind, prev.reverse_note, next.kind, next.note, actor]
  );
  await db.query(
    `UPDATE public.deliveries SET reverse_kind = $2, reverse_note = $3, reverse_by = $4, reverse_at = NOW() WHERE id = $1`,
    [deliveryId, next.kind, next.note, actor]
  );
  return { changed: true, ...(await detail(db, deliveryId)) };
}

module.exports = { REVERSE_KINDS, NOTE_MAX, normalize, stages, detail, setReverse };
