// Tests unitarios de la auth máquina-a-máquina de Lightdata.
// Sin DB, sin HTTP real: se invoca el middleware directo con
// req/res/next mockeados.
const test = require("node:test");
const assert = require("node:assert/strict");

process.env.LIGHTDATA_SYNC_TOKEN = "test-token-12345";
const { verifyLightdataToken } = require("../auth/middleware");

function mockRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

test("verifyLightdataToken - sin header Authorization -> 401", () => {
  const req = { headers: {} };
  const res = mockRes();
  let nextCalled = false;

  verifyLightdataToken(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.ok, false);
});

test("verifyLightdataToken - token incorrecto -> 403", () => {
  const req = { headers: { authorization: "Bearer token-equivocado" } };
  const res = mockRes();
  let nextCalled = false;

  verifyLightdataToken(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test("verifyLightdataToken - token correcto -> next()", () => {
  const req = { headers: { authorization: "Bearer test-token-12345" } };
  const res = mockRes();
  let nextCalled = false;

  verifyLightdataToken(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, null);
});

test("verifyLightdataToken - LIGHTDATA_SYNC_TOKEN no configurado -> 500", () => {
  const original = process.env.LIGHTDATA_SYNC_TOKEN;
  delete process.env.LIGHTDATA_SYNC_TOKEN;

  const req = { headers: { authorization: "Bearer cualquiera" } };
  const res = mockRes();
  let nextCalled = false;

  try {
    verifyLightdataToken(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 500);
  } finally {
    process.env.LIGHTDATA_SYNC_TOKEN = original;
  }
});
