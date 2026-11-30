// Reglas puras de las rondas fijas: días, horas, y el estado de la
// confirmación que ve el panel. Sin base.
const test = require("node:test");
const assert = require("node:assert/strict");
const tpl = require("../current/routes/templateService");

test("weekdays: únicos, ordenados, 0..6", () => {
  assert.deepEqual(tpl.normalizeWeekdays([5, 1, 1, 3]), [1, 3, 5]);
  assert.throws(() => tpl.normalizeWeekdays([]), /al menos un día/);
  assert.throws(() => tpl.normalizeWeekdays([7]), /weekday inválido/);
  assert.throws(() => tpl.normalizeWeekdays(["x"]), /weekday inválido/);
});

test("departure_time: HH:MM o HH:MM:SS, normalizada a HH:MM:00", () => {
  assert.equal(tpl.normalizeTime("9:00"), "09:00:00");
  assert.equal(tpl.normalizeTime("17:30:15"), "17:30:00");
  assert.throws(() => tpl.normalizeTime("25:00"), /departure_time inválida/);
  assert.throws(() => tpl.normalizeTime(""), /departure_time inválida/);
});

test("weekdayOf y addDays: 2026-09-07 es lunes; el día siguiente al sábado es domingo", () => {
  assert.equal(tpl.weekdayOf("2026-09-07"), 1);
  assert.equal(tpl.weekdayOf("2026-09-12"), 6);
  assert.equal(tpl.addDays("2026-09-12", 1), "2026-09-13");
  assert.equal(tpl.weekdayOf(tpl.addDays("2026-09-12", 1)), 0);
  assert.throws(() => tpl.weekdayOf("12/09/2026"), /fecha inválida/);
});

test("confirmationState: null fuera de una ronda o sin chofer; pendiente, vencida, aceptada, rechazada", () => {
  const base = { template_id: 1, driver_id: 9, status: "ASSIGNED", scheduled_date: "2026-09-14", driver_confirmation: null };
  // Horas de Buenos Aires, explícitas: la regla ya no depende de la TZ del proceso.
  const at = (iso) => new Date(`${iso}-03:00`);
  assert.equal(tpl.confirmationState({ ...base, template_id: null }), null, "un recorrido armado a mano no se confirma");
  assert.equal(tpl.confirmationState({ ...base, driver_id: null }), null, "sin chofer no hay a quién preguntarle");
  assert.equal(tpl.confirmationState(base, { now: at("2026-09-13T22:00:00"), deadlineHour: 7 }), "PENDING", "la noche anterior");
  assert.equal(tpl.confirmationState(base, { now: at("2026-09-14T06:59:00"), deadlineHour: 7 }), "PENDING", "antes de la hora límite");
  assert.equal(tpl.confirmationState(base, { now: at("2026-09-14T07:00:00"), deadlineHour: 7 }), "OVERDUE", "a la hora límite, vencida");
  assert.equal(tpl.confirmationState(base, { now: at("2026-09-15T00:00:00"), deadlineHour: 7 }), "OVERDUE", "al día siguiente sigue vencida");
  assert.equal(tpl.confirmationState({ ...base, driver_confirmation: "ACCEPTED" }, { now: at("2026-09-15T00:00:00") }), "ACCEPTED");
  assert.equal(tpl.confirmationState({ ...base, driver_confirmation: "DECLINED" }), "DECLINED");
  assert.equal(tpl.confirmationState({ ...base, status: "IN_PROGRESS" }, { now: at("2026-09-14T12:00:00") }), "PENDING", "ya salió: no tiene sentido marcarla vencida");
});

test("confirmationMessage: hoy / mañana / fecha, y la cantidad de tiendas", () => {
  const r = { id: 5, scheduled_date: "2026-09-14", departure_time: "09:00:00", template_name: "Norte 1", stops_count: 1 };
  const m = tpl.confirmationMessage(r, { today: "2026-09-13" });
  assert.equal(m.type, "ROUTE_CONFIRMATION");
  assert.match(m.title, /Norte 1.*mañana a las 09:00/);
  assert.match(m.body, /^1 tienda\./);
  assert.equal(m.data.routeId, 5);
  assert.match(tpl.confirmationMessage(r, { today: "2026-09-14" }).title, /hoy/);
  assert.match(tpl.confirmationMessage({ ...r, stops_count: 7 }, { today: "2026-09-10" }).title, /lunes 14\/9/);
});

// O8: en un ambiente sin TZ (Docker sin la variable, RDS) Node corre en UTC.
// «Hoy» y la hora de las rondas son los de Buenos Aires igual.
function withProcessTz(tz, fn) {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  const restore = () => { if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev; };
  try {
    const r = fn();
    if (r && typeof r.then === "function") return r.finally(restore);
    restore();
    return r;
  } catch (err) {
    restore();
    throw err;
  }
}

test("hoy y la hora de las rondas son los de Buenos Aires aunque el proceso corra en UTC", () => withProcessTz("UTC", () => {
  const now = new Date("2026-10-31T02:00:00Z"); // 30-oct, 23:00 en Buenos Aires
  assert.equal(tpl.todayLocal(now), "2026-10-30");
  assert.equal(tpl.hourLocal(now), 23);
  // A las 9 de Buenos Aires (12 UTC) la de hoy todavía no venció a las 10.
  const route = { driver_id: 9, status: "ASSIGNED", scheduled_date: "2026-10-30", driver_confirmation: null };
  assert.equal(tpl.confirmationState(route, { now: new Date("2026-10-30T12:00:00Z"), deadlineHour: 10 }), "PENDING");
}));

test("job de rondas: a las 23 de Buenos Aires genera hoy y mañana aunque el proceso corra en UTC", () => withProcessTz("UTC", async () => {
  const { startTemplateJob } = require("../current/routes/templateJob");
  const empty = async () => ({ rows: [], rowCount: 0 });
  const pool = { query: empty, connect: async () => ({ query: empty, release() {} }) };
  const job = startTemplateJob({ pool, generationHour: 20, intervalMs: 1e9, log: { log() {}, error() {} } });
  try {
    // La primera pasada (la del arranque) corre sola; se espera a que termine.
    let out = null;
    for (let i = 0; i < 100 && out === null; i++) {
      await new Promise((r) => setImmediate(r));
      out = await job.run(new Date("2026-10-31T02:00:00Z"));
    }
    assert.deepEqual(out.map((r) => r.date), ["2026-10-30", "2026-10-31"]);
  } finally {
    job.stop();
  }
}));
