// Tests unitarios del cliente HTTP de Lightdata (contrato real,
// GET /externa/envios-colectados). fetch queda mockeado: ninguna prueba
// acá sale a internet ni necesita LIGHTDATA_API_TOKEN real.
const test = require("node:test");
const assert = require("node:assert/strict");
const client = require("../legacy/lightdata/lightdataClient");

const fakeResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

async function withFetch(impl, fn) {
  const original = global.fetch;
  global.fetch = impl;
  try {
    return await fn();
  } finally {
    global.fetch = original;
  }
}

async function withToken(token, fn) {
  const prev = process.env.LIGHTDATA_API_TOKEN;
  if (token === undefined) delete process.env.LIGHTDATA_API_TOKEN;
  else process.env.LIGHTDATA_API_TOKEN = token;
  try {
    return await fn();
  } finally {
    if (prev !== undefined) process.env.LIGHTDATA_API_TOKEN = prev;
    else delete process.env.LIGHTDATA_API_TOKEN;
  }
}

test("fetchEnviosColectados - sin LIGHTDATA_API_TOKEN no llega a llamar al proveedor", async () => {
  let called = false;
  await withToken(undefined, () =>
    withFetch(
      async () => {
        called = true;
        return fakeResponse(200, { success: true, data: [] });
      },
      () =>
        assert.rejects(
          () => client.fetchEnviosColectados({ fechaDesde: "2026-09-10 00:00:00", fechaHasta: "2026-09-10 23:59:59" }),
          /LIGHTDATA_API_TOKEN/
        )
    )
  );
  assert.equal(called, false);
});

test("fetchEnviosColectados - éxito con data=[] es una sincronización válida (no error)", async () => {
  const out = await withToken("t", () =>
    withFetch(
      async () => fakeResponse(200, { success: true, data: [] }),
      () => client.fetchEnviosColectados({ fechaDesde: "2026-09-10 00:00:00", fechaHasta: "2026-09-10 23:59:59" })
    )
  );
  assert.deepEqual(out, []);
});

test("fetchEnviosColectados - éxito con data poblada devuelve el array tal cual", async () => {
  const data = [{ idEnvio: 1 }, { idEnvio: 2 }];
  const out = await withToken("t", () =>
    withFetch(
      async () => fakeResponse(200, { success: true, data }),
      () => client.fetchEnviosColectados({ fechaDesde: "2026-09-10 00:00:00", fechaHasta: "2026-09-10 23:59:59" })
    )
  );
  assert.deepEqual(out, data);
});

test("fetchEnviosColectados - manda Authorization Bearer y los parámetros de fecha, nunca el token en la URL", async () => {
  let capturedUrl = null;
  let capturedHeaders = null;
  await withToken("secreto-123", () =>
    withFetch(
      async (url, opts) => {
        capturedUrl = String(url);
        capturedHeaders = opts.headers;
        return fakeResponse(200, { success: true, data: [] });
      },
      () => client.fetchEnviosColectados({ fechaDesde: "2026-09-10 00:00:00", fechaHasta: "2026-09-10 23:59:59" })
    )
  );
  assert.match(capturedUrl, /\/envios-colectados\?/);
  const params = new URLSearchParams(capturedUrl.split("?")[1]);
  assert.equal(params.get("fecha_desde"), "2026-09-10 00:00:00");
  assert.equal(params.get("fecha_hasta"), "2026-09-10 23:59:59");
  assert.equal(capturedHeaders.Authorization, "Bearer secreto-123");
  assert.doesNotMatch(capturedUrl, /secreto-123/);
});

test("fetchEnviosColectados - HTTP no 2xx es error", async () => {
  await withToken("t", () =>
    withFetch(
      async () => fakeResponse(500, { success: false }),
      () =>
        assert.rejects(
          () => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }),
          (err) => {
            assert.ok(err instanceof client.LightdataApiError);
            assert.match(err.message, /HTTP 500/);
            return true;
          }
        )
    )
  );
});

// 429 (ver documentación oficial de rate-limit de Lightdata y "LYNX —
// Validación integral pre-deploy"): el único status donde el cliente SÍ
// lee el body, para exponer retryAfterSeconds -- deliberadamente solo
// informativo (queda en el mensaje/propiedad del error, nunca dispara un
// retry automático acá).
test("fetchEnviosColectados - HTTP 429 lee el body y expone retryAfterSeconds en el error", async () => {
  await withToken("t", () =>
    withFetch(
      async () => fakeResponse(429, { success: false, message: "Limite excedido para la empresa. Maximo 10 requests por minuto", retryAfterSeconds: 30 }),
      () =>
        assert.rejects(
          () => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }),
          (err) => {
            assert.ok(err instanceof client.LightdataApiError);
            assert.equal(err.statusCode, 429);
            assert.equal(err.retryAfterSeconds, 30);
            assert.match(err.message, /HTTP 429/);
            assert.match(err.message, /retryAfterSeconds=30/);
            return true;
          }
        )
    )
  );
});

test("fetchEnviosColectados - HTTP 429 sin retryAfterSeconds en el body (o body no JSON) no rompe, retryAfterSeconds queda null", async () => {
  await withToken("t", () =>
    withFetch(
      async () => ({ ok: false, status: 429, json: async () => { throw new SyntaxError("body no JSON"); } }),
      () =>
        assert.rejects(
          () => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }),
          (err) => {
            assert.ok(err instanceof client.LightdataApiError);
            assert.equal(err.statusCode, 429);
            assert.equal(err.retryAfterSeconds, null);
            assert.match(err.message, /HTTP 429/);
            return true;
          }
        )
    )
  );
});

test("fetchEnviosColectados - JSON inválido es error", async () => {
  await withToken("t", () =>
    withFetch(
      async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } }),
      () => assert.rejects(() => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }), /JSON/)
    )
  );
});

test("fetchEnviosColectados - success=false es error", async () => {
  await withToken("t", () =>
    withFetch(
      async () => fakeResponse(200, { success: false, data: [] }),
      () => assert.rejects(() => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }), /success/)
    )
  );
});

test("fetchEnviosColectados - data ausente es error", async () => {
  await withToken("t", () =>
    withFetch(
      async () => fakeResponse(200, { success: true }),
      () => assert.rejects(() => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }), /data/)
    )
  );
});

test("fetchEnviosColectados - data que no es array es error", async () => {
  await withToken("t", () =>
    withFetch(
      async () => fakeResponse(200, { success: true, data: { idEnvio: 1 } }),
      () => assert.rejects(() => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }), /data/)
    )
  );
});

test("fetchEnviosColectados - timeout aborta la request y tira un error claro", async () => {
  await withToken("t", () =>
    withFetch(
      (url, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            const err = new Error("The operation was aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
      () =>
        assert.rejects(
          () => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y", timeoutMs: 20 }),
          (err) => {
            assert.ok(err instanceof client.LightdataApiError);
            assert.match(err.message, /Timeout/);
            return true;
          }
        )
    )
  );
});

test("fetchEnviosColectados - error de red (fetch rechaza) se traduce a LightdataApiError sin filtrar el token", async () => {
  await withToken("secreto-999", () =>
    withFetch(
      async () => {
        throw new Error("ECONNREFUSED");
      },
      () =>
        assert.rejects(
          () => client.fetchEnviosColectados({ fechaDesde: "x", fechaHasta: "y" }),
          (err) => {
            assert.ok(err instanceof client.LightdataApiError);
            assert.doesNotMatch(err.message, /secreto-999/);
            return true;
          }
        )
    )
  );
});
