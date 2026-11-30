// Asistente de ayuda contra un Postgres REAL (el del ambiente de prueba, con la
// migración aplicada) y un modelo simulado: qué se guarda, qué historial va al
// modelo, el pase a coordinación, el límite diario y los errores. Cada prueba
// corre en una transacción que se deshace al final.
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

const svc = require("../current/assistant/assistantService");
const { AssistantError } = require("../current/assistant/errors");

async function tx(fn) {
  const client = await pool.connect();
  try { await client.query("BEGIN"); await fn(client); }
  finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

let seq = 0;
async function mkUser(db) {
  const u = `asis_${Date.now().toString(36)}${(seq++).toString(36)}`;
  return (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'T', $1, $2, 'x', 'DRIVER') RETURNING id::int AS id`,
    [u, `${u}@test.local`]
  )).rows[0].id;
}

const CFG = { apiKey: null, model: "claude-opus-5-5", effort: "low", dailyLimit: 30, whatsapp: "5491100000000" };

// Modelo simulado: responde lo que diga `responder` y anota lo que recibió.
function fakeModel(responder = () => "Tocá «Terminar».") {
  const calls = [];
  const callModel = async ({ system, messages }) => {
    calls.push({ system, messages });
    const out = responder(messages, calls.length);
    if (out instanceof Error) throw out;
    if (out && typeof out === "object") return out;
    return { text: out, stop_reason: "end_turn", model: "claude-opus-5-5", usage: { input_tokens: 12, output_tokens: 7, cache_read_tokens: 11000, cache_write_tokens: 0 } };
  };
  return { callModel, calls };
}

test("preguntar: guarda la pregunta y la respuesta con los tokens; el mismo hilo lleva el historial", { skip }, () =>
  tx(async (db) => {
    const user = await mkUser(db);
    const m = fakeModel((msgs) => (msgs.length === 1 ? "Abrí el grupo y tocá «Salir a la calle»." : "Sí, en Envíos Flex."));
    const deps = { config: CFG, callModel: m.callModel, systemPrompt: "S" };
    const r1 = await svc.ask(db, { userId: user, text: "  ¿Cómo empiezo un Turbo?  " }, deps);
    assert.ok(r1.conversation_id > 0);
    assert.equal(r1.message.content, "Abrí el grupo y tocá «Salir a la calle».");
    assert.equal(r1.message.escalated, false);
    assert.equal(r1.whatsapp_url, null);
    assert.equal(r1.remaining_today, 29);
    assert.deepEqual(m.calls[0].messages, [{ role: "user", content: "¿Cómo empiezo un Turbo?" }]);
    assert.equal(m.calls[0].system, "S");

    const r2 = await svc.ask(db, { userId: user, conversationId: r1.conversation_id, text: "¿Y la entrega?" }, deps);
    assert.equal(r2.conversation_id, r1.conversation_id);
    assert.deepEqual(m.calls[1].messages, [
      { role: "user", content: "¿Cómo empiezo un Turbo?" },
      { role: "assistant", content: "Abrí el grupo y tocá «Salir a la calle»." },
      { role: "user", content: "¿Y la entrega?" },
    ]);
    const rows = (await db.query(
      `SELECT role, content, model, input_tokens, cache_read_tokens, latency_ms FROM public.assistant_messages WHERE conversation_id = $1 ORDER BY id`,
      [r1.conversation_id]
    )).rows;
    assert.deepEqual(rows.map((r) => r.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(rows[1].model, "claude-opus-5-5");
    assert.equal(rows[1].input_tokens, 12);
    assert.equal(rows[1].cache_read_tokens, 11000);
    assert.ok(rows[1].latency_ms >= 0);

    const latest = await svc.latestConversation(db, { userId: user });
    assert.equal(latest.id, r1.conversation_id);
    assert.equal(latest.messages.length, 4);
  })
);

test("derivar: sin respuesta en el material ofrece WhatsApp con la pregunta", { skip }, () =>
  tx(async (db) => {
    const user = await mkUser(db);
    const m = fakeModel(() => "Eso lo resuelve coordinación.\n[DERIVAR]");
    const r = await svc.ask(db, { userId: user, username: "chofer9", text: "¿Cuándo cobro?" }, { config: CFG, callModel: m.callModel, systemPrompt: "S" });
    assert.equal(r.message.content, "Eso lo resuelve coordinación.");
    assert.equal(r.message.escalated, true);
    assert.ok(decodeURIComponent(r.whatsapp_url).endsWith("Hola, soy chofer9. Necesito ayuda con la app: ¿Cuándo cobro?"));
    const saved = (await db.query(`SELECT escalated FROM public.assistant_messages WHERE id = $1`, [r.message.id])).rows[0];
    assert.equal(saved.escalated, true);
  })
);

test("rechazo del modelo o respuesta vacía: texto fijo y pase a coordinación", { skip }, () =>
  tx(async (db) => {
    const user = await mkUser(db);
    const m = fakeModel((_, n) => (n === 1
      ? { text: "", stop_reason: "refusal", model: "claude-opus-5-5", usage: {} }
      : "   "));
    const deps = { config: CFG, callModel: m.callModel, systemPrompt: "S" };
    const a = await svc.ask(db, { userId: user, text: "x" }, deps);
    assert.equal(a.message.content, svc.RECHAZO);
    assert.equal(a.message.escalated, true);
    const b = await svc.ask(db, { userId: user, text: "y" }, deps);
    assert.equal(b.message.content, svc.NO_SE);
  })
);

test("límite diario: la pregunta de más da 429 y no llega al modelo", { skip }, () =>
  tx(async (db) => {
    const user = await mkUser(db);
    const m = fakeModel();
    const deps = { config: { ...CFG, dailyLimit: 2 }, callModel: m.callModel, systemPrompt: "S" };
    await svc.ask(db, { userId: user, text: "1" }, deps);
    const r = await svc.ask(db, { userId: user, text: "2" }, deps);
    assert.equal(r.remaining_today, 0);
    await assert.rejects(() => svc.ask(db, { userId: user, text: "3" }, deps), (e) => e.status === 429 && e.code === "DAILY_LIMIT");
    assert.equal(m.calls.length, 2);
    const st = await svc.status(db, { userId: user }, deps);
    assert.deepEqual([st.enabled, st.remaining_today, st.daily_limit], [true, 0, 2]);
  })
);

test("errores: hilo ajeno 404, pregunta vacía o larga 400, sin clave 503", { skip }, () =>
  tx(async (db) => {
    const a = await mkUser(db);
    const b = await mkUser(db);
    const m = fakeModel();
    const deps = { config: CFG, callModel: m.callModel, systemPrompt: "S" };
    const r = await svc.ask(db, { userId: a, text: "hola" }, deps);
    await assert.rejects(() => svc.ask(db, { userId: b, conversationId: r.conversation_id, text: "x" }, deps), (e) => e.status === 404);
    await assert.rejects(() => svc.ask(db, { userId: a, text: "   " }, deps), (e) => e.code === "EMPTY");
    await assert.rejects(() => svc.ask(db, { userId: a, text: "x".repeat(svc.MAX_PREGUNTA + 1) }, deps), (e) => e.code === "TOO_LONG");
    await assert.rejects(() => svc.ask(db, { userId: a, text: "x" }, { config: CFG }), (e) => e.status === 503 && e.code === "DISABLED");
    const st = await svc.status(db, { userId: a }, { config: CFG });
    assert.equal(st.enabled, false);
  })
);

test("falla del modelo: 503, la pregunta queda marcada y no entra al historial", { skip }, () =>
  tx(async (db) => {
    const user = await mkUser(db);
    const m = fakeModel((_, n) => (n === 2 ? new AssistantError("el asistente está ocupado", 503, "MODEL_BUSY", { retryable: true }) : "ok"));
    const deps = { config: CFG, callModel: m.callModel, systemPrompt: "S" };
    const r1 = await svc.ask(db, { userId: user, text: "primera" }, deps);
    await assert.rejects(() => svc.ask(db, { userId: user, conversationId: r1.conversation_id, text: "falla" }, deps), (e) => e.code === "MODEL_BUSY" && e.retryable);
    const err = (await db.query(`SELECT error FROM public.assistant_messages WHERE content = 'falla' AND user_id = $1`, [user])).rows[0];
    assert.match(err.error, /^MODEL_BUSY/);
    await svc.ask(db, { userId: user, conversationId: r1.conversation_id, text: "tercera" }, deps);
    assert.deepEqual(m.calls[2].messages.map((x) => x.content), ["primera", "ok", "tercera"]);
    const latest = await svc.latestConversation(db, { userId: user });
    assert.deepEqual(latest.messages.map((x) => x.content), ["primera", "ok", "tercera", "ok"]);
  })
);
