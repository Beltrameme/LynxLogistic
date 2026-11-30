// Tests de integración de la sincronización Lightdata contra una DB
// Postgres real (usa server/config/database.js -> pool, con las
// credenciales de server/.env). Si no hay DB disponible, la suite entera
// se saltea en vez de fallar, para no romper entornos sin Postgres local.
//
// Los payloads usan el CONTRATO EXTERNO (camelCase, lightdata.mapper.js),
// no las columnas internas de legacy.envios — así estos tests también
// verifican que el mapping esté enchufado correctamente en el service.
//
// Esta integración es de SNAPSHOT (no PATCH parcial): cada delivery debe
// traer todos los campos requeridos (ver mapper.REQUIRED_FIELDS), aunque
// su valor sea null/"". `fullSnapshot()` arma un snapshot 100% válido a
// partir de esa lista, para no hardcodear los ~31 campos en cada test.
//
// Usa un rango de lightdataId reservado para tests (800000000+) y limpia
// sus propias filas al terminar, tanto en legacy.envios como en
// legacy.lightdata_sync_runs.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const service = require("../legacy/lightdata/lightdata.service");
const repo = require("../legacy/lightdata/lightdata.repository");
const mapper = require("../legacy/lightdata/lightdata.mapper");

const TEST_ID_MIN = 800000000;
const TEST_ID_MAX = 800001000;

let dbAvailable = true;
const createdRunIds = [];

// Arma un snapshot completo y válido: todos los campos requeridos con un
// valor dummy no nulo, más lightdataId y cualquier override puntual que
// necesite el test (p.ej. tracking, status, accountName...).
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
  }
});

test.after(async () => {
  if (!dbAvailable) return;
  // Cinturón y tiradores: borra por rango de id de test Y por los
  // sync runs que efectivamente creó esta suite (no un DELETE global,
  // para no pisar historial real de auditoría en una DB compartida).
  // legacy.envios_estado_historial primero: TEST_ID_MIN/MAX es un rango
  // FIJO reusado en cada corrida, y esa tabla no tiene cascada de borrado
  // desde legacy.envios (ver "LYNX — Historial Operativo", revisión
  // conceptual post-implementación) -- limpiar acá es responsabilidad de
  // este fixture.
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id BETWEEN $1 AND $2", [
    TEST_ID_MIN,
    TEST_ID_MAX,
  ]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id BETWEEN $1 AND $2", [
    TEST_ID_MIN,
    TEST_ID_MAX,
  ]);
  if (createdRunIds.length > 0) {
    await pool.query("DELETE FROM legacy.lightdata_sync_runs WHERE id = ANY($1::int[])", [
      createdRunIds,
    ]);
  }
  // Sin esto, el pool queda con clientes idle (idleTimeoutMillis=30s en
  // config/database.js) y el proceso de test tarda ~30s de más en salir.
  await pool.end();
});

async function cleanupIds(ids) {
  if (!ids.length) return;
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [ids]);
}

// Igual que service.syncBatch, pero registra el runId generado para poder
// borrarlo de legacy.lightdata_sync_runs al final de la suite.
async function syncAndTrack(body) {
  const result = await service.syncBatch(body);
  createdRunIds.push(result.runId);
  return result;
}

test("syncBatch - snapshot completo válido -> INSERT", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 1;
  try {
    const result = await syncAndTrack({
      deliveries: [fullSnapshot(id, { tracking: "TRK-A", status: "Pendiente" })],
    });

    assert.equal(result.received, 1);
    assert.equal(result.inserted, 1);
    assert.equal(result.updated, 0);
    assert.equal(result.unchanged, 0);

    const { rows } = await pool.query(
      "SELECT numero_tracking, estado FROM legacy.envios WHERE lightdata_id = $1",
      [id]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].numero_tracking, "TRK-A");
    assert.equal(rows[0].estado, "Pendiente");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - accountName se persiste en nombre_cuenta", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 50;
  try {
    await syncAndTrack({
      deliveries: [fullSnapshot(id, { accountName: "Cuenta Lynx" })],
    });

    const { rows } = await pool.query("SELECT nombre_cuenta FROM legacy.envios WHERE lightdata_id = $1", [
      id,
    ]);
    assert.equal(rows[0].nombre_cuenta, "Cuenta Lynx");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - mlStatus se persiste en estado_ml", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 51;
  try {
    await syncAndTrack({
      deliveries: [fullSnapshot(id, { mlStatus: "delivered" })],
    });

    const { rows } = await pool.query("SELECT estado_ml FROM legacy.envios WHERE lightdata_id = $1", [
      id,
    ]);
    assert.equal(rows[0].estado_ml, "delivered");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - mismo lightdataId y mismos datos otra vez -> no duplica, unchanged", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 2;
  const payload = { deliveries: [fullSnapshot(id, { tracking: "TRK-B", status: "Pendiente" })] };

  try {
    const first = await syncAndTrack(payload);
    assert.equal(first.inserted, 1);

    const second = await syncAndTrack(payload);
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, 1);

    const { rows } = await pool.query("SELECT COUNT(*)::int AS c FROM legacy.envios WHERE lightdata_id = $1", [
      id,
    ]);
    assert.equal(rows[0].c, 1, "no debería haber duplicados para el mismo lightdataId");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - segundo sync completo con status/statusDate distintos -> UPDATE", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 3;

  try {
    await syncAndTrack({
      deliveries: [fullSnapshot(id, { tracking: "TRK-C", status: "Pendiente" })],
    });

    const result = await syncAndTrack({
      deliveries: [
        fullSnapshot(id, {
          tracking: "TRK-C",
          status: "Entregado",
          statusDate: "2026-08-25",
          driver: "Juan",
        }),
      ],
    });

    assert.equal(result.inserted, 0);
    assert.equal(result.updated, 1);
    assert.equal(result.unchanged, 0);

    const { rows } = await pool.query(
      "SELECT estado, fecha_estado, cadete FROM legacy.envios WHERE lightdata_id = $1",
      [id]
    );
    assert.equal(rows[0].estado, "Entregado");
    assert.equal(rows[0].fecha_estado, "2026-08-25");
    assert.equal(rows[0].cadete, "Juan");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - campo requerido presente con null (nullable) -> válido, se persiste NULL", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 52;
  try {
    const result = await syncAndTrack({
      deliveries: [fullSnapshot(id, { driver: null, statusDate: "" })],
    });

    assert.equal(result.inserted, 1);

    const { rows } = await pool.query(
      "SELECT cadete, fecha_estado FROM legacy.envios WHERE lightdata_id = $1",
      [id]
    );
    assert.equal(rows[0].cadete, null);
    // Postgres/pg no distingue "" vs NULL para TEXT en la lectura si se
    // guardó tal cual: acá lo importante es que NO haya rechazado el batch.
    assert.equal(rows[0].fecha_estado, "");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - payload parcial (falta un campo requerido) nunca borra datos anteriores", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 53;
  try {
    // 1) snapshot completo con driver seteado
    await syncAndTrack({
      deliveries: [fullSnapshot(id, { tracking: "TRK-PARTIAL", driver: "Juan" })],
    });

    // 2) "payload parcial": alguien manda el delivery sin 'driver' (como
    //    si fuera un PATCH). Debe RECHAZARSE, no aplicarse con driver=NULL.
    const partial = fullSnapshot(id, { tracking: "TRK-PARTIAL", status: "Entregado" });
    delete partial.driver;

    await assert.rejects(
      () => service.syncBatch({ deliveries: [partial] }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.match(err.details[0].error, /driver/);
        return true;
      }
    );

    // 3) el dato previo sigue intacto: el rechazo no tocó la fila.
    const { rows } = await pool.query(
      "SELECT cadete, estado FROM legacy.envios WHERE lightdata_id = $1",
      [id]
    );
    assert.equal(rows[0].cadete, "Juan", "un payload parcial rechazado no debe borrar 'cadete'");
    assert.equal(rows[0].estado, "val-status", "tampoco debe haber aplicado el resto del payload parcial");
  } finally {
    await cleanupIds([id]);
  }
});

test("syncBatch - deliveries no es array -> ValidationError 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  await assert.rejects(
    () => service.syncBatch({ deliveries: "no-soy-un-array" }),
    (err) => {
      assert.equal(err.statusCode, 400);
      return true;
    }
  );
});

test("syncBatch - falta lightdataId en una fila -> ValidationError 400 con detalle", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  await assert.rejects(
    () => service.syncBatch({ deliveries: [fullSnapshot(undefined)] }),
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.ok(Array.isArray(err.details));
      assert.equal(err.details[0].index, 0);
      return true;
    }
  );
});

test("syncBatch - falta un campo requerido del snapshot -> ValidationError 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const item = fullSnapshot(TEST_ID_MIN + 54);
  delete item.mlSaleId;
  delete item.total;

  await assert.rejects(
    () => service.syncBatch({ deliveries: [item] }),
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.match(err.details[0].error, /mlSaleId/);
      assert.match(err.details[0].error, /total/);
      return true;
    }
  );
});

test("syncBatch - payload vacío -> ValidationError 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  await assert.rejects(() => service.syncBatch({ deliveries: [] }), (err) => {
    assert.equal(err.statusCode, 400);
    return true;
  });
});

test("syncBatch - campo desconocido (typo o nombre interno colado) -> ValidationError 400", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  await assert.rejects(
    () =>
      service.syncBatch({
        deliveries: [fullSnapshot(TEST_ID_MIN + 60, { numero_tracking: "colado" })],
      }),
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.match(err.details[0].error, /numero_tracking/);
      return true;
    }
  );

  await assert.rejects(
    () =>
      service.syncBatch({
        deliveries: [fullSnapshot(TEST_ID_MIN + 61, { packages: 3 })],
      }),
    (err) => {
      assert.equal(err.statusCode, 400);
      assert.match(err.details[0].error, /packages/);
      return true;
    }
  );
});

test("syncBatch - batch inválido no deja rastro en legacy.envios ni filas parciales", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const idValid = TEST_ID_MIN + 20;

  try {
    await assert.rejects(() =>
      service.syncBatch({
        deliveries: [
          fullSnapshot(idValid, { tracking: "TRK-VALID", status: "Pendiente" }),
          fullSnapshot(null, { tracking: "TRK-INVALID" }), // fila inválida en el mismo batch
        ],
      })
    );

    const { rows } = await pool.query("SELECT 1 FROM legacy.envios WHERE lightdata_id = $1", [idValid]);
    assert.equal(rows.length, 0, "un batch rechazado no debe insertar ni la fila válida que traía");
  } finally {
    await cleanupIds([idValid]);
  }
});

test("repository.upsertBatch - error SQL real dentro de la transacción -> ROLLBACK, sin filas persistidas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  // Bypasea la validación/mapper de la capa service a propósito, operando
  // directo sobre el modelo interno: un lightdata_id fuera de rango de
  // BIGINT hace que Postgres tire un error real de casteo al ejecutar el
  // UPSERT (INSERT...SELECT FROM UNNEST es un único statement, así que es
  // atómico: ni siquiera la fila válida del mismo batch se persiste).
  const idValid = TEST_ID_MIN + 30;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await assert.rejects(() =>
      repo.upsertBatch(client, [
        { lightdata_id: idValid, numero_tracking: "TRK-VALID", estado: "Pendiente" },
        { lightdata_id: "99999999999999999999999999", numero_tracking: "TRK-OVERFLOW" },
      ])
    );
    await client.query("ROLLBACK");

    const { rows } = await pool.query("SELECT 1 FROM legacy.envios WHERE lightdata_id = $1", [idValid]);
    assert.equal(rows.length, 0);
  } finally {
    client.release();
  }
});

test("getSyncStatus - refleja la última corrida exitosa", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 40;

  try {
    const result = await syncAndTrack({
      deliveries: [fullSnapshot(id, { tracking: "TRK-STATUS", status: "Pendiente" })],
    });

    const status = await service.getSyncStatus();
    assert.equal(status.status, "ok");
    assert.ok(status.lastSuccessfulSync);
    assert.equal(status.minutesSinceLastSync <= 1, true);
    // status.lastRun es la fila más reciente de TODA legacy.lightdata_sync_runs
    // (tabla compartida también por el poller automático, ver
    // lightdataPollerService.test.js) — node --test corre archivos de test
    // en paralelo, así que no se asume que esta corrida sea necesariamente
    // la última global. Se verifica el run que ESTA prueba generó,
    // consultado directo, en vez de status.lastRun.
    const { rows } = await pool.query("SELECT status FROM legacy.lightdata_sync_runs WHERE id = $1", [result.runId]);
    assert.equal(rows[0].status, "success");
  } finally {
    await cleanupIds([id]);
  }
});
