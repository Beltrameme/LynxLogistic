// Asistente de los usuarios internos contra un Postgres REAL (con la migración
// aplicada) y un modelo simulado: el material por público, la charla del
// interno, a quién deriva y el pase al chat de a uno. Cada prueba corre en una
// transacción que se deshace al final.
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
const material = require("../current/assistant/material");
const prompt = require("../current/assistant/prompt");
const derivacion = require("../current/assistant/derivacion");
const chat = require("../current/chat/chatService");
const { AssistantError } = require("../current/assistant/errors");
const { ChatError } = require("../current/chat/errors");

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Sin depender de los Administradores Totales que ya tenga la base de prueba.
    await client.query(`UPDATE public.admin_data SET active = FALSE`);
    await client.query(`DELETE FROM public.assistant_material_versions`);
    await client.query(`DELETE FROM public.assistant_settings`);
    await fn(client);
  } finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

let seq = 0;
async function mkUser(db, rol = "ADMIN", profile = null) {
  const u = `asin_${Date.now().toString(36)}${(seq++).toString(36)}`;
  const id = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'N', $1, $2, 'x', $3) RETURNING id::int AS id`,
    [u, `${u}@test.local`, rol])).rows[0].id;
  if (rol === "ADMIN") await db.query(`INSERT INTO public.admin_data (user_id, profile) VALUES ($1, $2)`, [id, profile]);
  return { id, username: u, rol };
}

// Un Administrador Total por el rol nuevo (perfil vacío y un rol con usuarios.accesos).
async function mkTotalPorRol(db) {
  const u = await mkUser(db, "ADMIN", null);
  const role = (await db.query(`INSERT INTO public.access_roles (name) VALUES ($1) RETURNING id`, [`total ${u.username}`])).rows[0].id;
  await db.query(`INSERT INTO public.access_role_permissions (role_id, permission) VALUES ($1, 'usuarios.accesos')`, [role]);
  await db.query(`INSERT INTO public.access_user_roles (user_id, role_id) VALUES ($1, $2)`, [u.id, role]);
  return u;
}

const CFG = { apiKey: null, model: "claude-haiku-5-5", effort: "low", dailyLimit: 2, dailyLimitInterno: 3, whatsapp: "5491100000000" };
const DOC = (t) => [{ title: t, body: `cuerpo de ${t}`, enabled: true }];

function fakeModel(responder = () => "Andá a «Colectas» › «En vivo».") {
  const calls = [];
  const callModel = async ({ system, messages }) => {
    calls.push({ system, messages });
    const out = responder(messages, calls.length);
    return { text: out, stop_reason: "end_turn", model: "claude-haiku-5-5", usage: { input_tokens: 10, output_tokens: 5 } };
  };
  return { callModel, calls };
}

test("material: chofer e interno tienen borrador, publicado y versiones por separado", { skip }, () =>
  tx(async (db) => {
    await material.saveDraft(db, { documents: DOC("chofer v1"), user: "t" });
    await material.saveDraft(db, { documents: DOC("interno v1"), user: "t", audience: "interno" });
    await material.publish(db, { user: "t", audience: "interno" });
    // Publicar el de internos no toca el borrador del chofer.
    const ch = await material.current(db, "chofer");
    assert.equal(ch.draft.documents[0].title, "chofer v1");
    assert.equal(ch.published.status, "files");
    const it = await material.current(db, "interno");
    assert.equal(it.draft, null);
    assert.equal(it.published.documents[0].title, "interno v1");
    assert.equal(it.published.audience, "interno");
    // Los dos públicos pueden tener su publicada a la vez.
    await material.publish(db, { user: "t" });
    await material.saveDraft(db, { documents: DOC("interno v2"), user: "t", audience: "interno" });
    await material.publish(db, { user: "t", audience: "interno" });
    const vers = await material.listVersions(db, 30, "interno");
    assert.deepEqual(vers.map((v) => v.status), ["published", "archived"]);
    assert.equal((await material.listVersions(db, 30, "chofer")).length, 1);
    // Una versión de choferes no se restaura en la de internos.
    const vChofer = (await material.listVersions(db, 30, "chofer"))[0].id;
    await assert.rejects(material.restore(db, vChofer, { user: "t", audience: "interno" }), (e) => e instanceof AssistantError && e.code === "NOT_FOUND");
    // Cada uno responde con lo suyo y sus reglas.
    const sInt = await material.systemPrompt(db, "interno");
    const sCho = await material.systemPrompt(db, "chofer");
    assert.ok(sInt.includes("interno v2") && sInt.startsWith(prompt.REGLAS_INTERNO.slice(0, 40)));
    assert.ok(sCho.includes("chofer v1") && !sCho.includes("interno v2") && sCho.startsWith(prompt.REGLAS.slice(0, 40)));
    // Sin borrador de internos, descartar no borra nada (tampoco el de choferes).
    await material.saveDraft(db, { documents: DOC("chofer v2"), user: "t" });
    assert.equal(await material.discardDraft(db, "interno"), false);
    assert.equal((await material.current(db, "chofer")).draft.documents[0].title, "chofer v2");
  }));

test("sin nada publicado, cada público usa sus archivos", { skip }, () =>
  tx(async (db) => {
    assert.equal(await material.systemPrompt(db, "chofer"), prompt.systemPrompt("chofer"));
    assert.equal(await material.systemPrompt(db, "interno"), prompt.systemPrompt("interno"));
    assert.notEqual(prompt.systemPrompt("chofer"), prompt.systemPrompt("interno"));
  }));

test("derivación: por defecto todos los Administradores Totales (perfil o rol nuevo), sin quien pregunta", { skip }, () =>
  tx(async (db) => {
    const t1 = await mkUser(db, "ADMIN", "ADMIN_TOTAL");
    const t2 = await mkTotalPorRol(db);
    const coord = await mkUser(db, "ADMIN", "COORDINADOR");
    const ids = (r) => r.people.map((p) => p.id).sort((a, b) => a - b);
    assert.deepEqual(ids(await derivacion.destinations(db, { exceptUserId: coord.id })), [t1.id, t2.id].sort((a, b) => a - b));
    assert.deepEqual(ids(await derivacion.destinations(db, { exceptUserId: t1.id })), [t2.id]);
    // Elegidos a mano: solo esos. Si se dan de baja, vuelve a todos.
    await derivacion.saveSettings(db, { user_ids: [t2.id], user: "t" });
    const r = await derivacion.destinations(db, { exceptUserId: coord.id });
    assert.equal(r.custom, true);
    assert.deepEqual(ids(r), [t2.id]);
    await db.query(`UPDATE public.users SET active = FALSE WHERE id = $1`, [t2.id]);
    assert.deepEqual(ids(await derivacion.destinations(db, { exceptUserId: coord.id })), [t1.id]);
    // Solo internos activos; lista vacía = todos.
    const chofer = await mkUser(db, "DRIVER");
    await assert.rejects(derivacion.saveSettings(db, { user_ids: [chofer.id], user: "t" }), (e) => e.code === "NOT_INTERNAL");
    await assert.rejects(derivacion.saveSettings(db, { user_ids: "x", user: "t" }), (e) => e.code === "BAD_VALUE");
    assert.deepEqual((await derivacion.saveSettings(db, { user_ids: [], user: "t" })).user_ids, []);
  }));

test("preguntar como interno: su charla, su límite, y al derivar ofrece a los Administradores Totales", { skip }, () =>
  tx(async (db) => {
    const total = await mkUser(db, "ADMIN", "ADMIN_TOTAL");
    const coord = await mkUser(db, "ADMIN", "COORDINADOR");
    const m = fakeModel((msgs, n) => (n === 1 ? "Andá a «Colectas»." : "Eso no lo tengo.\n[DERIVAR]"));
    const deps = { config: CFG, callModel: m.callModel, systemPrompt: "S" };
    const st = await svc.status(db, { userId: coord.id, audience: "interno" }, deps);
    assert.equal(st.daily_limit, 3);
    assert.equal(st.whatsapp_url, null);
    assert.deepEqual(st.derivar_a.map((p) => p.id), [total.id]);

    const a1 = await svc.ask(db, { userId: coord.id, text: "¿dónde veo las colectas?", audience: "interno" }, deps);
    assert.equal(a1.message.escalated, false);
    assert.equal(a1.derivar_a, undefined);
    const a2 = await svc.ask(db, { userId: coord.id, text: "¿y la liquidación de ayer?", conversationId: a1.conversation_id, audience: "interno" }, deps);
    assert.equal(a2.message.escalated, true);
    assert.equal(a2.whatsapp_url, null);
    assert.deepEqual(a2.derivar_a.map((p) => p.id), [total.id]);
    assert.equal((await db.query(`SELECT audience FROM public.assistant_conversations WHERE id = $1`, [a1.conversation_id])).rows[0].audience, "interno");
    // La charla del interno no aparece como del chofer.
    assert.equal(await svc.latestConversation(db, { userId: coord.id, audience: "chofer" }), null);
    assert.equal((await svc.latestConversation(db, { userId: coord.id, audience: "interno" })).messages.length, 4);
    await svc.ask(db, { userId: coord.id, text: "tercera", audience: "interno" }, deps);
    await assert.rejects(svc.ask(db, { userId: coord.id, text: "cuarta", audience: "interno" }, deps), (e) => e.code === "DAILY_LIMIT");
  }));

test("pase al chat: abre la charla de a uno con el elegido, con la pregunta y la respuesta, una sola vez", { skip }, () =>
  tx(async (db) => {
    const total = await mkUser(db, "ADMIN", "ADMIN_TOTAL");
    const coord = await mkUser(db, "ADMIN", "COORDINADOR");
    const deps = { config: CFG, callModel: fakeModel(() => "No tengo esa información.\n[DERIVAR]").callModel, systemPrompt: "S" };
    const a = await svc.ask(db, { userId: coord.id, text: "¿cómo anulo una liquidación?", audience: "interno" }, deps);
    const avisos = [];
    const notify = async (uid) => { avisos.push(uid); return { ok: true }; };
    const user = { id: coord.id, rol: "ADMIN", username: coord.username };
    const h1 = await chat.handoffInterno(db, user, a.message.id, total.id, { notify, waitNotify: true });
    const h2 = await chat.handoffInterno(db, user, a.message.id, total.id, { notify, waitNotify: true });
    assert.equal(h1.conversation_id, h2.conversation_id);
    const msgs = (await db.query(`SELECT kind, body FROM public.chat_messages WHERE conversation_id = $1`, [h1.conversation_id])).rows;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].kind, "handoff");
    assert.match(msgs[0].body, /^Pregunta al asistente: ¿cómo anulo una liquidación\?\n\nRespuesta del asistente: No tengo esa información\.$/);
    assert.deepEqual(avisos, [total.id]);
    // Lo ve el Administrador Total en su bandeja.
    const inbox = await chat.inbox(db, { id: total.id, rol: "ADMIN" });
    assert.ok(inbox.conversations.some((c) => c.id === h1.conversation_id));
    // Una respuesta ajena, o una del asistente de choferes, no se deriva.
    const otro = await mkUser(db, "ADMIN", "COORDINADOR");
    await assert.rejects(chat.handoffInterno(db, { id: otro.id, rol: "ADMIN" }, a.message.id, total.id, { notify }), (e) => e instanceof ChatError && e.code === "NOT_FOUND");
    const chofer = await mkUser(db, "DRIVER");
    await assert.rejects(chat.handoffInterno(db, { id: chofer.id, rol: "DRIVER" }, a.message.id, total.id, { notify }), (e) => e.code === "NOT_INTERNAL");
  }));
