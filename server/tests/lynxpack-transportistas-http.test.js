// El transporte HTTP hacia Andreani y Paq.ar: un transportista que no
// contesta se corta a los *_TIMEOUT_MS, y el error dice si hubo respuesta
// (`status`) o no (`sinRespuesta`). Para un alta no es lo mismo: un rechazo
// no entró; un corte pudo haber entrado igual.
//
// Contra un servidor HTTP local que hace de transportista: /colgado acepta
// el pedido y nunca contesta.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

async function conTransportista(fn) {
  const server = http.createServer((req, res) => {
    if (req.url.endsWith("/login")) {
      res.writeHead(200, { "x-authorization-token": "tok" });
      return res.end();
    }
    if (req.url.includes("/rechazo")) {
      res.writeHead(422, { "content-type": "application/json" });
      return res.end(JSON.stringify({ title: "Datos inválidos", error: "Bad", message: "falta algo" }));
    }
    // /colgado: se lee el pedido y no se contesta nunca.
    req.resume();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await fn(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

// Si el corte no existe, la promesa no termina nunca: la guardia la da por
// fallida a los 3 s en vez de colgar la suite.
async function terminaAntes(promesa) {
  let guardia;
  const limite = new Promise((_r, reject) => {
    guardia = setTimeout(() => reject(new Error("no cortó: sigue esperando al transportista")), 3000);
  });
  try {
    return await Promise.race([promesa, limite]);
  } finally {
    clearTimeout(guardia);
  }
}

async function conEntorno(valores, fn) {
  const previo = Object.fromEntries(Object.keys(valores).map((v) => [v, process.env[v]]));
  Object.assign(process.env, valores);
  try {
    return await fn();
  } finally {
    for (const [v, valor] of Object.entries(previo)) {
      if (valor === undefined) delete process.env[v];
      else process.env[v] = valor;
    }
  }
}

test("Andreani: sin respuesta corta a los ANDREANI_TIMEOUT_MS; un rechazo trae el código HTTP", () =>
  conTransportista((base) =>
    conEntorno({ ANDREANI_BASE_URL: base, ANDREANI_USER: "u", ANDREANI_PASSWORD: "p", ANDREANI_TIMEOUT_MS: "150" }, async () => {
      const client = require("../utils/andreani/client");
      client.invalidarToken();

      await assert.rejects(
        terminaAntes(client.request("/v2/ordenes-de-envio/colgado", { method: "POST", body: {} })),
        (e) => e.sinRespuesta === true && /No se pudo conectar con Andreani/.test(e.message)
      );

      await assert.rejects(
        terminaAntes(client.request("/v2/ordenes-de-envio/rechazo", { method: "POST", body: {} })),
        (e) => e.status === 422 && !e.sinRespuesta
      );
    })
  ));

test("Paq.ar: sin respuesta corta a los PAQAR_TIMEOUT_MS, también el GET con cuerpo; un rechazo trae el código HTTP", () =>
  conTransportista((base) =>
    conEntorno({ PAQAR_BASE_URL: `${base}/paqar/v1`, PAQAR_API_KEY: "k", PAQAR_AGREEMENT: "a", PAQAR_TIMEOUT_MS: "150" }, async () => {
      // BASE_URL se lee al cargar el módulo: se carga recién acá.
      const client = require("../utils/correo/paqar/client");

      await assert.rejects(
        terminaAntes(client.request("/orders/colgado", { method: "POST", body: {} })),
        (e) => e.sinRespuesta === true && /No se pudo conectar con Paq\.ar/.test(e.message)
      );

      await assert.rejects(
        terminaAntes(client.requestGetConCuerpo("/tracking/colgado", { body: [] })),
        (e) => e.sinRespuesta === true
      );

      await assert.rejects(
        terminaAntes(client.request("/orders/rechazo", { method: "POST", body: {} })),
        (e) => e.status === 422 && !e.sinRespuesta
      );

      await assert.rejects(
        terminaAntes(client.requestGetConCuerpo("/tracking/rechazo", { body: [] })),
        (e) => e.status === 422
      );
    })
  ));
