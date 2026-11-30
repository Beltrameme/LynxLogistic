// Vínculo Driver Lynx <-> LightData (server/legacy/driverLink/): motor de
// resolución puro, con un Postgres falso que anota cada consulta y contesta
// lo programado — mismo patrón que tests/driver-locations.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const service = require("../legacy/driverLink/driverLink.service");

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

const ENVIOS_MATCH = /FROM legacy\.envios/;
const DRIVER_BY_USER_MATCH = /FROM public\.driver_data\s+WHERE user_id/;
const DRIVER_BY_ID_MATCH = /FROM public\.driver_data\s+WHERE id/;

// --- normalizeUsername -------------------------------------------------

test("normalizeUsername: TRIM, nunca lowercase (el matching case-insensitive vive en SQL, no acá) — NULL/vacío -> null", () => {
  assert.equal(service.normalizeUsername("  juanperez  "), "juanperez");
  assert.equal(service.normalizeUsername("JuanPerez"), "JuanPerez");
  assert.equal(service.normalizeUsername(null), null);
  assert.equal(service.normalizeUsername(undefined), null);
  assert.equal(service.normalizeUsername(""), null);
  assert.equal(service.normalizeUsername("   "), null);
});

// --- legacyEnviosForUser -------------------------------------------------

test("legacyEnviosForUser: sin fila en driver_data -> NO_DRIVER, nunca consulta legacy.envios", async () => {
  const db = fakeDb();
  const r = await service.legacyEnviosForUser(db, 999);
  assert.equal(r.status, service.STATUS.NO_DRIVER);
  assert.equal(db.calls.some((c) => ENVIOS_MATCH.test(c.sql)), false);
});

test("legacyEnviosForUser: driver_data existe pero lightdata_username es NULL -> UNLINKED, nunca se infiere", async () => {
  const db = fakeDb([{ match: DRIVER_BY_USER_MATCH, reply: { rows: [{ id: 7, lightdata_username: null }] } }]);
  const r = await service.legacyEnviosForUser(db, 5);
  assert.equal(r.status, service.STATUS.UNLINKED);
  assert.equal(db.calls.some((c) => ENVIOS_MATCH.test(c.sql)), false);
});

test("legacyEnviosForUser: lightdata_username vacío/espacios también es UNLINKED (nunca 'sin asignar' como Driver real)", async () => {
  const db = fakeDb([{ match: DRIVER_BY_USER_MATCH, reply: { rows: [{ id: 7, lightdata_username: "   " }] } }]);
  const r = await service.legacyEnviosForUser(db, 5);
  assert.equal(r.status, service.STATUS.UNLINKED);
});

test("legacyEnviosForUser: vinculado -> resuelve desde el JWT (userId), nunca acepta un username externo, y devuelve los envíos", async () => {
  const db = fakeDb([
    { match: DRIVER_BY_USER_MATCH, reply: { rows: [{ id: 7, lightdata_username: "juanperez" }] } },
    { match: ENVIOS_MATCH, reply: { rows: [{ numero_tracking: "T1" }, { numero_tracking: "T2" }] } },
  ]);
  const r = await service.legacyEnviosForUser(db, 5);
  assert.equal(r.status, service.STATUS.OK);
  assert.equal(r.lightdataUsername, "juanperez");
  assert.equal(r.envios.length, 2);

  const driverCall = db.calls.find((c) => DRIVER_BY_USER_MATCH.test(c.sql));
  assert.deepEqual(driverCall.params, [5], "el user_id sale del argumento (JWT), no de ningún body");

  const enviosCall = db.calls.find((c) => ENVIOS_MATCH.test(c.sql));
  assert.deepEqual(enviosCall.params, ["juanperez"]);
  assert.match(enviosCall.sql, /lower\(btrim\(cadete\)\)\s*=\s*lower\(btrim\(\$1\)\)/, "matching case-insensitive + trim en SQL, nunca fuzzy");
});

// --- legacyEnviosForDriverId (uso ADMIN) ---------------------------------

test("legacyEnviosForDriverId: sin fila -> NO_DRIVER", async () => {
  const db = fakeDb();
  const r = await service.legacyEnviosForDriverId(db, 4321);
  assert.equal(r.status, service.STATUS.NO_DRIVER);
});

test("legacyEnviosForDriverId: resuelve por id de Driver (uso ADMIN), independiente del usuario que llama", async () => {
  const db = fakeDb([
    { match: DRIVER_BY_ID_MATCH, reply: { rows: [{ id: 42, lightdata_username: "LauTaroMelon" }] } },
    { match: ENVIOS_MATCH, reply: { rows: [{ numero_tracking: "T9" }] } },
  ]);
  const r = await service.legacyEnviosForDriverId(db, 42);
  assert.equal(r.status, service.STATUS.OK);
  assert.equal(r.envios.length, 1);
  const enviosCall = db.calls.find((c) => ENVIOS_MATCH.test(c.sql));
  assert.deepEqual(enviosCall.params, ["LauTaroMelon"]);
});

test("legacyEnviosForUser vs legacyEnviosForDriverId: cada uno arma su propia consulta con su propio username — nunca comparten estado ni se mezclan resultados", async () => {
  const dbA = fakeDb([
    { match: DRIVER_BY_USER_MATCH, reply: { rows: [{ id: 1, lightdata_username: "choferA" }] } },
    { match: ENVIOS_MATCH, reply: { rows: [{ numero_tracking: "A1" }] } },
  ]);
  const dbB = fakeDb([
    { match: DRIVER_BY_USER_MATCH, reply: { rows: [{ id: 2, lightdata_username: "choferB" }] } },
    { match: ENVIOS_MATCH, reply: { rows: [{ numero_tracking: "B1" }] } },
  ]);
  const a = await service.legacyEnviosForUser(dbA, 100);
  const b = await service.legacyEnviosForUser(dbB, 200);
  assert.deepEqual(a.envios.map((e) => e.numero_tracking), ["A1"]);
  assert.deepEqual(b.envios.map((e) => e.numero_tracking), ["B1"]);
});
