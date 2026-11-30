// Tests unitarios de los candados del tick del Turbo (turboDispatchService.tick),
// sin DB real: un `db` falso que contesta lo mínimo y registra cada consulta.
// Lo que se prueba es el ORDEN de los candados (recorrido antes que despacho,
// el mismo de aceptar, rechazar y asignar: al revés se trababan en deadlock),
// que un recorrido tomado por otro se saltea sin esperar, que la decisión se
// toma con lo leído bajo candado y que corre un solo tick a la vez entre los
// procesos de la API.
const test = require("node:test");
const assert = require("node:assert/strict");
const svc = require("../current/turbo/turboDispatchService");

const NOW = new Date("2026-10-31T12:00:00-03:00");
const CONFIG = {
  active: true, radius_km: 8, promise_hours: 3, rings: [{ radius_km: 8, ring_size: 3, offer_timeout_seconds: 60 }],
  position_max_age_minutes: 10, deadline_warn_minutes: 0, silence_alert_minutes: 0, store_driver_radius_km: 8,
};

// `candidates`: lo que devuelve la lista (sin candado) del tick.
// `routes[id]`: lo que se lee bajo candado (null = lo tiene tomado otro: SKIP LOCKED no lo devuelve).
// `dispatches[id]`: el despacho.
function fakeDb({ candidates = [], routes = {}, dispatches = {}, advisory = true } = {}) {
  const log = [];
  const db = {
    log,
    query: async (sql, params = []) => {
      const q = String(sql);
      log.push({ sql: q, params });
      if (q.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: advisory }] };
      // Los programados que salen a oferta (activateScheduled): acá, ninguno.
      if (q.includes("td.status = 'SCHEDULED'")) return { rows: [] };
      if (/FROM public\.turbo_dispatches td\s+JOIN public\.routes r/.test(q) && !/FOR UPDATE|LATERAL/.test(q)) return { rows: candidates };
      if (/FROM public\.routes WHERE id = \$1 FOR UPDATE/.test(q)) {
        const r = routes[params[0]];
        return { rows: r ? [{ id: params[0], type: "TURBO", driver_id: null, ...r }] : [] };
      }
      if (/FROM public\.turbo_dispatches td WHERE td\.route_id = \$1/.test(q)) {
        const d = dispatches[params[0]];
        return { rows: d ? [{ route_id: params[0], delivery_id: 900 + params[0], ring: 1, nearest_ring: 1, warnings: [], deadline_at: NOW, created_at: NOW, ...d }] : [] };
      }
      if (q.includes("FROM public.turbo_config")) return { rows: [CONFIG] };
      return { rows: [] };
    },
  };
  return db;
}

const idx = (log, re, id) => log.findIndex((x) => re.test(x.sql) && Number(x.params[0]) === id);
const ROUTE_LOCK = /FROM public\.routes WHERE id = \$1 FOR UPDATE SKIP LOCKED/;
const DISPATCH_LOCK = /FROM public\.turbo_dispatches td WHERE td\.route_id = \$1 FOR UPDATE/;

// El tick loguea cada despacho que falla: en estas pruebas, ruido.
async function quiet(fn) {
  const { error, warn } = console;
  console.error = () => {}; console.warn = () => {};
  try { return await fn(); } finally { console.error = error; console.warn = warn; }
}

test("tick - en cada despacho bloquea primero el recorrido (SKIP LOCKED) y después el despacho", async () => {
  const db = fakeDb({
    candidates: [{ route_id: 11, status: "OFFERING", route_status: "ASSIGNED" }, { route_id: 12, status: "ESCALATED", route_status: "CANCELLED" }],
    routes: { 11: { status: "ASSIGNED" }, 12: { status: "CANCELLED" } },
    dispatches: { 11: { status: "OFFERING" }, 12: { status: "ESCALATED" } },
  });
  const out = await quiet(() => svc.tick(db, { now: NOW, onlyRouteIds: [11, 12] }));
  for (const id of [11, 12]) {
    const r = idx(db.log, ROUTE_LOCK, id);
    const d = idx(db.log, DISPATCH_LOCK, id);
    assert.ok(r >= 0, `falta el candado del recorrido ${id}`);
    assert.ok(d < 0 || r < d, `el recorrido ${id} se bloquea antes que su despacho`);
  }
  assert.equal(out.closed, 2);
});

test("tick - un recorrido tomado por otro (aceptar, asignar) se saltea sin esperar y sin tocar su despacho", async () => {
  const db = fakeDb({
    candidates: [{ route_id: 21, status: "OFFERING", route_status: "ASSIGNED" }, { route_id: 22, status: "OFFERING", route_status: "ASSIGNED" }],
    routes: { 21: null, 22: { status: "ASSIGNED" } },
    dispatches: { 21: { status: "OFFERING" }, 22: { status: "OFFERING" } },
  });
  const out = await quiet(() => svc.tick(db, { now: NOW, onlyRouteIds: [21, 22] }));
  const touched21 = db.log.filter((x) => /turbo_dispatches|route_offers/.test(x.sql) && Number(x.params[0]) === 21);
  assert.deepEqual(touched21, [], "el despacho del recorrido ocupado no se lee ni se escribe");
  assert.equal(out.closed, 1, "el otro se cierra igual");
});

test("tick - decide con el estado leído bajo candado: asignado a mano en el medio, se cierra y no avanza de anillo", async () => {
  // La lista (sin candado) lo vio sin chofer; bajo candado ya está asignado.
  const db = fakeDb({
    candidates: [{ route_id: 31, status: "OFFERING", route_status: "PLANNED" }],
    routes: { 31: { status: "ASSIGNED", driver_id: 7 } },
    dispatches: { 31: { status: "OFFERING" } },
  });
  const notified = [];
  const deps = { now: NOW, onlyRouteIds: [31], notify: async (...a) => notified.push(a), notifyAdmins: async (...a) => notified.push(a) };
  const out = await quiet(() => svc.tick(db, deps));
  assert.equal(out.closed, 1);
  assert.equal(out.advanced, 0);
  assert.ok(!db.log.some((x) => /INSERT INTO public\.route_offers/.test(x.sql)), "no ofrece un anillo nuevo");
  assert.ok(db.log.some((x) => /UPDATE public\.turbo_dispatches SET status/.test(x.sql) && (x.params.includes("ASSIGNED") || x.sql.includes("'ASSIGNED'"))), "el despacho queda ASSIGNED");
  assert.deepEqual(notified, [], "ni push ni «Turbo sin chofer»");
});

test("tick - un solo tick a la vez entre procesos; las pruebas acotadas no toman el candado", async () => {
  const busy = fakeDb({ advisory: false, candidates: [{ route_id: 41, status: "OFFERING", route_status: "ASSIGNED" }] });
  const out = await quiet(() => svc.tick(busy, { now: NOW }));
  assert.ok(busy.log[0].sql.includes("pg_try_advisory_xact_lock"), "lo primero es pedir el candado del tick");
  assert.equal(busy.log.length, 1, "si otro proceso está en su pasada, no hace nada más");
  assert.equal(out.checked, 0);

  const free = fakeDb({ advisory: true });
  await quiet(() => svc.tick(free, { now: NOW }));
  assert.ok(free.log[0].sql.includes("pg_try_advisory_xact_lock"));
  assert.ok(free.log.length > 1, "con el candado libre sigue");

  const scoped = fakeDb({ advisory: false });
  await quiet(() => svc.tick(scoped, { now: NOW, onlyRouteIds: [41] }));
  assert.ok(!scoped.log.some((x) => x.sql.includes("pg_try_advisory_xact_lock")), "con onlyRouteIds no se toma");
});
