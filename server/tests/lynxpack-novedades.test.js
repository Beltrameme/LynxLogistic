// Pruebas de las Novedades Push de Andreani (current/lynxpack/novedades.js).
//
// El contrato que se defiende: todo aviso con el token correcto se guarda
// (JSON, texto o vacío), sin token no se escribe nada, las credenciales de
// los encabezados y de la query nunca quedan completas en la base, y el
// número de envío se extrae cuando viene, sin romper si no viene.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const novedades = require("../current/lynxpack/novedades");
const { receptorAndreani } = require("../current/lynxpack/webhooks");

function baseFalsa() {
  const consultas = [];
  return {
    consultas,
    async query(text, params) {
      consultas.push({ text, params });
      return { rows: [{ id: 7 }] };
    },
  };
}

test("guarda un aviso JSON con su número de envío", async () => {
  const db = baseFalsa();

  const resultado = await novedades.registrarNovedad(db, {
    headers: { "content-type": "application/json" },
    query: {},
    body: { numeroDeEnvio: "360000012345678", estado: "Entregado" },
    ip: "200.1.2.3",
  });

  assert.deepEqual(resultado, { id: 7, trackingNumber: "360000012345678" });
  const [{ text, params }] = db.consultas;
  assert.match(text, /INSERT INTO public\.lynxpack_carrier_events/);
  assert.equal(params[0], "andreani");
  assert.equal(params[1], "360000012345678");
  assert.deepEqual(JSON.parse(params[4]), { numeroDeEnvio: "360000012345678", estado: "Entregado" });
  assert.equal(params[5], "200.1.2.3");
});

test("busca el número dentro de un objeto envio anidado", () => {
  assert.equal(novedades.numeroDeEnvio({ envio: { numeroDeEnvio: 3600001 } }), "3600001");
  assert.equal(novedades.numeroDeEnvio({ estado: "X" }), null);
  assert.equal(novedades.numeroDeEnvio({ numeroDeEnvio: { raro: 1 } }), null);
  assert.equal(novedades.numeroDeEnvio(null), null);
});

test("un cuerpo de texto se guarda: como objeto si es JSON, envuelto si no", () => {
  assert.deepEqual(novedades.normalizarCuerpo('{"a":1}'), { a: 1 });
  assert.deepEqual(novedades.normalizarCuerpo("numero=123&estado=x"), { raw: "numero=123&estado=x" });
  assert.deepEqual(novedades.normalizarCuerpo('"solo texto"'), { raw: '"solo texto"' });
  assert.equal(novedades.normalizarCuerpo(""), null);
  assert.equal(novedades.normalizarCuerpo(undefined), null);
});

test("un aviso sin cuerpo igual se registra", async () => {
  const db = baseFalsa();

  const resultado = await novedades.registrarNovedad(db, { headers: {}, query: { n: "1" }, body: undefined });

  assert.equal(resultado.trackingNumber, null);
  const { params } = db.consultas[0];
  assert.equal(params[4], null);
  assert.deepEqual(JSON.parse(params[3]), { n: "1" });
});

test("las credenciales de los encabezados quedan enmascaradas", () => {
  const token = "Bearer eyJhbGciOiJIUzI1NiJ9.secreto-largo";
  const saneados = novedades.sanearEncabezados({
    Authorization: token,
    "x-authorization-token": "abc",
    "content-type": "application/json",
  });

  assert.equal(saneados["content-type"], "application/json");
  assert.ok(!saneados.Authorization.includes("secreto"));
  assert.match(saneados.Authorization, /^Bearer… \(\d+ car\.\)$/);
  // Fuera de la lista blanca: ni siquiera enmascarado.
  assert.equal("x-authorization-token" in saneados, false);
});

test("un token sin esquema no deja ningún pedazo a la vista", () => {
  const saneados = novedades.sanearEncabezados(
    { "x-andreani-token": "a1b2c3d4e5f6g7h8i9", cookie: "sesion=1" },
    { encabezadoAuth: "X-Andreani-Token" }
  );

  assert.deepEqual(saneados, { "x-andreani-token": "*** (18 car.)" });
});

/* =========================
   La ruta: token, tope y lo que se guarda
   ========================= */

const TOKEN = "tok-andreani-de-prueba-123";
const LIMITE = 256 * 1024;

// Un Express armado como index.js (express.json global de 50 MB antes de
// la ruta) con el receptor real y una base falsa que anota los INSERT.
async function conRuta(env, fn) {
  const db = baseFalsa();
  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ extended: true, limit: "50mb" }));
  app.post("/andreani", ...receptorAndreani({ db, env }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const url = `http://127.0.0.1:${server.address().port}/andreani`;
  const enviar = (headers = {}, body = { numeroDeEnvio: "360001" }, query = "") =>
    fetch(url + query, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }).then((r) => r.status);
  try {
    await fn(enviar, db, url);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const silenciado = (fn) => async (...a) => {
  const { warn, error, log } = console;
  console.warn = console.error = console.log = () => {};
  try { return await fn(...a); } finally { Object.assign(console, { warn, error, log }); }
};

test("ruta: sin token configurado contesta 503 y no escribe", silenciado(async () => {
  await conRuta({}, async (enviar, db) => {
    assert.equal(await enviar({ authorization: `Bearer ${TOKEN}` }), 503);
    assert.equal(db.consultas.length, 0);
  });
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: " , " }, async (enviar, db) => {
    assert.equal(await enviar({ authorization: `Bearer ${TOKEN}` }), 503);
    assert.equal(db.consultas.length, 0);
  });
}));

test("ruta: sin token o con uno incorrecto contesta 401 y no escribe", silenciado(async () => {
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: TOKEN }, async (enviar, db) => {
    assert.equal(await enviar(), 401);
    assert.equal(await enviar({ authorization: "Bearer otro" }), 401);
    assert.equal(await enviar({ authorization: `Bearer ${TOKEN}x` }), 401);
    assert.equal(await enviar({ authorization: "Bearer " }), 401);
    // El token en la query no autentica.
    assert.equal(await enviar({}, { numeroDeEnvio: "1" }, `?token=${TOKEN}`), 401);
    assert.equal(db.consultas.length, 0);
  });
}));

test("ruta: con el token correcto guarda (con o sin Bearer, y el segundo de la rotación)", silenciado(async () => {
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: `viejo-123, ${TOKEN}` }, async (enviar, db) => {
    assert.equal(await enviar({ authorization: `Bearer ${TOKEN}` }), 200);
    assert.equal(await enviar({ authorization: TOKEN }), 200);
    assert.equal(await enviar({ authorization: "bearer viejo-123" }), 200);
    assert.equal(db.consultas.length, 3);
    assert.equal(db.consultas[0].params[1], "360001");
  });
}));

test("ruta: el encabezado del token se configura", silenciado(async () => {
  const env = { ANDREANI_WEBHOOK_TOKEN: TOKEN, ANDREANI_WEBHOOK_HEADER: "X-Andreani-Token" };
  await conRuta(env, async (enviar, db) => {
    assert.equal(await enviar({ authorization: `Bearer ${TOKEN}` }), 401);
    assert.equal(await enviar({ "x-andreani-token": TOKEN }), 200);
    const headers = JSON.parse(db.consultas[0].params[2]);
    assert.equal(headers["x-andreani-token"], `*** (${TOKEN.length} car.)`);
  });
}));

test("ruta: un cuerpo de más de 256 KB contesta 413 y no escribe", silenciado(async () => {
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: TOKEN }, async (enviar, db, url) => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    const grande = { numeroDeEnvio: "1", relleno: "x".repeat(LIMITE) };
    assert.equal(await enviar(auth, grande), 413);
    assert.equal(await enviar({ ...auth, "content-type": "text/plain" }, "x".repeat(LIMITE + 1)), 413);

    // Sin content-length (chunked): lo frena el tamaño del JSON parseado.
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: new Blob([JSON.stringify(grande)]).stream(),
      duplex: "half",
    });
    assert.equal(r.status, 413);
    assert.equal(db.consultas.length, 0);

    assert.equal(await enviar(auth, { numeroDeEnvio: "1", relleno: "x".repeat(1000) }), 200);
  });
}));

test("ruta: solo se guardan los encabezados de la lista blanca, el del token enmascarado", silenciado(async () => {
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: TOKEN }, async (enviar, db) => {
    assert.equal(await enviar({
      authorization: `Bearer ${TOKEN}`,
      "x-otro-token": "secreto-que-no-va",
      cookie: "sesion=abc",
      "user-agent": "Andreani-Push/1.0",
      "x-request-id": "req-1",
    }), 200);

    const guardado = db.consultas[0].params[2];
    assert.ok(!guardado.includes("secreto-que-no-va"));
    assert.ok(!guardado.includes(TOKEN));
    const headers = JSON.parse(guardado);
    assert.equal(headers.authorization, `Bearer… (${TOKEN.length + 7} car.)`);
    assert.equal(headers["user-agent"], "Andreani-Push/1.0");
    assert.equal(headers["x-request-id"], "req-1");
    assert.equal(headers["content-type"], "application/json");
    assert.equal("x-otro-token" in headers, false);
    assert.equal("cookie" in headers, false);
  });
}));

test("ruta: ?token= y otras claves sensibles de la query se guardan enmascaradas", silenciado(async () => {
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: TOKEN }, async (enviar, db) => {
    const q = "?token=abcdef123456&api_key=k1&Signature=s1&numero=360001";
    assert.equal(await enviar({ authorization: `Bearer ${TOKEN}` }, undefined, q), 200);

    const query = JSON.parse(db.consultas[0].params[3]);
    assert.deepEqual(query, {
      token: "*** (12 car.)",
      api_key: "*** (2 car.)",
      Signature: "*** (2 car.)",
      numero: "360001",
    });
  });
}));

test("ruta: la IP sale de x-forwarded-for según LYNXPACK_PROXY_HOPS", silenciado(async () => {
  const auth = { authorization: `Bearer ${TOKEN}` };
  const xff = { "x-forwarded-for": "9.9.9.9, 200.1.2.3, 10.0.0.2" };

  await conRuta({ ANDREANI_WEBHOOK_TOKEN: TOKEN }, async (enviar, db) => {
    assert.equal(await enviar({ ...auth, ...xff }), 200);
    assert.equal(db.consultas[0].params[5], "127.0.0.1"); // sin saltos: el socket
  });
  await conRuta({ ANDREANI_WEBHOOK_TOKEN: TOKEN, LYNXPACK_PROXY_HOPS: "2" }, async (enviar, db) => {
    assert.equal(await enviar({ ...auth, ...xff }), 200);
    assert.equal(db.consultas[0].params[5], "200.1.2.3"); // no la que inventó el cliente
    assert.equal(await enviar({ ...auth, "x-forwarded-for": "basura, 10.0.0.2" }), 200);
    assert.equal(db.consultas[1].params[5], null);
  });
}));

test("si la base falla, el error sube (la ruta contesta 500 y Andreani reintenta)", async () => {
  const db = { async query() { throw new Error("base caída"); } };

  await assert.rejects(
    novedades.registrarNovedad(db, { headers: {}, query: {}, body: { numeroDeEnvio: "1" } }),
    /base caída/
  );
});
