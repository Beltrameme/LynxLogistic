// Rondas fijas de colecta: la plantilla («Norte 1»: estas tiendas, en este
// orden) y sus salidas (a qué hora, qué días, con qué chofer habitual). Cada
// noche se generan los recorridos reales del día siguiente a partir de acá,
// y lo único que queda por hacer es asignar o cambiar el chofer.
//
// Lo dijo Nico (12-sep): «las colectas mayormente son fijas y lo que cambia
// son los choferes». A veces se sale más de una vez por día: por eso una
// plantilla tiene N salidas, cada una con sus días.
//
// La confirmación: al generar un recorrido con chofer se le avisa por la app
// y él contesta si puede o no. Sin respuesta, el recorrido sigue asignado y
// figura «sin confirmar» (decisión del 12-sep); pasada la hora límite, vencido.

const svc = require("./routeService");
const { direccionConLocalidad } = require("./storeAddress");
const { RouteError } = svc;
// Semana operativa viernes-a-jueves en hora Argentina: NO se reinventa acá,
// se reusa la misma definición que ya usa Liquidaciones (ver informe
// "LYNX — Colectas: diseño ajustado", punto 1). `argentinaTodayDate()`
// devuelve un Date (medianoche UTC que representa el calendario argentino
// de HOY), independiente del TZ del proceso.
const { argentinaTodayDate, currentWeekRange, addDaysToKey, formatDateKey, argentinaNowParts } = require("../../legacy/performance/performance.periods");
const { todayAr, hourAr, hhmmssAr } = require("../utils/argentina");

// "Hoy"/"mañana" en Argentina como clave de fecha (YYYY-MM-DD), siempre por
// zona horaria explícita -- nunca el reloj/TZ del proceso. Lo usan tanto el
// endpoint de confirmación masiva (default = mañana) como el job de las
// 17:00 (ver confirmationPrepJob.js).
function argentinaTodayKey() {
  return formatDateKey(argentinaTodayDate());
}
function argentinaTomorrowKey() {
  return addDaysToKey(argentinaTodayKey(), 1);
}

const WEEKDAY_NAMES = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const CONFIRMATIONS = ["ACCEPTED", "DECLINED"];

/* =========================
   Reglas puras
   ========================= */

// Días de la semana como en store_cutoffs: 0 = domingo … 6 = sábado.
function normalizeWeekdays(input) {
  const xs = Array.isArray(input) ? input : [];
  const out = [...new Set(xs.map(Number))].sort((a, b) => a - b);
  if (!out.length) throw new RouteError("weekdays requerido: al menos un día", 400);
  if (out.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new RouteError(`weekday inválido: ${out.join(",")}`, 400);
  return out;
}

// Días de una tienda dentro de la colecta (informe de Lautaro punto 7):
// null/ausente = todos los días en que sale la colecta.
function normalizeStopWeekdays(input, storeId) {
  if (input === null || input === undefined) return null;
  if (!Array.isArray(input) || !input.length) throw new RouteError(`la tienda ${storeId} tiene que salir al menos un día en esta colecta`, 400);
  return normalizeWeekdays(input);
}

// ¿La parada va ese día de la semana? (weekdays de la parada; null = todos)
const stopGoesOn = (stop, weekday) => !Array.isArray(stop.weekdays) || stop.weekdays.map(Number).includes(Number(weekday));

// Grupo de la colecta (punto 10): texto libre, vacío = sin grupo.
function normalizeGroupName(input) {
  if (input === null || input === undefined) return null;
  const v = String(input).replace(/\s+/g, " ").trim();
  if (!v) return null;
  if (v.length > 80) throw new RouteError("el grupo puede tener hasta 80 caracteres", 400);
  return v;
}

function normalizeTime(input) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(String(input ?? "").trim());
  if (!m) throw new RouteError(`departure_time inválida: ${input}`, 400);
  return `${m[1].padStart(2, "0")}:${m[2]}:00`;
}

// Horario de retiro por tienda: opcional (una parada puede no tenerlo
// todavía). No confundir con store_cutoffs (el corte lo define la tienda,
// esto es cuándo pasa el chofer) ni con normalizeTime (esa exige un valor).
function normalizeOptionalTime(input) {
  if (input === null || input === undefined || input === "") return null;
  return normalizeTime(input);
}

// Orden por horario ascendente, igual que pide la pantalla: sin horario va
// al final, y entre iguales (o entre dos sin horario) se conserva el orden
// de entrada -- Array.prototype.sort es estable, así que alcanza con que el
// comparador nunca diga "iguales" devuelva 0 real entre horarios iguales.
function sortByPickupTime(stops) {
  return stops
    .map((s, i) => ({ ...s, _i: i }))
    .sort((a, b) => {
      if (a.pickup_time && b.pickup_time) return a.pickup_time < b.pickup_time ? -1 : a.pickup_time > b.pickup_time ? 1 : a._i - b._i;
      if (a.pickup_time && !b.pickup_time) return -1;
      if (!a.pickup_time && b.pickup_time) return 1;
      return a._i - b._i;
    })
    .map(({ _i, ...s }) => s);
}

const validDate = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`));
function weekdayOf(dateStr) {
  if (!validDate(dateStr)) throw new RouteError(`fecha inválida: ${dateStr}`, 400);
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// La fecha y la hora de Buenos Aires, aunque el proceso corra en otra zona.
// hhmmssLocal es comparable con `departure_time` (TIME de Postgres).
const todayLocal = todayAr;
const hourLocal = hourAr;
const hhmmssLocal = hhmmssAr;

// El estado de la confirmación tal como lo ve el panel: null si el recorrido
// no viene de una ronda fija o no tiene chofer.
function confirmationState(route, { now = new Date(), deadlineHour = 7 } = {}) {
  // Ya no exige template_id (ver informe "LYNX — Colectas: aprobación
  // arquitectónica y plan de implementación", Etapa A, punto 3): una
  // colecta eventual con chofer asignado también tiene un estado de
  // confirmación real, aunque nunca pase por el job de las 17:00.
  if (!route?.driver_id) return null;
  if (route.driver_confirmation === "ACCEPTED") return "ACCEPTED";
  if (route.driver_confirmation === "DECLINED") return "DECLINED";
  if (["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(route.status)) return "PENDING";
  const date = String(route.scheduled_date).slice(0, 10);
  const today = todayLocal(now);
  const overdue = date < today || (date === today && hourLocal(now) >= deadlineHour);
  return overdue ? "OVERDUE" : "PENDING";
}

const prettyDate = (dateStr) => {
  const d = new Date(`${dateStr}T12:00:00Z`);
  return `${WEEKDAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
};
const hhmm = (t) => String(t ?? "").slice(0, 5);

/* =========================
   Plantillas
   ========================= */

async function listTemplates(db, { includeInactive = false } = {}) {
  const { rows } = await db.query(
    `SELECT t.id, t.name, t.group_name, t.type, t.warehouse_id, t.notes, t.active, t.created_by, t.created_at, t.updated_at
       FROM public.route_templates t
      WHERE ($1::boolean OR t.active)
      ORDER BY t.active DESC, t.group_name NULLS LAST, t.name`,
    [includeInactive]
  );
  for (const t of rows) await hydrate(db, t);
  return rows;
}

async function getTemplate(db, id) {
  const { rows } = await db.query(
    `SELECT id, name, group_name, type, warehouse_id, notes, active, created_by, created_at, updated_at FROM public.route_templates WHERE id = $1`,
    [id]
  );
  if (!rows.length) throw new RouteError("Ronda inexistente", 404);
  return hydrate(db, rows[0]);
}

async function hydrate(db, t) {
  const stops = await db.query(
    `SELECT s.sequence, s.store_id::int AS store_id, s.pickup_time, s.weekdays, sd.nombre_fantasia AS store_name, sd.cliente AS store_cliente, sd.direccion, sd.localidad, sd.postal_code_norm AS postal_code
       FROM public.route_template_stops s JOIN public.store_data sd ON sd.id = s.store_id
      WHERE s.template_id = $1 ORDER BY s.sequence`,
    [t.id]
  );
  const deps = await db.query(
    `SELECT d.id, d.departure_time, d.weekdays, d.window_seq, d.default_driver_id::int AS default_driver_id, d.active,
            u.username AS default_driver_username, u.first_name AS default_driver_first_name, u.last_name AS default_driver_last_name
       FROM public.route_template_departures d
       LEFT JOIN public.driver_data dd ON dd.id = d.default_driver_id
       LEFT JOIN public.users u ON u.id = dd.user_id
      WHERE d.template_id = $1 ORDER BY d.departure_time`,
    [t.id]
  );
  t.stops = stops.rows.map(({ direccion, localidad, ...st }) => ({ ...st, store_address: direccionConLocalidad(direccion, localidad) }));
  t.departures = deps.rows;
  return t;
}

// `stores` acepta la forma vieja (array de ids, compatibilidad con
// callers/tests existentes) y la nueva ({ store_id, pickup_time? }): el
// horario es opcional. El orden final NO es el de entrada: se reordena acá
// por horario ascendente (sortByPickupTime) -- "sequence" siempre refleja
// ese orden, nunca el que mandó el cliente.
async function replaceStops(db, templateId, stores) {
  const list = Array.isArray(stores) ? stores : [];
  const parsed = list.map((x) => (typeof x === "object" && x !== null
    ? { store_id: Number(x.store_id), pickup_time: normalizeOptionalTime(x.pickup_time), weekdays: normalizeStopWeekdays(x.weekdays, x.store_id) }
    : { store_id: Number(x), pickup_time: null, weekdays: null }));
  if (!parsed.length || parsed.some((s) => !Number.isInteger(s.store_id))) throw new RouteError("stores requerido: la lista de tiendas en orden", 400);
  const ids = parsed.map((s) => s.store_id);
  if (new Set(ids).size !== ids.length) throw new RouteError("una tienda no puede estar dos veces en la misma ronda", 400);
  const found = await db.query(`SELECT id::int AS id FROM public.store_data WHERE id = ANY($1::bigint[])`, [ids]);
  const ok = new Set(found.rows.map((r) => r.id));
  const missing = ids.filter((i) => !ok.has(i));
  if (missing.length) throw new RouteError(`tiendas inexistentes: ${missing.join(", ")}`, 400);
  const ordered = sortByPickupTime(parsed);
  await db.query(`DELETE FROM public.route_template_stops WHERE template_id = $1`, [templateId]);
  for (let i = 0; i < ordered.length; i++) {
    await db.query(
      `INSERT INTO public.route_template_stops (template_id, sequence, store_id, pickup_time, weekdays) VALUES ($1,$2,$3,$4,$5)`,
      [templateId, i + 1, ordered[i].store_id, ordered[i].pickup_time, ordered[i].weekdays]
    );
  }
}

async function replaceDepartures(db, templateId, departures) {
  const list = Array.isArray(departures) ? departures : [];
  if (!list.length) throw new RouteError("departures requerido: al menos una salida", 400);
  const norm = list.map((d) => ({
    id: d.id ? Number(d.id) : null,
    departure_time: normalizeTime(d.departure_time),
    weekdays: normalizeWeekdays(d.weekdays),
    window_seq: Math.max(1, Number(d.window_seq ?? 1) || 1),
    default_driver_id: d.default_driver_id === null || d.default_driver_id === undefined || d.default_driver_id === "" ? null : Number(d.default_driver_id),
    active: d.active !== false,
  }));
  if (new Set(norm.map((d) => d.departure_time)).size !== norm.length) throw new RouteError("dos salidas a la misma hora", 400);
  for (const d of norm) {
    if (d.default_driver_id !== null) {
      const drv = await db.query(`SELECT id FROM public.driver_data WHERE id = $1 AND active IS DISTINCT FROM false`, [d.default_driver_id]);
      if (!drv.rows.length) throw new RouteError(`chofer ${d.default_driver_id} inexistente o inactivo`, 400);
    }
  }
  // Las salidas que ya existen se actualizan (conservan su id, y con él los
  // recorridos ya generados); las que no vienen se borran.
  const keep = [];
  const driverChanges = []; // salidas existentes cuyo chofer habitual cambió
  for (const d of norm) {
    if (d.id) {
      const prev = await db.query(
        `SELECT default_driver_id::int AS default_driver_id FROM public.route_template_departures WHERE id = $1 AND template_id = $2`,
        [d.id, templateId]
      );
      const r = await db.query(
        `UPDATE public.route_template_departures SET departure_time = $3, weekdays = $4, window_seq = $5, default_driver_id = $6, active = $7
          WHERE id = $1 AND template_id = $2 RETURNING id`,
        [d.id, templateId, d.departure_time, d.weekdays, d.window_seq, d.default_driver_id, d.active]
      );
      if (r.rows.length) {
        keep.push(d.id);
        const before = prev.rows[0]?.default_driver_id ?? null;
        if (before !== d.default_driver_id) driverChanges.push({ departure_id: d.id, from: before, to: d.default_driver_id, active: d.active });
        continue;
      }
    }
    const r = await db.query(
      `INSERT INTO public.route_template_departures (template_id, departure_time, weekdays, window_seq, default_driver_id, active)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [templateId, d.departure_time, d.weekdays, d.window_seq, d.default_driver_id, d.active]
    );
    keep.push(r.rows[0].id);
  }
  await db.query(`DELETE FROM public.route_template_departures WHERE template_id = $1 AND NOT (id = ANY($2::int[]))`, [templateId, keep]);
  return driverChanges;
}

// Cambiar el chofer habitual de una salida tiene que llegar a los recorridos
// que esa salida ya generó de hoy en adelante (generateHorizon deja armadas
// dos semanas): generateForDate saltea lo que ya existe, así que sin esto
// los recorridos futuros quedaban para siempre con el chofer anterior.
//
// Solo se toca lo que sigue el default viejo: recorridos PLANNED/ASSIGNED
// (todavía sin salir) cuyo driver_id es el chofer habitual anterior. Si
// alguien reasignó uno a mano a otro chofer, esa decisión se respeta. Va por
// svc.assignDriver, así que valida el chofer, pasa PLANNED→ASSIGNED (o
// vuelve a PLANNED si el nuevo default es null) y resetea aviso y
// confirmación: el job de rondas le avisa al chofer nuevo. Los que no se
// pueden mover (p. ej. el chofer ya retiró paquetes) se devuelven en
// `skipped` en vez de abortar el guardado de la plantilla.
// No abre savepoints: updateTemplate también se llama con el pool directo.
// Los RouteError de assignDriver salen antes de escribir nada, así que no
// dejan la transacción abortada.
async function reassignFutureRoutes(db, changes, { actor = null, now = new Date() } = {}) {
  const reassigned = [];
  const skipped = [];
  const today = todayLocal(now);
  for (const c of changes) {
    if (!c.active) continue; // salida dada de baja: no se avisa ni se mueve nada
    const { rows } = await db.query(
      `SELECT id::int AS id FROM public.routes
        WHERE template_departure_id = $1 AND scheduled_date >= $2::date
          AND status IN ('PLANNED','ASSIGNED') AND driver_id IS NOT DISTINCT FROM $3::bigint
        ORDER BY scheduled_date, id`,
      [c.departure_id, today, c.from]
    );
    for (const { id } of rows) {
      try {
        await svc.assignDriver(db, id, c.to, { actor });
        reassigned.push(id);
      } catch (err) {
        if (!(err instanceof RouteError)) throw err;
        skipped.push({ id, reason: err.message });
      }
    }
  }
  return { reassigned, skipped };
}

async function createTemplate(db, { name, group_name = null, warehouse_id = null, notes = null, stores = [], departures = [], created_by = null }) {
  const nm = String(name ?? "").trim();
  if (!nm) throw new RouteError("name requerido", 400);
  const { rows } = await db.query(
    `INSERT INTO public.route_templates (name, group_name, warehouse_id, notes, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [nm, normalizeGroupName(group_name), warehouse_id, notes, created_by]
  );
  const id = rows[0].id;
  await replaceStops(db, id, stores);
  await replaceDepartures(db, id, departures);
  return getTemplate(db, id);
}

async function updateTemplate(db, id, { name, group_name, notes, active, warehouse_id, stores, departures, actor = null } = {}) {
  await getTemplate(db, id);
  const sets = [];
  const vals = [id];
  const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (name !== undefined) { const nm = String(name ?? "").trim(); if (!nm) throw new RouteError("name requerido", 400); set("name", nm); }
  if (group_name !== undefined) set("group_name", normalizeGroupName(group_name));
  if (notes !== undefined) set("notes", notes);
  if (active !== undefined) set("active", !!active);
  if (warehouse_id !== undefined) set("warehouse_id", warehouse_id);
  if (sets.length) await db.query(`UPDATE public.route_templates SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1`, vals);
  // Importante (ver constraint 2 del diseño ajustado): editar una plantilla
  // nunca pisa un recorrido ya generado -- generateForDate (llamado aparte,
  // ver templates.js) solo crea fechas que todavía no existen. Un recorrido
  // futuro ya generado, confirmado o no, conserva exactamente las
  // tiendas/horarios con los que se generó aunque la plantilla cambie
  // después; resincronizar los pendientes queda para la Fase 2 (junto con
  // "pedir confirmación", que es el lugar natural para combinarlo con un
  // re-aviso explícito). Única excepción: el CHOFER HABITUAL de una salida,
  // que sí se propaga a los recorridos futuros que todavía lo tienen
  // (ver reassignFutureRoutes).
  if (stores !== undefined) await replaceStops(db, id, stores);
  let driverChanges = [];
  if (departures !== undefined) driverChanges = await replaceDepartures(db, id, departures);
  const template = await getTemplate(db, id);
  if (driverChanges.length) {
    const r = await reassignFutureRoutes(db, driverChanges, { actor });
    // Solo si hubo algo que informar: no cambia la forma de la respuesta de siempre.
    if (r.reassigned.length) template.reassigned_routes = r.reassigned;
    if (r.skipped.length) template.reassign_skipped = r.skipped;
  }
  return template;
}

/* =========================
   Sincronización con la plantilla (26-nov)
   ========================= */

// Pedido de Lautaro con un coordinador (26-nov): editar una colecta no
// cambiaba sus recorridos ya generados, y el chofer salía con las tiendas y
// la hora viejas. Esto deja los recorridos futuros que todavía no salieron
// iguales a la plantilla:
//
//   - La salida ya no existe, está apagada, ya no sale ese día de la semana,
//     o la plantilla quedó inactiva → se elimina el recorrido (sin anotarlo
//     como día salteado: si se vuelve a encender, se genera solo).
//   - Si no → tiendas, horario de retiro, pasada y hora de salida como la
//     plantilla. Lo que cambia algo de eso deja la confirmación del chofer
//     en pendiente (agregar/quitar paradas ya lo hacía; la hora y el horario
//     de retiro, acá).
//
// No se toca, y se devuelve en `skipped` con el motivo:
//   - lo que ya tuvo actividad (mismos motivos que deleteRoute);
//   - lo de hoy cuya hora de salida ya pasó (el chofer puede estar en camino
//     aunque no lo haya marcado);
//   - lo editado a mano para ese día (routes.manually_edited_at), salvo con
//     `force` (botón «Resincronizar»), que lo pisa y borra la marca.
//
// El chofer habitual sigue yendo por reassignFutureRoutes (updateTemplate).
// Nunca notifica: devuelve en `renotify` los recorridos cuyo aviso ya se
// había mandado y cambiaron -- el caller los vuelve a avisar después del
// commit. Lo que todavía no se avisó recibe el aviso normal del job.
//
// Necesita una transacción abierta (usa SAVEPOINT por recorrido, para que
// uno que no se puede tocar no aborte el guardado de la plantilla).
async function syncFutureRoutes(db, templateId, { actor = null, now = new Date(), force = false } = {}) {
  const t = await getTemplate(db, templateId);
  const today = todayLocal(now);
  const nowTime = hhmmssLocal(now);
  const manualCol = (await db.query(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'manually_edited_at') AS ok`
  )).rows[0].ok;
  const { rows: routes } = await db.query(
    `SELECT r.id::int AS id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date, r.departure_time, r.notes,
            r.template_departure_id::int AS template_departure_id, r.driver_id::int AS driver_id, r.status,
            r.driver_notified_at, ${manualCol ? "r.manually_edited_at" : "NULL::timestamptz AS manually_edited_at"}
       FROM public.routes r
      WHERE r.template_id = $1 AND r.type = 'PICKUP' AND r.status IN ('PLANNED','ASSIGNED') AND r.scheduled_date >= $2::date
      ORDER BY r.scheduled_date, r.departure_time, r.id
      FOR UPDATE OF r`,
    [templateId, today]
  );
  const deps = new Map(t.departures.map((d) => [Number(d.id), d]));
  // Las tiendas de cada fecha: las que van ese día de la semana (punto 7).
  const wantedOn = (date) => t.stops.filter((s) => stopGoesOn(s, weekdayOf(date)))
    .map((s) => ({ store_id: Number(s.store_id), pickup_time: s.pickup_time ? hhmm(s.pickup_time) : null }));
  const result = { updated: [], removed: [], skipped: [], renotify: [] };

  for (const r of routes) {
    const date = r.scheduled_date;
    const dep = r.template_departure_id ? deps.get(r.template_departure_id) : null;
    const wanted = wantedOn(date);
    const wantedIdx = new Map(wanted.map((s, i) => [s.store_id, i]));
    const exists = t.active && dep && dep.active && (dep.weekdays ?? []).map(Number).includes(weekdayOf(date)) && wanted.length > 0;

    // Qué habría que cambiar. Si no hay nada, no se informa nada.
    let plan;
    if (!exists) {
      plan = { remove: true, why: !t.active ? "colecta dada de baja" : !dep ? "salida borrada" : !dep.active ? "salida apagada" : !wanted.length ? "ninguna tienda de la colecta va ese día" : "ya no sale ese día" };
    } else {
      const { rows: cur } = await db.query(
        `SELECT rs.id::int AS stop_id, p.store_id::int AS store_id, p.pickup_time_snapshot AS pickup_time, p.window_snapshot AS window_seq
           FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
          WHERE rs.route_id = $1 ORDER BY rs.sequence, rs.id`,
        [r.id]
      );
      const have = new Set(cur.map((c) => c.store_id).filter((x) => x !== null));
      const toRemove = cur.filter((c) => c.store_id === null || !wantedIdx.has(c.store_id));
      const toAdd = wanted.filter((w) => !have.has(w.store_id));
      const toUpdate = cur.filter((c) => c.store_id !== null && wantedIdx.has(c.store_id)).filter((c) => {
        const w = wanted[wantedIdx.get(c.store_id)];
        return (c.pickup_time ? hhmm(c.pickup_time) : null) !== w.pickup_time || Number(c.window_seq ?? 1) !== Number(dep.window_seq ?? 1);
      });
      const kept = cur.filter((c) => c.store_id !== null && wantedIdx.has(c.store_id)).map((c) => c.store_id);
      const orderChanged = kept.some((s, i) => i > 0 && wantedIdx.get(kept[i - 1]) > wantedIdx.get(s));
      const timeChanged = hhmm(r.departure_time) !== hhmm(dep.departure_time);
      if (!toRemove.length && !toAdd.length && !toUpdate.length && !orderChanged && !timeChanged) continue;
      plan = { remove: false, toRemove, toAdd, toUpdate, orderChanged, timeChanged, dep };
    }

    const skip = (reason) => result.skipped.push({ id: r.id, scheduled_date: date, reason });
    if (date === today && String(r.departure_time ?? "") <= nowTime) { skip("la salida de hoy ya pasó"); continue; }
    if (r.manually_edited_at && !force) { skip("editada a mano para ese día"); continue; }
    const route = await svc.loadRoute(db, r.id, { lock: true });
    const reasons = await svc.routeActivityReasons(db, route);
    if (reasons.length) { skip(`ya tuvo actividad: ${reasons.join("; ")}`); continue; }

    const wasNotified = !!r.driver_notified_at;
    await db.query("SAVEPOINT sync_ruta");
    try {
      if (plan.remove) {
        await svc.deleteRoute(db, r.id, { actor, markSkip: false });
        result.removed.push({ id: r.id, scheduled_date: date, departure_time: hhmm(r.departure_time), driver_id: r.driver_id, reason: plan.why });
      } else {
        const { dep: d } = plan;
        const changes = [];
        for (const c of plan.toRemove) await svc.removeStop(db, r.id, c.stop_id, { actor });
        for (const w of plan.toAdd) {
          await svc.addStop(db, r.id, { type: "PICKUP", store_id: w.store_id, window_seq: d.window_seq, pickup_time: w.pickup_time }, { actor });
        }
        if (plan.toRemove.length || plan.toAdd.length) changes.push("tiendas");
        for (const c of plan.toUpdate) {
          const w = wanted[wantedIdx.get(c.store_id)];
          const cutoff = await svc.cutoffFor(db, c.store_id, date, d.window_seq);
          await db.query(
            `UPDATE public.route_stop_pickups SET pickup_time_snapshot = $2, window_snapshot = $3, cutoff_snapshot = $4 WHERE route_stop_id = $1`,
            [c.stop_id, w.pickup_time, d.window_seq, cutoff]
          );
        }
        if (plan.toUpdate.length) changes.push("horarios de retiro");
        if (plan.timeChanged) {
          // Las notas que puso el sistema al generar llevan la hora: se
          // reescriben. Si alguien escribió otra cosa, se respeta.
          const autoNotes = /^Ronda fija «.*» · salida \d\d:\d\d$/.test(r.notes ?? "");
          await db.query(
            `UPDATE public.routes SET departure_time = $2, notes = CASE WHEN $3 THEN $4 ELSE notes END, updated_at = NOW() WHERE id = $1`,
            [r.id, d.departure_time, autoNotes, `Ronda fija «${t.name}» · salida ${hhmm(d.departure_time)}`]
          );
          changes.push("hora de salida");
        }
        // Orden final = el de la plantilla (las nuevas quedaron al final).
        const { rows: now2 } = await db.query(
          `SELECT rs.id::int AS stop_id, p.store_id::int AS store_id
             FROM public.route_stops rs JOIN public.route_stop_pickups p ON p.route_stop_id = rs.id
            WHERE rs.route_id = $1 ORDER BY rs.sequence, rs.id`,
          [r.id]
        );
        const sorted = [...now2].sort((a, b) => wantedIdx.get(a.store_id) - wantedIdx.get(b.store_id));
        if (sorted.some((s, i) => s.stop_id !== now2[i].stop_id)) {
          await svc.reorderStops(db, r.id, sorted.map((s) => s.stop_id), { actor });
          if (!changes.length) changes.push("orden");
        }
        // Hora u horario de retiro: el chofer tiene que volver a confirmar
        // (tiendas ya lo resolvió addStop/removeStop; el orden solo, no).
        if (plan.timeChanged || plan.toUpdate.length) await svc.invalidateConfirmationIfNeeded(db, await svc.loadRoute(db, r.id), { actor });
        if (manualCol && r.manually_edited_at) await db.query(`UPDATE public.routes SET manually_edited_at = NULL WHERE id = $1`, [r.id]);
        result.updated.push({ id: r.id, scheduled_date: date, driver_id: r.driver_id, changes });
        const onlyOrder = changes.length === 1 && changes[0] === "orden";
        if (wasNotified && r.driver_id && r.status === "ASSIGNED" && !onlyOrder) result.renotify.push(r.id);
      }
      await db.query("RELEASE SAVEPOINT sync_ruta");
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT sync_ruta");
      if (!(err instanceof RouteError)) throw err;
      skip(err.message);
    }
  }
  return result;
}

// Aviso de baja para los choferes que tenían recorridos que la
// sincronización eliminó: UNO por chofer aunque pierda varios días (dar de
// baja una colecta borra hasta dos semanas). Mismo tipo y título que al
// eliminar una colecta a mano (DELETE /v2/routes/:id). Devuelve
// [{ userId, message }] para que el caller lo mande después del commit.
async function removalNotifications(db, templateName, removed) {
  const byDriver = new Map();
  for (const x of removed) {
    if (!x.driver_id) continue;
    if (!byDriver.has(x.driver_id)) byDriver.set(x.driver_id, []);
    byDriver.get(x.driver_id).push(x);
  }
  const out = [];
  for (const [driverId, list] of byDriver) {
    const userId = await svc.driverUserId(db, driverId);
    if (!userId) continue;
    list.sort((a, b) => (a.scheduled_date + a.departure_time).localeCompare(b.scheduled_date + b.departure_time));
    const dias = list.map((x) => `${prettyDate(x.scheduled_date)} ${x.departure_time}`);
    const texto = dias.length <= 3 ? dias.join(", ") : `${dias.slice(0, 3).join(", ")} y ${dias.length - 3} más`;
    out.push({
      userId,
      message: {
        type: "PICKUP_REASSIGNED", recipient: "DRIVER", title: "Ya no tenés esta colecta",
        body: `«${templateName}»: ${dias.length === 1 ? "se canceló la del" : "se cancelaron las del"} ${texto}.`,
        data: { routeId: list[0].id, routeIds: list.map((x) => x.id), deleted: true },
      },
    });
  }
  return out;
}

/* =========================
   Generación diaria
   ========================= */

// Crea los recorridos reales de `date` a partir de las rondas activas que
// salen ese día de la semana. Idempotente: una salida genera UN recorrido por
// fecha (índice único), así que correrla dos veces no duplica nada.
async function generateForDate(db, date, { actor = "sistema", now = new Date() } = {}) {
  const weekday = weekdayOf(date);
  // Para HOY se saltean las salidas cuya hora ya pasó. Sin esto, una ronda
  // creada a las 19:10 con salida 10:00 aparecía (y se le avisaba al chofer)
  // como si saliera hoy: visto en las pruebas del 15-sep-2026. Para cualquier
  // otra fecha salen todas.
  const cutoff = date === todayLocal(now) ? hhmmssLocal(now) : null;
  const { rows: deps } = await db.query(
    `SELECT d.id AS departure_id, d.departure_time, d.window_seq, d.default_driver_id::int AS default_driver_id,
            t.id AS template_id, t.name, t.warehouse_id
       FROM public.route_template_departures d
       JOIN public.route_templates t ON t.id = d.template_id
      WHERE t.active AND d.active AND $1 = ANY(d.weekdays)
      ORDER BY d.departure_time, t.name`,
    [weekday]
  );
  const created = [];
  let skipped = 0;
  // Fechas que alguien eliminó a mano (DELETE /v2/routes/:id): no se recrean.
  // Se consulta solo si la tabla existe, para no romper el job si la
  // migración todavía no corrió.
  const skipTable = (await db.query(`SELECT to_regclass('public.route_template_skips') IS NOT NULL AS ok`)).rows[0].ok;
  for (const d of deps) {
    if (cutoff && String(d.departure_time) <= cutoff) { skipped++; continue; }
    const exists = await db.query(
      `SELECT id::int AS id FROM public.routes WHERE template_departure_id = $1 AND scheduled_date = $2::date`,
      [d.departure_id, date]
    );
    if (exists.rows.length) { skipped++; continue; }
    if (skipTable) {
      const off = await db.query(`SELECT 1 FROM public.route_template_skips WHERE template_departure_id = $1 AND scheduled_date = $2::date`, [d.departure_id, date]);
      if (off.rows.length) { skipped++; continue; }
    }
    // Solo las tiendas que van ese día (route_template_stops.weekdays, punto 7).
    const stops = await db.query(
      `SELECT store_id::int AS store_id, pickup_time FROM public.route_template_stops
        WHERE template_id = $1 AND (weekdays IS NULL OR $2::smallint = ANY(weekdays)) ORDER BY sequence`,
      [d.template_id, weekday]
    );
    if (!stops.rows.length) { skipped++; continue; }

    await db.query("SAVEPOINT ronda");
    try {
      const route = await svc.createRoute(db, {
        type: "PICKUP", warehouse_id: d.warehouse_id, scheduled_date: date,
        notes: `Ronda fija «${d.name}» · salida ${hhmm(d.departure_time)}`, created_by: actor,
        stops: stops.rows.map((s) => ({ type: "PICKUP", store_id: s.store_id, window_seq: d.window_seq, pickup_time: s.pickup_time })),
      });
      await db.query(
        `UPDATE public.routes SET template_id = $2, template_departure_id = $3, departure_time = $4, updated_at = NOW() WHERE id = $1`,
        [route.id, d.template_id, d.departure_id, d.departure_time]
      );
      let driverId = null;
      if (d.default_driver_id) {
        const drv = await db.query(`SELECT id FROM public.driver_data WHERE id = $1 AND active IS DISTINCT FROM false`, [d.default_driver_id]);
        if (drv.rows.length) { await svc.assignDriver(db, route.id, d.default_driver_id, { actor }); driverId = d.default_driver_id; }
      }
      await db.query("RELEASE SAVEPOINT ronda");
      created.push({ route_id: route.id, template_id: d.template_id, template_name: d.name, departure_time: d.departure_time, driver_id: driverId, stops: stops.rows.length });
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT ronda");
      // Otro proceso la generó un instante antes: no es un error.
      if (err?.code === "23505") { skipped++; continue; }
      throw err;
    }
  }
  return { date, weekday, created, skipped };
}

// Semana operativa vigente + la siguiente (viernes a jueves, Argentina):
// 14 fechas fijas, nunca un horizonte móvil de "hoy + N días" (eso corría
// un día de más o de menos según cuándo se mirara). No hace falta `now`
// para test: generateForDate ya lo acepta por fecha, esto solo decide QUÉ
// fechas tocar hoy.
function operationalHorizonDates() {
  const week1 = currentWeekRange(argentinaTodayDate());
  const end = addDaysToKey(week1.to, 7); // jueves de la semana siguiente
  const dates = [];
  for (let d = week1.from; d <= end; d = addDaysToKey(d, 1)) dates.push(d);
  return dates;
}

// Generación anticipada: materializa (idempotente, vía el índice único de
// `routes`) los recorridos de las 14 fechas del horizonte. Deliberadamente
// NUNCA llama a notifyDrivers -- generar un recorrido futuro no debe avisar
// a nadie todavía; avisar es responsabilidad exclusiva de notifyDrivers(),
// llamado aparte (ver templateJob.js y /route-templates/generate-horizon).
// Por el mismo motivo que generateForDate ya es seguro de llamar en bucle
// sobre un recorrido que ya existe (skip, nunca pisa), esto es seguro de
// llamar cada vez que se crea o edita una plantilla: jamás toca un
// recorrido ya generado, confirmado o no -- sólo rellena fechas vacías.
async function generateHorizon(db, { actor = "sistema" } = {}) {
  const dates = operationalHorizonDates();
  const byDate = [];
  for (const date of dates) byDate.push(await generateForDate(db, date, { actor }));
  return { dates, created: byDate.reduce((n, r) => n + r.created.length, 0), skipped: byDate.reduce((n, r) => n + r.skipped, 0), byDate };
}

/* =========================
   Aviso al chofer y su respuesta
   ========================= */

// Recorridos de `date` que vienen de una ronda, tienen chofer y todavía no
// se le avisó (una reasignación vuelve a poner driver_notified_at en NULL).
// La ronda y su salida tienen que seguir activas: el recorrido ya generado de
// una ronda dada de baja queda (cancelarlo es la Fase 2), pero al chofer no
// se le avisa de una ronda que ya no existe. Una salida borrada deja el
// recorrido sin template_departure_id y tampoco se avisa.
async function routesToNotify(db, date) {
  const { rows } = await db.query(
    `SELECT r.id::int AS id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date, r.departure_time, r.driver_id::int AS driver_id,
            u.id::int AS user_id, u.username, u.first_name, u.last_name, t.name AS template_name,
            (SELECT count(*)::int FROM public.route_stops rs WHERE rs.route_id = r.id) AS stops_count
       FROM public.routes r
       JOIN public.route_templates t ON t.id = r.template_id
       JOIN public.route_template_departures dep ON dep.id = r.template_departure_id
       JOIN public.driver_data d ON d.id = r.driver_id
       JOIN public.users u ON u.id = d.user_id
      WHERE r.scheduled_date = $1::date AND r.status = 'ASSIGNED' AND r.driver_notified_at IS NULL
        AND t.active AND dep.active
      ORDER BY r.departure_time, r.id`,
    [date]
  );
  return rows;
}

function confirmationMessage(route, { today }) {
  const cuando = route.scheduled_date === today ? "hoy" : route.scheduled_date === addDays(today, 1) ? "mañana" : prettyDate(route.scheduled_date);
  const tiendas = `${route.stops_count} ${route.stops_count === 1 ? "tienda" : "tiendas"}`;
  return {
    type: "ROUTE_CONFIRMATION",
    recipient: "DRIVER",
    title: `Ronda «${route.template_name}» ${cuando} a las ${hhmm(route.departure_time)}`,
    body: `${tiendas}. ¿Podés hacerla? Confirmá desde Rutas.`,
    data: { routeId: route.id, scheduled_date: route.scheduled_date, departure_time: hhmm(route.departure_time), template_name: route.template_name, stops_count: route.stops_count },
  };
}

const NOTIFY_TIMEOUT_MS = 15000;

// La promesa, o `fallback` si tarda más de `ms`.
function withTimeout(promise, ms, fallback) {
  let timer;
  const tope = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([Promise.resolve(promise), tope]).finally(() => clearTimeout(timer));
}

// Toma UNA ronda para avisarla: abre su propia transacción, la bloquea con
// SKIP LOCKED (si otro proceso ya la tiene tomada, la salteamos sin esperar),
// vuelve a leerla fresca por si cambió entre el escaneo y acá, manda el aviso
// y SOLO si el proveedor lo aceptó marca driver_notified_at — todo en la
// misma transacción que recién ahí hace COMMIT.
//
// Por qué esto alcanza para "entre procesos" sin agregar ninguna columna ni
// tabla: el "reclamo" es el lock de fila de Postgres, no un valor que se
// graba. Si el proceso muere con el reclamo tomado (después del SELECT FOR
// UPDATE, antes del COMMIT), Postgres cierra la conexión del backend y
// deshace esa transacción solo — el lock se libera y driver_notified_at
// sigue en NULL, listo para que el próximo tick (de este proceso si vuelve a
// levantar, o de cualquier otro) la reintente. Nunca queda "tomada" de forma
// persistente porque nada de eso se escribe hasta el COMMIT final.
//
// Ventana de duplicado que SÍ puede pasar (no se promete que no): si el
// proveedor aceptó el envío pero el proceso muere entre ese await y el
// COMMIT, la transacción se deshace igual — el chofer ya recibió el aviso,
// pero la base no lo sabe y el próximo tick le manda uno más. Es el mismo
// riesgo que tiene cualquier "mandar y después anotar" sin un log de
// escritura previa a la cola; se documenta en vez de prometerse resuelto.
async function claimAndNotify(pool, routeId, { notify, today, notifyTimeoutMs = NOTIFY_TIMEOUT_MS }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT r.id::int AS id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date, r.departure_time, r.driver_id::int AS driver_id,
              u.id::int AS user_id, u.username, u.first_name, u.last_name, t.name AS template_name,
              (SELECT count(*)::int FROM public.route_stops rs WHERE rs.route_id = r.id) AS stops_count
         FROM public.routes r
         JOIN public.route_templates t ON t.id = r.template_id
         JOIN public.driver_data d ON d.id = r.driver_id
         JOIN public.users u ON u.id = d.user_id
        WHERE r.id = $1 AND r.status = 'ASSIGNED' AND r.driver_notified_at IS NULL
        FOR UPDATE OF r SKIP LOCKED`,
      [routeId]
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      return { id: routeId, claimed: false };
    }
    const route = rows[0];
    // Tope de espera (auditoría 28-nov, B16): la transacción tiene la ronda
    // trabada mientras se manda el aviso. Si el proveedor no contesta, la
    // conexión y el lock quedaban tomados sin límite (en la base de prueba
    // apareció una sesión «idle in transaction» trabando escrituras). Al
    // vencer se deshace y el próximo tick la reintenta.
    const result = await withTimeout(
      notify(route.user_id, confirmationMessage(route, { today }), { awaitDelivery: true }),
      notifyTimeoutMs,
      { ok: false, reason: "timeout_aviso" }
    );
    if (result?.ok) {
      await client.query(`UPDATE public.routes SET driver_notified_at = NOW(), updated_at = NOW() WHERE id = $1`, [route.id]);
      await client.query("COMMIT");
      return { id: route.id, claimed: true, sent: true };
    }
    await client.query("ROLLBACK");
    return { id: route.id, claimed: true, sent: false, reason: result?.reason ?? result?.error ?? "provider_rejected" };
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    return { id: routeId, claimed: true, sent: false, error: err?.message ?? String(err) };
  } finally {
    client.release();
  }
}

// Recorridos con aviso fallido por no_token ya anotados en el log, por fecha
// (solo para no repetir la línea en cada tick; vive en memoria del proceso).
const noTokenNoticed = new Map();
function firstNoTokenNotice(date, routeId) {
  if (!noTokenNoticed.has(date)) {
    if (noTokenNoticed.size >= 14) noTokenNoticed.clear();
    noTokenNoticed.set(date, new Set());
  }
  const seen = noTokenNoticed.get(date);
  if (seen.has(routeId)) return false;
  seen.add(routeId);
  return true;
}

// `notify(userId, message, options)` es NotifyUser de utils/notify (inyectable para las pruebas).
// `db` debe ser el pool (no un client): cada ronda reclama y confirma en su
// propia transacción — así una ronda que falla o un proceso que muere a
// mitad de camino no se lleva puestas las demás que ya se mandaron bien.
//
// `backoffMs` (solo lo pasa el job; 0 = sin espera, como siempre): un aviso
// que falló no se reintenta hasta pasado ese tiempo. Sin esto, un chofer sin
// token o con el proveedor rechazando se reintenta en cada tick, en cada
// proceso de la API, y deja una fila en notification_log cada vez. Vive en
// memoria del proceso: reiniciar lo borra, y no hace falta más que eso.
const retryAfter = new Map(); // routeId -> ms desde el que se puede volver a intentar
async function notifyDrivers(db, date, { notify, now = new Date(), backoffMs = 0 } = {}) {
  const pending = await routesToNotify(db, date);
  const today = todayLocal(now);
  let sent = 0;
  let deferred = 0;
  const failed = [];
  if (retryAfter.size > 1000) retryAfter.clear();
  for (const r of pending) {
    if (backoffMs > 0 && (retryAfter.get(r.id) ?? 0) > now.getTime()) { deferred++; continue; }
    const outcome = await claimAndNotify(db, r.id, { notify, today });
    if (outcome.sent) {
      sent++;
      retryAfter.delete(r.id);
    } else if (outcome.claimed) {
      const reason = outcome.reason ?? outcome.error;
      failed.push({ id: outcome.id, reason });
      if (backoffMs > 0) retryAfter.set(outcome.id, now.getTime() + backoffMs);
      if (reason !== "no_token") {
        console.error(`[rondas] no se pudo avisar al chofer del recorrido ${outcome.id}: ${reason}`);
      } else if (firstNoTokenNotice(date, outcome.id)) {
        // Chofer sin app/notificaciones: no es una falla del sistema y se
        // reintenta en cada tick. Se anota una sola vez por recorrido y fecha
        // para no llenar el log de errores; el reintento sigue igual.
        console.warn(`[rondas] recorrido ${outcome.id} (${date}): el chofer no tiene la app con notificaciones (no_token); se sigue reintentando sin volver a anotarlo`);
      }
    }
    // !claimed: otro proceso ya la tenía tomada o ya fue notificada mientras tanto. No es un fallo.
  }
  return { date, sent, pending: pending.length, failed, ...(deferred ? { deferred } : {}) };
}

// Avisa UN recorrido puntual (confirmación individual): mismo mecanismo que
// notifyDrivers/claimAndNotify, sin escanear toda la fecha. Si ya fue
// avisado (driver_notified_at no es NULL) o no está en condiciones, claimAndNotify
// ya lo resuelve devolviendo claimed:false -- no hace falta duplicar esa lógica acá.
async function notifyRoute(pool, routeId, { notify, now = new Date() } = {}) {
  return claimAndNotify(pool, routeId, { notify, today: todayLocal(now) });
}

// "Pedir confirmación" (individual, masiva o desde el job de las 17:00):
// resetea driver_confirmation/driver_confirmation_at/driver_notified_at de
// los recorridos elegibles -- vuelven a quedar pendientes y disponibles para
// notifyDrivers/notifyRoute, que son quienes de verdad avisan (esta función
// NUNCA notifica). Elegible = una colecta (type=PICKUP, viene de una
// plantilla), con chofer asignado, en ASSIGNED o LOADED (nunca IN_PROGRESS,
// COMPLETED ni CANCELLED). Sin chofer: se informa como tal, no se toca nada.
//
// Idempotente de verdad: si el recorrido YA está en confirmation=NULL y
// notified_at=NULL (ya fue "pedido" y todavía no se le avisó, o nunca tuvo
// nada que resetear), el UPDATE no hace nada (0 filas) y no se duplica el
// registro de auditoría -- un doble click o un reintento no genera ruido ni
// vuelve a abrir algo que ya estaba abierto.
//
// Deliberadamente SIN `AND template_id IS NOT NULL` (ver informe "LYNX —
// Colectas: aprobación arquitectónica y plan de implementación", Etapa A,
// punto 3): una colecta eventual (sin plantilla) es tan pedible de forma
// individual o masiva como una habitual. Lo que el job de las 17:00 NO debe
// tocar es la bulk -- ver `templateOnly` en requestConfirmationBulk.
// `minIntervalSeconds` (26-nov): freno al pedido repetido. Si la colecta ya
// está pendiente y al chofer se le avisó hace menos de ese tiempo, pedirla
// de nuevo no cambia nada y solo le manda otro aviso igual (en producción se
// vieron 6 pedidos en 30 segundos sobre el mismo recorrido): se saltea. Una
// Se mira el último aviso y el último pedido registrado. Una
// colecta ya contestada sí se puede reabrir enseguida (lo decide el panel,
// que avisa antes). 0 = sin freno (los jobs y las pruebas existentes).
async function requestConfirmation(db, routeIds, { actor = "sistema", minIntervalSeconds = 0 } = {}) {
  const ids = [...new Set((Array.isArray(routeIds) ? routeIds : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return { requested: [], skipped: [] };
  const { rows } = await db.query(
    `SELECT id::int AS id, status, driver_id::int AS driver_id, driver_confirmation,
            ((driver_notified_at IS NOT NULL AND driver_notified_at > NOW() - make_interval(secs => $2::int))
              OR EXISTS (SELECT 1 FROM public.route_confirmation_requests q
                          WHERE q.route_id = routes.id AND q.requested_at > LOCALTIMESTAMP - make_interval(secs => $2::int))) AS just_notified
       FROM public.routes WHERE id = ANY($1::int[]) AND type = 'PICKUP'
       FOR UPDATE`,
    [ids, Math.max(0, Math.trunc(Number(minIntervalSeconds) || 0))]
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  const requested = [];
  const skipped = [];
  for (const routeId of ids) {
    const r = found.get(routeId);
    if (!r) { skipped.push({ id: routeId, reason: "no es una colecta (type PICKUP)" }); continue; }
    if (!r.driver_id) { skipped.push({ id: routeId, reason: "sin chofer asignado" }); continue; }
    if (!["ASSIGNED", "LOADED"].includes(r.status)) { skipped.push({ id: routeId, reason: `recorrido ${r.status}: no se pide confirmación` }); continue; }
    if (!r.driver_confirmation && r.just_notified) { skipped.push({ id: routeId, code: "JUST_REQUESTED", reason: "ya se le pidió hace instantes: el chofer todavía no contestó" }); continue; }
    const upd = await db.query(
      `UPDATE public.routes SET driver_confirmation = NULL, driver_confirmation_at = NULL, driver_notified_at = NULL, updated_at = NOW()
        WHERE id = $1 AND (driver_confirmation IS NOT NULL OR driver_notified_at IS NOT NULL) RETURNING id`,
      [routeId]
    );
    // Con el freno prendido (pedidos del panel) el pedido se registra siempre:
    // si el aviso al chofer falla, driver_notified_at queda vacío y el
    // registro es lo único que dice que ya se pidió hace instantes.
    if (upd.rows.length || minIntervalSeconds > 0) {
      await db.query(
        `INSERT INTO public.route_confirmation_requests (route_id, previous_confirmation, requested_by, requested_at, reason) VALUES ($1,$2,$3,NOW(),'REQUEST')`,
        [routeId, r.driver_confirmation, actor]
      );
    }
    requested.push(routeId);
  }
  return { requested, skipped };
}

// Solicitud masiva de `date` (type PICKUP, habituales y eventuales juntas
// por defecto), separa las que tienen chofer (elegibles) de las que no
// (quedan "pendientes de asignación", sin tocar ni notificar), y pide
// confirmación de las elegibles. No notifica -- el caller llama a
// notifyDrivers(date) después del commit, igual que el resto del módulo.
//
// `templateOnly` (default false): el job de las 17:00 lo pasa en `true` --
// esa preparación automática es exclusiva de las colectas habituales (ver
// informe "LYNX — Colectas: aprobación arquitectónica y plan de
// implementación", Etapa A, punto 3); una eventual nunca debe quedar
// re-pedida solo por existir en la fecha de mañana, nadie la generó para
// eso. El botón manual "Solicitar confirmación masiva" de la WebApp sí pide
// ambas (default false).
//
// `skipAnswered` (default false): el job de las 17:00 lo pasa en `true`
// (10-nov) -- es un recordatorio para quien todavía no contestó; a quien ya
// confirmó (o avisó que no puede) no se le resetea la respuesta ni se le
// vuelve a avisar. El pedido manual de la WebApp sigue reabriendo todo.
async function requestConfirmationBulk(db, date, { actor = "sistema", templateOnly = false, skipAnswered = false, minIntervalSeconds = 0 } = {}) {
  const all = (await svc.listRoutes(db, { date, type: "PICKUP" })).filter((r) => !templateOnly || r.template_id);
  const withDriver = all.filter((r) => r.driver_id);
  const withoutDriver = all.filter((r) => !r.driver_id);
  const answered = skipAnswered ? withDriver.filter((r) => r.driver_confirmation) : [];
  const toAsk = withDriver.filter((r) => !answered.includes(r));
  const { requested, skipped } = await requestConfirmation(db, toAsk.map((r) => r.id), { actor, minIntervalSeconds });
  skipped.push(...answered.map((r) => ({ id: r.id, reason: `ya contestó (${r.driver_confirmation})` })));
  return {
    date,
    colectas: all.length,
    drivers: new Set(withDriver.map((r) => r.driver_id)).size,
    requested, skipped,
    withoutDriver: withoutDriver.map((r) => ({ route_id: r.id, template_id: r.template_id, template_name: r.template_name })),
  };
}

// El chofer contesta. Solo el asignado, solo antes de salir. Contestar de
// nuevo pisa la respuesta anterior (se arrepintió).
async function setConfirmation(db, routeId, { driverId, response, actor = null, notifyAdmins = null } = {}) {
  const resp = String(response ?? "").toUpperCase();
  if (!CONFIRMATIONS.includes(resp)) throw new RouteError("response debe ser ACCEPTED o DECLINED", 400);
  const { rows } = await db.query(
    `SELECT r.id::int AS id, r.status, r.driver_id::int AS driver_id, r.template_id, to_char(r.scheduled_date, 'YYYY-MM-DD') AS scheduled_date, r.departure_time, t.name AS template_name
       FROM public.routes r LEFT JOIN public.route_templates t ON t.id = r.template_id WHERE r.id = $1 FOR UPDATE OF r`,
    [routeId]
  );
  if (!rows.length) throw new RouteError("Recorrido inexistente", 404);
  const route = rows[0];
  if (route.driver_id !== driverId) throw new RouteError("El recorrido no está asignado a este chofer", 403);
  if (!["ASSIGNED", "LOADED"].includes(route.status)) throw new RouteError(`el recorrido está ${route.status}: ya no se confirma`, 409);
  await db.query(
    `UPDATE public.routes SET driver_confirmation = $2, driver_confirmation_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [routeId, resp]
  );
  if (resp === "DECLINED" && notifyAdmins) {
    try {
      await notifyAdmins({
        type: "ROUTE_DECLINED", recipient: "ADMIN",
        title: "Un chofer no puede hacer su ronda",
        body: `${actor ?? "El chofer"} no puede hacer «${route.template_name ?? `recorrido #${route.id}`}» del ${prettyDate(route.scheduled_date)} a las ${hhmm(route.departure_time)}. Hay que reasignarla.`,
        data: { routeId: route.id, scheduled_date: route.scheduled_date, response: resp },
      });
    } catch (err) { console.error("[rondas] aviso a admins:", err?.message ?? err); }
  }
  return svc.getRoute(db, routeId);
}

module.exports = { withTimeout, NOTIFY_TIMEOUT_MS,
  WEEKDAY_NAMES, CONFIRMATIONS,
  normalizeWeekdays, normalizeTime, normalizeOptionalTime, weekdayOf, addDays, todayLocal, hourLocal, confirmationState, confirmationMessage,
  argentinaTodayKey, argentinaTomorrowKey, argentinaNowParts,
  listTemplates, getTemplate, createTemplate, updateTemplate, replaceStops, replaceDepartures,
  generateForDate, operationalHorizonDates, generateHorizon, routesToNotify, notifyDrivers, notifyRoute, setConfirmation, reassignFutureRoutes, syncFutureRoutes, removalNotifications,
  requestConfirmation, requestConfirmationBulk,
};