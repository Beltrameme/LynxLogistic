// Material del asistente: los documentos con los que responde (instructivos y
// preguntas frecuentes). Se editan desde el panel (Sistema › Asistente, solo el
// Administrador Total) en un BORRADOR que se prueba y después se publica.
//
// Cada versión guarda la lista completa de documentos en
// assistant_material_versions: a lo sumo un borrador y una publicada; al
// publicar, la anterior queda archivada para poder restaurarla. Mientras no
// haya ninguna publicada, el asistente usa los archivos de ./material (lo que
// venía con el código).
//
// Las REGLAS del asistente (prompt.REGLAS) no se editan desde acá: son las que
// se probaron contra intentos de engañarlo, y siguen en el código.

const prompt = require("./prompt");
const { AssistantError } = require("./errors");

const LIMITS = { maxDocs: 40, maxTitle: 120, maxBody: 80000, maxTotal: 300000, maxNote: 500 };
// Medido el 5-nov-2026: el prompt de 46.135 caracteres son 20.260 tokens.
const CHARS_PER_TOKEN = 2.28;

const bad = (msg) => new AssistantError(msg, 400, "BAD_VALUE");

// [{ title, body, enabled }] → la misma lista limpia, o un 400 que dice qué está mal.
function validateDocuments(input) {
  if (!Array.isArray(input) || input.length === 0) throw bad("tiene que haber al menos un documento");
  if (input.length > LIMITS.maxDocs) throw bad(`son demasiados documentos (máximo ${LIMITS.maxDocs})`);
  const docs = input.map((d, i) => {
    const n = i + 1;
    if (!d || typeof d !== "object") throw bad(`el documento ${n} no es válido`);
    if (d.title != null && typeof d.title !== "string") throw bad(`el título del documento ${n} tiene que ser texto`);
    if (d.body != null && typeof d.body !== "string") throw bad(`el texto del documento ${n} tiene que ser texto`);
    if (d.enabled != null && typeof d.enabled !== "boolean") throw bad(`«activo» del documento ${n} tiene que ser sí o no`);
    const title = (d.title ?? "").trim();
    const body = (d.body ?? "").replace(/\r\n?/g, "\n").trim();
    if (!title) throw bad(`el documento ${n} no tiene título`);
    if (title.length > LIMITS.maxTitle) throw bad(`el título del documento ${n} es muy largo (máximo ${LIMITS.maxTitle} caracteres)`);
    if (!body) throw bad(`el documento «${title}» está vacío`);
    if (body.length > LIMITS.maxBody) throw bad(`el documento «${title}» es muy largo (máximo ${LIMITS.maxBody} caracteres)`);
    return { title, body, enabled: d.enabled !== false };
  });
  const active = docs.filter((d) => d.enabled);
  if (!active.length) throw bad("tiene que haber al menos un documento activo");
  const total = active.reduce((n, d) => n + d.body.length, 0);
  if (total > LIMITS.maxTotal) throw bad(`los documentos activos suman ${total} caracteres (máximo ${LIMITS.maxTotal})`);
  return docs;
}

const validNote = (note) => {
  if (note == null) return null;
  if (typeof note !== "string") throw bad("la nota tiene que ser texto");
  const n = note.trim();
  if (n.length > LIMITS.maxNote) throw bad(`la nota es muy larga (máximo ${LIMITS.maxNote} caracteres)`);
  return n || null;
};

// Los activos, con la forma que espera prompt.buildSystemPrompt.
const toPromptDocs = (documents) =>
  (documents || []).filter((d) => d.enabled !== false).map((d) => ({ archivo: d.title, titulo: d.title, texto: d.body }));

// Cada público (chofer o interno) tiene su material, su borrador y sus versiones.
const aud = prompt.audienceOf;

const systemPromptFrom = (documents, audience = "chofer") => prompt.buildSystemPrompt(toPromptDocs(documents), aud(audience));

// Tamaño del prompt completo (reglas incluidas): lo que se manda en cada pregunta.
function stats(documents, audience = "chofer") {
  const chars = systemPromptFrom(documents, audience).length;
  return { documents: (documents || []).length, active: toPromptDocs(documents).length, chars, tokens: Math.round(chars / CHARS_PER_TOKEN) };
}

// Los archivos que vienen con el código, como documentos editables.
const fileDocuments = (audience = "chofer") =>
  prompt.cargarMaterial(prompt.MATERIAL_DIRS[aud(audience)]).map((d) => ({ title: d.titulo, body: d.texto, enabled: true }));

const COLS = `id::int AS id, audience, status, documents, note, updated_by, updated_at, published_by, published_at`;

async function getByStatus(db, status, audience = "chofer") {
  return (await db.query(
    `SELECT ${COLS} FROM public.assistant_material_versions WHERE status = $1 AND audience = $2 LIMIT 1`, [status, aud(audience)])).rows[0] ?? null;
}

// Lo publicado (o los archivos, si nunca se publicó nada) y el borrador.
async function current(db, audience = "chofer") {
  const a = aud(audience);
  const [published, draft] = await Promise.all([getByStatus(db, "published", a), getByStatus(db, "draft", a)]);
  return {
    published: published ?? { id: null, audience: a, status: "files", documents: fileDocuments(a), note: null, updated_by: null, updated_at: null, published_by: null, published_at: null },
    draft,
  };
}

async function saveDraft(db, { documents, note, user, audience = "chofer" }) {
  const a = aud(audience);
  const docs = JSON.stringify(validateDocuments(documents));
  const n = validNote(note);
  const update = () => db.query(
    `UPDATE public.assistant_material_versions SET documents = $1::jsonb, note = $2, updated_by = $3, updated_at = NOW()
      WHERE status = 'draft' AND audience = $4 RETURNING ${COLS}`, [docs, n, user, a]);
  let r = (await update()).rows[0];
  if (r) return r;
  r = (await db.query(
    `INSERT INTO public.assistant_material_versions (audience, status, documents, note, updated_by) VALUES ($4, 'draft', $1::jsonb, $2, $3)
     ON CONFLICT DO NOTHING RETURNING ${COLS}`, [docs, n, user, a])).rows[0];
  // Otro pedido creó el borrador entre el UPDATE y el INSERT: se pisa ese.
  return r ?? (await update()).rows[0];
}

async function discardDraft(db, audience = "chofer") {
  return (await db.query(
    `DELETE FROM public.assistant_material_versions WHERE status = 'draft' AND audience = $1 RETURNING id`, [aud(audience)])).rowCount > 0;
}

// Con un Pool, una transacción propia; con un cliente ya sacado del pool (tiene
// `release`), la del que llama (las pruebas). Un Client de pg también tiene
// `connect`: no alcanza con mirar eso.
async function inTransaction(db, fn) {
  if (typeof db.release === "function" || typeof db.connect !== "function") return fn(db);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

async function publish(db, { user, audience = "chofer" }) {
  const a = aud(audience);
  return inTransaction(db, async (c) => {
    const draft = (await c.query(
      `SELECT id FROM public.assistant_material_versions WHERE status = 'draft' AND audience = $1 FOR UPDATE`, [a])).rows[0];
    if (!draft) throw new AssistantError("no hay un borrador para publicar", 409, "NO_DRAFT");
    await c.query(`UPDATE public.assistant_material_versions SET status = 'archived' WHERE status = 'published' AND audience = $1`, [a]);
    return (await c.query(
      `UPDATE public.assistant_material_versions SET status = 'published', published_by = $2, published_at = NOW()
        WHERE id = $1 RETURNING ${COLS}`, [draft.id, user])).rows[0];
  });
}

async function listVersions(db, limit = 30, audience = "chofer") {
  return (await db.query(
    `SELECT id::int AS id, status, note, updated_by, published_by, published_at,
            jsonb_array_length(documents)::int AS documents,
            (SELECT count(*)::int FROM jsonb_array_elements(documents) e WHERE COALESCE((e->>'enabled')::boolean, true)) AS active
       FROM public.assistant_material_versions
      WHERE status IN ('published', 'archived') AND audience = $2
      ORDER BY published_at DESC NULLS LAST, id DESC
      LIMIT $1`, [limit, aud(audience)])).rows;
}

// Una versión anterior vuelve como borrador (para revisarla y publicarla), en
// el mismo público: la de los choferes no se restaura en la de internos.
async function restore(db, id, { user, audience = "chofer" }) {
  const a = aud(audience);
  const v = (await db.query(
    `SELECT documents FROM public.assistant_material_versions WHERE id = $1 AND audience = $2 AND status IN ('published', 'archived')`, [id, a])).rows[0];
  if (!v) throw new AssistantError("esa versión no existe", 404, "NOT_FOUND");
  return saveDraft(db, { documents: v.documents, note: `Restaurada desde la versión ${id}`, user, audience: a });
}

// El prompt que usa el asistente para responder: el de la versión publicada
// del público, leída de nuevo solo cuando cambia (en prod corren varios
// procesos: cada uno mira el id publicado en cada pregunta, una consulta por
// índice). Sin tabla o columna (migración sin correr) o sin nada publicado,
// el de los archivos.
const cache = new Map();
async function systemPrompt(db, audience = "chofer") {
  const a = aud(audience);
  let id = null;
  try {
    id = (await db.query(
      `SELECT id::int AS id FROM public.assistant_material_versions WHERE status = 'published' AND audience = $1 LIMIT 1`, [a])).rows[0]?.id ?? null;
  } catch (e) {
    // 42P01: la tabla todavía no existe · 42703: falta la columna audience
    if (e?.code !== "42P01" && e?.code !== "42703") throw e;
  }
  const c = cache.get(a);
  if (c?.text && c.id === id) return c.text;
  let text = null;
  if (id != null) {
    const docs = (await db.query(`SELECT documents FROM public.assistant_material_versions WHERE id = $1`, [id])).rows[0]?.documents;
    if (docs) text = systemPromptFrom(docs, a);
  }
  if (!text) { id = null; text = prompt.systemPrompt(a); }
  cache.set(a, { id, text });
  return text;
}

module.exports = {
  LIMITS, validateDocuments, toPromptDocs, systemPromptFrom, stats, fileDocuments,
  current, saveDraft, discardDraft, publish, listVersions, restore, systemPrompt,
};
