// Avisos de colectas: qué queda en notification_log y el reintento tras un fallo.
// Contra el Postgres del ambiente; sin TEST_PG_HOST se saltea. Estas pruebas
// SÍ escriben (NotifyUser y notifyDrivers usan el pool, no una transacción):
// crean sus propios usuarios/recorridos y los borran al terminar.
const test = require("node:test");
const assert = require("node:assert/strict");

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null, NotifyUser = null;
if (HAS_DB) {
  // config/database lee estas variables al cargarse.
  process.env.HOST = process.env.TEST_PG_HOST;
  process.env.POSTGRE_USERNAME = process.env.TEST_PG_USER;
  process.env.POSTGRE_PASSWORD = process.env.TEST_PG_PASSWORD;
  process.env.POSTGRE_DB = process.env.TEST_PG_DB;
  if (!process.env.VAPID_PUBLIC_KEY) {
    const k = require("web-push").generateVAPIDKeys();
    Object.assign(process.env, { VAPID_EMAIL: "mailto:test@example.com", VAPID_PUBLIC_KEY: k.publicKey, VAPID_PRIVATE_KEY: k.privateKey });
  }
  ({ pool } = require("../config/database"));
  ({ NotifyUser } = require("../utils/notify"));
}
const tpl = require("../current/routes/templateService");

const MSG = { type: "ROUTE_CONFIRMATION", recipient: "DRIVER", title: "Ronda de prueba", body: "¿Podés hacerla?", data: { routeId: 987654321 } };
const logDe = async (userId) => (await pool.query(`SELECT delivered, delivery_error FROM public.notification_log WHERE recipient_user_id = $1 ORDER BY id`, [userId])).rows;
const conFetch = async (fake, fn) => {
  const real = global.fetch;
  global.fetch = fake;
  try { return await fn(); } finally { global.fetch = real; }
};
const json = (body) => async () => ({ ok: true, json: async () => body, text: async () => JSON.stringify(body) });

test("NotifyUser: el log guarda si el aviso salió y, si no, por qué", { skip }, async () => {
  const u = (await pool.query(`INSERT INTO public.users (username, email, password) VALUES ($1, $2, 'x') RETURNING id::int AS id`, [`t_notif_${Date.now()}`, `t_${Date.now()}@example.com`])).rows[0];
  try {
    // sin dispositivo
    let r = await NotifyUser(u.id, MSG, { awaitDelivery: true });
    assert.equal(r.ok, false); assert.equal(r.reason, "no_token");

    // solo una suscripción web en JSON null: no cuenta como suscripción
    await pool.query(`INSERT INTO public.devices (user_id, web_push_subscription) VALUES ($1, 'null'::jsonb)`, [u.id]);
    r = await NotifyUser(u.id, MSG, { awaitDelivery: true });
    assert.equal(r.reason, "no_token", "un JSON null no es una suscripción");

    // token de Expo que el proveedor rechaza
    await pool.query(`UPDATE public.devices SET push_token = 'ExponentPushToken[abc]', updated_at = NOW() WHERE user_id = $1`, [u.id]);
    r = await conFetch(json({ data: { status: "error", message: "DeviceNotRegistered" } }), () => NotifyUser(u.id, MSG, { awaitDelivery: true }));
    assert.equal(r.ok, false); assert.equal(r.reason, "DeviceNotRegistered");

    // y uno que acepta
    r = await conFetch(json({ data: { status: "ok", id: "x" } }), () => NotifyUser(u.id, MSG, { awaitDelivery: true }));
    assert.equal(r.ok, true);

    assert.deepEqual(await logDe(u.id), [
      { delivered: false, delivery_error: "no_token" },
      { delivered: false, delivery_error: "no_token" },
      { delivered: false, delivery_error: "DeviceNotRegistered" },
      { delivered: true, delivery_error: null },
    ]);
  } finally {
    await pool.query(`DELETE FROM public.notification_log WHERE recipient_user_id = $1`, [u.id]).catch(() => {});
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [u.id]).catch(() => {});
  }
});

test("notifyDrivers con backoffMs: un aviso que falló no se reintenta hasta pasado el tiempo; sin backoffMs, como siempre", { skip }, async () => {
  const stores = (await pool.query(`SELECT id::int AS id FROM public.store_data ORDER BY id LIMIT 1`)).rows.map((r) => r.id);
  const driver = (await pool.query(`SELECT d.id::int AS id FROM public.driver_data d JOIN public.users u ON u.id = d.user_id WHERE d.active AND u.active ORDER BY d.id LIMIT 1`)).rows[0];
  let templateId = null, routeId = null;
  try {
    const date = tpl.addDays(tpl.todayLocal(), 5);
    const t = await tpl.createTemplate(pool, { name: `Backoff (${Date.now()})`, stores: [stores[0]], departures: [{ departure_time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6], default_driver_id: driver.id }] });
    templateId = t.id;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const gen = await tpl.generateForDate(client, date);
      await client.query("COMMIT");
      routeId = gen.created.find((x) => x.template_id === t.id).route_id;
    } catch (err) { await client.query("ROLLBACK").catch(() => {}); throw err; } finally { client.release(); }

    let intentos = 0, ok = false;
    const notify = async (_u, m) => { if (m.data.routeId === routeId) intentos++; return ok ? { ok: true } : { ok: false, reason: "provider_rejected" }; };
    const T = new Date("2026-11-13T10:00:00Z").getTime();
    const at = (s) => new Date(T + s * 1000);

    const n1 = await tpl.notifyDrivers(pool, date, { notify, now: at(0), backoffMs: 60_000 });
    assert.equal(intentos, 1); assert.equal(n1.sent, 0); assert.equal(n1.deferred, undefined);
    const n2 = await tpl.notifyDrivers(pool, date, { notify, now: at(10), backoffMs: 60_000 });
    assert.equal(intentos, 1, "dentro de la espera no se reintenta"); assert.equal(n2.deferred, 1);
    await tpl.notifyDrivers(pool, date, { notify, now: at(10) }); // sin backoffMs (endpoints manuales): intenta igual
    assert.equal(intentos, 2);
    ok = true;
    const n3 = await tpl.notifyDrivers(pool, date, { notify, now: at(100), backoffMs: 60_000 });
    assert.equal(intentos, 3, "pasada la espera, reintenta"); assert.equal(n3.sent, 1);
    const n4 = await tpl.notifyDrivers(pool, date, { notify, now: at(200), backoffMs: 60_000 });
    assert.equal(intentos, 3, "ya avisado: no se vuelve a tocar"); assert.equal(n4.pending, 0);
  } finally {
    if (routeId) await pool.query(`DELETE FROM public.routes WHERE id = $1`, [routeId]).catch(() => {});
    if (templateId) await pool.query(`DELETE FROM public.route_templates WHERE id = $1`, [templateId]).catch(() => {});
  }
});

test.after(async () => { await pool?.end().catch(() => {}); });
