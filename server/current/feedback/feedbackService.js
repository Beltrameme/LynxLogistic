// Sugerencias y errores que mandan los usuarios desde el botón 💬 de la barra
// superior (admin, tienda y chofer). Se guardan en public.user_feedback y se
// revisan en Sistema → Sugerencias y errores.

const { HttpError, withTransaction } = require("../../utils/http");

class FeedbackError extends HttpError {}

const KINDS = ["ERROR", "SUGERENCIA"];
const STATUSES = ["NUEVO", "REVISADO", "RESUELTO", "DESCARTADO"];
const MAX_MESSAGE = 2000;
const MAX_NOTE = 2000;
// La captura llega achicada desde el navegador (~200-400 KB); el tope es
// para que nadie suba un PNG de 20 MB a la base.
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
// El mismo tope medido en el texto, antes del regex y del Buffer: base64 son
// 4 caracteres cada 3 bytes; el resto es margen para el encabezado y los
// saltos de línea que acepta el regex.
const MAX_SCREENSHOT_CHARS = Math.ceil(MAX_SCREENSHOT_BYTES / 3) * 4 * 1.05 + 64;
const SCREENSHOT_TYPES = ["image/jpeg", "image/png", "image/webp"];
// Por usuario y por hora: suficiente para reportar todo lo que haga falta,
// corto para que un doble click o un script no llenen la tabla.
const MAX_PER_HOUR = 20;

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// "data:image/jpeg;base64,...." → { type, data: Buffer }.
function parseScreenshot(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "string" && value.length > MAX_SCREENSHOT_CHARS) throw new FeedbackError("La captura es demasiado grande (máximo 2 MB)");
  const m = typeof value === "string" ? /^data:([a-z/+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(value) : null;
  if (!m || !SCREENSHOT_TYPES.includes(m[1])) throw new FeedbackError("La captura tiene que ser una imagen JPG, PNG o WEBP");
  const data = Buffer.from(m[2], "base64");
  if (!data.length) throw new FeedbackError("La captura está vacía");
  if (data.length > MAX_SCREENSHOT_BYTES) throw new FeedbackError("La captura es demasiado grande (máximo 2 MB)");
  return { type: m[1], data };
}

function parseReport(body) {
  const kind = String(body?.kind || "").toUpperCase();
  if (!KINDS.includes(kind)) throw new FeedbackError("Elegí si es un error o una sugerencia");
  const message = text(body?.message, MAX_MESSAGE);
  if (message.length < 3) throw new FeedbackError("Contanos qué pasó o qué sugerís");
  return {
    kind,
    message,
    page: text(body?.page, 500) || null,
    viewport: text(body?.viewport, 20) || null,
    screenshot: parseScreenshot(body?.screenshot),
  };
}

// Contar y guardar van en una transacción con un candado por usuario: sin
// él, dos reportes a la vez veían los dos 19 y entraban los dos (el candado
// se suelta solo con el COMMIT o el ROLLBACK).
async function createReport(pool, user, body, userAgent) {
  const r = parseReport(body);
  return withTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`feedback:${user.id}`]);
    const recent = await db.query(
      `SELECT COUNT(*)::int AS n FROM public.user_feedback
        WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`,
      [user.id]
    );
    if (recent.rows[0].n >= MAX_PER_HOUR) {
      throw new FeedbackError("Ya mandaste muchos reportes en la última hora. Probá de nuevo más tarde.", 429);
    }
    const { rows } = await db.query(
      `INSERT INTO public.user_feedback
         (kind, message, page, viewport, user_agent, user_id, username, rol, screenshot, screenshot_type)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id::int AS id, created_at`,
      [r.kind, r.message, r.page, r.viewport, text(userAgent, 500) || null, user.id,
       user.username || null, user.rol || null, r.screenshot?.data ?? null, r.screenshot?.type ?? null]
    );
    return rows[0];
  });
}

// Lista sin la imagen (se pide aparte, solo al abrir un reporte).
async function listReports(pool, { status, kind, limit = 200 } = {}) {
  const where = [];
  const params = [];
  if (status && status !== "TODOS") {
    if (!STATUSES.includes(status)) throw new FeedbackError("Estado inválido");
    params.push(status);
    where.push(`f.status = $${params.length}`);
  }
  if (kind) {
    if (!KINDS.includes(kind)) throw new FeedbackError("Tipo inválido");
    params.push(kind);
    where.push(`f.kind = $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 500));
  const { rows } = await pool.query(
    `SELECT f.id::int AS id, f.kind, f.message, f.page, f.viewport, f.user_agent,
            f.user_id, f.username, f.rol,
            NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), '') AS full_name,
            (f.screenshot IS NOT NULL) AS has_screenshot,
            f.status, f.admin_note, f.updated_by, f.updated_at, f.created_at
       FROM public.user_feedback f
       LEFT JOIN public.users u ON u.id = f.user_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY f.created_at DESC
      LIMIT $${params.length}`,
    params
  );
  const counts = await pool.query(`SELECT status, COUNT(*)::int AS n FROM public.user_feedback GROUP BY status`);
  return { reports: rows, counts: Object.fromEntries(counts.rows.map((c) => [c.status, c.n])) };
}

async function getScreenshot(pool, id) {
  const { rows } = await pool.query(
    `SELECT screenshot, screenshot_type FROM public.user_feedback WHERE id = $1`,
    [id]
  );
  if (!rows.length || !rows[0].screenshot) throw new FeedbackError("Sin captura", 404);
  return { type: rows[0].screenshot_type, data: rows[0].screenshot };
}

async function updateReport(pool, id, body, user) {
  const sets = [];
  const params = [];
  if (body?.status !== undefined) {
    if (!STATUSES.includes(body.status)) throw new FeedbackError("Estado inválido");
    params.push(body.status);
    sets.push(`status = $${params.length}`);
  }
  if (body?.admin_note !== undefined) {
    params.push(text(body.admin_note, MAX_NOTE) || null);
    sets.push(`admin_note = $${params.length}`);
  }
  if (!sets.length) throw new FeedbackError("Nada para actualizar");
  params.push(user.username || String(user.id));
  sets.push(`updated_by = $${params.length}`, "updated_at = NOW()");
  params.push(id);
  const { rows } = await pool.query(
    `UPDATE public.user_feedback SET ${sets.join(", ")} WHERE id = $${params.length}
     RETURNING id::int AS id, status, admin_note, updated_by, updated_at`,
    params
  );
  if (!rows.length) throw new FeedbackError("El reporte no existe", 404);
  return rows[0];
}

module.exports = {
  FeedbackError, KINDS, STATUSES, MAX_MESSAGE, MAX_PER_HOUR, MAX_SCREENSHOT_BYTES, MAX_SCREENSHOT_CHARS,
  parseReport, parseScreenshot, createReport, listReports, getScreenshot, updateReport,
};
