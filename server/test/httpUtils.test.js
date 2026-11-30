// Piezas comunes de los routers (utils/http.js): qué error se muestra y cuál
// no, la transacción, ids y fechas de la URL y el tope por usuario. Sin base
// ni servidor: res y pool falsos.
const test = require("node:test");
const assert = require("node:assert/strict");

const http = require("../utils/http");

function fakeRes() {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (s) => { res.statusCode = s; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  return res;
}

function fakePool({ failOn = null } = {}) {
  const log = [];
  let released = 0;
  return {
    log,
    get released() { return released; },
    async connect() {
      return {
        async query(sql) {
          log.push(sql);
          if (failOn && sql === failOn) throw new Error(`falló ${sql}`);
          return { rows: [] };
        },
        release() { released++; },
      };
    },
  };
}

test("parseId y parseDay", () => {
  assert.equal(http.parseId("12"), 12);
  for (const bad of ["0", "-1", "1.5", "abc", "", null, undefined]) assert.equal(http.parseId(bad), null, String(bad));
  assert.equal(http.parseDay("2026-10-24"), "2026-10-24");
  assert.equal(http.parseDay("2028-02-29"), "2028-02-29");
  for (const bad of ["2026-02-31", "2026-02-29", "2026-13-01", "24-10-2026", "2026-10-24T00:00", "", null]) {
    assert.equal(http.parseDay(bad), null, String(bad));
  }
});

test("sendError: el mensaje de un error conocido sale; el de uno inesperado no", () => {
  class OtroError extends Error { constructor(m) { super(m); this.statusCode = 409; } }
  const orig = console.error;
  const logged = [];
  console.error = (...a) => logged.push(a);
  try {
    let res = fakeRes();
    http.sendError(res, new http.HttpError("falta el nombre"), { where: "x" });
    assert.deepEqual([res.statusCode, res.body], [400, { ok: false, error: "falta el nombre" }]);

    res = fakeRes();
    http.sendError(res, new OtroError("ya existe"), { known: [OtroError] });
    assert.deepEqual([res.statusCode, res.body.error], [409, "ya existe"]);

    res = fakeRes();
    const pg = Object.assign(new Error('invalid input syntax for type date: "2026-02-31"'), { code: "22008" });
    http.sendError(res, pg, { where: "GET /x", message: "Error en el Baúl" });
    assert.deepEqual([res.statusCode, res.body], [500, { ok: false, error: "Error en el Baúl" }]);
    assert.equal(logged.length, 1, "el inesperado va al registro");

    // Conocido pero con 500 (p. ej. falta una variable de entorno): tampoco sale.
    res = fakeRes();
    http.sendError(res, new http.HttpError("LOCATIONIQ_API_KEY no está configurada", 500));
    assert.deepEqual([res.statusCode, res.body.error], [500, "Error en el servidor"]);

    res = fakeRes();
    http.sendError(res, new http.HttpError("ya rendida", 409, { missing: [3], secreto: "x" }), { fields: ["missing"] });
    assert.deepEqual(res.body, { ok: false, error: "ya rendida", missing: [3] });
  } finally {
    console.error = orig;
  }
});

test("HttpError: las subclases conservan nombre, status y detalles", () => {
  class BaulLike extends http.HttpError { constructor(m, s = 409, d = {}) { super(m, s, d); } }
  const e = new BaulLike("x", undefined, { missing: [1] });
  assert.equal(e.name, "BaulLike");
  assert.equal(e.statusCode, 409);
  assert.deepEqual(e.missing, [1]);
  assert.ok(e instanceof http.HttpError && e instanceof Error);
});

test("withTransaction: COMMIT y devuelve; ante un error ROLLBACK, suelta la conexión y lo vuelve a tirar", async () => {
  const ok = fakePool();
  assert.deepEqual(await http.withTransaction(ok, async (c) => { await c.query("SELECT 1"); return { a: 1 }; }), { a: 1 });
  assert.deepEqual(ok.log, ["BEGIN", "SELECT 1", "COMMIT"]);
  assert.equal(ok.released, 1);

  const bad = fakePool();
  await assert.rejects(http.withTransaction(bad, async () => { throw new http.HttpError("no"); }), /no/);
  assert.deepEqual(bad.log, ["BEGIN", "ROLLBACK"]);
  assert.equal(bad.released, 1);

  const commitFails = fakePool({ failOn: "COMMIT" });
  await assert.rejects(http.withTransaction(commitFails, async () => ({})), /falló COMMIT/);
  assert.deepEqual(commitFails.log, ["BEGIN", "COMMIT", "ROLLBACK"]);
  assert.equal(commitFails.released, 1);
});

test("perUserLimit: corta al pasar el tope, por usuario, y se libera al correr la ventana", () => {
  let t = 1000000;
  const limit = http.perUserLimit({ max: 2, windowMs: 60000, now: () => t, message: "pará" });
  const run = (userId) => {
    const res = fakeRes();
    let passed = false;
    limit({ user: userId == null ? undefined : { id: userId } }, res, () => { passed = true; });
    return { passed, res };
  };
  assert.equal(run(1).passed, true);
  assert.equal(run(1).passed, true);
  const third = run(1);
  assert.equal(third.passed, false);
  assert.deepEqual([third.res.statusCode, third.res.body], [429, { ok: false, error: "pará" }]);
  assert.equal(third.res.headers["Retry-After"], "60");
  assert.equal(run(2).passed, true, "otro usuario tiene su propio tope");
  assert.equal(run(null).passed, true, "sin usuario no cuenta (lo frena verifyToken antes)");
  t += 60001;
  assert.equal(run(1).passed, true, "pasada la ventana vuelve a poder");
});
