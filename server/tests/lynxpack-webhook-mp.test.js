// El webhook de Mercado Pago y el transporte hacia su API: el GET al pago va
// ANTES de pedir una conexión al pool, una API que no contesta se corta a
// los MP_TIMEOUT_MS, y un id que no es de Mercado Pago no sale a la red.
//
// Sin base de datos: la ruta se arma con un pool y un Mercado Pago falsos.

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

process.env.MP_ACCESS_TOKEN = "";
delete process.env.MP_WEBHOOK_SECRET;

const mercadopago = require("../utils/mercadopago");
const { receptorMercadoPago } = require("../current/lynxpack/webhooks");

const silenciado = (fn) => async (...a) => {
  const { warn, error, log } = console;
  console.warn = console.error = console.log = () => {};
  try { return await fn(...a); } finally { Object.assign(console, { warn, error, log }); }
};

// Un pool que anota cuándo se le pide una conexión.
function poolFalso(registro) {
  return {
    conexiones: 0,
    async connect() {
      this.conexiones += 1;
      registro.push("connect");
      return { release() { registro.push("release"); } };
    },
  };
}

function mpFalso(registro, obtenerPago) {
  return {
    validarFirmaWebhook: () => ({ valida: true, motivo: "prueba" }),
    async obtenerPago(id) {
      registro.push(`obtenerPago:${id}`);
      return obtenerPago(id);
    },
  };
}

async function conRuta(deps, fn) {
  const app = express();
  app.use(express.json());
  app.post("/mercadopago", receptorMercadoPago(deps));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const url = `http://127.0.0.1:${server.address().port}/mercadopago`;
  const avisar = (id) =>
    fetch(`${url}?type=payment&data.id=${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "payment", data: { id } }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    await fn(avisar);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("webhook: un pago que Mercado Pago no conoce se contesta 200 sin pedir conexión al pool", silenciado(async () => {
  const registro = [];
  const db = poolFalso(registro);
  const mp = mpFalso(registro, () => {
    throw Object.assign(new Error("no existe"), { status: 404 });
  });

  await conRuta({ db, mp, aplicar: async () => assert.fail("no se aplica nada") }, async (avisar) => {
    const r = await avisar("123456");
    assert.equal(r.status, 200);
    assert.equal(r.body.ignorada, true);
  });

  assert.equal(db.conexiones, 0);
}));

test("webhook: Mercado Pago caído contesta 500 (para que reintente) y tampoco toma conexión", silenciado(async () => {
  const registro = [];
  const db = poolFalso(registro);
  const mp = mpFalso(registro, () => {
    throw new Error("No se pudo conectar con Mercado Pago (TimeoutError)");
  });

  await conRuta({ db, mp, aplicar: async () => assert.fail("no se aplica nada") }, async (avisar) => {
    assert.equal((await avisar("123456")).status, 500);
  });

  assert.equal(db.conexiones, 0);
}));

test("webhook: primero el GET a Mercado Pago, después la conexión, y se devuelve siempre", silenciado(async () => {
  const registro = [];
  const db = poolFalso(registro);
  const pago = { id: "123456", status: "approved", externalReference: "42" };
  const mp = mpFalso(registro, () => pago);
  const aplicados = [];

  await conRuta(
    { db, mp, aplicar: async (_client, p) => { aplicados.push(p); registro.push("aplicar"); return { ok: true, accion: "transicion" }; } },
    async (avisar) => {
      const r = await avisar("123456");
      assert.equal(r.status, 200);
      assert.equal(r.body.accion, "transicion");
    }
  );

  assert.deepEqual(registro, ["obtenerPago:123456", "connect", "aplicar", "release"]);
  // Lo que se aplica es lo que contestó Mercado Pago, no el cuerpo del aviso.
  assert.equal(aplicados[0], pago);
}));

/* =========================
   El transporte hacia la API
   ========================= */

async function conMpReal(entorno, fetchFalso, fn) {
  const previo = { fetch: globalThis.fetch, token: process.env.MP_ACCESS_TOKEN, timeout: process.env.MP_TIMEOUT_MS };
  globalThis.fetch = fetchFalso;
  process.env.MP_ACCESS_TOKEN = "APP_USR-token-de-prueba";
  if (entorno.MP_TIMEOUT_MS !== undefined) process.env.MP_TIMEOUT_MS = entorno.MP_TIMEOUT_MS;
  try {
    await fn();
  } finally {
    globalThis.fetch = previo.fetch;
    process.env.MP_ACCESS_TOKEN = previo.token ?? "";
    if (previo.timeout === undefined) delete process.env.MP_TIMEOUT_MS;
    else process.env.MP_TIMEOUT_MS = previo.timeout;
  }
}

test("un Mercado Pago que nunca contesta se corta a los MP_TIMEOUT_MS", async () => {
  // Como un fetch de verdad: solo termina si lo aborta la señal.
  const colgado = (_url, opciones) =>
    new Promise((_resolve, reject) => {
      opciones?.signal?.addEventListener("abort", () => reject(opciones.signal.reason));
    });

  await conMpReal({ MP_TIMEOUT_MS: "50" }, colgado, async () => {
    let guardia;
    const limite = new Promise((_r, reject) => {
      guardia = setTimeout(() => reject(new Error("obtenerPago no cortó: sigue esperando a Mercado Pago")), 2000);
    });

    try {
      await assert.rejects(
        Promise.race([mercadopago.obtenerPago("123456"), limite]),
        /No se pudo conectar con Mercado Pago/
      );
    } finally {
      clearTimeout(guardia);
    }
  });
});

test("en modo real, un id de pago que no es numérico no sale a la red", async () => {
  let llamadas = 0;
  const espia = async () => {
    llamadas += 1;
    return new Response("{}", { status: 200 });
  };

  await conMpReal({}, espia, async () => {
    for (const id of ["abc", "123/../../v1/users/me", "1 OR 1=1", ""]) {
      await assert.rejects(mercadopago.obtenerPago(id), (e) => e.status === 404);
    }
  });

  assert.equal(llamadas, 0);
});
