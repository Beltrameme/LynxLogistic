// Auditoría de la API externa (28-nov-2026), arreglos B6 a B17. Las reglas
// puras corren siempre; las de base se saltean sin TEST_PG_HOST y limpian lo
// que crean (usan conexiones reales: el drenado de webhooks y los locks no
// se pueden probar dentro de una sola transacción).

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const express = require("express");

const { isPrivateIp, safeLookup } = require("../current/delivery/webhookSecurity");
const { safePath } = require("../utils/crashLog");
const { withTimeout } = require("../current/routes/templateService");
const { externalBodyParser } = require("../current/seller/externalBody");

/* ------------------------------ puras ------------------------------ */

test("B7: rangos internos que faltaban", () => {
  for (const ip of ["100.64.0.1", "100.100.100.100", "100.127.255.254", "198.18.0.1", "198.19.255.1", "224.0.0.1", "255.255.255.255", "192.0.0.8",
    "::", "::ffff:127.0.0.1", "::ffff:10.0.0.5", "::ffff:7f00:1", "::ffff:a00:5", "64:ff9b::a00:1", "fec0::1", "ff02::1"]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "100.63.255.255", "100.128.0.1", "198.20.0.1", "::ffff:8.8.8.8", "2001:4860:4860::8888"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test("B7: la IP se valida en la conexión (lookup fijo)", async () => {
  const lookup = (opts) => new Promise((resolve) => safeLookup(opts)("localhost", {}, (err, address) => resolve({ err, address })));
  const r = await lookup({});
  assert.match(String(r.err?.message), /privada\/interna/);
  const ok = await lookup({ allowInsecure: true });
  assert.equal(ok.err, null);
  assert.ok(ok.address);
  const all = await new Promise((resolve) => safeLookup({ allowInsecure: true })("localhost", { all: true }, (err, list) => resolve(list)));
  assert.ok(Array.isArray(all) && all.length >= 1);
});

test("B10: el token de seguimiento no llega al log de caídas", () => {
  assert.equal(safePath("/v2/public/tracking/AbC-123_x?x=1"), "/v2/public/tracking/:token?x=1");
  assert.equal(safePath("/track/AbC-123_x"), "/track/:token");
  assert.equal(safePath("/v2/deliveries/5"), "/v2/deliveries/5");
});

test("B16: tope de espera del aviso", async () => {
  const lento = new Promise(() => {});
  assert.deepEqual(await withTimeout(lento, 30, { ok: false, reason: "timeout_aviso" }), { ok: false, reason: "timeout_aviso" });
  assert.deepEqual(await withTimeout(Promise.resolve({ ok: true }), 1000, null), { ok: true });
});

test("B14: la API externa corta en 100 KB aunque el cuerpo venga chunked, antes del parser global", async () => {
  const app = express();
  app.use("/x", externalBodyParser());
  app.use(express.json({ limit: "50mb" }));
  app.post("/x", (req, res) => res.json({ ok: true, n: Object.keys(req.body ?? {}).length }));
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const url = `http://127.0.0.1:${srv.address().port}/x`;
  try {
    const big = JSON.stringify({ a: "x".repeat(200 * 1024) });
    const chunked = await new Promise((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers: { "Content-Type": "application/json", "Transfer-Encoding": "chunked" } }, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
      });
      req.on("error", reject);
      for (let i = 0; i < big.length; i += 16384) req.write(big.slice(i, i + 16384));
      req.end();
    });
    assert.equal(chunked.status, 413, "sin content-length también corta");
    assert.equal(JSON.parse(chunked.body).ok, false);
    const small = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: 1, b: 2 }) });
    assert.equal(small.status, 200);
    assert.equal((await small.json()).n, 2);
    const bad = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{malo" });
    assert.equal(bad.status, 400);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

/* ------------------------------ con base ------------------------------ */

const HAS_DB = !!process.env.TEST_PG_HOST;
const skip = HAS_DB ? false : "sin TEST_PG_HOST: prueba de integración salteada";
let pool = null;
if (HAS_DB) {
  const { Pool } = require("pg");
  pool = new Pool({
    host: process.env.TEST_PG_HOST, user: process.env.TEST_PG_USER, password: process.env.TEST_PG_PASSWORD,
    database: process.env.TEST_PG_DB, port: Number(process.env.TEST_PG_PORT ?? 5432), max: 6,
  });
}
test.after(async () => { if (pool) await pool.end(); });

const quiet = { log() {}, error() {} };
const uniq = () => `${Date.now()}${Math.floor(Math.random() * 1e6)}`;

function receptor(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}
const urlDe = (s) => `http://127.0.0.1:${s.address().port}/hook`;
const cerrar = (s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); });

async function fixture() {
  const acc = (await pool.query(`INSERT INTO public.account_data (display_name, provider, active) VALUES ($1, 'api', true) RETURNING id::int AS id`, [`AUD ${uniq()}`])).rows[0].id;
  const del = (await pool.query(`INSERT INTO public.deliveries (nombre_fantasia, account_id) VALUES ('AUD', $1) RETURNING id::int AS id`, [acc])).rows[0].id;
  await pool.query(`INSERT INTO public.delivery_status (delivery_id) VALUES ($1)`, [del]);
  return { acc, del };
}
async function suscripcion(acc, url) {
  return (await pool.query(
    `INSERT INTO public.store_webhook_subscriptions (account_id, url, secret, events, active) VALUES ($1,$2,'whsec_aud',$3,true) RETURNING id::int AS id`,
    [acc, url, ["delivery.created", "delivery.status_changed", "delivery.delivered"]]
  )).rows[0].id;
}
async function evento(acc, del, sub, status) {
  const e = (await pool.query(
    `INSERT INTO public.webhook_events (delivery_id, account_id, event_type, public_status, payload, occurred_at)
     VALUES ($1,$2,'delivery.status_changed',$3,$4,NOW()) RETURNING id::int AS id`,
    [del, acc, status, JSON.stringify({ event_type: "delivery.status_changed", data: { public_status: status } })]
  )).rows[0].id;
  await pool.query(`INSERT INTO public.webhook_deliveries (event_id, subscription_id) VALUES ($1,$2)`, [e, sub]);
  return e;
}
async function limpiar({ acc, del }) {
  await pool.query(`DELETE FROM public.webhook_deliveries WHERE event_id IN (SELECT id FROM public.webhook_events WHERE delivery_id = $1)`, [del]);
  await pool.query(`DELETE FROM public.webhook_events WHERE delivery_id = $1`, [del]);
  await pool.query(`DELETE FROM public.store_webhook_subscriptions WHERE account_id = $1`, [acc]);
  await pool.query(`DELETE FROM public.deliveries WHERE id = $1`, [del]);
  await pool.query(`DELETE FROM public.account_data WHERE id = $1`, [acc]);
}

test("B6: los eventos de un envío salen en orden; el siguiente espera aunque el anterior esté en reintento", { skip }, async () => {
  const { deliverPendingWebhooks } = require("../current/delivery/webhookDispatch");
  await pool.query(`UPDATE public.webhook_deliveries SET status = 'DEAD' WHERE status = 'PENDING'`); // aislar de otras pruebas
  const f = await fixture();
  const hits = [];
  let fallar = true;
  const srv = await receptor((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      hits.push(JSON.parse(b).event_id);
      if (fallar) { res.statusCode = 500; return res.end("no"); }
      res.end("ok");
    });
  });
  try {
    const sub = await suscripcion(f.acc, urlDe(srv));
    const e1 = await evento(f.acc, f.del, sub, "OUT_FOR_DELIVERY");
    const e2 = await evento(f.acc, f.del, sub, "DELIVERED");
    await deliverPendingWebhooks(pool, { log: quiet, allowInsecure: true });
    assert.deepEqual(hits, [`evt_${e1}`], "el segundo no sale mientras el primero sigue pendiente");

    fallar = false;
    await pool.query(`UPDATE public.webhook_deliveries SET next_attempt_at = NOW() WHERE event_id = $1`, [e1]);
    await deliverPendingWebhooks(pool, { log: quiet, allowInsecure: true });
    await deliverPendingWebhooks(pool, { log: quiet, allowInsecure: true });
    assert.deepEqual(hits, [`evt_${e1}`, `evt_${e1}`, `evt_${e2}`]);
    const st = (await pool.query(`SELECT status FROM public.webhook_deliveries WHERE subscription_id = $1 ORDER BY event_id`, [sub])).rows.map((r) => r.status);
    assert.deepEqual(st, ["DELIVERED", "DELIVERED"]);
  } finally {
    await cerrar(srv);
    await limpiar(f);
  }
});

test("B8: un receptor que no contesta no frena a otro integrador", { skip }, async () => {
  const { deliverPendingWebhooks } = require("../current/delivery/webhookDispatch");
  await pool.query(`UPDATE public.webhook_deliveries SET status = 'DEAD' WHERE status = 'PENDING'`);
  const lento = await fixture();
  const rapido = await fixture();
  const colgado = await receptor(() => {}); // nunca contesta
  let llegoRapido = null;
  const inicio = Date.now();
  const ok = await receptor((req, res) => { req.resume(); req.on("end", () => { llegoRapido = Date.now() - inicio; res.end("ok"); }); });
  try {
    const subLento = await suscripcion(lento.acc, urlDe(colgado));
    const subRapido = await suscripcion(rapido.acc, urlDe(ok));
    // Primero (en orden de cola) el del receptor colgado.
    await evento(lento.acc, lento.del, subLento, "PICKED_UP");
    await evento(rapido.acc, rapido.del, subRapido, "PICKED_UP");
    const r = await deliverPendingWebhooks(pool, { log: quiet, allowInsecure: true });
    assert.ok(llegoRapido !== null && llegoRapido < 2000, `el rápido llegó a los ${llegoRapido} ms`);
    assert.equal(r.delivered, 1);
    assert.equal(r.retry, 1);
  } finally {
    await cerrar(colgado);
    await cerrar(ok);
    await limpiar(lento);
    await limpiar(rapido);
  }
});

test("B9: TO_PICKUP sale aunque ya se haya avisado READY_TO_PRINT; impresa después de colectar, no", { skip }, async () => {
  const { recomputeAndEmit } = require("../current/delivery/webhookEvents");
  const ops = require("../current/delivery/opsService");
  const f = await fixture();
  const otro = await fixture();
  const estados = async (id) => (await pool.query(`SELECT public_status FROM public.webhook_events WHERE delivery_id = $1 ORDER BY id`, [id])).rows.map((r) => r.public_status);
  const recompute = async (id) => {
    const c = await pool.connect();
    try { await c.query("BEGIN"); await recomputeAndEmit(c, id); await c.query("COMMIT"); } finally { c.release(); }
  };
  try {
    await recompute(f.del);
    await pool.query(`UPDATE public.delivery_status SET label_printed_at = NOW() - interval '1 minute' WHERE delivery_id = $1`, [f.del]);
    await ops.transition(pool, f.del, "COLLECTED", { source: "system", actor: "prueba" });
    await recompute(f.del);
    assert.deepEqual(await estados(f.del), ["READY_TO_PRINT", "TO_PICKUP", "PICKED_UP"]);

    await recompute(otro.del);
    await ops.transition(pool, otro.del, "COLLECTED", { source: "system", actor: "prueba" });
    await pool.query(`UPDATE public.delivery_status SET label_printed_at = NOW() + interval '1 minute' WHERE delivery_id = $1`, [otro.del]);
    await recompute(otro.del);
    assert.deepEqual(await estados(otro.del), ["READY_TO_PRINT", "PICKED_UP"]);
  } finally {
    await limpiar(f);
    await limpiar(otro);
  }
});

test("B12: el token de account cambia en cada rotación, deja auditoría y revocar dice si había token", { skip }, async () => {
  const jwt = require("jsonwebtoken");
  const { verifyToken } = require("../auth/middleware");
  const app = express();
  app.use(express.json());
  app.use("/acc", verifyToken, require("../current/seller/account"));
  const srv = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}/acc`;
  const username = `aud-admin-${uniq()}`;
  const u = (await pool.query(`INSERT INTO public.users (username, email, password, rol) VALUES ($1,$2,'x','ADMIN') RETURNING id, token_version`, [username, `${username}@t.local`])).rows[0];
  await pool.query(`INSERT INTO public.admin_data (user_id, db_access, user_access, warehouse_access, finance_access, profile, active) VALUES ($1,true,true,true,true,'ADMIN_TOTAL',true)`, [u.id]);
  const token = jwt.sign({ id: u.id, username, rol: "ADMIN", active: true, ver: u.token_version ?? 0 }, process.env.JWT_SECRET, { expiresIn: "5m" });
  const acc = (await pool.query(`INSERT INTO public.account_data (display_name, provider, active) VALUES ($1,'api',true) RETURNING id::int AS id`, [`AUD-T ${uniq()}`])).rows[0].id;
  const call = (method, path) => fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}` } }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try {
    const a = await call("POST", `/${acc}/external-token`);
    const b = await call("POST", `/${acc}/external-token`);
    assert.equal(a.status, 200);
    assert.notEqual(a.json.token, b.json.token, "dos rotaciones seguidas dan tokens distintos");
    const r1 = await call("DELETE", `/${acc}/external-token`);
    assert.deepEqual([r1.status, r1.json.revoked], [200, true]);
    const r2 = await call("DELETE", `/${acc}/external-token`);
    assert.deepEqual([r2.status, r2.json.revoked], [200, false]);
    const r3 = await call("DELETE", `/2147480000/external-token`);
    assert.equal(r3.status, 404);
    const audit = (await pool.query(`SELECT action FROM public.account_external_token_audit WHERE account_id = $1 ORDER BY id`, [acc])).rows.map((r) => r.action);
    assert.deepEqual(audit, ["generate", "generate", "revoke"]);
  } finally {
    await new Promise((r) => srv.close(r));
    await pool.query(`DELETE FROM public.account_external_token_audit WHERE account_id = $1`, [acc]);
    await pool.query(`DELETE FROM public.account_data WHERE id = $1`, [acc]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [u.id]);
  }
});
