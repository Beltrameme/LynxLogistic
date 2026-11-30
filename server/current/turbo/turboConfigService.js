// Configuración del Turbo automático: parámetros globales (fila única de
// turbo_config) y franjas horarias (turbo_delivery_windows). Todo lo que
// Mercado Libre pueda cambiar se edita desde acá, no en el código.

const rules = require("./turboRules");

class TurboError extends Error {
  constructor(message, statusCode = 409, code = null, details = {}) {
    super(message);
    this.name = "TurboError";
    this.statusCode = statusCode;
    this.code = code;
    Object.assign(this, details);
  }
}

const CONFIG_COLUMNS = ["active", "radius_km", "promise_hours", "rings", "position_max_age_minutes", "deadline_warn_minutes", "silence_alert_minutes", "store_driver_radius_km", "store_offer_timeout_seconds", "scheduled_offer_at", "quiet_from",
  "max_turbos_morning", "max_turbos_other", "morning_until", "pickup_minutes", "dropoff_minutes", "plan_margin_minutes", "fallback_speed_kmh",
  "lote_enabled", "lote_split_minutes", "group_mode"];

// La vista de Turbo · En vivo, la misma para todos: cómo se ve el popup de una
// tienda y la lista del costado. No va en CONFIG_COLUMNS: la cambia solo un
// Administrador Total (updateVista), no cualquiera con db_access.
const VIVO_POPUP = ["acordeon", "dos_pasos"];
const VIVO_LISTA = ["linea", "tienda", "tabla"];

// Un número de la configuración, o su valor inicial si la columna todavía no
// existe (una base sin la migración de los grupos).
const num = (v, dflt) => (v == null || v === "" || !Number.isFinite(Number(v)) ? dflt : Number(v));

function shapeConfig(row) {
  return {
    active: row.active,
    radius_km: Number(row.radius_km),
    promise_hours: Number(row.promise_hours),
    rings: shapeRings(row.rings),
    position_max_age_minutes: row.position_max_age_minutes,
    deadline_warn_minutes: row.deadline_warn_minutes,
    silence_alert_minutes: row.silence_alert_minutes,
    store_driver_radius_km: Number(row.store_driver_radius_km),
    // null = el mismo plazo que los anillos.
    store_offer_timeout_seconds: row.store_offer_timeout_seconds ?? null,
    // A qué hora salen a ofrecerse los Turbos programados (ML los prometió
    // para otro día), el día prometido. Sin la columna, 08:30.
    scheduled_offer_at: row.scheduled_offer_at ? String(row.scheduled_offer_at).slice(0, 5) : "08:30",
    // Desde esta hora y hasta la de salida, una oferta anticipada se crea sin
    // aviso (lo ya aceptado no se toca). Sin la columna, 21:00.
    quiet_from: row.quiet_from ? String(row.quiet_from).slice(0, 5) : "21:00",
    // Grupos: cuántos Turbos abiertos lleva un chofer por turno (mañana = las
    // franjas que terminan hasta morning_until), minutos fijos por retiro y
    // por entrega, margen contra el fin de la franja y la velocidad para
    // estimar en línea recta si Valhalla no responde.
    max_turbos_morning: num(row.max_turbos_morning, 10),
    max_turbos_other: num(row.max_turbos_other, 5),
    morning_until: row.morning_until ? String(row.morning_until).slice(0, 5) : "13:00",
    pickup_minutes: num(row.pickup_minutes, 10),
    dropoff_minutes: num(row.dropoff_minutes, 5),
    plan_margin_minutes: num(row.plan_margin_minutes, 10),
    fallback_speed_kmh: num(row.fallback_speed_kmh, 20),
    // Lotes: a la hora de salida, los programados de una tienda que nadie
    // tomó se ofrecen juntos; si nadie toma el lote en estos minutos, se parte.
    lote_enabled: row.lote_enabled !== false,
    lote_split_minutes: num(row.lote_split_minutes, 10),
    // «store»: un grupo es de una sola tienda; «free»: un Turbo de otra tienda
    // se suma al grupo del chofer si el plan entra en las franjas.
    group_mode: row.group_mode === "free" ? "free" : "store",
    // Sin la columna (o con un valor viejo), la vista inicial.
    vivo_popup: VIVO_POPUP.includes(row.vivo_popup) ? row.vivo_popup : VIVO_POPUP[0],
    vivo_lista: VIVO_LISTA.includes(row.vivo_lista) ? row.vivo_lista : VIVO_LISTA[0],
    updated_at: row.updated_at,
    updated_by: row.updated_by,
  };
}

async function getConfig(db) {
  const { rows } = await db.query(`SELECT * FROM public.turbo_config WHERE id = 1`);
  if (!rows.length) {
    await db.query(`INSERT INTO public.turbo_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
    return getConfig(db);
  }
  return shapeConfig(rows[0]);
}

const RANGES = {
  radius_km: { min: 0.1, max: 200, what: "radio en km" },
  promise_hours: { min: 0.5, max: 12, what: "horas de promesa" },
  position_max_age_minutes: { min: 1, max: 240, int: true, what: "antigüedad máxima de la posición" },
  // 0 apaga el aviso.
  deadline_warn_minutes: { min: 0, max: 180, int: true, what: "minutos de aviso antes del vencimiento" },
  silence_alert_minutes: { min: 0, max: 120, int: true, what: "minutos de silencio del chofer para avisar" },
  store_driver_radius_km: { min: 0.1, max: 200, what: "radio del chofer asignado a la tienda en km" },
  // null (o vacío) = el mismo plazo que el primer anillo.
  store_offer_timeout_seconds: { min: 10, max: 900, int: true, nullable: true, what: "segundos para responder del chofer asignado" },
  max_turbos_morning: { min: 1, max: 30, int: true, what: "Turbos por chofer a la mañana" },
  max_turbos_other: { min: 1, max: 30, int: true, what: "Turbos por chofer en el resto del día" },
  pickup_minutes: { min: 0, max: 60, int: true, what: "minutos por retiro" },
  dropoff_minutes: { min: 0, max: 60, int: true, what: "minutos por entrega" },
  plan_margin_minutes: { min: 0, max: 60, int: true, what: "margen contra el fin de la franja" },
  fallback_speed_kmh: { min: 5, max: 80, what: "velocidad para estimar sin calles" },
  lote_split_minutes: { min: 1, max: 120, int: true, what: "minutos para partir un lote que nadie toma" },
};

// Anillos de búsqueda tienda → chofer: se recorren en orden, del más chico
// al más grande. Cada uno dice hasta qué distancia de la tienda busca, a
// cuántos choferes les ofrece a la vez y cuánto tienen para contestar.
const RING_RANGES = {
  radius_km: { min: 0.1, max: 200, what: "radio" },
  ring_size: { min: 1, max: 20, int: true, what: "choferes" },
  offer_timeout_seconds: { min: 10, max: 900, int: true, what: "segundos para responder" },
};
const MAX_RINGS = 5;

function shapeRings(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((r) => ({ radius_km: Number(r.radius_km), ring_size: Number(r.ring_size), offer_timeout_seconds: Number(r.offer_timeout_seconds) }));
}

// Errores de una lista de anillos (vacío = válida).
function validateRings(rings) {
  if (!Array.isArray(rings)) return ["rings debe ser una lista de anillos"];
  const errors = [];
  if (rings.length < 1 || rings.length > MAX_RINGS) errors.push(`tiene que haber entre 1 y ${MAX_RINGS} anillos`);
  rings.forEach((r, i) => {
    for (const [key, range] of Object.entries(RING_RANGES)) {
      const n = Number(r?.[key]);
      if (!Number.isFinite(n) || n < range.min || n > range.max || (range.int && !Number.isInteger(n))) {
        errors.push(`anillo ${i + 1}: ${range.what} fuera de rango (${range.min}–${range.max}${range.int ? ", entero" : ""})`);
      }
    }
    if (i > 0 && Number(r?.radius_km) < Number(rings[i - 1]?.radius_km)) {
      errors.push(`anillo ${i + 1}: el radio no puede ser menor que el del anillo ${i} (van del más chico al más grande)`);
    }
  });
  return errors;
}

// Plazo para contestar de una oferta según de dónde salió.
function offerTimeoutSeconds(cfg, source, ringIndex = 0) {
  if (source === "STORE") return cfg.store_offer_timeout_seconds ?? cfg.rings[0]?.offer_timeout_seconds ?? 60;
  return cfg.rings[ringIndex]?.offer_timeout_seconds ?? 60;
}

function validateConfigPatch(patch) {
  const clean = {};
  for (const key of Object.keys(patch ?? {})) {
    if (!CONFIG_COLUMNS.includes(key)) throw new TurboError(`campo desconocido: ${key}`, 400, "BAD_FIELD");
    const v = patch[key];
    if (key === "rings") {
      const errors = validateRings(v);
      if (errors.length) throw new TurboError(errors.join("; "), 400, "BAD_RINGS", { errors });
      clean.rings = JSON.stringify(shapeRings(v));
      continue;
    }
    if (key === "group_mode") {
      if (!["store", "free"].includes(v)) throw new TurboError("group_mode: «store» (un grupo por tienda) o «free» (varias tiendas)", 400, "BAD_VALUE");
      clean.group_mode = v;
      continue;
    }
    if (key === "active" || key === "lote_enabled") {
      if (typeof v !== "boolean") throw new TurboError(`${key} debe ser booleano`, 400, "BAD_VALUE");
      clean[key] = v;
      continue;
    }
    if (key === "scheduled_offer_at" || key === "quiet_from" || key === "morning_until") {
      const min = rules.toMinutes(v);
      const what = { quiet_from: "hora desde la que no se avisa", scheduled_offer_at: "hora de salida de los programados", morning_until: "hora en que termina el turno mañana" }[key];
      if (min === null) throw new TurboError(`${what} inválida (HH:MM)`, 400, "BAD_VALUE");
      clean[key] = rules.fromMinutes(min);
      continue;
    }
    const r = RANGES[key];
    if (r.nullable && (v === null || v === "")) {
      clean[key] = null;
      continue;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || n < r.min || n > r.max || (r.int && !Number.isInteger(n))) {
      throw new TurboError(`${r.what} fuera de rango (${r.min}–${r.max}${r.int ? ", entero" : ""})`, 400, "BAD_VALUE");
    }
    clean[key] = n;
  }
  return clean;
}

async function updateConfig(db, patch, { actor = null } = {}) {
  const clean = validateConfigPatch(patch);
  const keys = Object.keys(clean);
  if (!keys.length) return getConfig(db);
  const sets = keys.map((k, i) => `${k} = $${i + 1}`);
  const params = keys.map((k) => clean[k]);
  params.push(actor);
  await db.query(
    `UPDATE public.turbo_config SET ${sets.join(", ")}, updated_at = NOW(), updated_by = $${params.length} WHERE id = 1`,
    params
  );
  return getConfig(db);
}

// La vista de Turbo · En vivo: { vivo_popup?, vivo_lista? }. Solo esos dos
// campos (los parámetros del despacho van por updateConfig).
function validateVistaPatch(patch) {
  const opciones = { vivo_popup: VIVO_POPUP, vivo_lista: VIVO_LISTA };
  const clean = {};
  for (const key of Object.keys(patch ?? {})) {
    if (!opciones[key]) throw new TurboError(`campo desconocido: ${key}`, 400, "BAD_FIELD");
    if (!opciones[key].includes(patch[key])) throw new TurboError(`${key}: ${opciones[key].map((o) => `«${o}»`).join(", ")}`, 400, "BAD_VALUE");
    clean[key] = patch[key];
  }
  return clean;
}

async function updateVista(db, patch, { actor = null } = {}) {
  const clean = validateVistaPatch(patch);
  const keys = Object.keys(clean);
  if (!keys.length) return getConfig(db);
  const sets = keys.map((k, i) => `${k} = $${i + 1}`);
  const params = [...keys.map((k) => clean[k]), actor];
  await db.query(
    `UPDATE public.turbo_config SET ${sets.join(", ")}, updated_at = NOW(), updated_by = $${params.length} WHERE id = 1`,
    params
  );
  return getConfig(db);
}

const shapeWindow = (r) => ({
  id: r.id, weekday: r.weekday, starts_at: r.starts_at.slice(0, 5), ends_at: r.ends_at.slice(0, 5),
  deliver_by: r.deliver_by.slice(0, 5), active: r.active, updated_at: r.updated_at,
});

async function listWindows(db, { onlyActive = false } = {}) {
  const { rows } = await db.query(
    `SELECT id::int AS id, weekday, starts_at::text, ends_at::text, deliver_by::text, active, updated_at
       FROM public.turbo_delivery_windows ${onlyActive ? "WHERE active" : ""}
      ORDER BY weekday, starts_at`
  );
  return rows.map(shapeWindow);
}

// Reemplaza el set completo (mismo criterio que los cortes de tienda):
// lo que no viene, se borra. Espera un client con transacción abierta.
async function replaceWindows(db, rows, { actor = null } = {}) {
  const errors = rules.validateWindows(rows);
  if (errors.length) throw new TurboError(errors.join("; "), 400, "BAD_WINDOWS", { errors });
  await db.query(`DELETE FROM public.turbo_delivery_windows`);
  for (const w of rows) {
    await db.query(
      `INSERT INTO public.turbo_delivery_windows (weekday, starts_at, ends_at, deliver_by, active)
       VALUES ($1, $2, $3, $4, $5)`,
      [Number(w.weekday), w.starts_at, w.ends_at, w.deliver_by, w.active !== false]
    );
  }
  void actor;
  return listWindows(db);
}

// Para el panel: qué deliver_by proponer al cargar una franja nueva.
async function windowSuggestion(db, startsAt) {
  const cfg = await getConfig(db);
  return { starts_at: startsAt, deliver_by: rules.suggestDeliverBy(startsAt, cfg.promise_hours), promise_hours: cfg.promise_hours };
}

module.exports = { TurboError, offerTimeoutSeconds, validateRings, MAX_RINGS, getConfig, updateConfig, validateConfigPatch, updateVista, validateVistaPatch, VIVO_POPUP, VIVO_LISTA, listWindows, replaceWindows, windowSuggestion };
