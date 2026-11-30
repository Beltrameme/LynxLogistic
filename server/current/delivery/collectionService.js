// Hecho «el envío fue colectado»: una sola puerta, sea quien sea que lo
// informe (LightData hoy; la colecta nativa de Lynx con el escaneo del chofer
// en la tienda).
//
//   1. Registra la FECHA EFECTIVA de colecta en delivery_status.collected_at
//      (+ collected_source). La colecta física ocurre una vez: si ya había
//      una fecha, queda la más temprana. Nunca se borra. Idempotente.
//   2. Estado INTERNO de Lynx (ops_status): si el envío todavía está ENTERED,
//      pasa a COLLECTED con opsService.transition (la misma regla de siempre).
//      Si ya avanzó (depósito, reparto, entregado, cancelado…), no se mueve:
//      se registra el hecho sin retroceder el estado.
//   3. Nunca toca el estado del proveedor (status_ml) ni el texto comercial
//      (status): un envío puede estar «ML: En camino» y «Lynx: Colectado».
//
// Corre dentro de la transacción del caller.

const ops = require("./opsService");

const SOURCES = Object.freeze({ LIGHTDATA: "lightdata", LYNX_SCAN: "lynx_scan" });
const AR_TZ = "America/Argentina/Buenos_Aires";

// fecha_colecta de LightData (texto) → { value, utc } para convertir a hora
// local de Argentina en SQL, o null si no es una fecha reconocible.
//   ISO con Z u offset ("2026-09-21T18:24:14.000Z") → instante: se convierte a AR.
//   ISO sin zona o DMY ("21/09/2026 15:24") → ya es hora local de Argentina.
// Mismo criterio que la Lista legacy (enviosList.repository: ::timestamptz
// AT TIME ZONE AR con la sesión en hora AR).
function parseLegacyCollectedAt(raw) {
  const s = typeof raw === "string" ? raw.trim() : raw instanceof Date ? raw.toISOString() : "";
  if (!s) return null;
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (iso) {
    const value = `${iso[1]}T${iso[2] ?? "00:00:00"}${iso[3] ?? ""}`;
    return Number.isNaN(Date.parse(iso[3] ? value : `${value}Z`)) ? null : { value, utc: !!iso[3] };
  }
  const dmy = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (dmy) {
    const [, d, m, y, hh = "0", mi = "00", ss = "00"] = dmy;
    const value = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${hh.padStart(2, "0")}:${mi}:${ss}`;
    return Number.isNaN(Date.parse(`${value}Z`)) ? null : { value, utc: false };
  }
  return null;
}

// at: { value, utc } (de parseLegacyCollectedAt) o null = ahora (escaneo en
// vivo). dateUnknown: la fuente asegura que se colectó pero su fecha no se
// pudo leer: se registra el estado, no se inventa una fecha.
// Devuelve { collected_at, collected_source, transitioned }.
async function recordCollection(db, deliveryId, { at = null, dateUnknown = false, source, actor = null, notes = null } = {}) {
  if (!Object.values(SOURCES).includes(source)) throw new Error(`recordCollection: fuente inválida: ${source}`);
  if (dateUnknown) {
    const { rows } = await db.query(`SELECT collected_at, collected_source, ops_status FROM public.delivery_status WHERE delivery_id = $1`, [deliveryId]);
    if (!rows.length) throw new Error(`recordCollection: el envío ${deliveryId} no tiene fila de estado`);
    return { ...(await advance(db, deliveryId, rows[0], { source, actor, notes })), collected_at: rows[0].collected_at, collected_source: rows[0].collected_source };
  }
  // Ahora (escaneo en vivo): hora de Argentina explícita, sin depender de la
  // zona horaria de la sesión de Postgres (collected_at es hora local AR).
  const atSql = at === null ? `COALESCE($2::timestamp, NOW() AT TIME ZONE '${AR_TZ}')` : at.utc ? `($2::timestamptz AT TIME ZONE '${AR_TZ}')` : "$2::timestamp";
  const { rows } = await db.query(
    `UPDATE public.delivery_status ds
        SET collected_source = CASE WHEN ds.collected_at IS NULL OR v.at < ds.collected_at THEN $3 ELSE ds.collected_source END,
            collected_at     = CASE WHEN ds.collected_at IS NULL OR v.at < ds.collected_at THEN v.at ELSE ds.collected_at END
       FROM (SELECT ${atSql} AS at) v
      WHERE ds.delivery_id = $1
      RETURNING ds.collected_at, ds.collected_source, ds.ops_status`,
    [deliveryId, at === null ? null : at.value, source]
  );
  if (!rows.length) throw new Error(`recordCollection: el envío ${deliveryId} no tiene fila de estado`);
  return { collected_at: rows[0].collected_at, collected_source: rows[0].collected_source, ...(await advance(db, deliveryId, rows[0], { source, actor, notes })) };
}

// Estado interno: solo ENTERED → COLLECTED (opsService.transition, regla de
// siempre). Cualquier estado posterior se respeta: no hay retroceso.
async function advance(db, deliveryId, row, { source, actor, notes }) {
  if (row.ops_status !== ops.OPS.ENTERED) return { transitioned: false };
  await ops.transition(db, deliveryId, ops.OPS.COLLECTED, {
    source: source === SOURCES.LYNX_SCAN ? "driver_app" : "system", actor, notes,
  });
  return { transitioned: true };
}

module.exports = { recordCollection, parseLegacyCollectedAt, SOURCES };
