// Tests de integración del poller automático de Lightdata contra una DB
// Postgres real (mismo patrón que lightdata.service.test.js: usa el pool de
// server/config/database.js, se saltea entera si no hay DB disponible).
// lightdataClient.fetchEnviosColectados queda mockeado a nivel de módulo:
// ninguna prueba acá sale a internet.
//
//   TEST_PG_HOST=db TEST_PG_USER=... TEST_PG_PASSWORD=... TEST_PG_DB=... node --test test/
// (o corriendo contra la DB que ya apunta server/.env, igual que las demás
// pruebas de este archivo hermano)

const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const { pool } = require("../config/database");
const lightdataClient = require("../legacy/lightdata/lightdataClient");
const service = require("../legacy/lightdata/lightdataPollerService");

const TEST_ID_MIN = 850000000;
const TEST_ID_MAX = 850001000;

let dbAvailable = true;
const createdRunIds = [];

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
  }
});

test.after(async () => {
  if (!dbAvailable) return;
  // TEST_ID_MIN/MAX es un rango FIJO (determinístico, sin timestamp) --
  // se reutiliza byte a byte en cada corrida. legacy.envios_estado_historial
  // no tiene cascada de borrado desde legacy.envios (ver "LYNX — Historial
  // Operativo", revisión conceptual post-implementación) -- limpiar acá
  // también, o una corrida futura hereda historial de una anterior.
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id BETWEEN $1 AND $2", [TEST_ID_MIN, TEST_ID_MAX]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id BETWEEN $1 AND $2", [TEST_ID_MIN, TEST_ID_MAX]);
  if (createdRunIds.length) {
    await pool.query("DELETE FROM legacy.lightdata_sync_runs WHERE id = ANY($1::int[])", [createdRunIds]);
  }
  await pool.end();
});

async function cleanupIds(ids) {
  if (!ids.length) return;
  await pool.query("DELETE FROM legacy.envios_estado_historial WHERE lightdata_id = ANY($1::bigint[])", [ids]);
  await pool.query("DELETE FROM legacy.envios WHERE lightdata_id = ANY($1::bigint[])", [ids]);
}

function withMockClient(data, fn) {
  const original = lightdataClient.fetchEnviosColectados;
  lightdataClient.fetchEnviosColectados = async () => {
    if (data instanceof Error) throw data;
    return data;
  };
  return Promise.resolve(fn()).finally(() => {
    lightdataClient.fetchEnviosColectados = original;
  });
}

async function runSyncAndTrack(data) {
  const result = await withMockClient(data, () =>
    service.runSync(pool, { fechaDesde: "2026-09-10 00:00:00", fechaHasta: "2026-09-10 23:59:59" })
  );
  createdRunIds.push(result.runId);
  return result;
}

function rawItem(idEnvio, overrides = {}) {
  return {
    idEmpresa: 1,
    idEnvio,
    shipment_id: `SH-${idEnvio}`,
    id_venta: `V-${idEnvio}`,
    origen: "MercadoLibre",
    metodo_envio: "flex",
    estado: "En camino",
    fecha_estado: "2026-09-10 10:00:00",
    cliente: "Tienda Test",
    destinatario: "Marisol Gonzalez",
    chofer_asignado: "Juan",
    fecha_colectado: "2026-09-10 09:00:00",
    fecha_envio: "2026-09-09 20:00:00",
    fecha_venta: "2026-09-09 18:00:00",
    telefono: "1122334455",
    email: "cliente@mail.com",
    direccion_entrega: {
      cp: "1706",
      ciudad: "Haedo",
      calle: "San Martín",
      localidad: "Haedo",
      numero: "1250",
      latitud: "-34.61",
      longitud: "-58.62",
    },
    comentarios: "obs",
    zona_costo: "Zona 2",
    costo_envio: "1500",
    bultos: "3",
    estado_ml: "shipped",
    subestado_ml: "in_hub",
    ...overrides,
  };
}

test("runSync - data=[] es una sincronización válida con todo en cero", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const result = await runSyncAndTrack([]);
  assert.equal(result.received, 0);
  assert.equal(result.inserted, 0);
  assert.equal(result.updated, 0);
  assert.equal(result.unchanged, 0);
  assert.equal(result.skipped, 0);

  const { rows } = await pool.query("SELECT status, rows_received FROM legacy.lightdata_sync_runs WHERE id = $1", [
    result.runId,
  ]);
  assert.equal(rows[0].status, "success");
  assert.equal(rows[0].rows_received, 0);
});

test("runSync - idEnvio nuevo -> INSERT", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 1;
  try {
    const result = await runSyncAndTrack([rawItem(id, { estado: "Pendiente" })]);
    assert.equal(result.inserted, 1);
    assert.equal(result.updated, 0);
    assert.equal(result.unchanged, 0);

    const { rows } = await pool.query(
      "SELECT estado, nombre_fantasia, numero_tracking, nombre_destinatario FROM legacy.envios WHERE lightdata_id = $1",
      [id]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].estado, "Pendiente");
    assert.equal(rows[0].nombre_fantasia, "Tienda Test");
    assert.equal(rows[0].numero_tracking, `SH-${id}`);
    assert.equal(rows[0].nombre_destinatario, "Marisol Gonzalez", "destinatario se persiste en nombre_destinatario, nunca se confunde con nombre_fantasia (Store)");
  } finally {
    await cleanupIds([id]);
  }
});

test("runSync - destinatario se completa en un UPDATE cuando Lightdata empieza a mandarlo para un envío existente", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 8;
  try {
    // Primer sync: simula el contrato viejo, sin destinatario.
    await runSyncAndTrack([rawItem(id, { destinatario: undefined })]);
    const before = await pool.query("SELECT nombre_destinatario FROM legacy.envios WHERE lightdata_id = $1", [id]);
    assert.equal(before.rows[0].nombre_destinatario, null);

    // Segundo sync: Lightdata ahora manda destinatario para ese mismo envío.
    const result = await runSyncAndTrack([rawItem(id, { destinatario: "Florencia Von Rentzell" })]);
    assert.equal(result.updated, 1);

    const after = await pool.query("SELECT nombre_destinatario, nombre_fantasia FROM legacy.envios WHERE lightdata_id = $1", [id]);
    assert.equal(after.rows[0].nombre_destinatario, "Florencia Von Rentzell");
    assert.equal(after.rows[0].nombre_fantasia, "Tienda Test", "nombre_fantasia (Store) no se toca por este cambio");
  } finally {
    await cleanupIds([id]);
  }
});

test("runSync - mismo idEnvio, mismos datos -> UNCHANGED, sin duplicar", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 2;
  const item = rawItem(id, { estado: "Pendiente" });
  try {
    const first = await runSyncAndTrack([item]);
    assert.equal(first.inserted, 1);

    const second = await runSyncAndTrack([item]);
    assert.equal(second.inserted, 0);
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, 1);

    const { rows } = await pool.query("SELECT COUNT(*)::int AS c FROM legacy.envios WHERE lightdata_id = $1", [id]);
    assert.equal(rows[0].c, 1, "no debería duplicar");
  } finally {
    await cleanupIds([id]);
  }
});

test("runSync - idEnvio existente con estado/fecha_estado distintos -> UPDATE", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 3;
  try {
    await runSyncAndTrack([rawItem(id, { estado: "En camino", fecha_estado: "2026-09-10 10:00:00" })]);

    const result = await runSyncAndTrack([rawItem(id, { estado: "Entregado", fecha_estado: "2026-09-10 18:45:00" })]);
    assert.equal(result.inserted, 0);
    assert.equal(result.updated, 1);
    assert.equal(result.unchanged, 0);

    const { rows } = await pool.query("SELECT estado, fecha_estado FROM legacy.envios WHERE lightdata_id = $1", [id]);
    assert.equal(rows[0].estado, "Entregado");
    assert.equal(rows[0].fecha_estado, "2026-09-10 18:45:00");
  } finally {
    await cleanupIds([id]);
  }
});

test("runSync - una fila con idEnvio inválido se saltea, el resto del batch se procesa igual", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const idOk1 = TEST_ID_MIN + 4;
  const idOk2 = TEST_ID_MIN + 5;
  try {
    const result = await runSyncAndTrack([
      rawItem(idOk1),
      { idEnvio: null, shipment_id: "roto" },
      rawItem(idOk2),
      { idEnvio: "no-numero" },
    ]);

    assert.equal(result.received, 4);
    assert.equal(result.inserted, 2);
    assert.equal(result.skipped, 2);

    const { rows } = await pool.query("SELECT rows_skipped FROM legacy.lightdata_sync_runs WHERE id = $1", [
      result.runId,
    ]);
    assert.equal(rows[0].rows_skipped, 2);

    const check = await pool.query("SELECT lightdata_id FROM legacy.envios WHERE lightdata_id IN ($1, $2)", [
      idOk1,
      idOk2,
    ]);
    assert.equal(check.rows.length, 2, "las filas válidas del mismo batch se persisten igual");
  } finally {
    await cleanupIds([idOk1, idOk2]);
  }
});

test("runSync - una actualización operativa NUNCA pisa campos financieros preexistentes ajenos al payload", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 6;
  try {
    await runSyncAndTrack([rawItem(id, { estado: "En camino" })]);

    // Simula que Liquidaciones (u otro proceso, hoy manual) ya calculó estos
    // campos para este envío — el poller de Lightdata jamás debería tocarlos.
    await pool.query(
      `UPDATE legacy.envios
          SET precio_cliente = '10000', precio_chofer = '3000', porcentaje_chofer = '30',
              neto_chofer = '2900', ganancia = '7000', descuento = '100',
              ganancia_real = '6900', zona = 'Zona Norte'
        WHERE lightdata_id = $1`,
      [id]
    );

    // Lightdata cambia estado y fecha_estado — un update operativo típico.
    const result = await runSyncAndTrack([rawItem(id, { estado: "Entregado", fecha_estado: "2026-09-10 19:00:00" })]);
    assert.equal(result.updated, 1);

    const { rows } = await pool.query(
      `SELECT estado, fecha_estado, precio_cliente, precio_chofer, porcentaje_chofer,
              neto_chofer, ganancia, descuento, ganancia_real, zona
         FROM legacy.envios WHERE lightdata_id = $1`,
      [id]
    );
    const row = rows[0];
    assert.equal(row.estado, "Entregado", "el cambio operativo sí se aplica");
    assert.equal(row.fecha_estado, "2026-09-10 19:00:00");
    assert.equal(row.precio_cliente, "10000", "financiero preexistente intacto");
    assert.equal(row.precio_chofer, "3000");
    assert.equal(row.porcentaje_chofer, "30");
    assert.equal(row.neto_chofer, "2900");
    assert.equal(row.ganancia, "7000");
    assert.equal(row.descuento, "100");
    assert.equal(row.ganancia_real, "6900");
    assert.equal(row.zona, "Zona Norte");
  } finally {
    await cleanupIds([id]);
  }
});

test("runSync - error del cliente HTTP no toca legacy.envios y deja el run como failed", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible en este entorno");

  const id = TEST_ID_MIN + 7;
  try {
    await assert.rejects(() =>
      withMockClient(new lightdataClient.LightdataApiError("Lightdata caído", 502), () =>
        service.runSync(pool, { fechaDesde: "2026-09-10 00:00:00", fechaHasta: "2026-09-10 23:59:59" })
      )
    );

    const { rows: envios } = await pool.query("SELECT 1 FROM legacy.envios WHERE lightdata_id = $1", [id]);
    assert.equal(envios.length, 0, "un error de fetch no debe insertar nada");

    const { rows: runs } = await pool.query(
      "SELECT id, status, error FROM legacy.lightdata_sync_runs WHERE status = 'failed' ORDER BY id DESC LIMIT 1"
    );
    assert.equal(runs[0].status, "failed");
    assert.match(runs[0].error, /Lightdata caído/);
    createdRunIds.push(runs[0].id);
  } finally {
    await cleanupIds([id]);
  }
});
