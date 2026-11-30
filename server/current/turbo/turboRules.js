// Reglas puras del Turbo automático: franjas horarias, vencimiento por
// franja, distancia y ranking de choferes. Sin base de datos, probables
// de punta a punta con node:test.
//
// Las reglas de Mercado Libre para Turbo (radio, franjas) NO viven acá:
// vienen de turbo_config / turbo_delivery_windows y acá solo se aplican.

const DEFAULT_TZ = process.env.TZ || "America/Argentina/Buenos_Aires";

// Armar un Intl.DateTimeFormat cuesta (unos 0,15 ms) y GET /v2/turbo/live
// lo hacía varias veces por Turbo en cada sondeo: uno por zona y se reusa.
const FORMATTERS = new Map();
function formatterFor(tz) {
  let fmt = FORMATTERS.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    });
    FORMATTERS.set(tz, fmt);
  }
  return fmt;
}

// { year, month, day, hour, minute, second, weekday } en la zona pedida.
function localParts(date, tz = DEFAULT_TZ) {
  const d = date instanceof Date ? date : new Date(date);
  const out = {};
  for (const p of formatterFor(tz).formatToParts(d)) {
    if (p.type === "literal") continue;
    if (p.type === "weekday") out.weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.value);
    else out[p.type] = Number(p.value);
  }
  if (out.hour === 24) out.hour = 0;
  return out;
}

// "HH:MM" | "HH:MM:SS" → minutos desde medianoche, o null si no es válido.
function toMinutes(t) {
  if (typeof t !== "string") return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t.trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function fromMinutes(min) {
  const m = ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

// Fila activa cuyo día y rango horario contienen la hora local de compra.
// starts_at inclusive, ends_at exclusivo: 9:00-10:00 toma 9:59 y no 10:00.
function matchWindow(windows, purchaseAt, tz = DEFAULT_TZ) {
  const p = localParts(purchaseAt, tz);
  const minute = p.hour * 60 + p.minute;
  for (const w of windows ?? []) {
    if (w.active === false) continue;
    if (Number(w.weekday) !== p.weekday) continue;
    const s = toMinutes(w.starts_at), e = toMinutes(w.ends_at);
    if (s === null || e === null) continue;
    if (minute >= s && minute < e) return w;
  }
  return null;
}

// Instante (Date) en que vence la entrega: deliver_by de la franja, en la
// fecha local de la compra. Se calcula sin librerías: se arma el instante
// como si fuera UTC y se corrige por el desfase real de la zona.
function deadlineFor(window, purchaseAt, tz = DEFAULT_TZ) {
  const p = localParts(purchaseAt, tz);
  const min = toMinutes(window.deliver_by);
  if (min === null) throw new Error(`deliver_by inválido: ${window.deliver_by}`);
  return localToDate({ year: p.year, month: p.month, day: p.day, hour: Math.floor(min / 60), minute: min % 60 }, tz);
}

// Fecha local (partes) → Date. Dos pasadas para absorber cambios de offset.
function localToDate({ year, month, day, hour = 0, minute = 0, second = 0 }, tz = DEFAULT_TZ) {
  let guess = Date.UTC(year, month - 1, day, hour, minute, second);
  for (let i = 0; i < 2; i++) {
    const q = localParts(new Date(guess), tz);
    const asUtc = Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute, q.second);
    guess += Date.UTC(year, month - 1, day, hour, minute, second) - asUtc;
  }
  return new Date(guess);
}

// "YYYY-MM-DD" local (mismo criterio que routeService.todayLocal).
function localDateString(date, tz = DEFAULT_TZ) {
  const p = localParts(date, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

// "YYYY-MM-DD" de un día que existe: 2026-02-30 pasa el formato y Postgres
// contestaba con un 500 y su propio texto.
function isDateString(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// Sugerencia de deliver_by al cargar una franja: inicio + promesa.
// Una franja no puede cruzar la medianoche (el CHECK exige deliver_by >
// starts_at), asi que sugerir "00:00" para una que arranca 21:00 es proponer
// algo que el propio sistema rechaza: en ese caso no se sugiere nada.
function suggestDeliverBy(startsAt, promiseHours) {
  const s = toMinutes(startsAt);
  if (s === null) return null;
  const d = s + Math.round(Number(promiseHours) * 60);
  if (d > 23 * 60 + 59) return null;
  return fromMinutes(d);
}

function haversineKm(a, b) {
  const toRad = (x) => (Number(x) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(b.latitude) - toRad(a.latitude);
  const dLng = toRad(b.longitude) - toRad(a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Coordenadas que sirven para medir: las dos cargadas, en rango (una cargada
// sin el punto, como -34603722, no es una ubicación) y distintas de (0,0).
function hasCoords(p) {
  if (p?.latitude == null || p?.longitude == null || p.latitude === "" || p.longitude === "") return false;
  const lat = Number(p.latitude), lng = Number(p.longitude);
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
}

// Los N candidatos más cercanos a target, con distance_km. `exclude` es un
// Set de driver_id que ya fueron ofertados o no pueden tomar el turbo;
// `maxKm` deja afuera a los que están más lejos que eso de la tienda.
function rankCandidates(candidates, target, { ringSize = 3, exclude = new Set(), maxKm = null } = {}) {
  if (!hasCoords(target)) return [];
  return (candidates ?? [])
    .filter((c) => !exclude.has(c.driver_id) && hasCoords(c))
    .map((c) => ({ ...c, distance_km: Math.round(haversineKm(c, target) * 100) / 100 }))
    .filter((c) => maxKm == null || c.distance_km <= Number(maxKm))
    .sort((a, b) => a.distance_km - b.distance_km || a.driver_id - b.driver_id)
    .slice(0, Math.max(1, Number(ringSize) || 1));
}

// El próximo chofer asignado a la tienda al que corresponde ofrecerle el
// turbo antes que a los más cercanos: el primero, en el orden de la tienda,
// que no fue ofertado todavía, tiene posición y está a `radiusKm` o menos de
// la tienda. `assigned` va ordenado por prioridad ([{ driver_id }]);
// `candidates` son los choferes aptos con posición vigente. null = ninguno.
function pickStoreDriver(assigned, candidates, target, { radiusKm, exclude = new Set() } = {}) {
  if (!hasCoords(target)) return null;
  const byDriver = new Map((candidates ?? []).map((c) => [c.driver_id, c]));
  for (const a of assigned ?? []) {
    if (exclude.has(a.driver_id)) continue;
    const c = byDriver.get(a.driver_id);
    if (!c || !hasCoords(c)) continue;
    const distance = Math.round(haversineKm(c, target) * 100) / 100;
    if (distance <= Number(radiusKm)) return { ...c, distance_km: distance };
  }
  return null;
}

// Errores de un set de franjas (vacío = válido). Se validan todas juntas:
// formato, orden interno y que no se solapen dentro del mismo día.
function validateWindows(rows) {
  const errors = [];
  if (!Array.isArray(rows)) return ["windows debe ser una lista"];
  const byDay = new Map();
  rows.forEach((w, i) => {
    const tag = `franja ${i + 1}`;
    const wd = Number(w?.weekday);
    if (!Number.isInteger(wd) || wd < 0 || wd > 6) errors.push(`${tag}: weekday inválido (0=domingo … 6=sábado)`);
    const s = toMinutes(w?.starts_at), e = toMinutes(w?.ends_at), d = toMinutes(w?.deliver_by);
    if (s === null) errors.push(`${tag}: starts_at inválido (HH:MM)`);
    if (e === null) errors.push(`${tag}: ends_at inválido (HH:MM)`);
    if (d === null) errors.push(`${tag}: deliver_by inválido (HH:MM)`);
    if (s !== null && e !== null && e <= s) errors.push(`${tag}: ends_at debe ser posterior a starts_at`);
    if (s !== null && d !== null && d <= s) errors.push(`${tag}: la franja no puede cruzar la medianoche (el vencimiento ${w?.deliver_by} cae antes que el inicio ${w?.starts_at})`);
    if (w?.active === false) return;
    if (Number.isInteger(wd) && s !== null && e !== null) {
      const list = byDay.get(wd) ?? [];
      list.push({ i, s, e });
      byDay.set(wd, list);
    }
  });
  for (const [wd, list] of byDay) {
    list.sort((a, b) => a.s - b.s);
    for (let k = 1; k < list.length; k++) {
      if (list[k].s < list[k - 1].e) errors.push(`franjas ${list[k - 1].i + 1} y ${list[k].i + 1} se solapan (día ${wd})`);
    }
  }
  return errors;
}

/* =========================
   Promesa de entrega de Mercado Libre
   ========================= */

// Las franjas de Turbo de ML son de 2 h (known_frame): si el crudo no trae el
// fin, se toma el inicio + 2 h.
const PROMISE_FRAME_HOURS = 2;

// La promesa de un envío, de su fila de delivery_ml_data:
// estimated_delivery_date (inicio de la franja) y estimated_delivery_end (el
// fin, que no tiene columna: sale del crudo, shipping_option.
// estimated_delivery_time.offset.date). null si no hay promesa.
function promiseOf(ml) {
  const start = ml?.estimated_delivery_date ? new Date(ml.estimated_delivery_date) : null;
  if (!start || Number.isNaN(start.getTime())) return null;
  let end = ml.estimated_delivery_end ? new Date(ml.estimated_delivery_end) : null;
  const endEstimated = !end || Number.isNaN(end.getTime()) || end <= start;
  if (endEstimated) end = new Date(start.getTime() + PROMISE_FRAME_HOURS * 3600_000);
  return { start, end, endEstimated };
}

// "YYYY-MM-DD" del día prometido si es posterior al de `now` (el Turbo queda
// programado para ese día), o null si ML lo prometió para hoy o para un día
// que ya pasó: ese se despacha hoy (ver todayDeadline).
function scheduledDay(promise, now, tz = DEFAULT_TZ) {
  if (!promise) return null;
  const day = localDateString(promise.start, tz);
  return day > localDateString(now, tz) ? day : null;
}

// Vencimiento de un Turbo que se despacha hoy (Lean, 10-nov-2026: «que use la
// promesa de ML cuando venga»). Si ML lo prometió para hoy y mandó el fin de
// la franja, vence ahí: cada tienda tiene en ML sus propios rangos, que la
// tabla única de Lynx no conoce (COMIC CENTER no tiene el de 9 a 10, así que
// una compra de las 9:46 ML la promete de 11 a 13). Si no (sin promesa, como
// los de LightData; sin el fin, o para otro día), la franja de Lynx en la que
// se compró. `start` es el inicio de la franja que se muestra, solo cuando
// sale de ML. null si no hay ninguna de las dos.
function todayDeadline(promise, window, purchaseAt, now, tz = DEFAULT_TZ) {
  if (promise && !promise.endEstimated && localDateString(promise.start, tz) === localDateString(now, tz)) {
    return { deadline: promise.end, start: promise.start, from: "ML" };
  }
  if (window) return { deadline: deadlineFor(window, purchaseAt, tz), start: null, from: "LYNX" };
  return null;
}

// Horario sin avisos no urgentes: desde `from` (21:00) hasta `until` (la hora
// de salida de los programados, 08:30), cruzando la medianoche. Sin una hora
// válida, nunca.
function isQuiet(now, from, until, tz = DEFAULT_TZ) {
  const a = toMinutes(from), b = toMinutes(until);
  if (a === null || b === null || a === b) return false;
  const p = localParts(now, tz);
  const m = p.hour * 60 + p.minute;
  return a > b ? m >= a || m < b : m >= a && m < b;
}

// Cuándo sale a ofrecerse un programado: el día prometido, a la hora de
// salida de la configuración (turbo_config.scheduled_offer_at, "08:30").
function activationAt(day, offerAt, tz = DEFAULT_TZ) {
  const [year, month, dayOfMonth] = String(day).split("-").map(Number);
  const min = toMinutes(offerAt) ?? toMinutes("08:30");
  return localToDate({ year, month, day: dayOfMonth, hour: Math.floor(min / 60), minute: min % 60 }, tz);
}

/* =========================
   Tope de Turbos por chofer
   ========================= */

// Turno de un Turbo para el tope: «mañana» si su franja termina hasta
// `morningUntil` (turbo_config.morning_until, 13:00), «resto» si no.
function shiftOf(deadline, morningUntil = "13:00", tz = DEFAULT_TZ) {
  const lim = toMinutes(morningUntil) ?? toMinutes("13:00");
  const p = localParts(deadline, tz);
  return p.hour * 60 + p.minute <= lim ? "morning" : "other";
}

// Cuántos Turbos abiertos puede llevar el chofer en ese turno: el suyo
// (driver_data.turbo_max_morning / turbo_max_other) o, si no tiene, el general.
function capFor(driver, cfg, shift) {
  const own = shift === "morning" ? driver?.turbo_max_morning : driver?.turbo_max_other;
  if (own != null && Number.isInteger(Number(own))) return Number(own);
  return shift === "morning" ? cfg.max_turbos_morning : cfg.max_turbos_other;
}

module.exports = {
  shiftOf, capFor,
  DEFAULT_TZ, localParts, toMinutes, fromMinutes, matchWindow, deadlineFor, localToDate, localDateString, isDateString,
  suggestDeliverBy, haversineKm, hasCoords, rankCandidates, pickStoreDriver, validateWindows,
  PROMISE_FRAME_HOURS, promiseOf, scheduledDay, todayDeadline, activationAt, isQuiet,
};
