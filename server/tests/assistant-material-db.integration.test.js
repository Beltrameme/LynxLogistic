// Material del asistente contra un Postgres REAL (con la migración aplicada):
// borrador, publicar, archivar, restaurar y lo que usa el asistente. Cada
// prueba corre en una transacción que se deshace al final.
//
// Se saltea si no hay TEST_PG_* en el ambiente (ver turbo-db.integration.test.js).

const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
}

const material = require("../current/assistant/material");
const prompt = require("../current/assistant/prompt");

// Cada prueba arranca sin versiones (dentro de su transacción).
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM public.assistant_material_versions");
    await fn(client);
  } finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

const D = (body, title = "Turbo") => [{ title, body }];

test("sin nada publicado: lo actual son los archivos y no hay borrador", { skip }, () =>
  tx(async (db) => {
    const { published, draft } = await material.current(db);
    assert.equal(published.status, "files");
    assert.equal(published.id, null);
    assert.equal(published.documents.length, 5);
    assert.equal(draft, null);
  }));

test("borrador: guardar dos veces actualiza el mismo; descartarlo lo borra", { skip }, () =>
  tx(async (db) => {
    const a = await material.saveDraft(db, { documents: D("uno"), note: " primera ", user: "lean" });
    const b = await material.saveDraft(db, { documents: D("dos"), note: null, user: "nico" });
    assert.equal(a.id, b.id);
    assert.equal(b.status, "draft");
    assert.deepEqual(b.documents, [{ title: "Turbo", body: "dos", enabled: true }]);
    assert.equal(b.updated_by, "nico");
    assert.equal(a.note, "primera");
    assert.equal(await material.discardDraft(db), true);
    assert.equal(await material.discardDraft(db), false);
    assert.equal((await material.current(db)).draft, null);
  }));

test("publicar: el borrador pasa a publicado y el anterior queda archivado; sin borrador, 409", { skip }, () =>
  tx(async (db) => {
    await assert.rejects(material.publish(db, { user: "lean" }), (e) => e.status === 409 && e.code === "NO_DRAFT");
    await material.saveDraft(db, { documents: D("v1"), user: "lean" });
    const v1 = await material.publish(db, { user: "lean" });
    assert.equal(v1.status, "published");
    assert.equal(v1.published_by, "lean");
    await material.saveDraft(db, { documents: D("v2"), user: "lean" });
    const v2 = await material.publish(db, { user: "nico" });
    const rows = (await db.query("SELECT id::int AS id, status FROM public.assistant_material_versions ORDER BY id")).rows;
    assert.deepEqual(rows, [{ id: v1.id, status: "archived" }, { id: v2.id, status: "published" }]);
    const { published, draft } = await material.current(db);
    assert.equal(published.id, v2.id);
    assert.equal(draft, null);
    const vs = await material.listVersions(db);
    assert.deepEqual(vs.map((v) => [v.id, v.status, v.documents, v.active]), [[v2.id, "published", 1, 1], [v1.id, "archived", 1, 1]]);
  }));

test("restaurar: una versión archivada vuelve como borrador; una que no existe, 404", { skip }, () =>
  tx(async (db) => {
    await material.saveDraft(db, { documents: D("v1"), user: "lean" });
    const v1 = await material.publish(db, { user: "lean" });
    await material.saveDraft(db, { documents: D("v2"), user: "lean" });
    await material.publish(db, { user: "lean" });
    const d = await material.restore(db, v1.id, { user: "nico" });
    assert.equal(d.status, "draft");
    assert.deepEqual(d.documents, [{ title: "Turbo", body: "v1", enabled: true }]);
    assert.equal(d.note, `Restaurada desde la versión ${v1.id}`);
    await assert.rejects(material.restore(db, 999999999, { user: "nico" }), (e) => e.status === 404);
  }));

test("la base no deja dos borradores ni dos publicadas", { skip }, () =>
  tx(async (db) => {
    await db.query(`INSERT INTO public.assistant_material_versions (status, documents) VALUES ('draft', '[]')`);
    await assert.rejects(db.query(`INSERT INTO public.assistant_material_versions (status, documents) VALUES ('draft', '[]')`), (e) => e.code === "23505");
  }));

test("el asistente responde con lo publicado (no con el borrador)", { skip }, () =>
  tx(async (db) => {
    assert.equal(await material.systemPrompt(db), prompt.systemPrompt());
    await material.saveDraft(db, { documents: D("Publicado hoy."), user: "lean" });
    await material.publish(db, { user: "lean" });
    await material.saveDraft(db, { documents: D("Todavía en borrador."), user: "lean" });
    const p = await material.systemPrompt(db);
    assert.ok(p.includes("Publicado hoy.") && !p.includes("Todavía en borrador."));
  }));
