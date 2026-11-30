// La zona horaria de la operación (el día del depósito, del Baúl). Explícita:
// el proceso de Node y la sesión de Postgres de producción pueden correr en UTC.
const AR_TZ = "America/Argentina/Buenos_Aires";

// «Hoy» y la hora en Buenos Aires, sin depender de la TZ del proceso: en un
// ambiente sin TZ, Node corre en UTC y desde las 21 h de acá ya es mañana.
const AR_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: AR_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const AR_TIME = new Intl.DateTimeFormat("en-GB", { timeZone: AR_TZ, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const part = (parts, type) => parts.find((p) => p.type === type).value;

// AAAA-MM-DD
function todayAr(now = new Date()) {
  const p = AR_DATE.formatToParts(now);
  return `${part(p, "year")}-${part(p, "month")}-${part(p, "day")}`;
}
// 0..23
const hourAr = (now = new Date()) => Number(part(AR_TIME.formatToParts(now), "hour"));
// HH:MM:SS, comparable con un TIME de Postgres.
function hhmmssAr(now = new Date()) {
  const p = AR_TIME.formatToParts(now);
  return `${part(p, "hour")}:${part(p, "minute")}:${part(p, "second")}`;
}

// Recuadro de la Argentina continental, con margen. Uno solo para todo el
// servidor (domicilio del chofer, ruteo por calles) y el mismo que `AR` de
// src/lib/routeOrder.ts (hasCoords del panel): si se cambia, cambiar los dos.
// Antes el domicilio usaba -55.5/-21.5 y el ruteo -56/-21.

const AR_BOUNDS = Object.freeze({ latMin: -56, latMax: -21, lngMin: -74, lngMax: -53 });

const inArgentina = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) &&
  lat >= AR_BOUNDS.latMin && lat <= AR_BOUNDS.latMax && lng >= AR_BOUNDS.lngMin && lng <= AR_BOUNDS.lngMax;

module.exports = { AR_TZ, AR_BOUNDS, inArgentina, todayAr, hourAr, hhmmssAr };
