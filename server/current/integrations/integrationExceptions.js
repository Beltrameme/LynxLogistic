// Excepciones de integración (tabla integration_exceptions): lo que una
// integración externa no pudo resolver sola y necesita a una persona.
// Una sola fila ABIERTA por (provider, external_id, reason); cada vez que
// el mismo problema vuelve a aparecer suma un intento y refresca el detalle.
//
// Nunca rompe el flujo que la registra: si la escritura falla, se loguea y
// se sigue (el error original es el que importa).

const REASONS = Object.freeze({
  STORE_UNMAPPED: "STORE_UNMAPPED",       // el cliente de LightData no está en legacy_store_map
  LEGACY_NOT_FOUND: "LEGACY_NOT_FOUND",   // el escaneo no aparece en Legacy
  REF_CONFLICT: "REF_CONFLICT",           // una referencia ya apunta a otro Delivery
  OAUTH_PENDING: "OAUTH_PENDING",         // ML de tienda con OAuth que no entró por OAuth a tiempo
  FIELD_TRUNCATED: "FIELD_TRUNCATED",     // entró, pero un dato no cabía en su columna y se recortó
  DATA_INVALID: "DATA_INVALID",           // la base rechazó un dato (clase 22, NOT NULL, CHECK): no entra
  COLLECTION_DATE_UNREADABLE: "COLLECTION_DATE_UNREADABLE", // entró colectado, pero su fecha_colecta no se pudo leer: sin fecha
});

// Avisos de algo que ya pasó y que una persona tiene que mirar: no se
// cierran solos cuando el envío entra (cerrar todo lo del envío los
// taparía en el mismo momento en que se abren).
const NOT_AUTO_RESOLVED = [REASONS.FIELD_TRUNCATED, REASONS.COLLECTION_DATE_UNREADABLE];

// Si alguien la IGNORÓ desde el panel, no se vuelve a abrir aunque el mismo
// problema se repita en cada pasada: ignorar es «ya lo sé, no avisar más».
// Una RESOLVED sí se reabre: si vuelve a fallar, es un problema nuevo.
async function recordException(db, { provider, externalId, reason, detail = null }) {
  try {
    await db.query(
      `INSERT INTO public.integration_exceptions (provider, external_id, reason, detail)
       SELECT $1::varchar, $2::text, $3::varchar, $4::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM public.integration_exceptions
                           WHERE provider = $1::varchar AND external_id = $2::text AND reason = $3::varchar AND status = 'IGNORED')
       ON CONFLICT (provider, external_id, reason) WHERE status = 'OPEN'
       DO UPDATE SET attempts = public.integration_exceptions.attempts + 1,
                     last_seen_at = NOW(),
                     detail = EXCLUDED.detail`,
      [provider, String(externalId), reason, detail ? JSON.stringify(detail) : null]
    );
  } catch (err) {
    console.error(`[integraciones] no se pudo registrar la excepción ${provider}/${externalId}/${reason}:`, err.message);
  }
}

// Cierra las excepciones abiertas de ese envío (por ejemplo, cuando ya se
// mapeó la tienda y el envío entró). Con `reason`, solo las de ese motivo;
// sin él, todas menos las de NOT_AUTO_RESOLVED. Devuelve cuántas cerró.
async function resolveExceptions(db, { provider, externalId, by = "system", reason = null }) {
  const { rowCount } = await db.query(
    `UPDATE public.integration_exceptions
        SET status = 'RESOLVED', resolved_at = NOW(), resolved_by = $3
      WHERE provider = $1 AND external_id = $2 AND status = 'OPEN'
        AND ($4::text IS NULL OR reason = $4)
        AND ($4::text IS NOT NULL OR reason <> ALL($5::text[]))`,
    [provider, String(externalId), by, reason, NOT_AUTO_RESOLVED]
  );
  return rowCount;
}

async function listOpen(db, { provider = null, reason = null, limit = 200 } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, provider, external_id, reason, detail, attempts, first_seen_at, last_seen_at
       FROM public.integration_exceptions
      WHERE status = 'OPEN' AND ($1::text IS NULL OR provider = $1) AND ($3::text IS NULL OR reason = $3)
      ORDER BY last_seen_at DESC
      LIMIT $2`,
    [provider, Math.min(Number(limit) || 200, 1000), reason]
  );
  return rows;
}

module.exports = { REASONS, recordException, resolveExceptions, listOpen };
