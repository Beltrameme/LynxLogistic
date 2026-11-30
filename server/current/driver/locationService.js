// Ubicación de choferes: validación de lotes de posiciones, guardado en el
// histórico append-only, última posición por chofer y purga por retención.
//
// Este módulo no conoce Express ni el pool global: recibe un `db` con
// `.query()` para que las pruebas le inyecten un Postgres falso. El router
// (locations.js) es el que lo cablea con el pool real.
//
// La última posición NO se guarda en una tabla aparte: se consulta al
// histórico con un LATERAL por chofer, que con el índice (driver_id,
// recorded_at) resuelve en menos de un milisegundo para cien choferes y
// medio millón de filas (medido). Una sola fuente de verdad.

const MAX_BATCH = 500;
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_HISTORY_LIMIT = 5000;
const SOURCES = new Set(["foreground", "background", "buffer", "heartbeat", "manual"]);

/* =========================
   Validación (puro)
   ========================= */

function num(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
}

// Un dato secundario inválido no descarta la posición: se anula.
function optionalNum(value, { min = -Infinity, max = Infinity } = {}) {
  const n = num(value);
  if (n === null || Number.isNaN(n) || n < min || n > max) return null;
  return n;
}

// La batería puede venir 0..1 (expo-battery) o 0..100 (porcentaje).
function batteryLevel(value) {
  const n = num(value);
  if (n === null || Number.isNaN(n) || n < 0 || n > 100) return null;
  return n > 1 ? n / 100 : n;
}

function parseDate(value, now) {
  if (value === null || value === undefined || value === "") return new Date(now);
  const d = typeof value === "number" ? new Date(value) : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d;
}

// Devuelve { position } o { error }. Acepta los nombres que manda expo-location
// (latitude, accuracy, speed, heading) y los cortos (lat, lng). Solo la
// posición y el instante pueden rechazar la fila.
function parsePosition(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "posición inválida" };
  }
  const latitude = num(raw.latitude ?? raw.lat);
  const longitude = num(raw.longitude ?? raw.lng);
  if (latitude === null || longitude === null) return { error: "faltan latitude/longitude" };
  if (Number.isNaN(latitude) || Number.isNaN(longitude)) return { error: "latitude/longitude no numéricos" };
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return { error: "latitude/longitude fuera de rango" };
  }
  if (latitude === 0 && longitude === 0) return { error: "posición (0,0)" };

  const recordedAt = parseDate(raw.recorded_at ?? raw.recordedAt ?? raw.timestamp, now);
  if (!recordedAt) return { error: "recorded_at inválido" };
  if (recordedAt.getTime() - now > FUTURE_TOLERANCE_MS) return { error: "recorded_at en el futuro" };

  return {
    position: {
      latitude,
      longitude,
      accuracy_m: optionalNum(raw.accuracy ?? raw.accuracy_m, { min: 0 }),
      speed_mps: optionalNum(raw.speed ?? raw.speed_mps, { min: 0 }),
      heading_deg: optionalNum(raw.heading ?? raw.heading_deg, { min: 0, max: 360 }),
      battery_level: batteryLevel(raw.battery_level ?? raw.batteryLevel ?? raw.battery),
      recorded_at: recordedAt,
      source: SOURCES.has(raw.source) ? raw.source : "unknown",
    },
  };
}

// Un lote puede venir como { positions: [...] }, como un array, o como una
// posición suelta. Devuelve { accepted, rejected } o { error } si el lote
// entero es inutilizable. Dos posiciones con el mismo recorded_at: gana la
// primera, igual que entre lotes (ON CONFLICT DO NOTHING). Sale ordenado.
function parseBatch(body, now = Date.now()) {
  let list;
  if (Array.isArray(body)) list = body;
  else if (body && Array.isArray(body.positions)) list = body.positions;
  else if (body && typeof body === "object" && (body.latitude !== undefined || body.lat !== undefined)) list = [body];
  else list = [];

  if (!list.length) return { error: "sin posiciones" };
  if (list.length > MAX_BATCH) return { error: `máximo ${MAX_BATCH} posiciones por envío` };

  const rejected = [];
  const byTime = new Map();
  list.forEach((raw, index) => {
    const result = parsePosition(raw, now);
    if (result.error) rejected.push({ index, error: result.error });
    else {
      const key = result.position.recorded_at.getTime();
      if (!byTime.has(key)) byTime.set(key, result.position);
    }
  });
  const accepted = [...byTime.values()].sort((a, b) => a.recorded_at - b.recorded_at);
  return { accepted, rejected };
}

// Raleo. En prod un teléfono mandaba una posición cada ~2,6 s, día y noche,
// en vez de cada 30 s: con todos los choferes así serían millones de filas
// por día. Por chofer se guarda como mucho una cada
// DRIVER_POSITIONS_MIN_INTERVAL_S (20 s; 0 lo apaga): la que llega a menos de
// eso de la anterior guardada, en la base o en el mismo lote, se descarta. El
// latido (source "heartbeat") se guarda siempre: es lo que dice que un chofer
// quieto sigue ahí.
const DEFAULT_MIN_INTERVAL_S = 20;

function minIntervalMs(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_MIN_INTERVAL_S * 1000;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : DEFAULT_MIN_INTERVAL_S * 1000;
}

// `positions` ordenadas por recorded_at, como las deja parseBatch; `stored`,
// los instantes (ms) ya guardados del chofer alrededor del lote.
function thinPositions(positions, stored = [], minMs = DEFAULT_MIN_INTERVAL_S * 1000) {
  if (!(minMs > 0)) return positions;
  const times = [...stored].sort((a, b) => a - b);
  const kept = [];
  for (const p of positions) {
    const t = p.recorded_at.getTime();
    if (p.source !== "heartbeat") {
      let previous = null;
      for (const s of times) {
        if (s > t) break;
        previous = s;
      }
      if (previous !== null && t - previous < minMs) continue;
    }
    kept.push(p);
    const at = times.findIndex((s) => s > t);
    times.splice(at === -1 ? times.length : at, 0, t);
  }
  return kept;
}

/* =========================
   Base de datos
   ========================= */

// El chofer sale del usuario autenticado, nunca del body: users.id → driver_data.
async function resolveDriver(db, user) {
  if (!user || user.id === undefined || user.id === null) return null;
  const { rows } = await db.query(
    `SELECT id FROM public.driver_data WHERE user_id = $1 AND active IS DISTINCT FROM false LIMIT 1`,
    [user.id]
  );
  if (!rows.length) return null;
  return { driverId: Number(rows[0].id), userId: user.id, username: user.username };
}

// Para el raleo: los instantes ya guardados del chofer que pueden quedar
// justo antes de alguna posición del lote (desde minMs antes de la primera
// hasta la última). Usa el índice único (driver_id, recorded_at).
async function storedTimesAround(db, driverId, positions, minMs) {
  if (!positions.length || !(minMs > 0)) return [];
  const { rows } = await db.query(
    `SELECT recorded_at FROM public.driver_positions
      WHERE driver_id = $1 AND recorded_at > $2 AND recorded_at <= $3`,
    [driverId, new Date(positions[0].recorded_at.getTime() - minMs), positions[positions.length - 1].recorded_at]
  );
  return rows.map((r) => new Date(r.recorded_at).getTime());
}

const POSITION_COLUMNS = [
  "latitude", "longitude", "accuracy_m", "speed_mps", "heading_deg",
  "battery_level", "recorded_at", "source",
];

// Inserta el lote en una sola sentencia, idempotente por (driver_id,
// recorded_at): reintentar un lote ya subido no duplica.
async function storePositions(db, driverId, positions, receivedAt = new Date()) {
  if (!positions.length) return { inserted: 0, duplicated: 0, lastRecordedAt: null };

  const params = [driverId, receivedAt];
  const tuples = positions.map((p) => {
    const start = params.length;
    params.push(...POSITION_COLUMNS.map((c) => p[c]));
    const refs = POSITION_COLUMNS.map((_, i) => `$${start + i + 1}`);
    return `($1, ${refs.join(", ")}, $2)`;
  });

  const result = await db.query(
    `INSERT INTO public.driver_positions
       (driver_id, ${POSITION_COLUMNS.join(", ")}, received_at)
     VALUES ${tuples.join(",\n            ")}
     ON CONFLICT (driver_id, recorded_at) DO NOTHING
     RETURNING id`,
    params
  );

  const count = result.rowCount ?? result.rows.length;
  return {
    inserted: count,
    duplicated: positions.length - count,
    lastRecordedAt: positions[positions.length - 1].recorded_at,
  };
}

// Compatibilidad con el mapa y el "chofer más cercano" que ya existen
// (legacy.driver_status). `position` null = solo actualizar disponibilidad.
async function syncLegacyStatus(db, username, position, available) {
  await db.query(
    `INSERT INTO legacy.driver_status (username, available, last_lat, last_lng, updated_at)
     VALUES ($1, COALESCE($4, false), $2, $3, NOW())
     ON CONFLICT (username) DO UPDATE SET
       last_lat   = COALESCE(EXCLUDED.last_lat, legacy.driver_status.last_lat),
       last_lng   = COALESCE(EXCLUDED.last_lng, legacy.driver_status.last_lng),
       available  = COALESCE($4, legacy.driver_status.available),
       updated_at = NOW()`,
    [username, position?.latitude ?? null, position?.longitude ?? null, available ?? null]
  );
}

// Diagnóstico del seguimiento que manda la app en cada lote: en qué modo quedó
// la captura en ese teléfono y, si falló el arranque en segundo plano, por qué.
// Es informativo: nunca invalida el lote.
const TRACKING_MODES = new Set(["background", "foreground-only", "fallback", "off"]);

function parseTracking(body) {
  const t = body?.tracking;
  if (!t || typeof t !== "object" || Array.isArray(t)) return null;
  const mode = String(t.mode ?? "").trim().slice(0, 20);
  if (!TRACKING_MODES.has(mode)) return null;
  const error = t.error === undefined || t.error === null || t.error === "" ? null : String(t.error).slice(0, 500);
  const at = t.at === undefined || t.at === null ? null : new Date(String(t.at));
  const reportedAt = at && !Number.isNaN(at.getTime()) ? at : null;
  return { mode, error, reportedAt };
}

async function saveTrackingStatus(db, driverId, tracking) {
  await db.query(
    `INSERT INTO public.driver_tracking_status (driver_id, mode, error, reported_at, received_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (driver_id) DO UPDATE SET
       mode        = EXCLUDED.mode,
       error       = EXCLUDED.error,
       reported_at = EXCLUDED.reported_at,
       received_at = NOW()`,
    [driverId, tracking.mode, tracking.error, tracking.reportedAt]
  );
}

const TRACKING_SELECT = `t.mode AS tracking_mode, t.error AS tracking_error, t.received_at AS tracking_at`;

const POSITION_SELECT = `p.latitude, p.longitude, p.accuracy_m, p.speed_mps, p.heading_deg,
         p.battery_level, p.recorded_at, p.received_at, p.source`;

// Última posición de cada chofer activo que tenga alguna. activeMinutes
// acota a los que reportaron hace menos de N minutos (null = todos).
// `soloTurbo`: solo los habilitados para Turbo o que llevan uno (el mapa del
// coordinador), filtrado en la base y no después en JS.
async function lastPositions(db, { activeMinutes = null, soloTurbo = false } = {}) {
  const { rows } = await db.query(
    `SELECT d.id::int AS driver_id, u.username, u.first_name, u.last_name, u.phone, d.vehiculo, d.turbo_enabled,
            ${POSITION_SELECT}, ${TRACKING_SELECT},
            tb.turbo_route_id, tb.turbo_deadline_at
       FROM public.driver_data d
       JOIN public.users u ON u.id = d.user_id
       LEFT JOIN public.driver_tracking_status t ON t.driver_id = d.id
       -- El turbo que el chofer lleva AHORA (distinto de turbo_enabled, que
       -- es solo "puede recibir ofertas"): el mapa necesita distinguirlos.
       LEFT JOIN LATERAL (
         SELECT r.id::int AS turbo_route_id, td.deadline_at AS turbo_deadline_at
           FROM public.routes r
           LEFT JOIN public.turbo_dispatches td ON td.route_id = r.id
          WHERE r.driver_id = d.id AND r.type = 'TURBO'
            AND r.status IN ('ASSIGNED','LOADED','IN_PROGRESS')
          ORDER BY td.deadline_at NULLS LAST, r.id
          LIMIT 1
       ) tb ON TRUE
       CROSS JOIN LATERAL (
         SELECT ${POSITION_SELECT}
           FROM public.driver_positions p
          WHERE p.driver_id = d.id
          ORDER BY p.recorded_at DESC
          LIMIT 1
       ) p
      WHERE d.active IS DISTINCT FROM false
        AND ($1::int IS NULL OR p.recorded_at >= NOW() - ($1::int * INTERVAL '1 minute'))
        ${soloTurbo ? "AND (d.turbo_enabled OR tb.turbo_route_id IS NOT NULL)" : ""}
      ORDER BY p.recorded_at DESC`,
    [activeMinutes]
  );
  return rows;
}

async function lastPositionOf(db, driverId) {
  const { rows } = await db.query(
    `SELECT d.id::int AS driver_id, u.username, u.first_name, u.last_name, d.vehiculo,
            ${POSITION_SELECT}, ${TRACKING_SELECT}
       FROM public.driver_data d
       JOIN public.users u ON u.id = d.user_id
       LEFT JOIN public.driver_tracking_status t ON t.driver_id = d.id
       CROSS JOIN LATERAL (
         SELECT ${POSITION_SELECT}
           FROM public.driver_positions p
          WHERE p.driver_id = d.id
          ORDER BY p.recorded_at DESC
          LIMIT 1
       ) p
      WHERE d.id = $1`,
    [driverId]
  );
  return rows[0] ?? null;
}

// Recorrido de un chofer entre dos instantes, en orden cronológico.
async function history(db, driverId, { from, to, limit = DEFAULT_HISTORY_LIMIT } = {}) {
  const { rows } = await db.query(
    `SELECT p.id::int AS id, ${POSITION_SELECT}
       FROM public.driver_positions p
      WHERE p.driver_id = $1
        AND ($2::timestamptz IS NULL OR p.recorded_at >= $2::timestamptz)
        AND ($3::timestamptz IS NULL OR p.recorded_at <  $3::timestamptz)
      ORDER BY p.recorded_at ASC
      LIMIT $4`,
    [driverId, from ?? null, to ?? null, Math.min(Number(limit) || DEFAULT_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT)]
  );
  return rows;
}

// Borra posiciones crudas más viejas que `days` por received_at, que es lo
// que el servidor controla (un teléfono con la hora mal no puede retener filas).
async function purgeOldPositions(db, days = DEFAULT_RETENTION_DAYS) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return { deleted: 0, skipped: true };
  const result = await db.query(
    `DELETE FROM public.driver_positions
      WHERE received_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [Math.floor(n)]
  );
  return { deleted: result.rowCount ?? 0, skipped: false };
}

// Corre la purga al arrancar y después una vez por día. Nunca tira: un error
// de purga se loguea y se reintenta en el próximo ciclo.
function startRetentionJob(db, { days = DEFAULT_RETENTION_DAYS, intervalMs = 24 * 60 * 60 * 1000, log = console } = {}) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) {
    log.log("[driver-locations] retención desactivada (DRIVER_POSITIONS_RETENTION_DAYS <= 0)");
    return null;
  }
  const run = async () => {
    try {
      const { deleted } = await purgeOldPositions(db, n);
      log.log(`[driver-locations] purga: ${deleted} posiciones de más de ${n} días`);
    } catch (err) {
      log.error("[driver-locations] purga fallida:", err);
    }
  };
  run();
  const timer = setInterval(run, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

module.exports = {
  MAX_BATCH,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_MIN_INTERVAL_S,
  parsePosition,
  parseBatch,
  minIntervalMs,
  thinPositions,
  resolveDriver,
  storedTimesAround,
  storePositions,
  syncLegacyStatus,
  parseTracking,
  saveTrackingStatus,
  lastPositions,
  lastPositionOf,
  history,
  purgeOldPositions,
  startRetentionJob,
};
