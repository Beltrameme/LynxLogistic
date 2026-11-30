// Pruebas de la ubicación de choferes (current/driver/locationService.js y
// el router current/driver/locations.js).
//
// La primera mitad prueba la validación pura de lotes. La segunda usa un
// Postgres falso que anota cada consulta y contesta lo programado, y levanta
// el router real (createRouter con ese pool) dentro de un Express con un
// verifyToken de mentira, para probar permisos, identidad desde el token y
// forma de las respuestas.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const svc = require("../current/driver/locationService");
const { createRouter } = require("../current/driver/locations");

const NOW = Date.parse("2026-09-06T15:00:00Z");
const T = (s) => `2026-09-06T14:${s}:00Z`;
// Para el router, que usa el reloj real: minutos hacia atrás desde ahora.
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

/* =========================
   Validación pura
   ========================= */

test("parsePosition: acepta expo-location y nombres cortos", () => {
  const a = svc.parsePosition({ latitude: -34.6, longitude: -58.4, accuracy: 12, speed: 3.2, heading: 90, battery_level: 0.8, recorded_at: T("30"), source: "buffer" }, NOW);
  assert.equal(a.error, undefined);
  assert.equal(a.position.latitude, -34.6);
  assert.equal(a.position.accuracy_m, 12);
  assert.equal(a.position.speed_mps, 3.2);
  assert.equal(a.position.heading_deg, 90);
  assert.equal(a.position.battery_level, 0.8);
  assert.equal(a.position.source, "buffer");
  assert.equal(a.position.recorded_at.toISOString(), "2026-09-06T14:30:00.000Z");

  const b = svc.parsePosition({ lat: "-34.6", lng: "-58.4", timestamp: Date.parse(T("31")), source: "background" }, NOW);
  assert.equal(b.position.longitude, -58.4);
  assert.equal(b.position.source, "background");
  assert.equal(b.position.accuracy_m, null);

  // El latido con el chofer quieto es una fuente válida (no cae en unknown).
  const h = svc.parsePosition({ latitude: -34.6, longitude: -58.4, recorded_at: T("32"), source: "heartbeat" }, NOW);
  assert.equal(h.position.source, "heartbeat");
});

test("parsePosition: solo la posición y el instante pueden rechazar la fila", () => {
  const cases = [
    [{ longitude: -58.4 }, "faltan latitude/longitude"],
    [{ latitude: "abc", longitude: -58.4 }, "latitude/longitude no numéricos"],
    [{ latitude: 95, longitude: -58.4 }, "latitude/longitude fuera de rango"],
    [{ latitude: 0, longitude: 0 }, "posición (0,0)"],
    [{ latitude: -34.6, longitude: -58.4, recorded_at: "ayer" }, "recorded_at inválido"],
    [{ latitude: -34.6, longitude: -58.4, recorded_at: "2026-09-06T15:10:00Z" }, "recorded_at en el futuro"],
    ["texto", "posición inválida"],
  ];
  for (const [raw, error] of cases) {
    assert.equal(svc.parsePosition(raw, NOW).error, error, JSON.stringify(raw));
  }
});

test("parsePosition: un dato secundario inválido se anula, no descarta la posición", () => {
  const r = svc.parsePosition({ latitude: -34.6, longitude: -58.4, accuracy: "x", speed: -3, heading: 400, battery_level: 250 }, NOW);
  assert.equal(r.error, undefined);
  assert.equal(r.position.accuracy_m, null);
  assert.equal(r.position.speed_mps, null);
  assert.equal(r.position.heading_deg, null);
  assert.equal(r.position.battery_level, null);
});

test("parsePosition: batería en porcentaje se normaliza a 0..1", () => {
  assert.equal(svc.parsePosition({ latitude: -34.6, longitude: -58.4, battery_level: 85 }, NOW).position.battery_level, 0.85);
  assert.equal(svc.parsePosition({ latitude: -34.6, longitude: -58.4, battery: 1 }, NOW).position.battery_level, 1);
  assert.equal(svc.parsePosition({ latitude: -34.6, longitude: -58.4, batteryLevel: 0.42 }, NOW).position.battery_level, 0.42);
});

test("parsePosition: sin recorded_at usa el instante de recepción; fuente desconocida queda como unknown", () => {
  const r = svc.parsePosition({ latitude: -34.6, longitude: -58.4, source: "satélite" }, NOW);
  assert.equal(r.position.recorded_at.getTime(), NOW);
  assert.equal(r.position.source, "unknown");
  assert.equal(svc.parsePosition({ latitude: -34.6, longitude: -58.4 }, NOW).position.source, "unknown");
});

test("parseBatch: acepta las tres formas, ordena, deduplica (gana la primera) y separa rechazadas", () => {
  const p = (m, extra = {}) => ({ latitude: -34.6, longitude: -58.4, recorded_at: T(m), ...extra });

  const one = svc.parseBatch(p("30"), NOW);
  assert.equal(one.accepted.length, 1);

  const arr = svc.parseBatch([p("32"), p("30")], NOW);
  assert.deepEqual(arr.accepted.map((x) => x.recorded_at.toISOString().slice(14, 16)), ["30", "32"]);

  const obj = svc.parseBatch({ positions: [p("30", { accuracy: 5 }), p("30", { accuracy: 9 }), { latitude: 0, longitude: 0 }, p("31")] }, NOW);
  assert.equal(obj.accepted.length, 2, "el duplicado por recorded_at se colapsa");
  assert.equal(obj.accepted[0].accuracy_m, 5, "gana la primera del mismo instante, igual que ON CONFLICT DO NOTHING");
  assert.deepEqual(obj.rejected, [{ index: 2, error: "posición (0,0)" }]);
});

// Raleo (G1): en prod un teléfono subía una posición cada ~2,6 s.
const START = Date.parse("2026-10-30T12:00:00Z");
const atSec = (s, source = "background") => ({ latitude: -34.6, longitude: -58.4, recorded_at: new Date(START + s * 1000), source });
const secs = (list) => list.map((p) => (p.recorded_at.getTime() - START) / 1000);
const every2s = () => Array.from({ length: 100 }, (_, i) => atSec(i * 2)); // 0..198 s

test("thinPositions: de posiciones cada 2 s se guarda una cada 20 s; con 0, todas", () => {
  assert.deepEqual(secs(svc.thinPositions(every2s(), [], 20_000)), [0, 20, 40, 60, 80, 100, 120, 140, 160, 180]);
  assert.equal(svc.thinPositions(every2s(), [], 0).length, 100);
});

test("thinPositions: el latido se guarda siempre y cuenta como la anterior", () => {
  const lote = [...every2s(), atSec(31, "heartbeat")].sort((a, b) => a.recorded_at - b.recorded_at);
  const kept = svc.thinPositions(lote, [], 20_000);
  assert.deepEqual(secs(kept), [0, 20, 31, 52, 72, 92, 112, 132, 152, 172, 192]);
  assert.equal(kept[2].source, "heartbeat");
  // Aunque llegue pegado a otra posición.
  assert.deepEqual(secs(svc.thinPositions([atSec(0), atSec(1, "heartbeat"), atSec(2, "heartbeat")], [], 20_000)), [0, 1, 2]);
});

test("thinPositions: la anterior puede estar guardada en la base", () => {
  assert.deepEqual(secs(svc.thinPositions(every2s(), [START - 5000], 20_000)).slice(0, 3), [16, 36, 56]);
  // Un lote atrasado (buffer) se ralea contra lo guardado justo antes de cada una.
  assert.deepEqual(secs(svc.thinPositions([atSec(0), atSec(30)], [START + 25_000], 20_000)), [0]);
});

test("minIntervalMs: 20 s por defecto, 0 lo apaga, un valor inválido vuelve al defecto", () => {
  assert.equal(svc.minIntervalMs(undefined), 20_000);
  assert.equal(svc.minIntervalMs(""), 20_000);
  assert.equal(svc.minIntervalMs("0"), 0);
  assert.equal(svc.minIntervalMs("30"), 30_000);
  assert.equal(svc.minIntervalMs("x"), 20_000);
  assert.equal(svc.minIntervalMs("-5"), 20_000);
});

test("parseBatch: lote vacío o gigante se rechaza entero", () => {
  assert.equal(svc.parseBatch({}, NOW).error, "sin posiciones");
  assert.equal(svc.parseBatch({ positions: [] }, NOW).error, "sin posiciones");
  assert.equal(svc.parseBatch(null, NOW).error, "sin posiciones");
  const big = Array.from({ length: svc.MAX_BATCH + 1 }, () => ({ latitude: -34.6, longitude: -58.4 }));
  assert.match(svc.parseBatch(big, NOW).error, /máximo 500/);
});

/* =========================
   Postgres falso
   ========================= */

function fakeDb(handlers = []) {
  const calls = [];
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      for (const h of handlers) {
        if (h.match.test(sql)) return typeof h.reply === "function" ? h.reply(sql, params) : h.reply;
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return db;
}

const DRIVER_ROW = { match: /FROM public\.driver_data WHERE user_id/, reply: { rows: [{ id: "77" }] } };
const LAST_ONE = /CROSS JOIN LATERAL[\s\S]*WHERE d\.id = \$1/;
const LAST_ALL = /CROSS JOIN LATERAL[\s\S]*WHERE d\.active IS DISTINCT FROM false/;

test("resolveDriver: sale del token, no del body, exige ficha activa y devuelve el id numérico", async () => {
  const db = fakeDb([DRIVER_ROW]);
  const d = await svc.resolveDriver(db, { id: 5, username: "juan", rol: "DRIVER" });
  assert.deepEqual(d, { driverId: 77, userId: 5, username: "juan" });
  assert.deepEqual(db.calls[0].params, [5]);
  assert.match(db.calls[0].sql, /active IS DISTINCT FROM false/);

  const none = fakeDb();
  assert.equal(await svc.resolveDriver(none, { id: 5 }), null);
  assert.equal(await svc.resolveDriver(none, null), null);
});

test("storePositions: una sola sentencia, en lote, con ON CONFLICT DO NOTHING", async () => {
  const db = fakeDb([{ match: /INSERT INTO public\.driver_positions/, reply: { rows: [{ id: 1 }, { id: 2 }], rowCount: 2 } }]);
  const positions = svc.parseBatch([
    { latitude: -34.6, longitude: -58.4, recorded_at: T("30") },
    { latitude: -34.61, longitude: -58.41, recorded_at: T("31") },
    { latitude: -34.62, longitude: -58.42, recorded_at: T("32") },
  ], NOW).accepted;

  const r = await svc.storePositions(db, 77, positions, new Date(NOW));
  assert.equal(r.inserted, 2);
  assert.equal(r.duplicated, 1, "una de las tres ya estaba");
  assert.equal(r.lastRecordedAt.toISOString(), "2026-09-06T14:32:00.000Z");

  assert.equal(db.calls.length, 1, "sin transacción ni segunda tabla");
  const ins = db.calls[0];
  assert.match(ins.sql, /ON CONFLICT \(driver_id, recorded_at\) DO NOTHING/);
  assert.equal(ins.params[0], 77);
  assert.equal(ins.params.length, 2 + 3 * 8, "driver, received_at y 8 columnas por posición");
  assert.equal((ins.sql.match(/\(\$1,/g) || []).length, 3, "tres tuplas");
});

test("storePositions: lote vacío no toca la base", async () => {
  const db = fakeDb();
  const r = await svc.storePositions(db, 77, []);
  assert.deepEqual(r, { inserted: 0, duplicated: 0, lastRecordedAt: null });
  assert.equal(db.calls.length, 0);
});

test("lastPositions / lastPositionOf: LATERAL sobre el histórico, sin tabla auxiliar", async () => {
  const db = fakeDb([
    { match: LAST_ALL, reply: { rows: [{ driver_id: 77 }] } },
    { match: LAST_ONE, reply: { rows: [{ driver_id: 77, latitude: -34.6 }] } },
  ]);
  const all = await svc.lastPositions(db, { activeMinutes: 15 });
  assert.deepEqual(all, [{ driver_id: 77 }]);
  assert.deepEqual(db.calls[0].params, [15]);
  assert.match(db.calls[0].sql, /ORDER BY p\.recorded_at DESC\s+LIMIT 1/);
  assert.match(db.calls[0].sql, /d\.id::int AS driver_id/);

  await svc.lastPositions(db);
  assert.deepEqual(db.calls[1].params, [null]);

  const one = await svc.lastPositionOf(db, 77);
  assert.equal(one.latitude, -34.6);
  assert.deepEqual(db.calls[2].params, [77]);
  assert.equal(await svc.lastPositionOf(fakeDb(), 77), null);
});

test("syncLegacyStatus: actualiza posición y solo pisa available si vino; sin posición solo toca available", async () => {
  const db = fakeDb();
  await svc.syncLegacyStatus(db, "juan", { latitude: -34.6, longitude: -58.4 }, null);
  assert.match(db.calls[0].sql, /legacy\.driver_status/);
  assert.deepEqual(db.calls[0].params, ["juan", -34.6, -58.4, null]);
  await svc.syncLegacyStatus(db, "juan", { latitude: -34.6, longitude: -58.4 }, true);
  assert.equal(db.calls[1].params[3], true);
  await svc.syncLegacyStatus(db, "juan", null, false);
  assert.deepEqual(db.calls[2].params, ["juan", null, null, false]);
  assert.match(db.calls[2].sql, /COALESCE\(EXCLUDED\.last_lat, legacy\.driver_status\.last_lat\)/);
});

test("purgeOldPositions: borra por received_at según la retención; 0 o basura la desactiva", async () => {
  const db = fakeDb([{ match: /DELETE FROM public\.driver_positions/, reply: { rowCount: 123 } }]);
  const r = await svc.purgeOldPositions(db, 90);
  assert.deepEqual(r, { deleted: 123, skipped: false });
  assert.deepEqual(db.calls[0].params, [90]);
  assert.match(db.calls[0].sql, /received_at < NOW\(\)/);

  const off = fakeDb();
  assert.deepEqual(await svc.purgeOldPositions(off, 0), { deleted: 0, skipped: true });
  assert.deepEqual(await svc.purgeOldPositions(off, "nada"), { deleted: 0, skipped: true });
  assert.equal(off.calls.length, 0);
});

test("startRetentionJob: corre al arrancar, no tira si la purga falla, y se apaga con 0", async () => {
  const errors = [];
  const log = { log() {}, error(...a) { errors.push(a); } };
  const db = { async query() { throw new Error("base caída"); } };
  const timer = svc.startRetentionJob(db, { days: 90, intervalMs: 60_000, log });
  await new Promise((r) => setImmediate(r));
  clearInterval(timer);
  assert.equal(errors.length, 1);
  assert.match(errors[0][1].message, /base caída/);

  assert.equal(svc.startRetentionJob(db, { days: 0, log }), null);
});

/* =========================
   Router con Express real
   ========================= */

// createRouter recibe el pool falso; verifyToken se simula poniendo req.user
// desde una cabecera. El guardia de las rutas de admin (db_access) se cambia
// por uno que deja pasar: el permiso se prueba contra una base real en
// gps-ops-permits-db.integration.test.js.
async function withServer(db, fn, routerOptions = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const raw = req.headers["x-test-user"];
    if (raw) req.user = JSON.parse(raw);
    next();
  });
  app.use("/v2/driver-locations", createRouter({ pool: db, adminGuard: (_req, _res, next) => next(), ...routerOptions }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/v2/driver-locations`;
  const call = (method, path, { user, body } = {}) =>
    fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", ...(user ? { "x-test-user": JSON.stringify(user) } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json() }));
  try {
    await fn(call, db);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function silencingErrors(fn) {
  return async (...a) => {
    const orig = console.error;
    console.error = () => {};
    try { return await fn(...a); } finally { console.error = orig; }
  };
}

const DRIVER = { id: 5, username: "juan", rol: "DRIVER" };
const ADMIN = { id: 1, username: "admin", rol: "ADMIN" };
const SELLER = { id: 9, username: "tienda", rol: "SELLER" };

test("POST: solo choferes; sin token 401, otro rol 403", async () => {
  await withServer(fakeDb(), async (call) => {
    assert.equal((await call("POST", "/", { body: { latitude: -34.6, longitude: -58.4 } })).status, 401);
    assert.equal((await call("POST", "/", { user: ADMIN, body: { latitude: -34.6, longitude: -58.4 } })).status, 403);
    assert.equal((await call("POST", "/", { user: SELLER, body: { latitude: -34.6, longitude: -58.4 } })).status, 403);
  });
});

test("POST: chofer sin ficha activa recibe 403 y no se guarda nada", async () => {
  await withServer(fakeDb(), async (call, db) => {
    const r = await call("POST", "/", { user: DRIVER, body: { latitude: -34.6, longitude: -58.4 } });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /ficha de chofer/);
    assert.equal(db.calls.filter((c) => /INSERT/.test(c.sql)).length, 0);
  });
});

test("POST: guarda el lote con el chofer del token aunque el body traiga otro username; el espejo legacy usa la última posición real", async () => {
  const db = fakeDb([
    DRIVER_ROW,
    { match: /INSERT INTO public\.driver_positions/, reply: { rows: [{ id: 1 }, { id: 2 }], rowCount: 2 } },
    { match: LAST_ONE, reply: { rows: [{ driver_id: 77, latitude: -34.99, longitude: -58.99 }] } },
  ]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", {
      user: DRIVER,
      body: {
        username: "otro", driverId: 999, available: true,
        positions: [
          { latitude: -34.6, longitude: -58.4, recorded_at: ago(3), source: "buffer" },
          { latitude: -34.61, longitude: -58.41, recorded_at: ago(2) },
          { latitude: 200, longitude: 0 },
        ],
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.driver_id, 77);
    assert.equal(r.json.accepted, 2);
    assert.equal(r.json.duplicated, 0);
    assert.deepEqual(r.json.rejected, [{ index: 2, error: "latitude/longitude fuera de rango" }]);
    assert.equal(r.json.legacy_synced, true);

    const ins = db.calls.find((c) => /INSERT INTO public\.driver_positions/.test(c.sql));
    assert.equal(ins.params[0], 77, "driver_id del token, no del body");
    assert.ok(!JSON.stringify(ins.params).includes("otro"));
    const legacy = db.calls.find((c) => /legacy\.driver_status/.test(c.sql));
    assert.deepEqual(legacy.params, ["juan", -34.99, -58.99, true], "username del token, última posición real de la base, available del body");
  });
});

test("POST: raleo de un lote con posiciones cada 2 s: se guarda una de cada 10 y el latido; la respuesta tiene la forma de siempre", async () => {
  const base = Date.now() - 10 * 60_000;
  const iso = (s) => new Date(base + s * 1000).toISOString();
  const positions = Array.from({ length: 100 }, (_, i) => ({ latitude: -34.6, longitude: -58.4, recorded_at: iso(i * 2), source: "background" }));
  positions.push({ latitude: -34.6, longitude: -58.4, recorded_at: iso(31), source: "heartbeat" });
  const tuples = (sql) => (sql.match(/\(\$1,/g) || []).length;
  const answer = () => fakeDb([
    DRIVER_ROW,
    { match: /SELECT recorded_at FROM public\.driver_positions/, reply: { rows: [] } },
    { match: /INSERT INTO public\.driver_positions/, reply: (sql) => ({ rows: [], rowCount: tuples(sql) }) },
  ]);

  const db = answer();
  await withServer(db, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { positions } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(Object.keys(r.json).sort(), ["accepted", "driver_id", "duplicated", "last_recorded_at", "legacy_synced", "ok", "rejected"]);
    assert.equal(r.json.accepted, 11, "10 de 100 más el latido");
    assert.equal(r.json.duplicated, 90, "lo raleado se informa como ya guardado: la app lo saca del buffer igual");
    assert.equal(r.json.last_recorded_at, iso(198));
    const ins = db.calls.find((c) => /INSERT INTO public\.driver_positions/.test(c.sql));
    assert.equal(tuples(ins.sql), 11);
    assert.equal(ins.params.filter((v) => v === "heartbeat").length, 1);
    const sel = db.calls.find((c) => /SELECT recorded_at FROM public\.driver_positions/.test(c.sql));
    assert.deepEqual([sel.params[0], sel.params[1].toISOString(), sel.params[2].toISOString()], [77, iso(-20), iso(198)]);
  }, { minIntervalS: "20" });

  const off = answer();
  await withServer(off, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { positions } });
    assert.equal(r.json.accepted, 101, "con 0 se guarda todo");
    assert.equal(off.calls.filter((c) => /SELECT recorded_at/.test(c.sql)).length, 0);
  }, { minIntervalS: "0" });
});

test("POST: una posición a 2 s de la última guardada no se inserta y la respuesta es 200 igual", async () => {
  const last = new Date(Date.now() - 60_000);
  const db = fakeDb([
    DRIVER_ROW,
    { match: /SELECT recorded_at FROM public\.driver_positions/, reply: { rows: [{ recorded_at: last }] } },
  ]);
  await withServer(db, async (call) => {
    const recorded = new Date(last.getTime() + 2000).toISOString();
    const r = await call("POST", "/", { user: DRIVER, body: { positions: [{ latitude: -34.6, longitude: -58.4, recorded_at: recorded }] } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.accepted, 0);
    assert.equal(r.json.duplicated, 1);
    assert.equal(r.json.last_recorded_at, recorded);
    assert.equal(db.calls.filter((c) => /INSERT INTO public\.driver_positions/.test(c.sql)).length, 0);
  }, { minIntervalS: "20" });
});

test("POST: solo disponibilidad, sin posiciones, actualiza el espejo legacy y no inserta", async () => {
  await withServer(fakeDb([DRIVER_ROW]), async (call, db) => {
    const r = await call("POST", "/", { user: DRIVER, body: { available: false } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.accepted, 0);
    assert.equal(r.json.available, false);
    assert.equal(db.calls.filter((c) => /INSERT INTO public\.driver_positions/.test(c.sql)).length, 0);
    const legacy = db.calls.find((c) => /legacy\.driver_status/.test(c.sql));
    assert.deepEqual(legacy.params, ["juan", null, null, false]);
  });
});

test("parseTracking: solo modos conocidos; error acotado; fecha inválida se anula", () => {
  assert.equal(svc.parseTracking({}), null);
  assert.equal(svc.parseTracking({ tracking: "background" }), null);
  assert.equal(svc.parseTracking({ tracking: { mode: "cualquiera" } }), null);
  const t = svc.parseTracking({ tracking: { mode: "fallback", error: "x".repeat(600), at: "2026-09-06T19:51:00Z" } });
  assert.equal(t.mode, "fallback");
  assert.equal(t.error.length, 500);
  assert.equal(t.reportedAt.toISOString(), "2026-09-06T19:51:00.000Z");
  const sinFecha = svc.parseTracking({ tracking: { mode: "background", at: "ayer" } });
  assert.deepEqual(sinFecha, { mode: "background", error: null, reportedAt: null });
});

test("saveTrackingStatus: upsert por chofer", async () => {
  const db = fakeDb();
  await svc.saveTrackingStatus(db, 77, { mode: "fallback", error: "sin permiso", reportedAt: null });
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /INSERT INTO public\.driver_tracking_status/);
  assert.match(db.calls[0].sql, /ON CONFLICT \(driver_id\) DO UPDATE/);
  assert.deepEqual(db.calls[0].params, [77, "fallback", "sin permiso", null]);
});

test("POST: el diagnóstico `tracking` se guarda con el chofer del token, incluso si el lote viene vacío o inválido", async () => {
  await withServer(fakeDb([DRIVER_ROW]), async (call, db) => {
    const r = await call("POST", "/", {
      user: DRIVER,
      body: { tracking: { mode: "fallback", error: "Foreground service permissions were not found in the manifest" }, positions: [] },
    });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    const diag = db.calls.find((c) => /driver_tracking_status/.test(c.sql));
    assert.ok(diag, "se guardó el diagnóstico aunque el lote fue rechazado");
    assert.equal(diag.params[0], 77);
    assert.equal(diag.params[1], "fallback");
  });
  await withServer(fakeDb([DRIVER_ROW]), async (call, db) => {
    const r = await call("POST", "/", { user: DRIVER, body: { available: true } });
    assert.equal(r.status, 200);
    assert.equal(db.calls.filter((c) => /driver_tracking_status/.test(c.sql)).length, 0, "sin `tracking` no se toca la tabla");
  });
});

test("POST: si falla guardar el diagnóstico, el lote se procesa igual", silencingErrors(async () => {
  const db = fakeDb([
    DRIVER_ROW,
    { match: /driver_tracking_status/, reply: () => { throw new Error("tabla ausente"); } },
    { match: /INSERT INTO public\.driver_positions/, reply: { rows: [{ id: 1 }], rowCount: 1 } },
  ]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", {
      user: DRIVER,
      body: { tracking: { mode: "background" }, positions: [{ latitude: -34.6, longitude: -58.4, recorded_at: ago(1) }] },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.accepted, 1);
  });
}));

test("POST: lote inválido 400, lote sin ninguna válida 422", async () => {
  await withServer(fakeDb([DRIVER_ROW]), async (call) => {
    const a = await call("POST", "/", { user: DRIVER, body: { positions: [] } });
    assert.equal(a.status, 400);
    const b = await call("POST", "/", { user: DRIVER, body: { positions: [{ latitude: 0, longitude: 0 }] } });
    assert.equal(b.status, 422);
    assert.equal(b.json.rejected.length, 1);
  });
});

test("POST: si el espejo legacy falla, lo guardado queda y se informa", silencingErrors(async () => {
  const db = fakeDb([
    DRIVER_ROW,
    { match: /INSERT INTO public\.driver_positions/, reply: { rows: [{ id: 1 }], rowCount: 1 } },
    { match: LAST_ONE, reply: { rows: [{ driver_id: 77, latitude: -34.6, longitude: -58.4 }] } },
    { match: /legacy\.driver_status/, reply: () => { throw new Error("schema legacy ausente"); } },
  ]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { latitude: -34.6, longitude: -58.4 } });
    assert.equal(r.status, 200);
    assert.equal(r.json.accepted, 1);
    assert.equal(r.json.legacy_synced, false);
  });
}));

test("POST: error de base devuelve 500 sin tapar el mensaje", silencingErrors(async () => {
  const db = fakeDb([
    DRIVER_ROW,
    { match: /INSERT INTO public\.driver_positions/, reply: () => { throw new Error("disco lleno"); } },
  ]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { latitude: -34.6, longitude: -58.4 } });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /disco lleno/);
  });
}));

test("GET /last: solo admin, valida active_minutes y devuelve la lista", async () => {
  const rows = [{ driver_id: 77, username: "juan", latitude: -34.6, longitude: -58.4, recorded_at: T("30") }];
  const db = fakeDb([{ match: LAST_ALL, reply: { rows } }]);
  await withServer(db, async (call) => {
    assert.equal((await call("GET", "/last", { user: DRIVER })).status, 403);
    assert.equal((await call("GET", "/last?active_minutes=abc", { user: ADMIN })).status, 400);
    assert.equal((await call("GET", "/last?active_minutes=-5", { user: ADMIN })).status, 400);
    const r = await call("GET", "/last?active_minutes=15", { user: ADMIN });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.drivers, rows);
    assert.deepEqual(db.calls.at(-1).params, [15]);
    const all = await call("GET", "/last", { user: ADMIN });
    assert.deepEqual(db.calls.at(-1).params, [null]);
    assert.equal(all.status, 200);
  });
});

test("GET /me/last: el chofer ve la suya; /:id/last e history son de admin", async () => {
  const db = fakeDb([
    DRIVER_ROW,
    { match: LAST_ONE, reply: { rows: [{ driver_id: 77 }] } },
    { match: /FROM public\.driver_positions p[\s\S]*ORDER BY p\.recorded_at ASC/, reply: { rows: [{ id: 1 }, { id: 2 }] } },
  ]);
  await withServer(db, async (call) => {
    const me = await call("GET", "/me/last", { user: DRIVER });
    assert.equal(me.status, 200);
    assert.equal(me.json.position.driver_id, 77);

    assert.equal((await call("GET", "/77/last", { user: DRIVER })).status, 403);
    assert.equal((await call("GET", "/abc/last", { user: ADMIN })).status, 400);
    const one = await call("GET", "/77/last", { user: ADMIN });
    assert.equal(one.status, 200);

    assert.equal((await call("GET", "/77/history?from=ayer", { user: ADMIN })).status, 400);
    const h = await call("GET", "/77/history?from=2026-09-06T00:00:00Z&to=2026-09-07T00:00:00Z&limit=10", { user: ADMIN });
    assert.equal(h.status, 200);
    assert.equal(h.json.count, 2);
    const q = db.calls.at(-1);
    assert.equal(q.params[0], 77);
    assert.equal(q.params[3], 10);
  });
});

test("GET /:id/last sin datos: 404", async () => {
  await withServer(fakeDb(), async (call) => {
    const r = await call("GET", "/77/last", { user: ADMIN });
    assert.equal(r.status, 404);
  });
});

/* =========================
   Franja horaria del GPS (A3)
   ========================= */

// La app mandaba posiciones las 24 horas: fuera de la franja el servidor las
// descarta y le dice a la app que pare, salvo con un recorrido o un Turbo en
// curso. La hora es la de Buenos Aires.
const gps = require("../current/driver/gpsPolicy");

const ar = (hhmm, day = "2026-10-30") => new Date(`${day}T${hhmm}:00-03:00`);
const FRANJA = { activo: true, desde: "07:00", hasta: "22:00" };
const APAGADO = { activo: false, motivo: "fuera_de_franja", reanuda_a: "07:00" };

test("gpsPolicy: dentro de la franja va prendido hasta el fin; fuera, apagado hasta el inicio", () => {
  const prendido = { activo: true, motivo: "en_franja", hasta: "22:00" };
  assert.deepEqual(gps.gpsPolicy(ar("07:00"), FRANJA, false), prendido, "el inicio entra");
  assert.deepEqual(gps.gpsPolicy(ar("13:30"), FRANJA, false), prendido);
  assert.deepEqual(gps.gpsPolicy(ar("21:59"), FRANJA, false), prendido);
  assert.deepEqual(gps.gpsPolicy(ar("22:00"), FRANJA, false), APAGADO, "el fin no entra");
  assert.deepEqual(gps.gpsPolicy(ar("03:00"), FRANJA, false), APAGADO);
  assert.deepEqual(gps.gpsPolicy(ar("06:59"), FRANJA, false), APAGADO);
  // Las 01:30 UTC son las 22:30 de Buenos Aires, sea cual sea la zona del proceso.
  assert.deepEqual(gps.gpsPolicy(new Date("2026-10-31T01:30:00Z"), FRANJA, false), APAGADO);
  assert.equal(gps.gpsPolicy(new Date("2026-10-31T10:00:00Z"), FRANJA, false).activo, true);
});

test("gpsPolicy: una franja que cruza la medianoche (22:00 a 06:00) anda igual", () => {
  const noche = { activo: true, desde: "22:00", hasta: "06:00" };
  for (const h of ["22:00", "23:30", "00:00", "05:59"]) {
    assert.deepEqual(gps.gpsPolicy(ar(h), noche, false), { activo: true, motivo: "en_franja", hasta: "06:00" }, h);
  }
  for (const h of ["06:00", "12:00", "21:59"]) {
    assert.deepEqual(gps.gpsPolicy(ar(h), noche, false), { activo: false, motivo: "fuera_de_franja", reanuda_a: "22:00" }, h);
  }
});

test("gpsPolicy: fuera de la franja, un recorrido o un Turbo en curso lo mantiene prendido", () => {
  assert.deepEqual(gps.gpsPolicy(ar("23:15"), FRANJA, true), { activo: true, motivo: "recorrido_en_curso", hasta: null });
  assert.deepEqual(gps.gpsPolicy(ar("10:00"), FRANJA, true), { activo: true, motivo: "en_franja", hasta: "22:00" }, "dentro manda la franja");
});

test("gpsPolicy: con la franja apagada, el GPS va siempre", () => {
  assert.deepEqual(gps.gpsPolicy(ar("03:00"), { ...FRANJA, activo: false }, false), { activo: true, motivo: "sin_franja", hasta: null });
  assert.deepEqual(gps.gpsPolicy(ar("03:00"), gps.SIN_FRANJA, false).motivo, "sin_franja", "sin la fila rige lo de siempre");
});

test("validateConfig: activo booleano, desde y hasta en HH:MM y distintos", () => {
  assert.deepEqual(gps.validateConfig({ activo: true, desde: "22:00", hasta: "06:00" }), { config: { activo: true, desde: "22:00", hasta: "06:00" } });
  assert.deepEqual(gps.validateConfig({ activo: false, desde: "00:00", hasta: "23:59", otro: 1 }), { config: { activo: false, desde: "00:00", hasta: "23:59" } });
  const malos = [
    [null, /Falta/],
    [{ activo: "si", desde: "07:00", hasta: "22:00" }, /activo/],
    [{ activo: true, desde: "7:00", hasta: "22:00" }, /desde.*HH:MM/],
    [{ activo: true, desde: "07:00", hasta: "24:00" }, /hasta.*HH:MM/],
    [{ activo: true, desde: "07:60", hasta: "22:00" }, /desde/],
    [{ activo: true, desde: "07:00:00", hasta: "22:00" }, /desde/],
    [{ activo: true, desde: "07:00" }, /hasta/],
    [{ activo: true, desde: "08:00", hasta: "08:00" }, /iguales/],
  ];
  for (const [body, error] of malos) assert.match(gps.validateConfig(body).error ?? "", error, JSON.stringify(body));
});

const CONFIG_ROW = (desde = "07:00", hasta = "22:00", active = true) =>
  ({ match: /FROM public\.driver_tracking_config/, reply: { rows: [{ active, desde, hasta, updated_by: "admin", updated_at: null }] } });
const RUTA = (activo) => ({ match: /FROM public\.routes/, reply: { rows: [{ activo }] } });
const GUARDA_TODO = { match: /INSERT INTO public\.driver_positions/, reply: (sql) => ({ rows: [], rowCount: (sql.match(/\(\$1,/g) || []).length }) };
const enAr = (hhmm, day) => ar(hhmm, day).toISOString();
const pos = (iso, source = "background") => ({ latitude: -34.6, longitude: -58.4, recorded_at: iso, source });
const inserts = (db) => db.calls.filter((c) => /INSERT INTO public\.driver_positions/.test(c.sql));
const rutas = (db) => db.calls.filter((c) => /FROM public\.routes/.test(c.sql));

test("POST fuera de la franja: descarta el lote, lo cuenta como el raleo y le dice a la app que pare", async () => {
  const db = fakeDb([DRIVER_ROW, CONFIG_ROW(), RUTA(false), GUARDA_TODO]);
  await withServer(db, async (call) => {
    const positions = [pos(enAr("03:01")), pos(enAr("03:02")), pos(enAr("03:03"), "heartbeat")];
    const r = await call("POST", "/", { user: DRIVER, body: { available: true, positions } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.accepted, 0);
    assert.equal(r.json.duplicated, 3, "la app saca el lote del buffer y no reintenta");
    assert.equal(r.json.last_recorded_at, enAr("03:03"));
    assert.deepEqual(r.json.tracking, APAGADO);
    assert.equal(inserts(db).length, 0, "nada se guarda, ni el latido");
    assert.deepEqual(rutas(db).map((c) => c.params), [[77, "2026-10-30", new Date(enAr("03:01"))]],
      "la excepción se busca por el chofer del token, con los recorridos desde ayer y los terminados desde lo más viejo de afuera");
  }, { now: () => ar("03:05"), minIntervalS: "0" });
});

test("POST fuera de la franja con un recorrido o un Turbo en curso: guarda y no manda `tracking`", async () => {
  const db = fakeDb([DRIVER_ROW, CONFIG_ROW(), RUTA(true), GUARDA_TODO]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { positions: [pos(enAr("23:01")), pos(enAr("23:02"))] } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.accepted, 2);
    assert.equal(r.json.duplicated, 0);
    assert.equal(r.json.tracking, undefined);
    assert.equal(inserts(db).length, 1);
    assert.equal(rutas(db).length, 1);
  }, { now: () => ar("23:05"), minIntervalS: "0" });
});

test("POST: lo grabado dentro de la franja que llega tarde se guarda; lo de afuera, no", async () => {
  const db = fakeDb([DRIVER_ROW, CONFIG_ROW(), RUTA(false), GUARDA_TODO]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { positions: [pos(enAr("21:58")), pos(enAr("22:03"))] } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.accepted, 1);
    assert.equal(r.json.duplicated, 1);
    assert.deepEqual(r.json.tracking, APAGADO);
    const ins = inserts(db)[0];
    assert.ok(ins.params.some((v) => v instanceof Date ? v.toISOString() === enAr("21:58") : v === enAr("21:58")), "se guardó la de las 21:58");
  }, { now: () => ar("22:05"), minIntervalS: "0" });
});

test("POST fuera de la franja: lo grabado hasta que terminó un recorrido se guarda aunque llegue tarde; lo de después, no", async () => {
  const fin = new Date(enAr("23:02"));
  const db = fakeDb([DRIVER_ROW, CONFIG_ROW(), { match: /FROM public\.routes/, reply: { rows: [{ activo: false, fin }] } }, GUARDA_TODO]);
  await withServer(db, async (call) => {
    const positions = [pos(enAr("23:01")), pos(enAr("23:02")), pos(enAr("23:03"))];
    const r = await call("POST", "/", { user: DRIVER, body: { positions } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.accepted, r.json.duplicated], [2, 1]);
    assert.deepEqual(r.json.tracking, APAGADO, "el recorrido ya terminó: la app apaga");
  }, { now: () => ar("23:05"), minIntervalS: "0" });
});

test("POST dentro de la franja: guarda como siempre, sin buscar recorridos ni sumar `tracking`", async () => {
  const db = fakeDb([DRIVER_ROW, CONFIG_ROW(), RUTA(false), GUARDA_TODO]);
  await withServer(db, async (call) => {
    const r = await call("POST", "/", { user: DRIVER, body: { positions: [pos(enAr("11:58")), pos(enAr("11:59"))] } });
    assert.equal(r.json.accepted, 2);
    assert.equal(r.json.tracking, undefined);
    assert.equal(rutas(db).length, 0);
  }, { now: () => ar("12:00"), minIntervalS: "0" });
});

test("GET /me/policy: la política del chofer del token, ahora", async () => {
  await withServer(fakeDb([DRIVER_ROW, CONFIG_ROW(), RUTA(false)]), async (call, db) => {
    const r = await call("GET", "/me/policy", { user: DRIVER });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json, { ok: true, tracking: APAGADO });
    assert.deepEqual(rutas(db).map((c) => c.params), [[77, "2026-10-30", null]]);
    assert.equal((await call("GET", "/me/policy", { user: ADMIN })).status, 403);
  }, { now: () => ar("03:05") });

  await withServer(fakeDb([DRIVER_ROW, CONFIG_ROW(), RUTA(true)]), async (call) => {
    const r = await call("GET", "/me/policy", { user: DRIVER });
    assert.deepEqual(r.json.tracking, { activo: true, motivo: "recorrido_en_curso", hasta: null });
  }, { now: () => ar("03:05") });

  await withServer(fakeDb([DRIVER_ROW, CONFIG_ROW()]), async (call, db) => {
    const r = await call("GET", "/me/policy", { user: DRIVER });
    assert.deepEqual(r.json.tracking, { activo: true, motivo: "en_franja", hasta: "22:00" });
    assert.equal(rutas(db).length, 0, "dentro de la franja no se buscan recorridos");
  }, { now: () => ar("09:00") });

  await withServer(fakeDb(), async (call) => {
    const r = await call("GET", "/me/policy", { user: DRIVER });
    assert.equal(r.status, 403, "sin ficha de chofer activa");
  });
});

test("GET y PUT /config: la franja se lee y se guarda validada; un chofer no entra", async () => {
  const db = fakeDb([CONFIG_ROW("22:00", "06:00")]);
  await withServer(db, async (call) => {
    assert.equal((await call("GET", "/config", { user: DRIVER })).status, 403);
    assert.equal((await call("PUT", "/config", { user: DRIVER, body: { activo: true, desde: "08:00", hasta: "20:00" } })).status, 403);

    const get = await call("GET", "/config", { user: ADMIN });
    assert.equal(get.status, 200);
    assert.deepEqual(get.json.config, { activo: true, desde: "22:00", hasta: "06:00", updated_by: "admin", updated_at: null });

    const mal = await call("PUT", "/config", { user: ADMIN, body: { activo: true, desde: "8", hasta: "20:00" } });
    assert.equal(mal.status, 400);
    assert.match(mal.json.error, /HH:MM/);
    assert.equal(db.calls.filter((c) => /INSERT INTO public\.driver_tracking_config/.test(c.sql)).length, 0);

    const put = await call("PUT", "/config", { user: ADMIN, body: { activo: true, desde: "22:00", hasta: "06:00" } });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const ins = db.calls.find((c) => /INSERT INTO public\.driver_tracking_config/.test(c.sql));
    assert.deepEqual(ins.params, [true, "22:00", "06:00", "admin"]);
    assert.equal(put.json.config.desde, "22:00");
  });

  await withServer(fakeDb(), async (call) => {
    const r = await call("GET", "/config", { user: ADMIN });
    assert.deepEqual(r.json.config, { activo: false, desde: "07:00", hasta: "22:00", updated_by: null, updated_at: null }, "sin la fila, la franja está apagada");
  });
});
