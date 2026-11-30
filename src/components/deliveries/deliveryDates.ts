// Fechas de Lista de envíos, siempre en hora argentina.
//
// "Hoy" operativo en hora Argentina, nunca Date local del browser (mismo
// motivo y mismo patrón que EnviosLegacy.tsx: un usuario fuera de Argentina
// tendría un "hoy" distinto al que ya usa el backend).

export const ARGENTINA_TZ = "America/Argentina/Buenos_Aires";

export function getArgentinaDateKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ARGENTINA_TZ }).format(now);
}

const text = (value: unknown) => (value === null || value === undefined ? "" : String(value).trim());

export function normalizeDateInput(value: unknown) {
  const raw = text(value);
  if (!raw) return "";

  // Si el backend ya manda una fecha ISO/SQL, usamos la parte YYYY-MM-DD sin
  // pasar por Date para evitar corrimientos por zona horaria.
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  // Soporte defensivo para fechas tipo 29/6/2026 o 29/06/26.
  const argMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (argMatch) {
    const day = argMatch[1].padStart(2, "0");
    const month = argMatch[2].padStart(2, "0");
    const year = argMatch[3].length === 2 ? `20${argMatch[3]}` : argMatch[3];
    return `${year}-${month}-${day}`;
  }

  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

// dd/mm/aaaa hh:mm en hora argentina (24 h).
export function formatInArgentina(date: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("es-AR", {
      timeZone: ARGENTINA_TZ, day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((p) => [p.type, p.value]),
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

export function formatDate(value: string) {
  const raw = text(value);
  if (!raw) return "—";

  // El backend serializa los TIMESTAMP (hora local AR) como un instante ISO
  // en UTC («…T01:30:00.000Z» = 22:30 del día anterior en Argentina). Leído
  // como texto mostraría la hora y, de noche, el DÍA de UTC: distinto del día
  // argentino que usan los filtros. Un instante con zona se muestra en AR.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const instant = new Date(raw);
    if (!Number.isNaN(instant.getTime())) return formatInArgentina(instant);
  }

  // Sin zona (fecha o fecha-hora local): se muestra tal cual, sin pasar por Date.
  const sqlMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}))?/);
  if (sqlMatch) {
    const [, year, month, day, hour, minute] = sqlMatch;
    return `${day}/${month}/${year}${hour && minute ? ` ${hour}:${minute}` : ""}`;
  }

  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return formatInArgentina(date);
}

// "2026-11-17" → "17/11/2026" (claves de día, sin hora ni zona).
export function formatDayKey(key: string) {
  const m = text(key).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : text(key);
}

/* ---------- Protección del rango de fechas ----------
 * Todo lo que no es fecha se filtra en el navegador sobre lo que trae el
 * rango, así que el rango es lo que decide cuánto se descarga. No hay un
 * límite de días: un rango acotado (aunque sea largo) es una consulta
 * legítima. Los filtros se aplican solos, así que lo que se frena es lo
 * accidental (p. ej. un campo borrado a mitad de edición):
 *   · Desde > Hasta → inválido, no se consulta.
 *   · Rango incompleto (falta Desde, Hasta o los dos) → no se consulta solo:
 *     se avisa qué traería y se pide confirmación explícita. Sin "Desde" es
 *     TODO el historial.
 */
export type DateRangeCheck =
  | { kind: "ok" }
  | { kind: "invalid"; message: string }
  | { kind: "confirm"; message: string };

export function checkDateRange(dateFrom: string, dateTo: string): DateRangeCheck {
  if (dateFrom && dateTo && dateFrom > dateTo) {
    return { kind: "invalid", message: "La fecha «Desde» es posterior a «Hasta»." };
  }
  if (!dateFrom) {
    return {
      kind: "confirm",
      message: dateTo
        ? `Sin fecha «Desde» se consulta todo el historial hasta el ${formatDayKey(dateTo)}.`
        : "Sin fechas se consulta todo el historial de envíos.",
    };
  }
  if (!dateTo) {
    return {
      kind: "confirm",
      message: `Sin fecha «Hasta» se consulta desde el ${formatDayKey(dateFrom)} hasta hoy.`,
    };
  }
  return { kind: "ok" };
}
