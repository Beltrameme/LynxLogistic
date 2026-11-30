// Colectas en vivo · contrato HTTP de los tres controles: quién puede declarar
// (chofer desde Mobile, coordinación desde Web), qué llega al caso de uso, y
// los permisos de la recepción. Sin base real: los permisos se reemplazan
// antes de cargar el router (mismo patrón que routeDriverAssignNotify.test.js)
// y los casos de uso van con dobles.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

let currentUser = null;
const roles = require("../auth/roles");
roles.requireAdminPermit = () => (req, _res, next) => { req.user = currentUser; next(); };
roles.allowRoles = (...allowed) => (req, res, next) => {
  req.user = currentUser;
  if (!allowed.includes(currentUser.rol)) return res.status(403).json({ ok: false, error: "Acceso denegado" });
  next();
};
roles.requireProfile = (...profiles) => (req, res, next) => {
  req.user = currentUser;
  if (currentUser.rol !== "ADMIN" || !profiles.includes(currentUser.profile)) return res.status(403).json({ ok: false, error: "Acceso denegado" });
  next();
};
// Recibir y conciliar ya no piden un perfil por nombre sino un permiso. Acá el
// permiso sale del puente real (legacyPermissions) sobre el usuario de la
// prueba, sin base: un Coordinador concilia y recibe; un Picker solo recibe.
const permissions = require("../auth/permissions");
const keysOf = (u) => permissions.legacyPermissions({
  rol: u.rol, admin: u.rol === "ADMIN" ? { db_access: u.db_access === true, profile: u.profile ?? null, active: true } : null,
});
permissions.effectivePermissions = async (u) => keysOf(u);
permissions.can = (...keys) => (req, res, next) => {
  req.user = currentUser;
  if (!keys.some((k) => keysOf(currentUser).includes(k))) return res.status(403).json({ ok: false, error: "Acceso denegado" });
  next();
};
permissions.canOr = (legacyGuard, ...keys) => (req, res, next) => {
  req.user = currentUser;
  return keys.some((k) => keysOf(currentUser).includes(k)) ? next() : legacyGuard(req, res, next);
};
const svc = require("../current/routes/routeService");
const recep = require("../current/routes/receptionService");
const { createRouter } = require("../current/routes/routes");

const CHOFER = { id: 50, username: "chofer", rol: "DRIVER" };
const COORD = { id: 7, username: "coord", rol: "ADMIN", profile: "COORDINADOR", db_access: true };
const PICKER = { id: 8, username: "picker", rol: "ADMIN", profile: "PICKER" };
const LIQUIDACIONES = { id: 9, username: "liq", rol: "ADMIN", profile: "LIQUIDACIONES" };

function fakePool() {
  const client = {
    async query(sql, params) {
      if (/FROM public\.route_stops WHERE id = \$1/.test(sql)) return { rows: params[0] === 99 ? [{ route_id: 2 }] : [{ route_id: 1 }] };
      return { rows: [] };
    },
    release() {},
  };
  return {
    async connect() { return client; },
    async query(sql, params) {
      if (/FROM public\.driver_data WHERE user_id = \$1/.test(sql)) return { rows: params[0] === CHOFER.id ? [{ id: 3 }] : [] };
      return client.query(sql, params);
    },
  };
}

async function withRouter(fn) {
  const calls = [];
  const orig = { declareStopCount: svc.declareStopCount, closeReception: recep.closeReception, getReception: recep.getReception, attributeManual: recep.attributeManual, previewBulkAttribution: recep.previewBulkAttribution, attributeAllUnattributed: recep.attributeAllUnattributed };
  svc.declareStopCount = async (_db, stopId, count, opts) => { calls.push({ fn: "declare", stopId, count, opts }); return { id: stopId, declared_count: count }; };
  recep.closeReception = async (_db, stopId, opts) => { calls.push({ fn: "close", stopId, opts }); return { route_stop_id: stopId, reception_status: "CORRECTA" }; };
  recep.getReception = async (_db, stopId, page) => { calls.push({ fn: "get", stopId, page }); return { route_stop_id: stopId }; };
  recep.previewBulkAttribution = async (_db, stopId) => { calls.push({ fn: "preview", stopId }); return { candidatos: 250, huella: "abc" }; };
  recep.attributeAllUnattributed = async (_db, stopId, opts) => { calls.push({ fn: "bulk", stopId, opts }); return { atribuidos: [], rechazados: [] }; };
  recep.attributeManual = async (_db, stopId, opts) => { calls.push({ fn: "manual", stopId, opts }); return { atribuidos: opts.deliveryIds, rechazados: [] }; };
  const app = express();
  app.use(express.json());
  app.use("/r", createRouter({ pool: fakePool() }));
  const server = app.listen(0);
  try {
    return await fn(`http://127.0.0.1:${server.address().port}/r`, calls);
  } finally {
    server.close();
    Object.assign(svc, { declareStopCount: orig.declareStopCount });
    Object.assign(recep, { closeReception: orig.closeReception, getReception: orig.getReception, attributeManual: orig.attributeManual, previewBulkAttribution: orig.previewBulkAttribution, attributeAllUnattributed: orig.attributeAllUnattributed });
  }
}
const put = (url, body) => fetch(url, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("el chofer declara desde Mobile con el contrato de siempre ({ count }): origen MOBILE, su driver_id y sin expected_count", async () => {
  currentUser = CHOFER;
  await withRouter(async (base, calls) => {
    const res = await put(`${base}/1/stops/10/declare-count`, { count: 11 });
    assert.equal(res.status, 200);
    assert.equal(calls[0].count, 11);
    assert.equal(calls[0].opts.source, "MOBILE");
    assert.equal(calls[0].opts.driverId, 3);
    assert.equal(calls[0].opts.userId, CHOFER.id);
    assert.equal(calls[0].opts.expectedCount, undefined, "Mobile no manda expected_count: no se exige");
  });
});

test("coordinación declara desde Web: origen WEB, su usuario, expected_count y motivo llegan al caso de uso", async () => {
  currentUser = COORD;
  await withRouter(async (base, calls) => {
    const res = await put(`${base}/1/stops/10/declare-count`, { count: 10, expected_count: null, motivo: "lo informó la tienda" });
    assert.equal(res.status, 200);
    assert.deepEqual(
      { source: calls[0].opts.source, userId: calls[0].opts.userId, expectedCount: calls[0].opts.expectedCount, motivo: calls[0].opts.motivo, driverId: calls[0].opts.driverId },
      { source: "WEB", userId: COORD.id, expectedCount: null, motivo: "lo informó la tienda", driverId: undefined }
    );
  });
});

test("declarar: un admin sin perfil de coordinación no puede; expected_count inválido es 400", async () => {
  currentUser = LIQUIDACIONES;
  await withRouter(async (base, calls) => {
    assert.equal((await put(`${base}/1/stops/10/declare-count`, { count: 1 })).status, 403);
    assert.equal(calls.length, 0);
  });
  currentUser = COORD;
  await withRouter(async (base, calls) => {
    assert.equal((await put(`${base}/1/stops/10/declare-count`, { count: 1, expected_count: "3" })).status, 400);
    assert.equal(calls.length, 0);
  });
});

test("recepción: el picker puede cerrar; atribuir a mano es solo de coordinación; una parada de otro recorrido es 404", async () => {
  currentUser = PICKER;
  await withRouter(async (base, calls) => {
    assert.equal((await post(`${base}/1/stops/10/recepcion/cerrar`, { observacion: "ok" })).status, 200);
    assert.equal(calls[0].opts.actor, "picker");
    assert.equal((await post(`${base}/1/stops/10/recepcion/atribuir`, { delivery_ids: [5], motivo: "x" })).status, 403);
    assert.equal((await post(`${base}/1/stops/99/recepcion/cerrar`, {})).status, 404, "la parada 99 es del recorrido 2");
  });
  currentUser = COORD;
  await withRouter(async (base, calls) => {
    const res = await post(`${base}/1/stops/10/recepcion/atribuir`, { delivery_ids: [5, 6], motivo: "sin escanear colecta" });
    assert.equal(res.status, 200);
    assert.deepEqual(calls[0].opts.deliveryIds, [5, 6]);
    assert.equal((await post(`${base}/1/stops/10/recepcion/atribuir`, { delivery_ids: ["x"], motivo: "y" })).status, 400);
  });
});

test("recepción: paginación de los sin atribuir y confirmación de finalización con recibido_esperado", async () => {
  currentUser = PICKER;
  await withRouter(async (base, calls) => {
    assert.equal((await fetch(`${base}/1/stops/10/recepcion?limit=500&offset=200`)).status, 200);
    assert.deepEqual(calls.find((c) => c.fn === "get").page, { limit: 500, offset: 200 });
    assert.equal((await fetch(`${base}/1/stops/10/recepcion?limit=abc`)).status, 400);

    assert.equal((await post(`${base}/1/stops/10/recepcion/cerrar`, { recibido_esperado: 250 })).status, 200);
    assert.equal(calls.find((c) => c.fn === "close").opts.recibidoEsperado, 250);
    assert.equal((await post(`${base}/1/stops/10/recepcion/cerrar`, { recibido_esperado: -1 })).status, 400);
  });
});

test("atribución en bloque: solo coordinación; la confirmación exige esperado y pasa huella y motivo", async () => {
  currentUser = PICKER;
  await withRouter(async (base, calls) => {
    assert.equal((await fetch(`${base}/1/stops/10/recepcion/atribuir-todos`)).status, 403);
    assert.equal((await post(`${base}/1/stops/10/recepcion/atribuir-todos`, { esperado: 250, huella: "abc", motivo: "x" })).status, 403);
    assert.equal(calls.length, 0, "el picker no llega al caso de uso");
  });
  currentUser = COORD;
  await withRouter(async (base, calls) => {
    const pv = await fetch(`${base}/1/stops/10/recepcion/atribuir-todos`);
    assert.equal(pv.status, 200);
    assert.equal((await pv.json()).preview.candidatos, 250);
    assert.equal((await post(`${base}/1/stops/10/recepcion/atribuir-todos`, { huella: "abc", motivo: "x" })).status, 400);
    assert.equal((await post(`${base}/1/stops/99/recepcion/atribuir-todos`, { esperado: 250, huella: "abc", motivo: "x" })).status, 404, "parada de otro recorrido");
    assert.equal((await post(`${base}/1/stops/10/recepcion/atribuir-todos`, { esperado: 250, huella: "abc", motivo: "sin colecta elegida" })).status, 200);
    assert.deepEqual(calls.find((c) => c.fn === "bulk").opts, { esperado: 250, huella: "abc", motivo: "sin colecta elegida", actor: "coord" });
  });
});

// Etapa 1 de coordinación: corrección guiada y detalle de tienda.
const coordSvc = require("../current/routes/coordinacionService");
async function withCoord(fn) {
  const orig = { storeDay: coordSvc.storeDay, corregirDeclaracion: coordSvc.corregirDeclaracion };
  const calls = [];
  coordSvc.storeDay = async (_db, storeId, fecha) => { calls.push({ fn: "storeDay", storeId, fecha }); return { store_id: storeId, routes: [] }; };
  coordSvc.corregirDeclaracion = async (_db, stopId, opts) => { calls.push({ fn: "corregir", stopId, opts }); return { pasos: [] }; };
  try { return await withRouter((base) => fn(base, calls)); }
  finally { Object.assign(coordSvc, orig); }
}

test("corrección guiada: solo coordinación; exige count y expected_count; los pasos se piden explícitamente", async () => {
  for (const u of [PICKER, LIQUIDACIONES, CHOFER]) {
    currentUser = u;
    await withCoord(async (base, calls) => {
      const res = await post(`${base}/1/stops/10/declaracion/corregir`, { count: 250, expected_count: 248, motivo: "x" });
      assert.equal(res.status, 403, `${u.username} no corrige`);
      assert.equal(calls.length, 0);
    });
  }
  currentUser = COORD;
  await withCoord(async (base, calls) => {
    assert.equal((await post(`${base}/1/stops/10/declaracion/corregir`, { count: -1, expected_count: 248 })).status, 400);
    assert.equal((await post(`${base}/1/stops/10/declaracion/corregir`, { count: 250 })).status, 400);
    assert.equal((await post(`${base}/1/stops/10/declaracion/corregir`, { count: 250, expected_count: 248, motivo: "recuento", anular_conciliacion: "true" })).status, 200);
    const c = calls.find((x) => x.fn === "corregir");
    assert.deepEqual(c.opts, {
      routeId: 1, count: 250, expectedCount: 248, motivo: "recuento",
      anularConciliacion: false, reabrirRecepcion: false, reaprobar: false, actor: "coord", userId: COORD.id,
    }, "solo true (booleano) pide anular: nunca un valor ambiguo");
  });
});

test("detalle de tienda: valida storeId y fecha; pasa la tienda y la fecha al servicio", async () => {
  currentUser = COORD;
  await withCoord(async (base, calls) => {
    assert.equal((await fetch(`${base}/en-vivo/tiendas/abc?date=2026-11-16`)).status, 400);
    assert.equal((await fetch(`${base}/en-vivo/tiendas/114?date=16-11-2026`)).status, 400);
    const res = await fetch(`${base}/en-vivo/tiendas/114?date=2026-11-16`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).tienda.store_id, 114);
    assert.deepEqual(calls.find((x) => x.fn === "storeDay"), { fn: "storeDay", storeId: 114, fecha: "2026-11-16" });
  });
});

// Consolidación: acciones de conciliación con pertenencia parada↔colecta y
// expected_declared (la comprobación en sí es atómica en el servicio).
const concSvc = require("../current/routes/conciliacionService");
async function withConc(fn) {
  const orig = { aprobar: concSvc.aprobar, marcarDiferencia: concSvc.marcarDiferencia, anular: concSvc.anular, getReconciliation: concSvc.getReconciliation };
  const calls = [];
  concSvc.aprobar = async (_db, stopId, opts) => { calls.push({ fn: "aprobar", stopId, opts }); return { route_stop_id: stopId }; };
  concSvc.marcarDiferencia = async (_db, stopId, opts) => { calls.push({ fn: "diferencia", stopId, opts }); return { route_stop_id: stopId }; };
  concSvc.anular = async (_db, stopId, opts) => { calls.push({ fn: "anular", stopId, opts }); return { route_stop_id: stopId }; };
  concSvc.getReconciliation = async (_db, stopId) => { calls.push({ fn: "get", stopId }); return { route_stop_id: stopId }; };
  try { return await withRouter((base) => fn(base, calls)); }
  finally { Object.assign(concSvc, orig); }
}

test("conciliación: la parada tiene que ser de la colecta de la URL (antes se ignoraba el :id)", async () => {
  currentUser = COORD;
  await withConc(async (base, calls) => {
    // La parada 99 pertenece a la colecta 2 (fakePool).
    assert.equal((await fetch(`${base}/1/stops/99/conciliacion`)).status, 404);
    assert.equal((await post(`${base}/1/stops/99/conciliacion/aprobar`, {})).status, 404);
    assert.equal((await post(`${base}/1/stops/99/conciliacion/diferencia`, { observacion: "x" })).status, 404);
    assert.equal((await post(`${base}/1/stops/99/conciliacion/anular`, { motivo: "x" })).status, 404);
    assert.equal((await fetch(`${base}/1/stops/99/declaraciones`)).status, 404);
    assert.equal(calls.length, 0, "ninguna acción llegó al servicio");
    assert.equal((await post(`${base}/2/stops/99/conciliacion/aprobar`, {})).status, 200);
  });
});

test("conciliación: expected_declared se valida y llega al servicio; sin él, se aprueba como siempre", async () => {
  currentUser = COORD;
  await withConc(async (base, calls) => {
    assert.equal((await post(`${base}/1/stops/10/conciliacion/aprobar`, { expected_declared: "abc" })).status, 400);
    assert.equal((await post(`${base}/1/stops/10/conciliacion/aprobar`, { expected_declared: 252 })).status, 200);
    assert.equal(calls.find((c) => c.fn === "aprobar").opts.expectedDeclared, 252);
    assert.equal((await post(`${base}/1/stops/10/conciliacion/diferencia`, { observacion: "x", expected_declared: 252 })).status, 200);
    assert.equal(calls.find((c) => c.fn === "diferencia").opts.expectedDeclared, 252);
    calls.length = 0;
    assert.equal((await post(`${base}/1/stops/10/conciliacion/aprobar`, {})).status, 200);
    assert.equal(calls[0].opts.expectedDeclared, null);
  });
  currentUser = PICKER;
  await withConc(async (base, calls) => {
    assert.equal((await post(`${base}/1/stops/10/conciliacion/aprobar`, {})).status, 403);
    assert.equal(calls.length, 0);
  });
});
