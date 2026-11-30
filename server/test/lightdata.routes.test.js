// Test de integración HTTP end-to-end: monta solo el router de Lightdata
// (no todo server/index.js, para no arrancar el poller ni el resto de
// rutas) y le pega con fetch real. Cubre la cadena completa
// Express -> middleware de token -> controller -> service -> repository -> DB.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

require("dotenv").config();
const { pool } = require("../config/database");
const lightdataRoutes = require("../legacy/lightdata/lightdata.routes");
const mapper = require("../legacy/lightdata/lightdata.mapper");

const TEST_ID = 800002001;
let dbAvailable = true;
let server;
let baseUrl;

// Esta integración es de snapshot completo, no de PATCH parcial (ver
// lightdata.mapper.js): arma un delivery con todos los campos requeridos.
function fullSnapshot(lightdataId, overrides = {}) {
  const base = { lightdataId };
  for (const field of mapper.REQUIRED_FIELDS) {
    base[field] = `val-${field}`;
  }
  return { ...base, ...overrides };
}

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }

  const app = express();
  app.use(express.json());
  app.use("/v1/lightdata", lightdataRoutes);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://localhost:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (dbAvailable) {
    // TEST_ID es fijo (determinístico, sin timestamp) -- reusado en cada
    // corrida. legacy.envios_estado_historial no tiene cascada de borrado
    // desde legacy.envios (ver "LYNX — Historial Operativo", revisión
    // conceptual post-implementación) -- limpiar acá es responsabilidad
    // de este fixture.
    await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = $1", [TEST_ID]);
    await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [TEST_ID]);
    await pool.end();
  }
});

async function postSync(body, token) {
  const res = await fetch(`${baseUrl}/v1/lightdata/sync`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test("POST /v1/lightdata/sync - sin token -> 401", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { status, json } = await postSync({ deliveries: [] });
  assert.equal(status, 401);
  assert.equal(json.ok, false);
});

test("POST /v1/lightdata/sync - token incorrecto -> 403", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { status } = await postSync({ deliveries: [] }, "token-incorrecto");
  assert.equal(status, 403);
});

test("POST /v1/lightdata/sync - payload inválido (falta lightdataId) -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { status, json } = await postSync(
    { deliveries: [{ tracking: "SIN-ID" }] },
    process.env.LIGHTDATA_SYNC_TOKEN
  );
  assert.equal(status, 400);
  assert.equal(json.ok, false);
});

test("POST /v1/lightdata/sync - falta un campo requerido del snapshot -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const item = fullSnapshot(TEST_ID);
  delete item.total;
  const { status, json } = await postSync({ deliveries: [item] }, process.env.LIGHTDATA_SYNC_TOKEN);
  assert.equal(status, 400);
  assert.equal(json.ok, false);
});

test("POST /v1/lightdata/sync - campo desconocido (nombre de columna interna) -> 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const { status, json } = await postSync(
    { deliveries: [{ lightdataId: TEST_ID, numero_tracking: "colado" }] },
    process.env.LIGHTDATA_SYNC_TOKEN
  );
  assert.equal(status, 400);
  assert.equal(json.ok, false);
});

test("POST /v1/lightdata/sync - batch válido con token correcto -> 200 e inserta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const { status, json } = await postSync(
    {
      deliveries: [
        fullSnapshot(TEST_ID, {
          tracking: "TRK-HTTP",
          status: "Pendiente",
          accountName: "Cuenta Lynx",
          mlStatus: "ready_to_ship",
        }),
      ],
    },
    process.env.LIGHTDATA_SYNC_TOKEN
  );

  assert.equal(status, 200);
  assert.equal(json.ok, true);
  assert.equal(json.inserted, 1);
  assert.equal(json.received, 1);

  const { rows } = await pool.query(
    "SELECT numero_tracking, estado, nombre_cuenta, estado_ml FROM legacy.envios WHERE lightdata_id = $1",
    [TEST_ID]
  );
  assert.equal(rows[0].numero_tracking, "TRK-HTTP");
  assert.equal(rows[0].estado, "Pendiente");
  assert.equal(rows[0].nombre_cuenta, "Cuenta Lynx");
  assert.equal(rows[0].estado_ml, "ready_to_ship");

  await pool.query("DELETE FROM legacy.lightdata_sync_runs WHERE id = $1", [json.runId]);
});

test("GET /v1/lightdata/status - responde con la forma esperada (sin auth, chequeo directo del router)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  // Sin JWT de ADMIN a mano en este entorno de test: solo verificamos que
  // la ruta exige autenticación (no puede quedar abierta), no el contenido.
  const res = await fetch(`${baseUrl}/v1/lightdata/status`);
  assert.equal(res.status, 401);
});
