// Sugerencias y errores (/v2/feedback): validación, tope por hora, captura y
// permisos. Sin base real: pool falso que contesta según la consulta, y el
// permiso de admin reemplazado por uno que mira un header.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const svc = require("../current/feedback/feedbackService");
const { createRouter } = require("../current/feedback/feedback");

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function fakePool({ recent = 0, rows = [] } = {}) {
  const calls = [];
  const pool = {
    calls,
    // El alta va en una transacción (candado por usuario): mismo registro.
    async connect() { return { query: (sql, params) => pool.query(sql, params), release() {} }; },
    async query(sql, params) {
      calls.push({ sql, params });
      if (/COUNT\(\*\)::int AS n FROM public.user_feedback\s+WHERE user_id/.test(sql)) return { rows: [{ n: recent }] };
      if (/INSERT INTO public.user_feedback/.test(sql)) return { rows: [{ id: 7, created_at: "2026-10-23T12:00:00Z" }] };
      if (/GROUP BY status/.test(sql)) return { rows: [{ status: "NUEVO", n: 2 }] };
      if (/SELECT screenshot, screenshot_type/.test(sql)) return { rows };
      if (/UPDATE public.user_feedback/.test(sql)) return { rows: params[params.length - 1] === 7 ? [{ id: 7, status: params[0] }] : [] };
      return { rows };
    },
  };
  return pool;
}

async function withServer(pool, fn) {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use((req, _res, next) => {
    const rol = req.headers["x-rol"];
    if (rol) req.user = { id: 5, username: "pepe", rol };
    next();
  });
  const adminGuard = (req, res, next) => (req.headers["x-db-access"] ? next() : res.status(403).json({ ok: false }));
  app.use("/v2/feedback", createRouter({ pool, adminGuard }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/v2/feedback`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

const post = (base, body, headers = { "x-rol": "DRIVER" }) =>
  fetch(base, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

test("validación: tipo, mensaje y captura", () => {
  assert.throws(() => svc.parseReport({ kind: "OTRO", message: "hola" }), /error o una sugerencia/);
  assert.throws(() => svc.parseReport({ kind: "ERROR", message: "  a " }), /Contanos/);
  assert.throws(() => svc.parseReport({ kind: "ERROR", message: "falla", screenshot: "data:text/html;base64,PGI+" }), /JPG, PNG o WEBP/);
  const big = "data:image/jpeg;base64," + Buffer.alloc(svc.MAX_SCREENSHOT_BYTES + 1).toString("base64");
  assert.throws(() => svc.parseReport({ kind: "ERROR", message: "falla", screenshot: big }), /demasiado grande/);

  const r = svc.parseReport({ kind: "sugerencia", message: "x".repeat(5000), page: "/admin/recorridos", screenshot: `data:image/png;base64,${PNG_1PX}` });
  assert.equal(r.kind, "SUGERENCIA");
  assert.equal(r.message.length, svc.MAX_MESSAGE);
  assert.equal(r.screenshot.type, "image/png");
  assert.ok(r.screenshot.data.length > 0);
});

test("POST: cualquier rol logueado lo manda, con usuario, página y navegador", async () => {
  const pool = fakePool();
  await withServer(pool, async (base) => {
    const res = await post(base, { kind: "ERROR", message: "No carga el mapa", page: "/driver/deliveries", viewport: "390x844", screenshot: `data:image/png;base64,${PNG_1PX}` }, { "x-rol": "SELLER", "User-Agent": "Prueba/1.0" });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).report.id, 7);
    const ins = pool.calls.find((c) => /INSERT/.test(c.sql));
    assert.deepEqual(ins.params.slice(0, 8), ["ERROR", "No carga el mapa", "/driver/deliveries", "390x844", "Prueba/1.0", 5, "pepe", "SELLER"]);
    assert.ok(Buffer.isBuffer(ins.params[8]));
    assert.equal(ins.params[9], "image/png");

    assert.equal((await post(base, { kind: "ERROR", message: "x" })).status, 400);
    assert.equal((await post(base, { kind: "ERROR", message: "sin sesión" }, {})).status, 401);
  });
});

test("POST: tope de reportes por hora", async () => {
  const pool = fakePool({ recent: svc.MAX_PER_HOUR });
  await withServer(pool, async (base) => {
    const res = await post(base, { kind: "SUGERENCIA", message: "Una idea más" });
    assert.equal(res.status, 429);
    assert.ok(!pool.calls.some((c) => /INSERT/.test(c.sql)));
    assert.ok(pool.calls.some((c) => c.sql === "ROLLBACK"));
  });
});

test("POST: contar y guardar van en una transacción, con candado por usuario antes de contar", async () => {
  const pool = fakePool();
  await withServer(pool, async (base) => {
    assert.equal((await post(base, { kind: "ERROR", message: "Algo falla" })).status, 201);
    const seq = pool.calls.map((c) => (/pg_advisory_xact_lock/.test(c.sql) ? "LOCK" : /COUNT/.test(c.sql) ? "COUNT" : /INSERT/.test(c.sql) ? "INSERT" : c.sql));
    assert.deepEqual(seq, ["BEGIN", "LOCK", "COUNT", "INSERT", "COMMIT"]);
    assert.deepEqual(pool.calls[1].params, ["feedback:5"]);
  });
});

test("captura enorme: se rechaza por el largo del texto, antes del regex y de decodificarla", () => {
  // Caracteres que el regex no acepta: antes del arreglo esto pasaba por el
  // regex entero y fallaba como «tiene que ser una imagen».
  const huge = "data:image/png;base64," + "!".repeat(svc.MAX_SCREENSHOT_CHARS);
  assert.throws(() => svc.parseScreenshot(huge), /demasiado grande/);
  // Una captura de 2 MB justos sigue entrando.
  const max = "data:image/jpeg;base64," + Buffer.alloc(svc.MAX_SCREENSHOT_BYTES).toString("base64");
  assert.equal(svc.parseScreenshot(max).data.length, svc.MAX_SCREENSHOT_BYTES);
});

test("lista, captura y cambio de estado: solo con db_access", async () => {
  const pool = fakePool({ rows: [{ screenshot: Buffer.from(PNG_1PX, "base64"), screenshot_type: "image/png" }] });
  await withServer(pool, async (base) => {
    const admin = { "x-rol": "ADMIN", "x-db-access": "1", "Content-Type": "application/json" };
    assert.equal((await fetch(base, { headers: { "x-rol": "DRIVER" } })).status, 403);

    const list = await (await fetch(`${base}?status=NUEVO&kind=ERROR`, { headers: admin })).json();
    assert.equal(list.ok, true);
    assert.deepEqual(list.counts, { NUEVO: 2 });
    const sel = pool.calls.find((c) => /FROM public.user_feedback f/.test(c.sql));
    assert.deepEqual(sel.params, ["NUEVO", "ERROR", 200]);
    assert.doesNotMatch(sel.sql, /f\.screenshot,/);
    assert.equal((await fetch(`${base}?status=CUALQUIERA`, { headers: admin })).status, 400);

    const shot = await fetch(`${base}/7/screenshot`, { headers: admin });
    assert.equal(shot.status, 200);
    assert.equal(shot.headers.get("content-type"), "image/png");
    assert.equal((await fetch(`${base}/7/screenshot`, { headers: { "x-rol": "SELLER" } })).status, 403);

    const ok = await fetch(`${base}/7`, { method: "PATCH", headers: admin, body: JSON.stringify({ status: "RESUELTO", admin_note: "Arreglado" }) });
    assert.equal(ok.status, 200);
    const upd = pool.calls.find((c) => /UPDATE/.test(c.sql));
    assert.deepEqual(upd.params, ["RESUELTO", "Arreglado", "pepe", 7]);
    assert.equal((await fetch(`${base}/8`, { method: "PATCH", headers: admin, body: JSON.stringify({ status: "REVISADO" }) })).status, 404);
    assert.equal((await fetch(`${base}/7`, { method: "PATCH", headers: admin, body: JSON.stringify({ status: "NO" }) })).status, 400);
    assert.equal((await fetch(`${base}/7`, { method: "PATCH", headers: { "x-rol": "DRIVER", "Content-Type": "application/json" }, body: JSON.stringify({ status: "RESUELTO" }) })).status, 403);
  });
});
