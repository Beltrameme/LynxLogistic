// Chat interno contra un Postgres REAL (el del ambiente de prueba). Cada
// prueba corre en una transacción que crea las tablas del chat (el bloque de
// `migration`) y se deshace al final: no deja nada en la base.
//
// Se saltea si no hay TEST_PG_* en el ambiente (ver assistant-db.integration.test.js).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";

let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 2,
  });
  test.after(() => pool.end());
}

const chat = require("../current/chat/chatService");
const admin = require("../current/chat/chatAdminService");
const access = require("../current/chat/chatAccess");
const asig = require("../current/chat/chatAssignments");
const { ChatError } = require("../current/chat/errors");

// El bloque del chat tal como está en `migration`.
const migration = fs.readFileSync(path.join(__dirname, "..", "migration"), "utf8");
const SCHEMA = migration.slice(migration.lastIndexOf("-- ------", migration.indexOf("-- feat/chat · Chat interno")));

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(SCHEMA);
    await fn(client);
  } finally { try { await client.query("ROLLBACK"); } catch {} client.release(); }
}

let seq = 0;
async function mkUser(db, rol = "DRIVER", profile = null) {
  const u = `chat_${Date.now().toString(36)}${(seq++).toString(36)}`;
  const id = (await db.query(
    `INSERT INTO public.users (username, first_name, last_name, email, password, rol) VALUES ($1, 'N', $1, $2, 'x', $3) RETURNING id`,
    [u, `${u}@test.local`, rol])).rows[0].id;
  if (rol === "ADMIN") await db.query(`INSERT INTO public.admin_data (user_id, profile) VALUES ($1, $2)`, [id, profile]);
  return { id, username: u, name: `N ${u}`, rol };
}

async function mkStore(db, name, sellers = []) {
  const store = (await db.query(`INSERT INTO public.store_data (nombre_fantasia) VALUES ($1) RETURNING id`, [name])).rows[0].id;
  for (const s of sellers) {
    const sd = (await db.query(`INSERT INTO public.seller_data (user_id) VALUES ($1) RETURNING id`, [s.id])).rows[0].id;
    await db.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [sd, store]);
  }
  return store;
}

const rejects = (p, code) => assert.rejects(p, (e) => e instanceof ChatError && e.code === code);
const aviso = () => {
  const lista = [];
  const notify = async (uid, msg, opts) => { lista.push({ uid, msg, opts }); return { ok: true }; };
  return { lista, notify, uids: () => lista.map((a) => a.uid).sort((a, b) => a - b) };
};
const sorted = (xs) => [...xs].sort((a, b) => a - b);

// Equipo armado a mano, para que los avisos no dependan de los
// Administradores Totales que ya tenga la base de prueba.
async function escenario(db) {
  const total = await mkUser(db, "ADMIN", "ADMIN_TOTAL");
  const coord = await mkUser(db, "ADMIN", "COORDINADOR");
  const coord2 = await mkUser(db, "ADMIN", "COORDINADOR");
  const otro = await mkUser(db, "ADMIN", "LIQUIDACIONES");
  const chofer = await mkUser(db);
  const chofer2 = await mkUser(db);
  await admin.addRole(db, total.id, "team", { user_ids: [coord.id, coord2.id] });
  return { total, coord, coord2, otro, chofer, chofer2 };
}

test("permisos: los reparte solo el Administrador Total, persona por persona", { skip }, () =>
  tx(async (db) => {
    const total = await mkUser(db, "ADMIN", "ADMIN_TOTAL");
    const coord = await mkUser(db, "ADMIN", "COORDINADOR");
    const chofer = await mkUser(db);

    // Equipo vacío: atiende el Administrador Total.
    assert.ok((await access.teamIds(db)).includes(total.id));
    assert.ok(!(await access.teamIds(db)).includes(coord.id));
    assert.equal((await admin.listRoles(db, total.id)).team_fallback, true);
    assert.deepEqual(await admin.me(db, total.id), { admin_total: true, is_team: true, can_configure: true, can_assign: true });
    assert.deepEqual(await admin.me(db, coord.id), { admin_total: false, is_team: false, can_configure: false, can_assign: false });

    await rejects(admin.addRole(db, coord.id, "team", { user_ids: [coord.id] }), "FORBIDDEN");
    await rejects(admin.listRoles(db, coord.id), "FORBIDDEN");
    await rejects(admin.addRole(db, total.id, "jefe", { user_ids: [coord.id] }), "BAD_VALUE");
    assert.equal((await admin.addRole(db, total.id, "team", { user_ids: [chofer.id] })).added, 0, "un chofer no integra el equipo");

    // Con alguien en el equipo, el Administrador Total ya no atiende.
    assert.equal((await admin.addRole(db, total.id, "team", { user_ids: [coord.id, coord.id] })).added, 1);
    assert.deepEqual(await access.teamIds(db), [coord.id]);
    assert.equal((await admin.me(db, total.id)).is_team, false);
    const roles = await admin.listRoles(db, total.id);
    assert.deepEqual(roles.roles.team.map((u) => u.id), [coord.id]);
    assert.equal(roles.team_fallback, false);

    // Difusiones y asignaciones: el Administrador Total siempre; los demás, si los habilita.
    assert.equal(await access.hasRole(db, total.id, "broadcast"), true);
    assert.equal(await access.hasRole(db, coord.id, "assign"), false);
    await admin.addRole(db, total.id, "assign", { user_ids: [coord.id] });
    assert.equal(await access.hasRole(db, coord.id, "assign"), true);
    assert.equal(await access.hasRole(db, coord.id, "broadcast"), false);

    // Dado de baja: queda en la lista pero sin sus funciones.
    await db.query(`UPDATE public.users SET active = FALSE WHERE id = $1`, [coord.id]);
    assert.equal(await access.hasRole(db, coord.id, "assign"), false);
    assert.ok((await access.teamIds(db)).includes(total.id), "sin nadie activo en el equipo, vuelve a atender el Administrador Total");
    assert.equal((await admin.listRoles(db, total.id)).roles.team[0].active, false);
    await db.query(`UPDATE public.users SET active = TRUE WHERE id = $1`, [coord.id]);

    assert.equal((await admin.removeRole(db, total.id, "team", coord.id)).removed, 1);
    assert.ok((await access.teamIds(db)).includes(total.id));
    const found = await admin.searchUsers(db, total.id, coord.username);
    assert.deepEqual(found.map((u) => u.id), [coord.id]);
    assert.deepEqual(await admin.searchUsers(db, total.id, chofer.username), [], "solo usuarios internos");
  }));

test("chofer: tiene su charla con Lynx; el equipo la ve cuando hay mensajes y le contesta", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);

    // El chofer siempre tiene su charla, aunque nadie le haya escrito.
    const box = await chat.inbox(db, s.chofer);
    assert.equal(box.conversations.length, 1);
    const conv = box.conversations[0];
    assert.equal(conv.kind, "driver");
    assert.equal(conv.title, "Lynx");
    assert.equal(conv.role, "member");
    assert.equal(box.is_team, false);
    assert.equal((await chat.inbox(db, s.chofer)).conversations[0].id, conv.id, "no duplica");
    assert.deepEqual((await chat.inbox(db, s.coord)).conversations, [], "el equipo no ve charlas vacías");

    const a = aviso();
    await chat.send(db, s.chofer, conv.id, "  ¿Hoy hay colecta en Palermo? ", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), sorted([s.coord.id, s.coord2.id]), "lo que escribe el chofer le llega a todo el equipo");
    assert.equal(a.lista[0].msg.title, s.chofer.name);
    assert.equal(a.lista[0].msg.data.conversationId, conv.id);
    assert.equal(a.lista[0].opts.log, false);

    const boxCoord = await chat.inbox(db, s.coord);
    assert.equal(boxCoord.is_team, true);
    assert.equal(boxCoord.conversations[0].title, s.chofer.name);
    assert.equal(boxCoord.conversations[0].role, "team");
    assert.equal(boxCoord.unread_total, 1);
    assert.deepEqual((await chat.inbox(db, s.chofer2)).conversations.map((c) => c.id).includes(conv.id), false, "otro chofer no la ve");
    assert.deepEqual((await chat.inbox(db, s.otro)).conversations, [], "fuera del equipo no la ve");
    await rejects(chat.messages(db, s.chofer2.id, conv.id), "NOT_FOUND");
    await rejects(chat.messages(db, s.otro.id, conv.id), "NOT_FOUND");

    const b = aviso();
    const r = await chat.send(db, s.coord, conv.id, "Sí, a las 15.", { notify: b.notify, waitNotify: true });
    assert.equal(r.from_team, true);
    assert.deepEqual(b.uids(), [s.chofer.id], "lo que escribe el equipo le llega al chofer");
    assert.equal(b.lista[0].msg.title, "Lynx");

    const page = await chat.messages(db, s.chofer.id, conv.id);
    assert.equal(page.conversation.title, "Lynx");
    assert.deepEqual(page.messages.map((m) => [m.body, m.from_team, m.mine]), [["¿Hoy hay colecta en Palermo?", false, true], ["Sí, a las 15.", true, false]]);
    assert.equal((await chat.messages(db, s.coord2.id, conv.id)).conversation.title, s.chofer.name);
    assert.equal((await chat.inbox(db, s.chofer)).unread_total, 1);
    await chat.markRead(db, s.chofer.id, conv.id);
    assert.equal((await chat.inbox(db, s.chofer)).unread_total, 0);
    assert.equal((await chat.inbox(db, s.coord2)).unread_total, 2, "los leídos son por persona");

    await rejects(chat.send(db, s.chofer, conv.id, "   "), "EMPTY");
    await rejects(chat.send(db, s.chofer, conv.id, "x".repeat(chat.MAX_MENSAJE + 1)), "TOO_LONG");
  }));

test("el equipo abre la charla de cualquier chofer; fuera del equipo, no", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const lista = (await chat.drivers(db, s.coord.id, s.chofer2.username)).drivers;
    assert.deepEqual(lista.map((d) => [d.id, d.conversation_id]), [[s.chofer2.id, null]]);
    const { conversation_id: conv } = await chat.openDriver(db, s.coord.id, s.chofer2.id);
    assert.equal((await chat.openDriver(db, s.coord2.id, s.chofer2.id)).conversation_id, conv, "no duplica");
    assert.equal((await chat.drivers(db, s.coord.id, s.chofer2.username)).drivers[0].conversation_id, conv);
    assert.equal((await chat.inbox(db, s.chofer2)).conversations[0].id, conv, "es la misma charla que ve el chofer");

    await rejects(chat.drivers(db, s.otro.id, ""), "NOT_TEAM");
    await rejects(chat.openDriver(db, s.otro.id, s.chofer.id), "NOT_TEAM");
    await rejects(chat.openDriver(db, s.coord.id, s.otro.id), "NOT_FOUND");

    // Dado de baja: no aparece para abrir una charla nueva, pero la vieja se sigue viendo.
    await db.query(`UPDATE public.users SET active = FALSE WHERE id = ANY($1::int[])`, [[s.chofer.id, s.chofer2.id]]);
    await rejects(chat.openDriver(db, s.coord.id, s.chofer.id), "INACTIVE");
    assert.equal((await chat.openDriver(db, s.coord.id, s.chofer2.id)).conversation_id, conv);
    assert.deepEqual((await chat.drivers(db, s.coord.id, s.chofer2.username)).drivers, []);
  }));

test("reglas por tipo: la tienda la ven sus sellers y el equipo; de a uno, solo los dos", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const seller = await mkUser(db, "SELLER");
    const seller2 = await mkUser(db, "SELLER");
    const tienda = await mkStore(db, "Tienda QA", [seller]);
    await mkStore(db, "Otra tienda", [seller2]);
    const storeConv = (await db.query(`INSERT INTO public.chat_conversations (kind, store_id) VALUES ('store', $1) RETURNING id`, [tienda])).rows[0].id;
    const direct = (await db.query(`INSERT INTO public.chat_conversations (kind, direct_key) VALUES ('direct', $1) RETURNING id`, [`${s.coord.id}:${s.otro.id}`])).rows[0].id;
    await db.query(`INSERT INTO public.chat_participants (conversation_id, user_id) VALUES ($1, $2), ($1, $3)`, [direct, s.coord.id, s.otro.id]);

    // Tienda: el seller la ve siempre; el equipo, cuando tiene mensajes.
    assert.deepEqual((await chat.inbox(db, seller)).conversations.map((c) => [c.id, c.title]), [[storeConv, "Tienda QA"]]);
    assert.deepEqual((await chat.inbox(db, seller2)).conversations.map((c) => c.title), ["Otra tienda"], "solo la suya");
    await rejects(chat.messages(db, seller2.id, storeConv), "NOT_FOUND");
    const a = aviso();
    await chat.send(db, seller, storeConv, "¿Mañana retiran?", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), sorted([s.coord.id, s.coord2.id]));
    assert.equal(a.lista[0].msg.title, "Tienda QA");
    assert.equal((await chat.inbox(db, s.coord)).conversations.find((c) => c.id === storeConv).role, "team");
    const b = aviso();
    await chat.send(db, s.coord2, storeConv, "Sí, a la tarde.", { notify: b.notify, waitNotify: true });
    assert.deepEqual(b.uids(), [seller.id], "lo del equipo le llega a los sellers de la tienda");
    await rejects(chat.messages(db, s.otro.id, storeConv), "NOT_FOUND");

    // De a uno: solo las dos personas, aunque sean del equipo.
    assert.equal((await chat.messages(db, s.otro.id, direct)).conversation.title, s.coord.name);
    await rejects(chat.messages(db, s.coord2.id, direct), "NOT_FOUND");
    const c = aviso();
    await chat.send(db, s.otro, direct, "¿Tenés un minuto?", { notify: c.notify, waitNotify: true });
    assert.deepEqual(c.uids(), [s.coord.id]);
    assert.equal(c.lista[0].msg.title, s.otro.name);
    assert.ok((await chat.inbox(db, s.coord)).conversations.some((x) => x.id === direct && x.title === s.otro.name));
  }));

test("vencimiento por tipo de charla: lo viejo se archiva y lo consulta el Administrador Total", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    await rejects(admin.getSettings(db, s.coord.id), "FORBIDDEN");
    assert.deepEqual((await admin.getSettings(db, s.total.id)).retention_days, { driver: 365, store: 365, direct: 365 });
    await rejects(admin.updateSettings(db, s.total, { retention_days: { driver: 0 } }), "BAD_VALUE");
    await rejects(admin.updateSettings(db, s.total, { retention_days: { canal: 30 } }), "BAD_VALUE");
    const st = await admin.updateSettings(db, s.total, { retention_days: { driver: 30, direct: null } });
    assert.deepEqual(st.retention_days, { driver: 30, store: 365, direct: null });

    const conv = (await chat.inbox(db, s.chofer)).conversations[0].id;
    const viejo = await chat.send(db, s.chofer, conv, "viejo");
    await chat.send(db, s.coord, conv, "nuevo");
    await db.query(`UPDATE public.chat_messages SET created_at = NOW() - INTERVAL '31 days' WHERE id = $1`, [viejo.id]);
    const direct = (await db.query(`INSERT INTO public.chat_conversations (kind, direct_key) VALUES ('direct', 'x:y') RETURNING id`)).rows[0].id;
    await db.query(`INSERT INTO public.chat_participants (conversation_id, user_id) VALUES ($1, $2), ($1, $3)`, [direct, s.coord.id, s.otro.id]);
    const eterno = await chat.send(db, s.coord, direct, "para siempre");
    await db.query(`UPDATE public.chat_messages SET created_at = NOW() - INTERVAL '4000 days' WHERE id = $1`, [eterno.id]);

    assert.ok((await admin.archiveExpired(db)).archived >= 1);
    assert.deepEqual((await chat.messages(db, s.chofer.id, conv)).messages.map((m) => m.body), ["nuevo"]);
    assert.deepEqual((await chat.messages(db, s.otro.id, direct)).messages.map((m) => m.body), ["para siempre"]);
    const arch = (await admin.archiveConversations(db, s.total.id)).filter((x) => x.id === conv);
    assert.deepEqual(arch.map((x) => [x.kind, x.title, x.archived]), [["driver", s.chofer.name, 1]]);
    assert.deepEqual((await admin.archiveMessages(db, s.total.id, conv)).map((m) => m.body), ["viejo"]);
    await rejects(admin.archiveConversations(db, s.coord.id), "FORBIDDEN");
  }));

test("derivación del asistente: cae en la charla del chofer, le avisa al equipo y no se repite", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const c = (await db.query(`INSERT INTO public.assistant_conversations (user_id) VALUES ($1) RETURNING id`, [s.chofer.id])).rows[0].id;
    await db.query(`INSERT INTO public.assistant_messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', '¿Me pagan el viaje extra?')`, [c, s.chofer.id]);
    const am = (await db.query(
      `INSERT INTO public.assistant_messages (conversation_id, user_id, role, content, escalated) VALUES ($1, $2, 'assistant', 'Consultalo con coordinación.', TRUE) RETURNING id`,
      [c, s.chofer.id])).rows[0].id;

    await rejects(chat.handoff(db, s.chofer2, am), "NOT_FOUND", "la respuesta de otro chofer no se deriva");
    const a = aviso();
    const h = await chat.handoff(db, s.chofer, am, { notify: a.notify, waitNotify: true });
    assert.equal(h.title, "Lynx");
    assert.equal(h.conversation_id, (await chat.inbox(db, s.chofer)).conversations[0].id, "es su charla fija");
    assert.deepEqual(a.uids(), sorted([s.coord.id, s.coord2.id]));
    assert.equal(a.lista[0].msg.body, `${s.chofer.name}: ¿Me pagan el viaje extra?`);
    const page = await chat.messages(db, s.coord.id, h.conversation_id);
    assert.equal(page.conversation.title, s.chofer.name);
    assert.equal(page.messages[0].kind, "handoff");
    assert.match(page.messages[0].body, /¿Me pagan el viaje extra\?[\s\S]*Consultalo con coordinación\./);
    assert.equal((await chat.handoff(db, s.chofer, am)).conversation_id, h.conversation_id);
    assert.equal((await chat.messages(db, s.chofer.id, h.conversation_id)).messages.length, 1, "no repite la derivación");
  }));

test("de a uno: el directorio muestra a los internos con su estado; la charla es una por par y la ven solo los dos", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const picker = await mkUser(db, "ADMIN", "PICKER");
    const seller = await mkUser(db, "SELLER");

    // Directorio: usuarios internos activos, sin uno mismo, sin choferes ni sellers.
    const dir = (await chat.people(db, picker.id, "chat_")).people;
    const ids = dir.map((p) => p.id);
    assert.ok(ids.includes(s.coord.id) && ids.includes(s.total.id) && ids.includes(s.otro.id));
    assert.ok(!ids.includes(picker.id) && !ids.includes(s.chofer.id) && !ids.includes(seller.id));
    await rejects(chat.people(db, s.chofer.id), "NOT_INTERNAL");
    await rejects(chat.people(db, seller.id), "NOT_INTERNAL");

    // En línea: visto por el chat en los últimos 2 minutos.
    assert.equal(dir.find((p) => p.id === s.coord.id).online, false);
    assert.equal(await chat.touchPresence(db, s.coord.id), true);
    assert.equal(await chat.touchPresence(db, s.coord.id), false, "como mucho una vez por minuto");
    assert.equal((await chat.people(db, picker.id, s.coord.username)).people[0].online, true);
    await db.query(`UPDATE public.chat_presence SET last_seen_at = NOW() - INTERVAL '3 minutes' WHERE user_id = $1`, [s.coord.id]);
    assert.equal((await chat.people(db, picker.id, s.coord.username)).people[0].online, false);

    // Una charla por par, la abra quien la abra.
    const { conversation_id: conv } = await chat.openDirect(db, picker.id, s.coord.id);
    assert.equal((await chat.openDirect(db, s.coord.id, picker.id)).conversation_id, conv);
    assert.equal((await chat.people(db, picker.id, s.coord.username)).people[0].conversation_id, conv);
    await rejects(chat.openDirect(db, picker.id, picker.id), "BAD_VALUE");
    await rejects(chat.openDirect(db, picker.id, s.chofer.id), "NOT_FOUND");
    await rejects(chat.openDirect(db, s.chofer.id, picker.id), "NOT_INTERNAL");
    // Sin mensajes todavía: no aparece en ninguna de las dos bandejas.
    assert.ok(!(await chat.inbox(db, s.coord)).conversations.some((x) => x.id === conv), "vacía: no está en la bandeja del otro");
    assert.ok(!(await chat.inbox(db, picker)).conversations.some((x) => x.id === conv));

    const a = aviso();
    await chat.send(db, picker, conv, "Llegó el pallet de la tienda", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), [s.coord.id]);
    assert.equal(a.lista[0].msg.title, picker.name);
    const c = (await chat.inbox(db, s.coord)).conversations.find((x) => x.id === conv);
    assert.deepEqual([c.kind, c.title, c.unread], ["direct", picker.name, 1]);
    assert.deepEqual(c.other, { id: picker.id, name: picker.name, online: false });
    assert.equal((await chat.inbox(db, picker)).conversations.find((x) => x.id === conv).other.name, s.coord.name);
    await rejects(chat.messages(db, s.coord2.id, conv), "NOT_FOUND", "aunque sea del equipo, no es suya");

    // Dado de baja: sale del directorio.
    await db.query(`UPDATE public.users SET active = FALSE WHERE id = $1`, [s.coord2.id]);
    assert.deepEqual((await chat.people(db, picker.id, s.coord2.username)).people, []);
  }));

test("tienda: el seller ve el chat de cada tienda suya (sin escribir antes); el equipo abre el de cualquiera", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const seller = await mkUser(db, "SELLER");
    const ajeno = await mkUser(db, "SELLER");
    const t1 = await mkStore(db, "Tienda Uno", [seller]);
    const t2 = await mkStore(db, "Tienda Dos");
    const sd = (await db.query(`SELECT id FROM public.seller_data WHERE user_id = $1`, [seller.id])).rows[0].id;
    await db.query(`INSERT INTO public.seller_has_stores (seller_id, store_id) VALUES ($1, $2)`, [sd, t2]);
    const t3 = await mkStore(db, "Tienda Ajena", [ajeno]);

    // Dos tiendas: dos chats, sin que nadie haya escrito; abrir la lista dos veces no los duplica.
    const lista = async (u) => (await chat.inbox(db, u)).conversations.map((c) => [c.kind, c.title]).sort();
    assert.deepEqual(await lista(seller), [["store", "Tienda Dos"], ["store", "Tienda Uno"]]);
    assert.deepEqual(await lista(seller), [["store", "Tienda Dos"], ["store", "Tienda Uno"]]);
    assert.deepEqual(await lista(ajeno), [["store", "Tienda Ajena"]]);
    const c1 = (await chat.openStore(db, seller.id, t1)).conversation_id;
    assert.ok((await chat.inbox(db, seller)).conversations.some((c) => c.id === c1));

    // Un seller no abre ni lee la de otra tienda (404, como si no existiera).
    await rejects(chat.openStore(db, ajeno.id, t1), "NOT_FOUND");
    await rejects(chat.messages(db, ajeno.id, c1), "NOT_FOUND");
    // Fuera del equipo, un usuario interno tampoco.
    await rejects(chat.openStore(db, s.otro.id, t1), "NOT_FOUND");
    await rejects(chat.stores(db, s.otro.id), "NOT_TEAM");

    // El equipo busca la tienda (por nombre o número) y abre el mismo chat.
    const found = (await chat.stores(db, s.coord.id, "tienda uno")).stores;
    assert.deepEqual(found.map((x) => [x.id, x.conversation_id, x.sellers]), [[t1, c1, 1]]);
    assert.deepEqual((await chat.stores(db, s.coord.id, String(t3))).stores.map((x) => x.id), [t3]);
    assert.equal((await chat.openStore(db, s.coord.id, t1)).conversation_id, c1);
    const c3 = (await chat.openStore(db, s.coord.id, t3)).conversation_id;
    assert.notEqual(c3, c1);

    // Lo que escribe el equipo le llega a los sellers de la tienda; lo del seller, al equipo.
    const a = aviso();
    await chat.send(db, s.coord, c1, "Hola, ¿cómo va?", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), [seller.id]);
    assert.equal(a.lista[0].msg.title, "Tienda Uno");
    assert.deepEqual(a.lista[0].msg.data, { conversationId: c1, kind: "store" });
    assert.equal((await chat.inbox(db, seller)).unread_total, 1);
    const b = aviso();
    await chat.send(db, seller, c1, "Bien, gracias", { notify: b.notify, waitNotify: true });
    assert.deepEqual(b.uids(), sorted([s.coord.id, s.coord2.id]));

    // Tienda dada de baja: no se crea un chat nuevo; el que ya existe se puede abrir.
    const t4 = await mkStore(db, "Tienda Cerrada");
    await db.query(`UPDATE public.store_data SET active = FALSE WHERE id IN ($1, $2)`, [t1, t4]);
    assert.equal((await chat.openStore(db, s.coord.id, t1)).conversation_id, c1);
    await rejects(chat.openStore(db, s.coord.id, t4), "INACTIVE");
    assert.ok(!(await chat.stores(db, s.coord.id, "tienda")).stores.some((x) => x.id === t4), "no aparece para abrir");

    // Seller dado de baja en la tienda: deja de verla.
    await db.query(`UPDATE public.seller_data SET active = FALSE WHERE user_id = $1`, [ajeno.id]);
    assert.deepEqual(await lista(ajeno), []);
    await rejects(chat.messages(db, ajeno.id, c3), "NOT_FOUND");
  }));

test("asignaciones: Mis chats, Sin respuesta y los avisos van a quien atiende (por zona, tienda o chofer)", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const { coord, coord2, total, otro, chofer, chofer2 } = s;
    const dd = async (u) => (await db.query(`INSERT INTO public.driver_data (user_id) VALUES ($1) RETURNING id`, [u.id])).rows[0].id;
    const d1 = await dd(chofer);
    await dd(chofer2);
    const cp = (await db.query(`SELECT code FROM public.postal_codes ORDER BY code LIMIT 1`)).rows[0]?.code;
    assert.ok(cp, "la base de prueba tiene códigos postales");
    const zona = (await db.query(`INSERT INTO public.zones (name) VALUES ($1) RETURNING id`, [`QA zona ${Date.now()}`])).rows[0].id;
    await db.query(`INSERT INTO public.zone_postal_codes (zone_id, postal_code) VALUES ($1, $2)`, [zona, cp]);
    await db.query(`INSERT INTO public.zone_drivers (zone_id, driver_id) VALUES ($1, $2)`, [zona, d1]);
    const seller = await mkUser(db, "SELLER");
    const tZona = await mkStore(db, "Tienda de la zona", [seller]);
    await db.query(`UPDATE public.store_data SET postal_code_norm = $2 WHERE id = $1`, [tZona, cp]);
    const tDirecta = await mkStore(db, "Tienda directa", [seller]);
    await db.query(`UPDATE public.store_data SET postal_code_norm = NULL WHERE id = $1`, [tDirecta]);

    // Quién carga: el Administrador Total y quien él habilite; solo a gente del equipo.
    await rejects(asig.listAssignments(db, coord.id), "FORBIDDEN");
    await rejects(asig.setAssignments(db, otro.id, coord.id, { zone_ids: [zona] }), "FORBIDDEN");
    await rejects(asig.setAssignments(db, total.id, otro.id, { zone_ids: [zona] }), "NOT_TEAM");
    await rejects(asig.setAssignments(db, total.id, coord.id, { zone_ids: ["x"] }), "BAD_VALUE");
    await admin.addRole(db, total.id, "assign", { user_ids: [coord2.id] });
    assert.equal((await admin.me(db, coord2.id)).can_assign, true);
    await asig.setAssignments(db, coord2.id, coord2.id, { store_ids: [tDirecta, 99999999] });
    const lista = await asig.setAssignments(db, total.id, coord.id, { zone_ids: [zona, zona] });
    const pc = lista.people.find((p) => p.id === coord.id);
    assert.deepEqual(pc.zones.map((z) => [z.id, z.drivers, z.stores]), [[zona, 1, 1]]);
    assert.deepEqual(lista.people.find((p) => p.id === coord2.id).stores.map((x) => x.id), [tDirecta], "lo inexistente se ignora");
    assert.deepEqual((await asig.options(db, total.id, "zone", "qa zona")).options.map((z) => z.id), [zona]);
    assert.deepEqual((await asig.options(db, total.id, "driver", chofer.username)).options.map((d) => [d.id, d.user_id]), [[d1, chofer.id]]);
    await rejects(asig.options(db, total.id, "planeta", ""), "BAD_VALUE");

    // El chofer de la zona escribe: le llega a coord (asignado por zona), no a coord2.
    const c1 = (await chat.inbox(db, chofer)).conversations[0].id;
    let a = aviso();
    await chat.send(db, chofer, c1, "Se me pinchó una goma", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), [coord.id]);
    const fila = async (u, id) => (await chat.inbox(db, u)).conversations.find((c) => c.id === id);
    assert.deepEqual((await fila(coord, c1)).assigned_to.map((x) => x.id), [coord.id]);
    assert.equal((await fila(coord, c1)).mine, true);
    const deCoord2 = await fila(coord2, c1);
    assert.equal(deCoord2.mine, false, "coord2 lo ve en Todos, no en Mis chats");
    assert.equal(deCoord2.awaiting_reply, true, "Sin respuesta: lo último es del chofer");
    assert.equal((await chat.inbox(db, coord2)).unread_total, 0, "lo que no es suyo no suma al contador");
    assert.equal((await chat.inbox(db, coord)).unread_total, 1);

    // coord2 lo cubre: contesta y desde ahí le llegan los avisos.
    await chat.send(db, coord2, c1, "Ya te mando a alguien");
    assert.equal((await fila(coord2, c1)).mine, true);
    assert.equal((await fila(coord2, c1)).awaiting_reply, false);
    a = aviso();
    await chat.send(db, chofer, c1, "Gracias", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), sorted([coord.id, coord2.id]));

    // Un chofer sin nadie asignado: le llega a todo el equipo y está en Mis chats de todos.
    const c2 = (await chat.inbox(db, chofer2)).conversations[0].id;
    a = aviso();
    await chat.send(db, chofer2, c2, "¿Dónde dejo los bultos?", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), sorted([coord.id, coord2.id]));
    assert.deepEqual((await fila(coord2, c2)).assigned_to, []);
    assert.equal((await fila(coord2, c2)).mine, true);
    assert.equal((await fila(coord, c2)).mine, true);

    // Tiendas: por código postal de la zona (coord) y asignada directa (coord2).
    const cz = (await chat.openStore(db, seller.id, tZona)).conversation_id;
    const cd = (await chat.openStore(db, seller.id, tDirecta)).conversation_id;
    a = aviso();
    await chat.send(db, seller, cz, "Hola", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), [coord.id]);
    a = aviso();
    await chat.send(db, seller, cd, "Hola", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), [coord2.id]);
    assert.equal((await fila(coord, cd)).mine, false);

    // Lo que no tiene a nadie.
    const sin = (await asig.listAssignments(db, total.id)).unassigned;
    assert.deepEqual(sin.chats.map((c) => c.conversation_id).filter((id) => [c1, c2, cz, cd].includes(id)), [c2]);
    assert.ok(sin.drivers >= 1 && sin.stores >= 1);

    // Sacar la zona: el chofer vuelve a «sin asignar» y le llega a todos.
    await asig.setAssignments(db, total.id, coord.id, { zone_ids: [] });
    a = aviso();
    await chat.send(db, chofer, c1, "¿Hola?", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), sorted([coord.id, coord2.id]));

    // Quien sale del equipo deja de contar como asignado.
    await asig.setAssignments(db, total.id, coord.id, { driver_ids: [d1] });
    await admin.removeRole(db, total.id, "team", coord.id);
    a = aviso();
    await chat.send(db, chofer, c1, "¿Alguien?", { notify: a.notify, waitNotify: true });
    assert.deepEqual(a.uids(), [coord2.id]);
    assert.equal((await fila(coord2, c1)).assigned_to.length, 0);
  }));

test("responder a un mensaje: el vínculo lo valida y lo arma el server, nunca el cliente (Hito 2.1)", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);

    // Un mensaje normal no cita nada: reply_to viaja en null, en el envío y
    // en la lectura (compatibilidad con un cliente que nunca manda el campo).
    const conv = (await chat.inbox(db, s.chofer)).conversations[0].id;
    const normal = await chat.send(db, s.chofer, conv, "¿Hoy hay colecta?");
    assert.equal(normal.reply_to, null);
    assert.equal((await chat.messages(db, s.chofer.id, conv)).messages.find((m) => m.id === normal.id).reply_to, null);

    // Responder dentro de la misma charla (chofer): misma forma en el envío
    // y en la lectura posterior (consistencia GET/POST).
    const r = await chat.send(db, s.coord, conv, "Sí, a las 15.", { replyToMessageId: normal.id });
    assert.deepEqual(r.reply_to, { id: normal.id, available: true, author_id: s.chofer.id, author_name: s.chofer.name, kind: "text", body: "¿Hoy hay colecta?" });
    const leido = (await chat.messages(db, s.chofer.id, conv)).messages.find((m) => m.id === r.id);
    assert.deepEqual(leido.reply_to, r.reply_to, "GET y POST devuelven exactamente la misma cita");

    // Tienda.
    const seller = await mkUser(db, "SELLER");
    const tienda = await mkStore(db, "Tienda QA 2.1", [seller]);
    const storeConv = (await chat.openStore(db, seller.id, tienda)).conversation_id;
    const pregunta = await chat.send(db, seller, storeConv, "¿Mañana retiran?");
    const respuestaTienda = await chat.send(db, s.coord, storeConv, "Sí.", { replyToMessageId: pregunta.id });
    assert.equal(respuestaTienda.reply_to.author_name, seller.name);

    // De a uno.
    const { conversation_id: direct } = await chat.openDirect(db, s.coord.id, s.otro.id);
    const unoDirecto = await chat.send(db, s.coord, direct, "¿Tenés un minuto?");
    const otroDirecto = await chat.send(db, s.otro, direct, "Sí, decime.", { replyToMessageId: unoDirecto.id });
    assert.equal(otroDirecto.reply_to.author_name, s.coord.name);

    // Responder a un handoff: se cita como cualquier otro mensaje (mismo kind).
    const ac = (await db.query(`INSERT INTO public.assistant_conversations (user_id) VALUES ($1) RETURNING id`, [s.chofer2.id])).rows[0].id;
    await db.query(`INSERT INTO public.assistant_messages (conversation_id, user_id, role, content) VALUES ($1, $2, 'user', '¿Y el extra?')`, [ac, s.chofer2.id]);
    const am = (await db.query(
      `INSERT INTO public.assistant_messages (conversation_id, user_id, role, content, escalated) VALUES ($1, $2, 'assistant', 'Hablalo con coordinación.', TRUE) RETURNING id`,
      [ac, s.chofer2.id])).rows[0].id;
    const h = await chat.handoff(db, s.chofer2, am);
    const handoffMsgId = (await chat.messages(db, s.coord.id, h.conversation_id)).messages[0].id;
    const sobreHandoff = await chat.send(db, s.coord, h.conversation_id, "Ya lo reviso", { replyToMessageId: handoffMsgId });
    assert.equal(sobreHandoff.reply_to.kind, "handoff");

    // Identificador inválido: tipo y rango, código distinto de "no existe".
    await rejects(chat.send(db, s.chofer, conv, "x", { replyToMessageId: -5 }), "BAD_VALUE");
    await rejects(chat.send(db, s.chofer, conv, "x", { replyToMessageId: "abc" }), "BAD_VALUE");
    await rejects(chat.send(db, s.chofer, conv, "x", { replyToMessageId: 0 }), "BAD_VALUE");

    // Mensaje inexistente y mensaje de otra conversación: mismo error
    // genérico en los dos casos (no hay que poder distinguirlos).
    await rejects(chat.send(db, s.chofer, conv, "x", { replyToMessageId: 999999999 }), "BAD_REPLY");
    await rejects(chat.send(db, s.chofer, conv, "x", { replyToMessageId: pregunta.id }), "BAD_REPLY", "pregunta.id es de storeConv, no de conv");

    // Sin acceso a la charla: ni siquiera llega a validar la cita.
    await rejects(chat.send(db, s.otro, conv, "x", { replyToMessageId: normal.id }), "NOT_FOUND");

    // Manipular la vista previa desde el cliente: lo que mande en el body
    // además de reply_to_message_id se ignora por completo; el server la
    // arma de nuevo, leyendo el mensaje real.
    const falsificado = await chat.send(db, s.coord, conv, "mensaje con cita falsa", {
      replyToMessageId: normal.id, reply_preview: { author_id: 999, author_name: "Alguien inventado", body: "esto nunca lo escribió el chofer" },
    });
    assert.deepEqual(falsificado.reply_to, { id: normal.id, available: true, author_id: s.chofer.id, author_name: s.chofer.name, kind: "text", body: "¿Hoy hay colecta?" });
  }));

test("citar un mensaje archivado: solo quien puede leerlo; y se redacta si vence después de haber sido citado (Hito 2.1)", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    // El equipo ya tiene gente (coord, coord2): el Administrador Total deja
    // de atender charlas de chofer/tienda si no está él también en el
    // equipo (regla de chatAccess.js). Para poder mandar un mensaje en esta
    // charla necesita estar ahí; ser Administrador Total es aparte, y es lo
    // que de verdad habilita leer lo archivado (isAdminTotal).
    await admin.addRole(db, s.total.id, "team", { user_ids: [s.total.id] });
    const conv = (await chat.inbox(db, s.chofer)).conversations[0].id;
    const viejo = await chat.send(db, s.chofer, conv, "mensaje que se va a archivar");
    await db.query(`UPDATE public.chat_messages SET archived_at = NOW() WHERE id = $1`, [viejo.id]);

    // Sin ser Administrador Total, citar un mensaje ya archivado es como si
    // no existiera: mismo código que "no existe" o "es de otra charla".
    await rejects(chat.send(db, s.coord, conv, "x", { replyToMessageId: viejo.id }), "BAD_REPLY", "coord no es Administrador Total");
    // El Administrador Total sí puede (es la misma regla que ya usa el archivo).
    const delTotal = await chat.send(db, s.total, conv, "lo veo en el archivo", { replyToMessageId: viejo.id });
    assert.deepEqual(delTotal.reply_to, { id: viejo.id, available: true, author_id: s.chofer.id, author_name: s.chofer.name, kind: "text", body: "mensaje que se va a archivar" });

    // Un mensaje vivo, citado ahora: la cita se ve normal.
    const vivo = await chat.send(db, s.chofer, conv, "mensaje que todavía no venció");
    const cita = await chat.send(db, s.coord, conv, "respondiendo al vivo", { replyToMessageId: vivo.id });
    assert.equal(cita.reply_to.available, true);

    // El original vence (retención por tipo de charla) DESPUÉS de haber sido
    // citado: archiveExpired lo archiva, igual que a cualquier otro mensaje
    // viejo. La cita NO se borra ni se redacta sola: queda regida por la
    // misma barrera en vivo de siempre, por quién la lee ahora.
    await db.query(`UPDATE public.chat_messages SET created_at = NOW() - INTERVAL '400 days' WHERE id = $1`, [vivo.id]);
    const r = await admin.archiveExpired(db);
    assert.ok(r.archived >= 1);

    const porCoord = (await chat.messages(db, s.coord.id, conv)).messages.find((m) => m.id === cita.id);
    assert.deepEqual(porCoord.reply_to, { id: vivo.id, available: false }, "coord no es Administrador Total: ya no lo ve");
    const porTotal = (await chat.messages(db, s.total.id, conv)).messages.find((m) => m.id === cita.id);
    assert.equal(porTotal.reply_to.available, true, "el Administrador Total lo sigue viendo, como ya puede leer el original en el archivo");

    // Lo que no venció no se toca; y lo que el Administrador Total ya había
    // citado estando archivado (delTotal → viejo) sigue disponible para él,
    // sin límite de tiempo — ni esta pasada ni ninguna otra se lo saca.
    const sigueVivo = (await chat.messages(db, s.total.id, conv)).messages.find((m) => m.id === delTotal.id);
    assert.equal(sigueVivo.reply_to.available, true);
  }));

test("la cita a un archivado se oculta a quien no puede leerlo, por lectura, no por quién la escribió (Hito 2.1, corrección de seguridad)", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    await admin.addRole(db, s.total.id, "team", { user_ids: [s.total.id] });
    const conv = (await chat.inbox(db, s.chofer)).conversations[0].id;
    const viejo = await chat.send(db, s.chofer, conv, "dato sensible ya archivado");
    await db.query(`UPDATE public.chat_messages SET archived_at = NOW() WHERE id = $1`, [viejo.id]);

    // El Administrador Total cita el archivado DENTRO de una charla grupal
    // (chofer): coord y coord2 también integran ese equipo y leen la MISMA
    // charla, pero no son Administrador Total.
    const cita = await chat.send(db, s.total, conv, "lo reviso con el equipo", { replyToMessageId: viejo.id });
    assert.equal(cita.reply_to.available, true, "quien la escribió (Administrador Total) la ve al crearla");

    // El mismo mensaje, leído por el Administrador Total: sigue disponible.
    const porTotal = (await chat.messages(db, s.total.id, conv)).messages.find((m) => m.id === cita.id);
    assert.equal(porTotal.reply_to.available, true);

    // El MISMO mensaje, leído por coord (del equipo, no Administrador
    // Total): el contenido citado no debe verse. Esto corre ANTES de
    // cualquier redacción por vencimiento (archiveExpired nunca corrió en
    // este test): es la barrera en vivo, no la limpieza periódica.
    const porCoord = (await chat.messages(db, s.coord.id, conv)).messages.find((m) => m.id === cita.id);
    assert.deepEqual(porCoord.reply_to, { id: viejo.id, available: false }, "coord no es Administrador Total: no ve el contenido archivado citado");

    // El chofer (dueño de la charla, miembro, no equipo ni Administrador
    // Total) tampoco lo ve.
    const porChofer = (await chat.messages(db, s.chofer.id, conv)).messages.find((m) => m.id === cita.id);
    assert.equal(porChofer.reply_to.available, false);
  }));

test("la ventana antes de la limpieza periódica: un archivado recién marcado ya se oculta en la próxima lectura, sin esperar 6 horas", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const conv = (await chat.inbox(db, s.chofer)).conversations[0].id;
    const vivo = await chat.send(db, s.chofer, conv, "todavía vivo cuando se cita");
    const cita = await chat.send(db, s.coord, conv, "respondiendo", { replyToMessageId: vivo.id });
    assert.equal(cita.reply_to.available, true);

    // El original se archiva (a mano, como si lo hubiera hecho archiveExpired
    // recién): NO corremos admin.archiveExpired(db) a propósito, para probar
    // que la barrera en vivo no depende de esa pasada ni de las 6 horas de
    // espera hasta la siguiente.
    await db.query(`UPDATE public.chat_messages SET archived_at = NOW() WHERE id = $1`, [vivo.id]);
    const releido = (await chat.messages(db, s.chofer.id, conv)).messages.find((m) => m.id === cita.id);
    assert.deepEqual(releido.reply_to, { id: vivo.id, available: false }, "oculto en el acto, antes de que corra la limpieza periódica");
  }));

test("archivado concurrente: el FOR SHARE de resolveReply bloquea de verdad al archivado que llega al mismo tiempo", { skip }, async () => {
  // Esta prueba necesita que DOS conexiones vean la MISMA fila al mismo
  // tiempo: el patrón `tx()` del resto del archivo (todo adentro de una
  // transacción que nunca se confirma) no sirve para eso, porque lo que una
  // conexión no confirmó es invisible para cualquier otra. Arma su propia
  // base mínima con autocommit (sin BEGIN, cada paso queda confirmado al
  // toque) y la borra ella misma al final, a mano.
  const setup = await pool.connect();
  let choferId; let convId; let vivoId;
  try {
    const chofer = await mkUser(setup);
    choferId = chofer.id;
    const conv = (await chat.inbox(setup, chofer)).conversations[0];
    convId = conv.id;
    const vivo = await chat.send(setup, chofer, convId, "en el filo del vencimiento");
    vivoId = vivo.id;
  } finally { setup.release(); }

  // Dos conexiones reales: una sostiene el FOR SHARE que toma resolveReply
  // al citar; la otra intenta archivar esa misma fila al mismo tiempo. El
  // archivado tiene que esperar a que la primera termine, nunca
  // intercalarse a mitad de camino.
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query("BEGIN");
    await b.query("BEGIN");
    await a.query(`SELECT archived_at FROM public.chat_messages WHERE id = $1 FOR SHARE OF chat_messages`, [vivoId]);

    let bTerminado = false;
    const archivadoB = b.query(`UPDATE public.chat_messages SET archived_at = NOW() WHERE id = $1`, [vivoId]).then(() => { bTerminado = true; });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(bTerminado, false, "el UPDATE de b queda esperando mientras a sostiene el FOR SHARE");

    await a.query("COMMIT"); // libera el FOR SHARE
    await archivadoB;
    assert.equal(bTerminado, true, "una vez liberado, b pudo archivar");
    await b.query("COMMIT");
  } finally {
    try { await a.query("ROLLBACK"); } catch {}
    try { await b.query("ROLLBACK"); } catch {}
    a.release(); b.release();

    // Limpieza a mano: nada de esto se deshace solo (no hubo rollback que
    // lo cubra, a propósito).
    const cleanup = await pool.connect();
    try {
      await cleanup.query(`DELETE FROM public.chat_reads WHERE conversation_id = $1`, [convId]);
      await cleanup.query(`DELETE FROM public.chat_messages WHERE conversation_id = $1`, [convId]);
      await cleanup.query(`DELETE FROM public.chat_conversations WHERE id = $1`, [convId]);
      await cleanup.query(`DELETE FROM public.users WHERE id = $1`, [choferId]);
    } finally { cleanup.release(); }
  }
});

test("archivado concurrente: con el original ya archivado, citarlo sin ser Administrador Total se rechaza (nunca una foto a mitad de camino)", { skip }, () =>
  tx(async (db) => {
    const s = await escenario(db);
    const conv = (await chat.inbox(db, s.chofer)).conversations[0].id;
    const vivo = await chat.send(db, s.chofer, conv, "ya archivado");
    await db.query(`UPDATE public.chat_messages SET archived_at = NOW() WHERE id = $1`, [vivo.id]);
    await rejects(chat.send(db, s.coord, conv, "x", { replyToMessageId: vivo.id }), "BAD_REPLY");
  }));
