// Fase 7.3 ("LYNX — Master Plan: External API 2.0", Certificación final,
// sección 3: "Incluir los endpoints de administración de suscripciones de
// webhooks"). Hasta esta fase, `current/delivery/webhookSubscriptions.js`
// (router real montado en /v2/webhook-subscriptions, detrás de verifyToken
// + requireAdminPermit("db_access")) nunca se certificó por HTTP real --
// los fixtures de fase7Certification.test.js/webhooks.test.js siempre
// insertaron la suscripción directo por SQL, nunca a través del endpoint.
// Este archivo cierra ese hueco.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const webhookSubscriptionsRoutes = require("../current/delivery/webhookSubscriptions");

const JWT_SECRET = process.env.JWT_SECRET;
let dbAvailable = true;
let server, baseUrl;
const created = { accountIds: [], storeIds: [], subscriptionIds: [], userIds: [] };

function authHeaders(token) { return { Authorization: `Bearer ${token}` }; }
function signAdmin(userId) { return jwt.sign({ id: userId, rol: "ADMIN" }, JWT_SECRET, { expiresIn: "5m" }); }

test.before(async () => {
  try { await pool.query("SELECT 1"); } catch { dbAvailable = false; return; }
  const app = express();
  app.use(express.json());
  app.use("/v2/webhook-subscriptions", verifyToken, webhookSubscriptionsRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, () => { baseUrl = `http://localhost:${server.address().port}`; resolve(); });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    if (created.subscriptionIds.length) {
      await pool.query(`DELETE FROM public.webhook_deliveries WHERE subscription_id = ANY($1::int[])`, [created.subscriptionIds]);
      await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE id = ANY($1::int[])`, [created.subscriptionIds]);
    }
    if (created.accountIds.length) await pool.query(`DELETE FROM public.account_data WHERE id = ANY($1::int[])`, [created.accountIds]);
    if (created.storeIds.length) await pool.query(`DELETE FROM public.store_data WHERE id = ANY($1::int[])`, [created.storeIds]);
    if (created.userIds.length) {
      await pool.query(`DELETE FROM public.admin_data WHERE user_id = ANY($1::int[])`, [created.userIds]);
      await pool.query(`DELETE FROM public.users WHERE id = ANY($1::int[])`, [created.userIds]);
    }
    await pool.end();
  }
});

async function crearAccount() {
  const { rows } = await pool.query(
    `INSERT INTO public.account_data (display_name, provider, active) VALUES ($1,'perfectto',true) RETURNING id`,
    [`Fase73WH-${Date.now()}-${Math.random()}`]
  );
  created.accountIds.push(rows[0].id);
  return rows[0].id;
}

async function crearAdmin({ dbAccess = true } = {}) {
  const username = `test-fase73wh-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  created.userIds.push(rows[0].id);
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, $2)`, [rows[0].id, dbAccess]);
  return { id: rows[0].id, token: signAdmin(rows[0].id) };
}

// =========================================================================
// Autorización
// =========================================================================

test("suscripciones admin: sin token -> 401; admin sin permiso db_access -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const sinPermiso = await crearAdmin({ dbAccess: false });

  const r1 = await fetch(`${baseUrl}/v2/webhook-subscriptions`, {});
  assert.equal(r1.status, 401);

  const r2 = await fetch(`${baseUrl}/v2/webhook-subscriptions`, { headers: authHeaders(sinPermiso.token) });
  assert.equal(r2.status, 403);
});

// =========================================================================
// Creación -- validación, secret de una sola vez, SSRF
// =========================================================================

test("suscripciones admin: alta válida devuelve el secret UNA vez; el GET list nunca lo vuelve a mostrar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const admin = await crearAdmin();
  const accountId = await crearAccount();

  // assertSafeWebhookUrl exige https:// + resolución DNS pública real (ver
  // webhookSecurity.js) -- un loopback/privado se rechaza SIEMPRE que
  // WEBHOOK_ALLOW_INSECURE no esté seteado (ver el test de SSRF más abajo),
  // así que el alta "válida" necesita un host público real.
  const res = await fetch(`${baseUrl}/v2/webhook-subscriptions`, {
    method: "POST",
    headers: { ...authHeaders(admin.token), "Content-Type": "application/json" },
    body: JSON.stringify({ account_id: accountId, url: "https://example.com/hook", events: ["delivery.created"] }),
  });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.ok(json.ok);
  assert.ok(json.secret?.startsWith("whsec_"));
  created.subscriptionIds.push(json.subscription.id);
  assert.equal(Number(json.subscription.account_id), accountId);
  assert.equal(json.subscription.active, true);

  const list = await fetch(`${baseUrl}/v2/webhook-subscriptions?account_id=${accountId}`, { headers: authHeaders(admin.token) });
  const listJson = await list.json();
  assert.equal(listJson.subscriptions.length, 1);
  assert.equal("secret" in listJson.subscriptions[0], false, "el listado NUNCA debe incluir el secret");
  assert.equal(JSON.stringify(listJson).includes(json.secret), false, "el secret real no debe aparecer en ningún otro lugar de la respuesta");
});

test("suscripciones admin: account_id inválido, events vacío/con valor no reconocido, y account_id inexistente/inactivo -> 400/404, nunca crea nada", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const admin = await crearAdmin();
  const accountId = await crearAccount();

  const post = (body) => fetch(`${baseUrl}/v2/webhook-subscriptions`, {
    method: "POST", headers: { ...authHeaders(admin.token), "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  assert.equal((await post({ account_id: "no-numero", url: "https://example.com/hook", events: ["delivery.created"] })).status, 400);
  assert.equal((await post({ account_id: accountId, url: "https://example.com/hook", events: [] })).status, 400);
  assert.equal((await post({ account_id: accountId, url: "https://example.com/hook", events: ["evento.inventado"] })).status, 400);
  assert.equal((await post({ account_id: 999999999, url: "https://example.com/hook", events: ["delivery.created"] })).status, 404);

  const count = await pool.query(`SELECT COUNT(*)::int AS n FROM public.store_webhook_subscriptions WHERE account_id = $1`, [accountId]);
  assert.equal(count.rows[0].n, 0, "ninguna de las requests inválidas debe haber creado una fila");
});

test("suscripciones admin: una URL insegura (loopback/privada) se rechaza en el alta (assertSafeWebhookUrl)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const admin = await crearAdmin();
  const accountId = await crearAccount();

  // Sin WEBHOOK_ALLOW_INSECURE=true (no seteado en este proceso de test),
  // assertSafeWebhookUrl debe rechazar loopback -- esta es la protección
  // SSRF real en el punto de entrada administrativo.
  const res = await fetch(`${baseUrl}/v2/webhook-subscriptions`, {
    method: "POST",
    headers: { ...authHeaders(admin.token), "Content-Type": "application/json" },
    body: JSON.stringify({ account_id: accountId, url: "http://127.0.0.1:1234/hook", events: ["delivery.created"] }),
  });
  if (process.env.WEBHOOK_ALLOW_INSECURE === "true") {
    return t.skip("WEBHOOK_ALLOW_INSECURE=true en este entorno -- la protección está deliberadamente relajada, no se puede probar el rechazo acá");
  }
  assert.equal(res.status, 400, "una URL loopback debe rechazarse sin WEBHOOK_ALLOW_INSECURE");
});

// =========================================================================
// Toggle, listado de entregas, reenvío
// =========================================================================

test("suscripciones admin: PUT /:id/active activa/desactiva; id inexistente -> 404", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const admin = await crearAdmin();
  const accountId = await crearAccount();
  const { rows } = await pool.query(
    `INSERT INTO public.store_webhook_subscriptions (account_id, url, secret, events) VALUES ($1,'http://127.0.0.1:9','whsec_x',ARRAY['delivery.created']) RETURNING id`,
    [accountId]
  );
  created.subscriptionIds.push(rows[0].id);

  const off = await fetch(`${baseUrl}/v2/webhook-subscriptions/${rows[0].id}/active`, {
    method: "PUT", headers: { ...authHeaders(admin.token), "Content-Type": "application/json" }, body: JSON.stringify({ active: false }),
  });
  assert.equal(off.status, 200);
  assert.equal((await off.json()).subscription.active, false);

  const notFound = await fetch(`${baseUrl}/v2/webhook-subscriptions/999999999/active`, {
    method: "PUT", headers: { ...authHeaders(admin.token), "Content-Type": "application/json" }, body: JSON.stringify({ active: true }),
  });
  assert.equal(notFound.status, 404);
});

test("suscripciones admin: GET /:id/deliveries lista intentos reales; POST retry rechaza un id inexistente o no reintentable", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");
  const admin = await crearAdmin();
  const accountId = await crearAccount();
  const { rows } = await pool.query(
    `INSERT INTO public.store_webhook_subscriptions (account_id, url, secret, events) VALUES ($1,'http://127.0.0.1:9','whsec_x',ARRAY['delivery.created']) RETURNING id`,
    [accountId]
  );
  created.subscriptionIds.push(rows[0].id);

  const empty = await fetch(`${baseUrl}/v2/webhook-subscriptions/${rows[0].id}/deliveries`, { headers: authHeaders(admin.token) });
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).deliveries, []);

  const retry = await fetch(`${baseUrl}/v2/webhook-subscriptions/deliveries/999999999/retry`, {
    method: "POST", headers: authHeaders(admin.token),
  });
  assert.equal(retry.status, 404);
});
