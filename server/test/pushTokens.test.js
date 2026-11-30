// Baja del token de push al cerrar sesión (server/current/driver/pushTokens.js),
// con un Postgres falso que anota cada consulta — mismo patrón que
// test/driverLink.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const { isExpoPushToken, unregisterPushToken } = require("../current/driver/pushTokens");

function fakeDb(rowCount = 1) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return { rows: [], rowCount };
    },
  };
}

test("isExpoPushToken: acepta los dos formatos de Expo y rechaza cualquier otra cosa", () => {
  assert.equal(isExpoPushToken("ExponentPushToken[HSNwAbCdEfGh123456]"), true);
  assert.equal(isExpoPushToken("ExpoPushToken[HSNwAbCdEfGh123456]"), true);
  for (const bad of [undefined, null, "", 42, "HSNwAbCdEfGh123456", "ExponentPushToken[]",
    "ExponentPushToken[x' OR '1'='1]", `ExponentPushToken[${"a".repeat(101)}]`]) {
    assert.equal(isExpoPushToken(bad), false, String(bad));
  }
});

test("unregisterPushToken: borra el token de cualquier dispositivo que lo tenga, parametrizado", async () => {
  const db = fakeDb(2);
  const n = await unregisterPushToken(db, "ExponentPushToken[HSNwAbCdEfGh123456]");
  assert.equal(n, 2);
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].sql, /UPDATE public\.devices SET push_token = NULL/);
  assert.match(db.calls[0].sql, /WHERE push_token = \$1/);
  assert.deepEqual(db.calls[0].params, ["ExponentPushToken[HSNwAbCdEfGh123456]"]);
});

// Contrato de la ruta (S4): va sin sesión, así que no puede servir para
// averiguar si un token existe ni para tocar otra cosa que ese token. Se
// prueba por HTTP con el Postgres de config/database reemplazado por uno falso.
test("POST /v2/push/unregister: 200 aunque el token no exista, y solo borra push_token", async () => {
  const express = require("express");
  const { pool } = require("../config/database");
  const router = require("../current/driver/pushTokens");
  const original = pool.query;
  const db = fakeDb(0); // el token no está en ningún dispositivo
  pool.query = db.query.bind(db);
  const app = express();
  app.use(express.json());
  app.use("/v2/push", router);
  const server = app.listen(0);
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/v2/push/unregister`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const res = await post({ token: "ExponentPushToken[NoEstaEnLaBase123]" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(db.calls.length, 1);
    assert.doesNotMatch(db.calls[0].sql, /web_push_subscription/);
    assert.match(db.calls[0].sql, /^\s*UPDATE public\.devices SET push_token = NULL, updated_at = NOW\(\) WHERE push_token = \$1\s*$/);

    assert.equal((await post({ token: "cualquier cosa" })).status, 400);
    assert.equal(db.calls.length, 1, "un token inválido no llega a la base");
  } finally {
    server.close();
    pool.query = original;
  }
});
