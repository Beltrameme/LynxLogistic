// Historial Operativo (legacy.envios_estado_historial) — tests de
// integración real contra Postgres (ver "LYNX — Historial Operativo"):
// el trigger, la idempotencia (incluyendo NULL), y la separación
// explícita poller vs historical_reconciliation en el repository.
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const historialRepo = require("../legacy/lightdata/enviosEstadoHistorial.repository");

let dbAvailable = true;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  if (!dbAvailable) return;
  await pool.end();
});

let uniqueIdCounter = 0;
function uniqueId() {
  uniqueIdCounter += 1;
  return 999_800_000 + Date.now() % 100000 + uniqueIdCounter;
}

async function cleanup(id) {
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = $1", [id]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]);
}

async function historyRows(id) {
  const { rows } = await pool.query(
    "SELECT estado, estado_ml, fecha_estado, source FROM legacy.envios_estado_historial WHERE lightdata_id = $1 ORDER BY observed_at",
    [id]
  );
  return rows;
}

test("trigger - INSERT genera la primera fila de historial, UPDATE con cambio real genera otra", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
      [id, `TEST-HIST-${id}`]
    );
    await pool.query(`UPDATE legacy.envios SET estado = 'reprogramado por meli', fecha_estado = '2026-10-02 23:09:00' WHERE lightdata_id = $1`, [id]);

    const rows = await historyRows(id);
    assert.equal(rows.length, 2, "una fila por el INSERT, una por el UPDATE con cambio real");
    assert.equal(rows[0].estado, "Nadie");
    assert.equal(rows[1].estado, "reprogramado por meli");
    assert.equal(rows[0].source, "poller");
    assert.equal(rows[1].source, "poller");
  } finally {
    await cleanup(id);
  }
});

test("trigger - un UPDATE que repite exactamente los mismos valores (retry) NO genera una fila nueva", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Entregado','2026-10-02 15:00:00','MercadoLibre')`,
      [id, `TEST-HIST-${id}`]
    );
    await pool.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-10-02 15:00:00' WHERE lightdata_id = $1`, [id]);
    await pool.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-10-02 15:00:00' WHERE lightdata_id = $1`, [id]);

    const rows = await historyRows(id);
    assert.equal(rows.length, 1, "retries idénticos no deben duplicar la fila (idempotencia)");
  } finally {
    await cleanup(id);
  }
});

test("trigger - un UPDATE que no toca estado/estado_ml/fecha_estado NO genera ninguna fila nueva", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, cadete, origen)
       VALUES ($1,$2,'Entregado','2026-10-02 15:00:00','cadete_a','MercadoLibre')`,
      [id, `TEST-HIST-${id}`]
    );
    await pool.query(`UPDATE legacy.envios SET cadete = 'cadete_b' WHERE lightdata_id = $1`, [id]);

    const rows = await historyRows(id);
    assert.equal(rows.length, 1, "solo la fila del INSERT — cambiar 'cadete' no es una transición operativa");
  } finally {
    await cleanup(id);
  }
});

// Idempotencia con NULL (ver punto 2.3 de la aprobación): estado_ml NULL
// es el caso real más común (TN/Directo nunca lo llenan) — dos
// observaciones idénticas con estado_ml NULL NO deben generar dos filas,
// aunque en SQL "NULL = NULL" normalmente sea falso para un UNIQUE
// constraint plano. El índice único usa COALESCE(..., '') para esto.
test("trigger - idempotencia se mantiene cuando estado_ml es NULL (dos observaciones idénticas, no dos filas)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, estado_ml, fecha_estado, origen)
       VALUES ($1,$2,'Retirado',NULL,'2026-10-05 09:40:00','TN')`,
      [id, `TEST-HIST-${id}`]
    );
    // UPDATE "no-op" con los mismos valores exactos, estado_ml NULL incluido.
    await pool.query(`UPDATE legacy.envios SET estado = 'Retirado', estado_ml = NULL, fecha_estado = '2026-10-05 09:40:00' WHERE lightdata_id = $1`, [id]);

    const rows = await historyRows(id);
    assert.equal(rows.length, 1, "NULL no debe romper la idempotencia — mismo hecho, una sola fila");
  } finally {
    await cleanup(id);
  }
});

// Separación explícita poller vs historical_reconciliation (ver punto
// 2.2 de la aprobación): el repository debe filtrar en el WHERE, no
// depender de que el Snapshot ya exista.
test("repository - fetchPollerHistoryByLightdataIds NUNCA devuelve filas source='historical_reconciliation'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
      [id, `TEST-HIST-${id}`]
    );
    // Simula lo que haría el job de reconciliación histórica: SET LOCAL
    // dentro de su propia transacción + un UPDATE con un cambio real.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('lynx.sync_source', 'historical_reconciliation', true)");
      await client.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-10-09 12:00:00' WHERE lightdata_id = $1`, [id]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const allRows = await historyRows(id);
    assert.equal(allRows.length, 2, "ambas filas existen en la tabla (es auditoría real, no se descarta nada)");
    assert.equal(allRows[0].source, "poller");
    assert.equal(allRows[1].source, "historical_reconciliation");

    const byId = await historialRepo.fetchPollerHistoryByLightdataIds([id]);
    const pollerOnly = byId.get(String(id)) || [];
    assert.equal(pollerOnly.length, 1, "fetchPollerHistoryByLightdataIds solo debe devolver la fila 'poller'");
    assert.equal(pollerOnly[0].estado, "Nadie");
  } finally {
    await cleanup(id);
  }
});

test("repository - fetchPollerHistoryByLightdataIds con lista vacía o sin historial devuelve un Map vacío", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const empty = await historialRepo.fetchPollerHistoryByLightdataIds([]);
  assert.equal(empty.size, 0);

  const noHistory = await historialRepo.fetchPollerHistoryByLightdataIds([123456789]);
  assert.equal(noHistory.size, 0);
});

// FIX DEL BUG GUC (ver "LYNX — auditoría ON CONFLICT envios_estado_
// historial", 2026-10-07, aprobado e implementado): legacy.fn_envios_
// estado_historial() usaba
//   COALESCE(current_setting('lynx.sync_source', true), 'poller')
// asumiendo que una conexión que nunca usó 'lynx.sync_source' da NULL.
// Cierto para una conexión nueva -- pero una vez que CUALQUIER
// transacción en esa misma conexión física hizo
// set_config('lynx.sync_source', <valor>, true) y después COMMIT,
// current_setting(..., true) deja de devolver NULL: devuelve '' (string
// vacío) para el resto de la vida de esa conexión física (RESET tampoco
// lo revierte). COALESCE('', 'poller') es '' (COALESCE solo sustituye
// NULL, nunca ''), así que cualquier escritura posterior en esa misma
// conexión que dispara el trigger SIN volver a llamar set_config
// explícitamente intentaba insertar source='' -- CHECK
// (envios_estado_historial_source_check) la rechazaba con 23514,
// abortando la transacción COMPLETA del caller, no solo la fila de
// historial.
//
// Esto importaba en producción porque server/config/database.js (pool
// compartido, max:20) es el mismo pool que usa el poller de Lightdata
// (que SIEMPRE hace set_config antes de escribir, protegido -- ver
// lightdataPollerService.js:55) y estos otros endpoints reales que
// NUNCA lo hacían: POST /envios/:tracking/accept, POST /envios/
// tradicional (legacy/delivery.js), POST /v1/utils/api/envios, POST
// /v1/utils/cargar-excel (legacy/utils.js), y el "viejo collector" POST
// /v1/lightdata/sync (lightdata.service.js -> syncBatch ->
// repo.upsertBatch, sigue activo en paralelo como fallback/transición --
// ver index.js). Fix aplicado (server/config/database.js +
// server/migration): COALESCE(NULLIF(current_setting(...), ''),
// 'poller') -- normaliza '' a NULL ANTES del COALESCE, así NULL y ''
// caen al mismo default seguro. Casos A-G de la matriz pedida en la
// aprobación, todos deben PASAR ahora.
test("FIX GUC - A: conexión nueva sin GUC tocado -> INSERT funciona, source=poller", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    await pool.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
      [id, `TEST-FIX-A-${id}`]
    );
    const rows = await historyRows(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, "poller");
  } finally {
    await cleanup(id);
  }
});

test("FIX GUC - B: conexión usada antes para historical_reconciliation (GUC queda '') -> INSERT posterior SIN set_config ya NO falla, source=poller", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('lynx.sync_source', 'historical_reconciliation', true)");
    await client.query("COMMIT");

    const poisoned = await client.query("SELECT current_setting('lynx.sync_source', true) AS v");
    assert.equal(poisoned.rows[0].v, "", "la conexión debe quedar en '' tras el COMMIT -- precondición del caso B");

    // El bug real: este INSERT NO vuelve a llamar set_config -- antes del
    // fix, esto tiraba 23514. Ahora debe funcionar y caer en 'poller'.
    await client.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
      [id, `TEST-FIX-B-${id}`]
    );
    const rows = await historyRows(id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, "poller", "GUC '' debe normalizarse a 'poller', no propagarse como string vacío");
  } finally {
    await client.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = $1", [id]).catch(() => {});
    await client.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]).catch(() => {});
    client.release();
  }
});

test("FIX GUC - C/D: set_config explícito sigue respetado (poller y historical_reconciliation)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('lynx.sync_source', 'poller', true)");
    await client.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
      [id, `TEST-FIX-CD-${id}`]
    );
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('lynx.sync_source', 'historical_reconciliation', true)");
    await client.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-10-09 12:00:00' WHERE lightdata_id = $1`, [id]);
    await client.query("COMMIT");

    const rows = await historyRows(id);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].source, "poller", "C: set_config('poller') explícito -> poller");
    assert.equal(rows[1].source, "historical_reconciliation", "D: set_config('historical_reconciliation') explícito -> historical_reconciliation");
  } finally {
    await client.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = $1", [id]).catch(() => {});
    await client.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]).catch(() => {});
    client.release();
  }
});

test("FIX GUC - E: un valor NO vacío pero inválido NO se convierte silenciosamente a poller -- sigue rechazado por el CHECK", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('lynx.sync_source', 'foo', true)");
    await assert.rejects(
      () =>
        client.query(
          `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
           VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
          [id, `TEST-FIX-E-${id}`]
        ),
      (err) => {
        assert.equal(err.code, "23514");
        assert.equal(err.constraint, "envios_estado_historial_source_check");
        return true;
      },
      "'foo' no es '' ni NULL -- el fix NO debe blanquearlo a 'poller', debe seguir siendo inválido"
    );
    await client.query("ROLLBACK");
  } finally {
    await client.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = $1", [id]).catch(() => {});
    await client.query("DELETE FROM legacy.envios WHERE lightdata_id = $1", [id]).catch(() => {});
    client.release();
  }
});

test("FIX GUC - F/G: reutilización de la misma conexión en una secuencia realista (poller -> historical_reconciliation -> GUC envenenado -> poller) sin contaminación cruzada, INSERT y UPDATE", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const idA = uniqueId();
  const idB = uniqueId();
  const client = await pool.connect();
  try {
    // 1) Operación normal de poller (INSERT) sobre un envío A.
    await client.query("BEGIN");
    await client.query("SELECT set_config('lynx.sync_source', 'poller', true)");
    await client.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
      [idA, `TEST-FIX-FG-A-${idA}`]
    );
    await client.query("COMMIT");

    // 2) Reconciliación histórica (UPDATE) sobre el MISMO envío A, misma conexión.
    await client.query("BEGIN");
    await client.query("SELECT set_config('lynx.sync_source', 'historical_reconciliation', true)");
    await client.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-10-09 12:00:00' WHERE lightdata_id = $1`, [idA]);
    await client.query("COMMIT");

    // 3) Un envío B distinto, SIN set_config (simula uno de los 4 endpoints
    // vulnerables) -- la conexión ya quedó en '' tras el paso 2. Antes del
    // fix esto fallaba; ahora debe caer en 'poller', sin heredar
    // 'historical_reconciliation' del paso anterior (esa es la
    // "contaminación cruzada" que F pide descartar).
    await client.query(
      `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
       VALUES ($1,$2,'Nadie','2026-10-05 09:00:00','MercadoLibre')`,
      [idB, `TEST-FIX-FG-B-${idB}`]
    );
    await client.query(`UPDATE legacy.envios SET estado = 'En camino', fecha_estado = '2026-10-05 10:00:00' WHERE lightdata_id = $1`, [idB]);

    const rowsA = await historyRows(idA);
    const rowsB = await historyRows(idB);
    assert.deepEqual(rowsA.map((r) => r.source), ["poller", "historical_reconciliation"], "envío A conserva su propia secuencia sin alteración");
    assert.deepEqual(rowsB.map((r) => r.source), ["poller", "poller"], "envío B (INSERT + UPDATE sin set_config) cae en 'poller', no en 'historical_reconciliation' heredado");
  } finally {
    await client.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = ANY($1::bigint[])", [[idA, idB]]).catch(() => {});
    await client.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [[idA, idB]]).catch(() => {});
    client.release();
  }
});

// fetchFullHistoryByLightdataId (ver "LYNX — FASE 2: Delivery Detail +
// History"): a diferencia de fetchPollerHistoryByLightdataIds, es la
// función que usa el endpoint de UI GET /v1/envios-legacy/:id/history —
// NUNCA debe filtrar por source, tiene que devolver TODAS las fuentes
// reales existentes.
test("repository - fetchFullHistoryByLightdataId devuelve TODAS las fuentes, sin filtrar por source", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    // set_config('poller') explícito antes de CUALQUIER escritura propia de
    // este test -- ver test "BUG DEMOSTRADO" más abajo: si una conexión del
    // pool ya fue "envenenada" por otro test que usó
    // 'historical_reconciliation', un INSERT/UPDATE sin set_config explícito
    // puede fallar (23514) sin que tenga nada que ver con lo que este test
    // quiere probar. Mismo patrón defensivo que ya usa runSync() en
    // producción (lightdataPollerService.js:55) -- nunca confía en el
    // default implícito de la conexión.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('lynx.sync_source', 'poller', true)");
      await client.query(
        `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, fecha_estado, origen)
         VALUES ($1,$2,'Nadie','2026-10-02 16:50:00','MercadoLibre')`,
        [id, `TEST-HIST-${id}`]
      );
      await client.query("COMMIT");

      await client.query("BEGIN");
      await client.query("SELECT set_config('lynx.sync_source', 'historical_reconciliation', true)");
      await client.query(`UPDATE legacy.envios SET estado = 'Entregado', fecha_estado = '2026-10-09 12:00:00' WHERE lightdata_id = $1`, [id]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const full = await historialRepo.fetchFullHistoryByLightdataId(id);
    assert.equal(full.length, 2, "debe incluir la fila poller Y la fila historical_reconciliation");
    assert.deepEqual(full.map((r) => r.source), ["poller", "historical_reconciliation"]);
    assert.deepEqual(full.map((r) => r.estado), ["Nadie", "Entregado"]);
    // Solo los campos reales documentados para la UI -- sin origen ni id
    // interno, nada que no exista realmente en la tabla.
    for (const row of full) {
      assert.deepEqual(Object.keys(row).sort(), ["estado", "estado_ml", "fecha_estado", "observed_at", "source"].sort());
    }
  } finally {
    await cleanup(id);
  }
});

test("repository - fetchFullHistoryByLightdataId con id inexistente o inválido devuelve []", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  assert.deepEqual(await historialRepo.fetchFullHistoryByLightdataId(123456789), []);
  assert.deepEqual(await historialRepo.fetchFullHistoryByLightdataId("no-numerico"), []);
  assert.deepEqual(await historialRepo.fetchFullHistoryByLightdataId(-5), []);
});

// Análisis del ON CONFLICT (lightdata_id, COALESCE(estado,''),
// COALESCE(estado_ml,''), COALESCE(fecha_estado,'')) pedido explícitamente
// en la autorización de FASE 2: demuestra, con datos reales locales (no
// hipotético), que SÍ existe un escenario donde dos transiciones
// legítimas y materialmente distintas (distinto observed_at, separadas
// por una transición intermedia real) colisionan y la segunda ocurrencia
// se pierde en silencio -- porque observed_at NO forma parte del índice
// único, y fecha_estado es el campo crudo de Lightdata (precisión de
// minuto, ver parseFechaEstado) que puede repetirse textualmente si el
// delivery vuelve a un estado anterior sin que ese campo cambie.
// IMPORTANTE: esto demuestra que el ESCENARIO es posible dado el diseño
// actual del índice -- no que haya ocurrido en producción (eso requeriría
// acceso de escritura/logging que hoy no existe). No se modifica el
// índice: el usuario pidió explícitamente no tocarlo salvo bug
// demostrado, y la pérdida silenciosa de una fila no es, por sí sola,
// una corrupción de legacy.envios ni afecta ninguna decisión de Elite
// (que lee fecha_estado/estado en vivo de legacy.envios, no de esta
// tabla, para el día corriente -- ver operationalCloseResolver.js).
test("ON CONFLICT - una transición real que vuelve a un (estado, estado_ml, fecha_estado) ya visto antes se pierde en silencio", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");
  const id = uniqueId();
  try {
    // set_config('poller') explícito en cada paso -- mismo motivo que en el
    // test anterior: aísla esta demostración del bug de GUC "envenenado"
    // (ver test "BUG DEMOSTRADO" más abajo), que es un bug DISTINTO y no
    // debe confundirse con el fenómeno de ON CONFLICT que este test
    // demuestra.
    const client = await pool.connect();
    try {
      // t0: estado real "Nadie" a las 16:50 -> fila 1.
      await client.query("BEGIN");
      await client.query("SELECT set_config('lynx.sync_source', 'poller', true)");
      await client.query(
        `INSERT INTO legacy.envios (lightdata_id, numero_tracking, estado, estado_ml, fecha_estado, origen)
         VALUES ($1,$2,'Nadie',NULL,'2026-10-02 16:50:00','MercadoLibre')`,
        [id, `TEST-HIST-${id}`]
      );
      await client.query("COMMIT");

      // t1: cambia a "En camino" (reintento del chofer) -> fila 2, distinta
      // de la 1 (estado distinto), se inserta sin problema.
      await client.query("BEGIN");
      await client.query("SELECT set_config('lynx.sync_source', 'poller', true)");
      await client.query(`UPDATE legacy.envios SET estado = 'En camino', fecha_estado = '2026-10-02 18:00:00' WHERE lightdata_id = $1`, [id]);
      await client.query("COMMIT");

      // t2: vuelve a "Nadie" -- un hecho operativo real y distinto del de
      // t0 (otra visita fallida, horas después) -- pero Lightdata reporta
      // exactamente el mismo fecha_estado crudo que en t0 ('16:50:00'; esto
      // es plausible porque fecha_estado no es el reloj de Lynx, es un
      // campo de texto que la fuente externa puede no actualizar en cada
      // sync). El trigger SÍ dispara el INSERT (OLD.estado='En camino' IS
      // DISTINCT FROM NEW.estado='Nadie'), pero el ON CONFLICT lo descarta
      // porque coincide exactamente con la fila 1.
      await client.query("BEGIN");
      await client.query("SELECT set_config('lynx.sync_source', 'poller', true)");
      await client.query(`UPDATE legacy.envios SET estado = 'Nadie', fecha_estado = '2026-10-02 16:50:00' WHERE lightdata_id = $1`, [id]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const rows = await historyRows(id);
    assert.equal(rows.length, 2, "la 2da 'Nadie' (t2) NO generó una 3ra fila -- colisionó con la de t0 y se perdió");
    assert.deepEqual(rows.map((r) => r.estado), ["Nadie", "En camino"]);

    // Confirma que legacy.envios (la fuente en vivo) SÍ refleja el hecho
    // real de t2 -- lo único que se perdió es el RASTRO en el historial,
    // no el estado operativo actual.
    const envioActual = await pool.query("SELECT estado, fecha_estado FROM legacy.envios WHERE lightdata_id = $1", [id]);
    assert.equal(envioActual.rows[0].estado, "Nadie");
  } finally {
    await cleanup(id);
  }
});
