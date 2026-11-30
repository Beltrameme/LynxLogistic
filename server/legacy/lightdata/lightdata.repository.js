// Capa de acceso a datos para la sincronización de Lightdata.
// Sin lógica HTTP ni de validación de negocio acá — solo SQL.
const { pool } = require("../../config/database");

// Columnas de legacy.envios que Lightdata puede enviar/actualizar.
// El orden importa: se usa para construir el UPSERT batch (UNNEST) y
// debe coincidir 1 a 1 con el schema real (ver server/config/database.js
// -> createDBlegacy -> legacy.envios). `lightdata_id` y `last_synced_at`
// se manejan aparte porque tienen semántica especial (identificador
// externo / metadata de sync), no son "datos operativos" de Lightdata.
const ENVIOS_FIELDS = [
  "numero_tracking",
  "id_venta_ml",
  "usuario_ml_id",
  "fecha_venta",
  "fecha_colecta",
  "fecha_wyn_flex",
  "metodo_envio",
  "cod_cliente",
  "razon_social",
  "nombre_fantasia",
  "nombre_cuenta",
  "nombre_destinatario",
  "tel_destinatario",
  "email_destinatario",
  "comentario_destino",
  "direccion",
  "cp",
  "localidad",
  "provincia",
  "latitud",
  "longitud",
  "estado",
  "estado_ml",
  "fecha_estado",
  "quien_estado",
  "costo_envio",
  "cadete",
  "fecha_asignacion",
  "zonas",
  "zonas_costos",
  "observaciones",
  "url_tracking",
  "origen",
  "total",
  "zona",
  "precio_cliente",
  "precio_chofer",
  "porcentaje_chofer",
  "neto_chofer",
  "ganancia",
  "descuento",
  "ganancia_real",
];

// Construye el UPSERT batch una sola vez (a nivel módulo, no por request).
// Usa INSERT ... SELECT FROM UNNEST(...) en vez de un INSERT multi-row con
// un placeholder por celda: con ~40 columnas x hasta 5000 filas, un
// multi-row VALUES pasaría los ~65535 parámetros que Postgres/pg permiten
// por statement. UNNEST evita ese límite: cada columna es UN solo
// parámetro (un array), sin importar cuántas filas tenga el batch.
//
// El WHERE del DO UPDATE (IS DISTINCT FROM) hace que Postgres NO toque
// (ni devuelva en RETURNING) las filas cuyo contenido no cambió: así
// evitamos updates/writes innecesarios y de paso obtenemos gratis el
// conteo de "unchanged" (recibidas - insertadas - actualizadas).
function buildUpsertSql() {
  const cols = ENVIOS_FIELDS;
  const colList = cols.join(", ");
  const unnestArrayParams = cols.map((_, i) => `$${i + 2}::text[]`).join(", ");
  const setClause = cols.map((c) => `${c} = EXCLUDED.${c}`).join(",\n      ");
  const oldTuple = cols.map((c) => `legacy.envios.${c}`).join(", ");
  const newTuple = cols.map((c) => `EXCLUDED.${c}`).join(", ");

  return `
    INSERT INTO legacy.envios (lightdata_id, last_synced_at, ${colList})
    SELECT lightdata_id, NOW(), ${colList}
    FROM UNNEST($1::bigint[], ${unnestArrayParams})
      AS t(lightdata_id, ${colList})
    ON CONFLICT (lightdata_id) WHERE lightdata_id IS NOT NULL
    DO UPDATE SET
      ${setClause},
      last_synced_at = NOW()
    WHERE (${oldTuple}) IS DISTINCT FROM (${newTuple})
    RETURNING lightdata_id, (xmax = 0) AS inserted
  `;
}

const UPSERT_SQL = buildUpsertSql();

function toTextOrNull(value) {
  if (value === undefined || value === null) return null;
  return String(value);
}

// Columnas que administra el POLLER automático (GET /externa/envios-
// colectados, ver lightdataPollerMapper.js). A propósito es un subconjunto
// de ENVIOS_FIELDS: excluye TODO lo financiero/ajeno al payload real de
// Lightdata (zona, precio_cliente, precio_chofer, porcentaje_chofer,
// neto_chofer, ganancia, descuento, ganancia_real, total) y columnas que
// pertenecen al contrato viejo del collector pero no al endpoint real
// (cod_cliente, razon_social, usuario_ml_id, provincia, quien_estado,
// fecha_asignacion, fecha_wyn_flex, url_tracking, zonas, comentario_destino).
//
// `nombre_destinatario`: Lightdata empezó a mandar "destinatario" en el
// contrato real (antes no existía, ver informe de la iteración) — es el
// receptor final del envío, nunca se confunde con `nombre_fantasia`
// (que sigue siendo el Store/cliente vía `cliente`, sin cambios).
//
// Esto es la garantía concreta de "el UPSERT del poller nunca pisa con NULL
// una columna que Lightdata no provee": como el UPSERT solo referencia estas
// columnas (ni en el INSERT, ni en el SET del DO UPDATE, ni en la tupla de
// comparación IS DISTINCT FROM), Postgres simplemente no las toca — una fila
// ya existente conserva lo que tenga en cualquier columna fuera de esta
// lista, sin importar cuántas veces se vuelva a sincronizar.
const POLLER_FIELDS = [
  "lightdata_empresa_id",
  "numero_tracking",
  "id_venta_ml",
  "origen",
  "metodo_envio",
  "estado",
  "fecha_estado",
  "nombre_fantasia",
  "cadete",
  "fecha_colecta",
  "fecha_envio",
  "fecha_venta",
  "nombre_destinatario",
  "tel_destinatario",
  "email_destinatario",
  "direccion",
  "cp",
  "localidad",
  "ciudad",
  "latitud",
  "longitud",
  "observaciones",
  "zonas_costos",
  "costo_envio",
  "bultos",
  "estado_ml",
  "subestado_ml",
  // Nueva respuesta de LightData (ver pricing.service.js/isRealTurbo y
  // liquidaciones.service.js/cobranza): turbo="Si"/"No" es ahora la ÚNICA
  // fuente de Turbo real; total_cobranza es dinero del Seller que Lynx
  // cobra en la entrega, ajeno al motor de pricing.
  "turbo",
  "total_cobranza",
];

function buildPollerUpsertSql() {
  const cols = POLLER_FIELDS;
  const colList = cols.join(", ");
  const unnestArrayParams = cols.map((_, i) => `$${i + 2}::text[]`).join(", ");
  const setClause = cols.map((c) => `${c} = EXCLUDED.${c}`).join(",\n      ");
  const oldTuple = cols.map((c) => `legacy.envios.${c}`).join(", ");
  const newTuple = cols.map((c) => `EXCLUDED.${c}`).join(", ");

  return `
    INSERT INTO legacy.envios (lightdata_id, last_synced_at, ${colList})
    SELECT lightdata_id, NOW(), ${colList}
    FROM UNNEST($1::bigint[], ${unnestArrayParams})
      AS t(lightdata_id, ${colList})
    ON CONFLICT (lightdata_id) WHERE lightdata_id IS NOT NULL
    DO UPDATE SET
      ${setClause},
      last_synced_at = NOW()
    WHERE (${oldTuple}) IS DISTINCT FROM (${newTuple})
    RETURNING lightdata_id, (xmax = 0) AS inserted
  `;
}

const POLLER_UPSERT_SQL = buildPollerUpsertSql();

// Igual forma que upsertBatch (mismo truco de UNNEST, mismo criterio de
// inserted/updated/unchanged vía RETURNING + xmax=0), pero con la lista de
// columnas acotada del poller. Se corta temprano si el batch viene vacío
// (día sin novedades, o una corrida donde todas las filas se saltearon):
// evita un round-trip a la DB para un UNNEST de arrays vacíos.
async function upsertPollerBatch(client, deliveries) {
  if (!deliveries.length) return { inserted: 0, updated: 0 };

  const lightdataIds = deliveries.map((d) => Number(d.lightdata_id));
  const columnArrays = POLLER_FIELDS.map((field) => deliveries.map((d) => toTextOrNull(d[field])));

  const { rows } = await client.query(POLLER_UPSERT_SQL, [lightdataIds, ...columnArrays]);

  let inserted = 0;
  let updated = 0;
  for (const row of rows) {
    if (row.inserted) inserted++;
    else updated++;
  }
  return { inserted, updated };
}

// Ejecuta el upsert batch dentro de la transacción que maneja el caller
// (service.js). Devuelve cuántas filas fueron insertadas vs actualizadas;
// "unchanged" se deduce afuera (deliveries.length - inserted - updated)
// porque esas filas ni siquiera vuelven en el RETURNING.
async function upsertBatch(client, deliveries) {
  const lightdataIds = deliveries.map((d) => Number(d.lightdata_id));
  const columnArrays = ENVIOS_FIELDS.map((field) =>
    deliveries.map((d) => toTextOrNull(d[field]))
  );

  const { rows } = await client.query(UPSERT_SQL, [lightdataIds, ...columnArrays]);

  let inserted = 0;
  let updated = 0;
  for (const row of rows) {
    if (row.inserted) inserted++;
    else updated++;
  }
  return { inserted, updated };
}

async function startSyncRun(rowsReceived) {
  const { rows } = await pool.query(
    `INSERT INTO legacy.lightdata_sync_runs (rows_received, status)
     VALUES ($1, 'running') RETURNING id`,
    [rowsReceived]
  );
  return rows[0].id;
}

// `skipped`/`rowsReceived` son opcionales y por defecto no tocan la columna
// (COALESCE contra el valor ya guardado): el POST /v1/lightdata/sync sigue
// llamando esto con solo {inserted, updated, unchanged} — ya sabe
// rows_received desde startSyncRun() y nunca saltea filas — sin ningún
// cambio de comportamiento. El poller nuevo sí pasa ambos: arranca el run
// con rows_received=0 (todavía no descargó nada de Lightdata) y lo
// actualiza acá una vez que sabe cuántas filas trajo la respuesta.
async function finishSyncRunSuccess(id, { inserted, updated, unchanged, skipped = null, rowsReceived = null }) {
  await pool.query(
    `UPDATE legacy.lightdata_sync_runs
     SET status = 'success', finished_at = NOW(),
         rows_inserted = $2, rows_updated = $3, rows_unchanged = $4,
         rows_skipped = COALESCE($5, rows_skipped),
         rows_received = COALESCE($6, rows_received)
     WHERE id = $1`,
    [id, inserted, updated, unchanged, skipped, rowsReceived]
  );
}

async function finishSyncRunFailure(id, errorMessage, { rowsReceived = null } = {}) {
  await pool.query(
    `UPDATE legacy.lightdata_sync_runs
     SET status = 'failed', finished_at = NOW(), error = $2,
         rows_received = COALESCE($3, rows_received)
     WHERE id = $1`,
    [id, String(errorMessage ?? "Error desconocido").slice(0, 2000), rowsReceived]
  );
}

async function getLastRunByStatus(status) {
  const { rows } = await pool.query(
    `SELECT * FROM legacy.lightdata_sync_runs
     WHERE status = $1
     ORDER BY finished_at DESC NULLS LAST
     LIMIT 1`,
    [status]
  );
  return rows[0] ?? null;
}

async function getLastRun() {
  const { rows } = await pool.query(
    `SELECT * FROM legacy.lightdata_sync_runs ORDER BY started_at DESC LIMIT 1`
  );
  return rows[0] ?? null;
}

module.exports = {
  ENVIOS_FIELDS,
  upsertBatch,
  POLLER_FIELDS,
  upsertPollerBatch,
  startSyncRun,
  finishSyncRunSuccess,
  finishSyncRunFailure,
  getLastRunByStatus,
  getLastRun,
};
