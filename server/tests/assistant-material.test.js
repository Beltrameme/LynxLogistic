// Material del asistente editable (Sistema › Asistente): validación de lo que
// se carga, el prompt que se arma y de dónde lo saca el asistente. Sin base:
// las consultas van a un pool simulado.

const test = require("node:test");
const assert = require("node:assert/strict");

const prompt = require("../current/assistant/prompt");
const material = require("../current/assistant/material");
const { AssistantError } = require("../current/assistant/errors");

const doc = (title, body, enabled) => (enabled === undefined ? { title, body } : { title, body, enabled });
const isBad = (re) => (e) => e instanceof AssistantError && e.status === 400 && e.code === "BAD_VALUE" && re.test(e.message);

test("validar: limpia títulos y textos, normaliza saltos de línea y activo por defecto", () => {
  const out = material.validateDocuments([doc("  Turbo  ", "  Paso 1\r\nPaso 2  "), doc("Colectas", "x", false)]);
  assert.deepEqual(out, [{ title: "Turbo", body: "Paso 1\nPaso 2", enabled: true }, { title: "Colectas", body: "x", enabled: false }]);
});

test("validar: rechaza lo que no sirve, diciendo qué documento", () => {
  assert.throws(() => material.validateDocuments([]), isBad(/al menos un documento/));
  assert.throws(() => material.validateDocuments("x"), isBad(/al menos un documento/));
  assert.throws(() => material.validateDocuments([doc("", "x")]), isBad(/documento 1 no tiene título/));
  assert.throws(() => material.validateDocuments([doc("A", "x"), doc("B", "   ")]), isBad(/«B» está vacío/));
  assert.throws(() => material.validateDocuments([doc("A", "x", false)]), isBad(/al menos un documento activo/));
  assert.throws(() => material.validateDocuments([doc("A", "x", "sí")]), isBad(/sí o no/));
  assert.throws(() => material.validateDocuments([{ title: 3, body: "x" }]), isBad(/título del documento 1/));
  assert.throws(() => material.validateDocuments([doc("A".repeat(121), "x")]), isBad(/título del documento 1 es muy largo/));
  assert.throws(() => material.validateDocuments([doc("A", "x".repeat(80001))]), isBad(/«A» es muy largo/));
  const muchos = Array.from({ length: 41 }, (_, i) => doc(`D${i}`, "x"));
  assert.throws(() => material.validateDocuments(muchos), isBad(/demasiados documentos/));
  const grandes = Array.from({ length: 4 }, (_, i) => doc(`D${i}`, "x".repeat(80000)));
  assert.throws(() => material.validateDocuments(grandes), isBad(/suman 320000 caracteres/));
  // Los inactivos no cuentan para el total.
  assert.equal(material.validateDocuments([...grandes.slice(0, 3), { ...grandes[3], enabled: false }]).length, 4);
});

test("prompt: las reglas del código primero, después solo los documentos activos y en orden", () => {
  const p = material.systemPromptFrom([doc("Turbo", "Tocá «Acepto»."), doc("Viejo", "no va", false), doc("Colectas", "Tocá «Llegué».")]);
  assert.ok(p.startsWith(prompt.REGLAS));
  assert.ok(p.indexOf('<documento titulo="Turbo">') < p.indexOf('<documento titulo="Colectas">'));
  assert.ok(!p.includes("no va"));
  const s = material.stats([doc("Turbo", "Tocá «Acepto»."), doc("Viejo", "no va", false)]);
  assert.equal(s.documents, 2);
  assert.equal(s.active, 1);
  assert.ok(s.chars > prompt.REGLAS.length && s.tokens === Math.round(s.chars / 2.28));
});

test("archivos: los 5 que vienen con el código, como documentos editables, dan el mismo prompt", () => {
  const files = material.fileDocuments();
  assert.equal(files.length, 5);
  assert.ok(files.every((d) => d.title && d.body && d.enabled === true));
  assert.equal(material.systemPromptFrom(files), prompt.systemPrompt());
});

// Pool simulado: lo publicado vive en `estado`; cuenta cuántas veces se leen los documentos.
function fakeDb(estado) {
  const db = { lecturas: 0, async query(sql, params) {
    if (estado.sinTabla) { const e = new Error('relation "assistant_material_versions" does not exist'); e.code = "42P01"; throw e; }
    if (/WHERE status = 'published'/.test(sql)) return { rows: estado.publicada ? [{ id: estado.publicada.id }] : [] };
    if (/SELECT documents .* WHERE id = \$1/s.test(sql)) {
      db.lecturas++;
      return { rows: estado.publicada && estado.publicada.id === params[0] ? [{ documents: estado.publicada.documents }] : [] };
    }
    throw new Error(`consulta inesperada: ${sql}`);
  } };
  return db;
}

test("asistente: usa la versión publicada, la relee solo cuando cambia y sin nada publicado usa los archivos", async () => {
  const estado = { publicada: null };
  const db = fakeDb(estado);
  assert.equal(await material.systemPrompt(db), prompt.systemPrompt());

  estado.publicada = { id: 7, documents: [doc("Turbo", "Versión siete.")] };
  const p7 = await material.systemPrompt(db);
  assert.ok(p7.includes("Versión siete.") && p7.startsWith(prompt.REGLAS));
  await material.systemPrompt(db);
  assert.equal(db.lecturas, 1, "misma versión: no vuelve a leer los documentos");

  estado.publicada = { id: 8, documents: [doc("Turbo", "Versión ocho.")] };
  assert.ok((await material.systemPrompt(db)).includes("Versión ocho."));
  assert.equal(db.lecturas, 2);
});

test("asistente: si la tabla todavía no existe (migración sin correr), sigue con los archivos", async () => {
  assert.equal(await material.systemPrompt(fakeDb({ sinTabla: true })), prompt.systemPrompt());
});
