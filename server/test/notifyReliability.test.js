// Etapa 2 (confiabilidad de notificaciones de colectas): un error real del
// proveedor push no debe registrarse como envío exitoso, una colecta debe
// poder reintentarse, y dos ejecuciones concurrentes del job no deben
// duplicar el aviso. Contra el Postgres real del entorno (igual que
// colectaImport.test.js): se salta si no hay DB disponible.
const test = require("node:test");
const assert = require("node:assert/strict");
const { pool } = require("../config/database");
const tpl = require("../current/routes/templateService");
const svc = require("../current/routes/routeService");

let dbAvailable = true;
test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; }
});
test.after(async () => { await pool.end(); });

const made = { templateIds: [], routeIds: [], deviceUserIds: [] };
test.after(async () => {
  for (const id of made.routeIds) await pool.query(`DELETE FROM public.routes WHERE id=$1`, [id]).catch(() => {});
  for (const id of made.templateIds) await pool.query(`DELETE FROM public.route_templates WHERE id=$1`, [id]).catch(() => {});
  for (const userId of made.deviceUserIds) await pool.query(`DELETE FROM public.devices WHERE user_id=$1`, [userId]).catch(() => {});
});

async function fixtureDrivers(n = 2) {
  const { rows } = await pool.query(
    `SELECT d.id::int AS id, u.id::int AS user_id FROM public.driver_data d JOIN public.users u ON u.id=d.user_id
      WHERE d.active AND u.active ORDER BY d.id LIMIT $1`,
    [n]
  );
  if (rows.length < n) throw new Error("se necesitan choferes activos de prueba en la base local");
  return rows;
}
async function fixtureStore() {
  const { rows } = await pool.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`);
  return rows[0].id;
}

// Plantilla de una sola salida/tienda → genera la ronda de HOY → le asigna
// chofer. Queda ASSIGNED, driver_notified_at NULL: lista para notifyDrivers().
async function assignedRoute(name, { store, driver }) {
  const today = tpl.todayLocal();
  // Solo el día de hoy (no los 7): otros archivos de test real-DB (p. ej.
  // tests/templates-db.integration.test.js) generan contra fechas fijas
  // propias y esperan ser los únicos activos ese día de semana — una
  // plantilla "todos los días" corriendo en paralelo les agrega una ronda
  // de más. Acotar al weekday real de hoy evita la colisión sin tocar nada
  // de ese archivo.
  const t = await tpl.createTemplate(pool, {
    name, stores: [store], created_by: "prueba-etapa2",
    departures: [{ departure_time: "23:55", weekdays: [tpl.weekdayOf(today)] }],
  });
  made.templateIds.push(t.id);
  // generateForDate usa SAVEPOINT por dentro: necesita una transacción propia
  // abierta (igual que templateJob.js), no el pool suelto.
  const client = await pool.connect();
  let gen;
  try {
    await client.query("BEGIN");
    gen = await tpl.generateForDate(client, today, { actor: "prueba-etapa2", now: new Date(`${today}T00:00:01`) });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const own = gen.created.find((c) => c.template_id === t.id);
  made.routeIds.push(own.route_id);
  await svc.assignDriver(pool, own.route_id, driver.id, { actor: "prueba-etapa2" });
  return { routeId: own.route_id, today };
}
async function notifiedAt(routeId) {
  const { rows } = await pool.query(`SELECT driver_notified_at FROM public.routes WHERE id=$1`, [routeId]);
  return rows[0]?.driver_notified_at ?? null;
}

/* =========================
   notifyDrivers(): éxito, fallo, reintento
   ========================= */

test("notifyDrivers: éxito real del proveedor marca driver_notified_at una sola vez", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const [driver] = await fixtureDrivers(1);
  const store = await fixtureStore();
  const { routeId, today } = await assignedRoute(`TEST notify ok ${Date.now()}`, { store, driver });

  const calls = [];
  const notify = async (userId, message, opts) => { calls.push({ userId, message, opts }); return { ok: true }; };
  const n1 = await tpl.notifyDrivers(pool, today, { notify });
  assert.ok(n1.sent >= 1, "se avisó al menos esta ronda");
  assert.equal(calls.length >= 1, true);
  assert.equal(calls[0].opts?.awaitDelivery, true, "el claim pide esperar la aceptación real del proveedor");
  assert.ok(await notifiedAt(routeId), "driver_notified_at queda seteado");

  const n2 = await tpl.notifyDrivers(pool, today, { notify });
  const calledTwice = calls.filter((c) => c.message?.data?.routeId === routeId).length;
  assert.equal(calledTwice, 1, "no se avisa dos veces la misma ronda");
  assert.equal(n2.pending <= n1.pending, true);
});

test("notifyDrivers: fallo real del proveedor NO se registra como éxito y queda pendiente para reintentar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const [driver] = await fixtureDrivers(1);
  const store = await fixtureStore();
  const { routeId, today } = await assignedRoute(`TEST notify fail ${Date.now()}`, { store, driver });

  const notifyFalla = async () => ({ ok: false, reason: "expo_ticket_error" });
  const n1 = await tpl.notifyDrivers(pool, today, { notify: notifyFalla });
  assert.equal(await notifiedAt(routeId), null, "un fallo real no marca driver_notified_at");
  assert.ok(n1.failed.some((f) => f.id === routeId), "la ronda aparece en failed con su motivo");
  assert.equal(n1.failed.find((f) => f.id === routeId).reason, "expo_ticket_error");

  // reintento: ahora el proveedor acepta
  const notifyOk = async () => ({ ok: true });
  const n2 = await tpl.notifyDrivers(pool, today, { notify: notifyOk });
  assert.ok(await notifiedAt(routeId), "en el reintento sí queda notificada");
  assert.ok(!n2.failed.some((f) => f.id === routeId));
});

test("notifyDrivers: una excepción del notify inyectado tampoco marca éxito (no solo un {ok:false})", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const [driver] = await fixtureDrivers(1);
  const store = await fixtureStore();
  const { routeId, today } = await assignedRoute(`TEST notify throws ${Date.now()}`, { store, driver });

  const notifyRompe = async () => { throw new Error("proveedor caído"); };
  const n1 = await tpl.notifyDrivers(pool, today, { notify: notifyRompe });
  assert.equal(await notifiedAt(routeId), null);
  assert.ok(n1.failed.some((f) => f.id === routeId && /proveedor caído/.test(f.reason ?? "")));
});

test("notifyDrivers: no_token (chofer sin app) sigue pendiente y reintentándose, pero se anota una sola vez y no como error", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const [driver] = await fixtureDrivers(1);
  const store = await fixtureStore();
  const { routeId, today } = await assignedRoute(`TEST notify no_token ${Date.now()}`, { store, driver });

  const errors = [];
  const warns = [];
  t.mock.method(console, "error", (...a) => errors.push(a.join(" ")));
  t.mock.method(console, "warn", (...a) => warns.push(a.join(" ")));
  const sinToken = async () => ({ ok: false, reason: "no_token" });
  const n1 = await tpl.notifyDrivers(pool, today, { notify: sinToken });
  const n2 = await tpl.notifyDrivers(pool, today, { notify: sinToken });
  assert.ok(n1.failed.some((f) => f.id === routeId && f.reason === "no_token"), "sigue figurando en failed");
  assert.ok(n2.failed.some((f) => f.id === routeId), "y se vuelve a intentar en la corrida siguiente");
  assert.equal(await notifiedAt(routeId), null, "queda pendiente de aviso");
  assert.equal(errors.filter((l) => l.includes(`recorrido ${routeId}`)).length, 0, "no_token no va como error");
  assert.equal(warns.filter((l) => l.includes(`recorrido ${routeId}`)).length, 1, "se anota una sola vez");

  // Una falla real del mismo recorrido sí se sigue escribiendo como error.
  await tpl.notifyDrivers(pool, today, { notify: async () => ({ ok: false, reason: "expo_ticket_error" }) });
  assert.equal(errors.filter((l) => l.includes(`recorrido ${routeId}`) && l.includes("expo_ticket_error")).length, 1);
});

/* =========================
   Concurrencia entre procesos y recuperación de un claim interrumpido
   ========================= */

test("notifyDrivers: si otra conexión ya tiene la fila tomada (SKIP LOCKED), esta corrida la saltea sin duplicar ni fallar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const [driver] = await fixtureDrivers(1);
  const store = await fixtureStore();
  const { routeId, today } = await assignedRoute(`TEST notify concurrencia ${Date.now()}`, { store, driver });

  // Simula OTRO proceso: abre su propia conexión y toma el lock de esa fila
  // sin terminar la transacción (como si estuviera en medio del envío).
  const holder = await pool.connect();
  await holder.query("BEGIN");
  await holder.query(`SELECT id FROM public.routes WHERE id=$1 FOR UPDATE SKIP LOCKED`, [routeId]);

  const notify = async () => ({ ok: true });
  const whileLocked = await tpl.notifyDrivers(pool, today, { notify });
  assert.equal(await notifiedAt(routeId), null, "mientras la otra conexión la tiene tomada, no se avisa de nuevo");
  assert.ok(!whileLocked.failed.some((f) => f.id === routeId), "saltear por lock no es un fallo");

  // El "proceso" muere / se cae la conexión sin commitear: Postgres deshace
  // la transacción y libera el lock solo. Nada quedó grabado como notificada.
  await holder.query("ROLLBACK").catch(() => {});
  holder.release();

  const afterRelease = await tpl.notifyDrivers(pool, today, { notify });
  assert.ok(await notifiedAt(routeId), "liberado el lock, la ronda vuelve a estar disponible y se notifica");
  assert.ok(afterRelease.sent >= 1);
});

/* =========================
   Compatibilidad: la reasignación de Etapa 1 sigue funcionando sobre el nuevo claim
   ========================= */

test("notifyDrivers: reasignar un chofer avisa al nuevo, no al anterior, sin tocar la lógica de asignación", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const [d1, d2] = await fixtureDrivers(2);
  const store = await fixtureStore();
  const { routeId, today } = await assignedRoute(`TEST notify reasignar ${Date.now()}`, { store, driver: d1 });

  const avisados = [];
  const notify = async (userId) => { avisados.push(userId); return { ok: true }; };
  await tpl.notifyDrivers(pool, today, { notify });
  assert.deepEqual(avisados, [d1.user_id]);

  const re = await svc.assignDriver(pool, routeId, d2.id, { actor: "prueba-etapa2" });
  assert.equal(re.driver_notified_at, null, "assignDriver (Etapa 1, sin tocar) reinicia el aviso");

  await tpl.notifyDrivers(pool, today, { notify });
  assert.deepEqual(avisados, [d1.user_id, d2.user_id], "se avisó al nuevo, no se repitió el anterior");
});

/* =========================
   NotifyUser: contrato aditivo, sin token, y compatibilidad de timing
   ========================= */

test("NotifyUser: sin token ni suscripción, no se registra como éxito", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { NotifyUser } = require("../utils/notify");
  const { rows } = await pool.query(
    `SELECT u.id::int AS id FROM public.users u LEFT JOIN public.devices d ON d.user_id = u.id WHERE d.id IS NULL LIMIT 1`
  );
  if (!rows.length) return t.skip("no hay un usuario de prueba sin dispositivo en esta base");
  const result = await NotifyUser(rows[0].id, { type: "TEST", title: "x", body: "y" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_token");
});

test("NotifyUser: llamado con la firma de siempre (2 argumentos) sigue sin romperse y sin tirar excepción", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { NotifyUser } = require("../utils/notify");
  const [driver] = await fixtureDrivers(1);
  made.deviceUserIds.push(driver.user_id);
  await pool.query(
    `INSERT INTO public.devices (user_id, push_token, updated_at) VALUES ($1,$2,NOW())
     ON CONFLICT (user_id) DO UPDATE SET push_token = EXCLUDED.push_token, updated_at = NOW()`,
    [driver.user_id, "ExponentPushToken[compat-test]"]
  );

  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: { status: "ok" } }) });
  let result;
  try {
    result = await NotifyUser(driver.user_id, { type: "TEST", title: "x", body: "y" }); // sin 3er argumento, como delivery.js/drivers.js
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(result.ok, true);
});

/* =========================
   push.js: timing preservado por defecto, resultado real con awaitResult
   ========================= */

test("sendWebPush: sin awaitResult mantiene el timing de siempre (no espera al proveedor)", async () => {
  const webPush = require("web-push");
  const keys = webPush.generateVAPIDKeys();
  process.env.VAPID_EMAIL = process.env.VAPID_EMAIL || "mailto:test@example.com";
  process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || keys.privateKey;
  const { sendWebPush } = require("../utils/push");

  const real = webPush.sendNotification;
  let resolveReal;
  webPush.sendNotification = () => new Promise((resolve) => { resolveReal = resolve; }); // nunca resuelve dentro del test
  try {
    const result = await sendWebPush({ endpoint: "https://example.com/x", keys: { p256dh: "a", auth: "b" } }, { title: "x", body: "y" });
    assert.equal(result.ok, true);
    assert.equal(result.confirmed, false, "no se sabe si el proveedor lo aceptó: eso es lo honesto por defecto");
  } finally {
    webPush.sendNotification = real;
    resolveReal?.();
  }
});

test("sendWebPush: con awaitResult:true, un fallo real del proveedor se refleja en el resultado", async () => {
  const webPush = require("web-push");
  const { sendWebPush } = require("../utils/push");
  const real = webPush.sendNotification;
  webPush.sendNotification = async () => { throw new Error("410 Gone"); };
  let result;
  try {
    result = await sendWebPush({ endpoint: "https://example.com/x", keys: { p256dh: "a", auth: "b" } }, { title: "x", body: "y" }, { awaitResult: true });
  } finally {
    webPush.sendNotification = real;
  }
  assert.equal(result.ok, false);
  assert.match(result.error, /410 Gone/);
});

test("sendExpoPush: un ticket individual con status error del proveedor no se registra como éxito", async () => {
  const { sendExpoPush } = require("../utils/push");
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: { status: "error", message: "DeviceNotRegistered" } }) });
  let result;
  try {
    result = await sendExpoPush("ExponentPushToken[dead]", { type: "TEST", title: "x", body: "y" });
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(result.ok, false);
  assert.equal(result.error, "DeviceNotRegistered");
});

test("sendExpoPush: envío en lote (array de tokens, como legacy/delivery.js) no cambia su comportamiento previo", async () => {
  const { sendExpoPush } = require("../utils/push");
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ data: [{ status: "ok" }, { status: "error", message: "x" }] }) });
  let result;
  try {
    result = await sendExpoPush(["ExponentPushToken[a]", "ExponentPushToken[b]"], { type: "TEST", title: "x", body: "y" });
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(result.ok, true, "el chequeo de ticket individual no se aplica al envío en lote: sin cambios para legacy");
});
