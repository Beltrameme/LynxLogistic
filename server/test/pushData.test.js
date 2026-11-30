// El tipo del aviso tiene que viajar dentro de data: es lo único que Expo le
// entrega a la app, y la app clasifica el aviso por data.type.
const test = require("node:test");
const assert = require("node:assert/strict");

const { pushData } = require("../utils/pushData");

test("pushData: copia type y recipient adentro de data (TURBO_OFFER)", () => {
  const data = pushData({
    type: "TURBO_OFFER", recipient: "DRIVER", title: "Turbo disponible",
    data: { routeId: 681, offerId: 12 },
  });
  assert.deepEqual(data, { type: "TURBO_OFFER", recipient: "DRIVER", routeId: 681, offerId: 12 });
});

test("pushData: ROUTE_CONFIRMATION y ALERTA también llevan su tipo", () => {
  assert.equal(pushData({ type: "ROUTE_CONFIRMATION", data: { routeId: 5 } }).type, "ROUTE_CONFIRMATION");
  assert.equal(pushData({ type: "ALERTA", recipient: "DRIVER" }).type, "ALERTA");
});

test("pushData: si data ya trae su type (legacy), se respeta el suyo", () => {
  assert.deepEqual(pushData({ data: { type: "NEW_TRAD", tracking: "X1" } }), { type: "NEW_TRAD", tracking: "X1" });
  assert.equal(pushData({ type: "INFO", data: { type: "ASSIGNED" } }).type, "ASSIGNED");
});

test("pushData: sin type ni data devuelve un objeto vacío (no inventa APP)", () => {
  assert.deepEqual(pushData({ title: "hola" }), {});
  assert.deepEqual(pushData(), {});
});

test("sendExpoPush: lo que sale hacia Expo lleva el tipo dentro de data", async () => {
  // push.js configura VAPID al cargarse: claves de prueba generadas acá.
  const webPush = require("web-push");
  const keys = webPush.generateVAPIDKeys();
  process.env.VAPID_EMAIL = process.env.VAPID_EMAIL || "mailto:test@example.com";
  process.env.VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || keys.privateKey;
  const { sendExpoPush } = require("../utils/push");

  const sent = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ data: { status: "ok" } }) };
  };
  try {
    await sendExpoPush("ExponentPushToken[abc]", {
      type: "TURBO_OFFER", recipient: "DRIVER", title: "Turbo disponible", body: "x",
      data: { routeId: 681 },
    });
  } finally {
    global.fetch = realFetch;
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.data.type, "TURBO_OFFER");
  assert.equal(sent[0].body.data.routeId, 681);
});
